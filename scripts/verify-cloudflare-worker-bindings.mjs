// Worker-scoped, existing-only metadata verification. No storage data access or mutations.
const provider = "https://api.cloudflare.com/client/v4";
const idPattern = /^[a-f0-9]{32}$/;
const domainIdPattern = /^[a-f0-9]{40}$/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const maxBytes = 2 * 1024 * 1024;

// Read ONLY the reviewed CtxPack Worker, its active deployment and that specific version's
// metadata. These responses establish the Worker/custom domain and configured binding identities,
// NOT the independent existence of backing resources, zone-level Routes, or an atomic snapshot.
// https://developers.cloudflare.com/api/workers/methods/get/
// https://developers.cloudflare.com/api/workers/deployments/methods/list/
// https://developers.cloudflare.com/api/workers/versions/methods/get/
export async function verifyExistingWorkerBindings({
  accountId,
  expectedAccountId,
  expectedWorkerId,
  expectedNamespaceId,
  expectedDomainId,
  expectedZoneId,
  expectedDeploymentId,
  expectedVersionId,
  expectedWorkerTags,
  token,
  fetchImpl,
}) {
  // The caller must independently retain the reviewed IDs and supply a restricted token.
  // No fallback to user OAuth, a broad token, account lists or a mutable 'latest' version.
  if (
    !isId(accountId) ||
    !isId(expectedAccountId) ||
    accountId !== expectedAccountId ||
    !isId(expectedWorkerId) ||
    !isId(expectedNamespaceId) ||
    typeof expectedDomainId !== "string" ||
    !domainIdPattern.test(expectedDomainId) ||
    !isId(expectedZoneId) ||
    !isUuid(expectedDeploymentId) ||
    !isUuid(expectedVersionId) ||
    !validOrdinaryTags(expectedWorkerTags) ||
    typeof token !== "string" ||
    token.length === 0 ||
    /[^\x21-\x7e]/.test(token) ||
    typeof fetchImpl !== "function"
  ) {
    throw new Error(
      "Missing or mismatched reviewed CtxPack identities, ordinary tags, or credential",
    );
  }
  const base = `${provider}/accounts/${accountId}/workers`;
  const workerUrl = `${base}/workers/${expectedWorkerId}`;
  const deploymentsUrl = `${base}/scripts/ctxpack/deployments`;
  const read = (url) => readMetadata(url, token, fetchImpl);
  const verifyWorker = (worker) =>
    verifyWorkerIdentity(
      worker,
      expectedWorkerId,
      expectedDomainId,
      expectedZoneId,
      expectedWorkerTags,
    );
  verifyWorker(await read(workerUrl));
  const before = currentDeployment(await read(deploymentsUrl));
  if (before.deploymentId !== expectedDeploymentId || before.versionId !== expectedVersionId) {
    throw new Error("Active CtxPack deployment differs from the reviewed baseline");
  }
  const versionUrl = `${workerUrl}/versions/${before.versionId}`;
  // Do not request modules or sourcemaps. The version API omits secret values on reads.
  const version = await read(versionUrl);
  verifyVersion(version, before.versionId, expectedNamespaceId);
  // Recheck the approved domain, preview state and exact tags before local publication.
  verifyWorker(await read(workerUrl));
  const after = currentDeployment(await read(deploymentsUrl));
  if (before.deploymentId !== after.deploymentId || before.versionId !== after.versionId) {
    throw new Error("Active CtxPack deployment changed during metadata verification");
  }
  // Deliberately return only the IDs needed for a later reviewer; never the provider payload.
  return before;
}

function isId(value) {
  return typeof value === "string" && idPattern.test(value);
}

function isUuid(value) {
  return typeof value === "string" && uuidPattern.test(value);
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readMetadata(url, token, fetchImpl) {
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "error",
      cache: "no-store",
      signal: globalThis.AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    if (response.status !== 200 || !response.body) throw new Error();
    const reader = response.body.getReader();
    const decoder = new globalThis.TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let body = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) throw new Error();
        body += decoder.decode(value, { stream: true });
      }
      body += decoder.decode();
    } catch (error) {
      // Do not retain provider errors or bodies in the propagated diagnostic.
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
    const payload = JSON.parse(body);
    if (
      !record(payload) ||
      payload.success !== true ||
      !Array.isArray(payload.errors) ||
      payload.errors.length !== 0 ||
      !record(payload.result)
    ) {
      throw new Error();
    }
    return payload.result;
  } catch {
    // Provider failures, including 403, are terminal. Do not retry with different permissions,
    // redirect, echo response text, or retain an error cause containing credentials.
    throw new Error("CtxPack Worker metadata read failed; stop for review");
  }
}

// Pinned Wrangler 4.175.0 preserves ordinary tags, but strips cf:service=/cf:environment=
// for an ungrouped Worker, then PATCHes tags if their ordered array differs. Treat any
// Cloudflare-reserved tag, missing metadata, invalid entry or mismatch as a HOLD.
function validOrdinaryTags(tags) {
  return (
    Array.isArray(tags) &&
    [...tags].every(
      (tag) =>
        typeof tag === "string" &&
        tag.length > 0 &&
        tag === tag.trim() &&
        ![...tag].some(
          (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
        ) &&
        !tag.toLowerCase().startsWith("cf:"),
    ) &&
    new Set(tags).size === tags.length
  );
}

function verifyWorkerIdentity(worker, workerId, domainId, zoneId, expectedTags) {
  const domains = worker.references?.domains;
  if (
    worker.id !== workerId ||
    worker.name !== "ctxpack" ||
    !Array.isArray(domains) ||
    domains.length !== 1 ||
    !record(domains[0]) ||
    domains[0].id !== domainId ||
    domains[0].zone_id !== zoneId ||
    domains[0].hostname !== "ctxpack.codebyben.dev" ||
    domains[0].zone_name !== "codebyben.dev"
  ) {
    throw new Error("CtxPack Worker or custom domain differs from the reviewed identity");
  }
  if (
    !validOrdinaryTags(worker.tags) ||
    worker.tags.length !== expectedTags.length ||
    worker.tags.some((tag, index) => tag !== expectedTags[index])
  ) {
    throw new Error(
      "CtxPack Worker tags are missing, reserved, ambiguous or differ from the reviewed tags",
    );
  }
  // An enabled version URL can expose an undeployed upload using the production bindings.
  // Do not create a new URL or silently toggle the existing state. Missing data is a HOLD.
  if (worker.subdomain?.enabled !== false || worker.subdomain?.previews_enabled !== false) {
    throw new Error("CtxPack workers.dev and version URLs must remain disabled; stop for review");
  }
}

function currentDeployment(result) {
  // The documented first deployment is the latest one actively serving traffic.
  const deployment = Array.isArray(result.deployments) ? result.deployments[0] : undefined;
  if (
    !record(deployment) ||
    !isUuid(deployment.id) ||
    deployment.strategy !== "percentage" ||
    !Array.isArray(deployment.versions) ||
    deployment.versions.length !== 1 ||
    !record(deployment.versions[0]) ||
    deployment.versions[0].percentage !== 100 ||
    !isUuid(deployment.versions[0].version_id)
  ) {
    throw new Error("CtxPack does not have one unambiguous active 100% version");
  }
  return { deploymentId: deployment.id, versionId: deployment.versions[0].version_id };
}

function verifyVersion(version, expectedVersionId, expectedNamespaceId) {
  // Allow the reviewed metadata shape only. Unreviewed runtime/billing fields (including
  // limits, assets, containers, migrations, exports, exports_reconciliation, cache_options,
  // placement or resources) are not part of this release. Do not fetch/include code modules.
  const knownKeys = new Set([
    "id",
    "number",
    "startup_time_ms",
    "compatibility_date",
    "compatibility_flags",
    "main_module",
    "annotations",
    "usage_model",
    "urls",
    "source",
    "created_on",
    "bindings",
    "env",
    "author_id",
    "author_email",
  ]);
  const expected = new Map([
    ["CTXPACK_META", { type: "kv_namespace", namespace_id: expectedNamespaceId }],
    ["CTXPACK_BLOBS", { type: "r2_bucket", bucket_name: "ctxpack-blobs" }],
    ["CTXPACK_LIVE_PACK", { type: "plain_text", text: "false" }],
  ]);
  if (
    Object.keys(version).some((key) => !knownKeys.has(key)) ||
    version.id !== expectedVersionId ||
    !Number.isInteger(version.number) ||
    version.number < 1 ||
    version.usage_model !== "standard" ||
    !Array.isArray(version.urls) ||
    version.urls.length !== 0 ||
    version.compatibility_date !== "2026-12-16" ||
    !Array.isArray(version.compatibility_flags) ||
    version.compatibility_flags.length !== 1 ||
    version.compatibility_flags[0] !== "nodejs_compat" ||
    !Array.isArray(version.bindings) ||
    version.bindings.length !== expected.size
  ) {
    throw new Error("Unexpected CtxPack version or binding metadata; stop for review");
  }
  const seen = new Set();
  for (const binding of version.bindings) {
    if (!record(binding) || !expected.has(binding.name) || seen.has(binding.name)) {
      throw new Error("Unexpected CtxPack binding metadata; stop for review");
    }
    seen.add(binding.name);
    const wanted = expected.get(binding.name);
    const { name, ...metadata } = binding;
    // Non-default R2 jurisdiction would point at a different resource boundary.
    if (!sameMetadata(name, metadata, wanted)) {
      throw new Error("CtxPack binding metadata does not match the reviewed identities");
    }
  }
  // The reviewed response has both bindings and their derived env map; require exact
  // consistency without returning or logging any unknown names, values, secrets or extras.
  if (!record(version.env) || Object.keys(version.env).length !== expected.size) {
    throw new Error("CtxPack version env does not match the reviewed bindings");
  }
  for (const [name, wanted] of expected) {
    if (!sameMetadata(name, version.env[name], wanted)) {
      throw new Error("CtxPack version env does not match the reviewed bindings");
    }
  }
}

function sameMetadata(name, metadata, wanted) {
  if (!record(metadata)) return false;
  const allowed = new Set(Object.keys(wanted));
  if (name === "CTXPACK_BLOBS" && metadata.jurisdiction === "default") {
    allowed.add("jurisdiction");
  }
  return (
    Object.keys(metadata).every((key) => allowed.has(key)) &&
    Object.entries(wanted).every(([key, value]) => metadata[key] === value)
  );
}
