// Candidate only: this module has no CLI, does not create a deployment config, and is not
// used by the production build. Integrate only into a separately approved release path.
const provider = "https://api.cloudflare.com/client/v4";
const idPattern = /^[a-f0-9]{32}$/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const maxBytes = 2 * 1024 * 1024;

// Read ONLY the active CtxPack deployment and that specific version's metadata. A name-scoped
// deployment lookup and ID-scoped version lookup together pin the reviewed Worker identity.
// This proves configured binding identities, NOT the independent existence of the resources,
// current domain configuration, or the absence of a race after the final deployment check.
// https://developers.cloudflare.com/api/workers/deployments/methods/list/
// https://developers.cloudflare.com/api/workers/versions/methods/get/
export async function verifyExistingWorkerBindings({
  accountId,
  expectedAccountId,
  expectedWorkerId,
  expectedNamespaceId,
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
    typeof token !== "string" ||
    token.length === 0 ||
    /[^\x21-\x7e]/.test(token) ||
    typeof fetchImpl !== "function"
  ) {
    throw new Error("Missing or mismatched reviewed CtxPack identities or credential");
  }
  const base = `${provider}/accounts/${accountId}/workers`;
  const deploymentsUrl = `${base}/scripts/ctxpack/deployments`;
  const read = (url) => readMetadata(url, token, fetchImpl);
  const before = currentDeployment(await read(deploymentsUrl));
  const versionUrl = `${base}/workers/${expectedWorkerId}/versions/${before.versionId}`;
  // Do not request modules or sourcemaps. The version API omits secret values on reads.
  const version = await read(versionUrl);
  verifyVersion(version, before.versionId, expectedNamespaceId);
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
  const expected = new Map([
    ["CTXPACK_META", { type: "kv_namespace", namespace_id: expectedNamespaceId }],
    ["CTXPACK_BLOBS", { type: "r2_bucket", bucket_name: "ctxpack-blobs" }],
    ["CTXPACK_LIVE_PACK", { type: "plain_text", text: "false" }],
  ]);
  if (
    version.id !== expectedVersionId ||
    (version.modules !== undefined &&
      (!Array.isArray(version.modules) || version.modules.length !== 0)) ||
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
  // The newer API can also return an env map equivalent to bindings. If present, require
  // consistency without returning or logging any unknown names, values, secrets or extras.
  if (version.env !== undefined) {
    if (!record(version.env) || Object.keys(version.env).length !== expected.size) {
      throw new Error("CtxPack version env does not match the reviewed bindings");
    }
    for (const [name, wanted] of expected) {
      if (!sameMetadata(name, version.env[name], wanted)) {
        throw new Error("CtxPack version env does not match the reviewed bindings");
      }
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
