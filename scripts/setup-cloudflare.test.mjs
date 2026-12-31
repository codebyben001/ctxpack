import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const namespaceId = "a".repeat(32);
const accountId = "b".repeat(32);
const otherId = "c".repeat(32);
const token = "synthetic-only-token";
const workerId = "d".repeat(32);
const domainId = "e".repeat(40);
const zoneId = "f".repeat(32);
const deploymentId = "11111111-2222-4333-8444-555555555555";
const versionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const normalCalls = ["worker", "deployments", "version", "worker", "deployments"];
const workerMetadata = {
  id: workerId,
  name: "ctxpack",
  tags: [],
  references: {
    domains: [
      {
        id: domainId,
        zone_id: zoneId,
        hostname: "ctxpack.codebyben.dev",
        zone_name: "codebyben.dev",
      },
    ],
  },
  subdomain: { enabled: false, previews_enabled: false },
};
const deploymentMetadata = {
  deployments: [
    {
      id: deploymentId,
      strategy: "percentage",
      versions: [{ version_id: versionId, percentage: 100 }],
    },
  ],
};
const versionMetadata = {
  id: versionId,
  number: 10,
  usage_model: "standard",
  urls: [],
  compatibility_date: "2026-12-16",
  compatibility_flags: ["nodejs_compat"],
  bindings: [
    { name: "CTXPACK_META", type: "kv_namespace", namespace_id: namespaceId },
    { name: "CTXPACK_BLOBS", type: "r2_bucket", bucket_name: "ctxpack-blobs" },
    { name: "CTXPACK_LIVE_PACK", type: "plain_text", text: "false" },
  ],
};
versionMetadata.env = Object.fromEntries(
  versionMetadata.bindings.map(({ name, ...metadata }) => [name, metadata]),
);

test("verified existing identities emit only the same config with the reviewed KV id", (t) => {
  const result = runSetup(t, { stale: "cached stale config", legacyStale: "old deploy config" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, normalCalls);
  assert.deepEqual(JSON.parse(readFileSync(result.output, "utf8")), expectedConfig());
  assert.equal(readFileSync(result.config, "utf8"), result.source);
  assert.doesNotMatch(result.source, /dependencies_instrumentation|send_metrics/);
  const generated = JSON.parse(readFileSync(result.output, "utf8"));
  assert.deepEqual(generated.dependencies_instrumentation, { enabled: false });
  assert.equal(generated.send_metrics, false);
  assert.match(readFileSync(result.output, "utf8"), /"name": "ctxpack"/);
  assert.match(readFileSync(result.output, "utf8"), /"CTXPACK_LIVE_PACK": "false"/);
  assert.match(readFileSync(result.output, "utf8"), /"pattern": "ctxpack.codebyben.dev"/);
  assert.match(readFileSync(result.output, "utf8"), /"bucket_name": "ctxpack-blobs"/);
  assert.equal(existsSync(result.legacy), false, "old deploy artifact cannot survive");
  assert.equal(lstatSync(result.output).mode & 0o777, 0o600);
  assert.equal(lstatSync(result.output).nlink, 1);
  assert.equal(readdirSync(dirname(result.output)).length, 2);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(token));
});

test("a comment decoy cannot absorb the KV id instead of the real JSONC binding", (t) => {
  const result = runSetup(t, {
    change: (source) =>
      source.replace(
        '"kv_namespaces": [{ "binding": "CTXPACK_META" }]',
        '// "kv_namespaces": [{ "binding": "CTXPACK_META" }]\n  "kv_namespaces": [/* real binding */ { "binding": "CTXPACK_META" }]',
      ),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, normalCalls);
  const generated = JSON.parse(readFileSync(result.output, "utf8"));
  assert.deepEqual(generated.kv_namespaces, [{ binding: "CTXPACK_META", id: namespaceId }]);
  assert.deepEqual(generated, expectedConfig());
  assert.equal(readFileSync(result.config, "utf8"), result.source);
});

for (const field of [
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "CTXPACK_EXPECTED_ACCOUNT_ID",
  "CTXPACK_EXPECTED_KV_NAMESPACE_ID",
  "CTXPACK_EXPECTED_WORKER_ID",
  "CTXPACK_EXPECTED_DOMAIN_ID",
  "CTXPACK_EXPECTED_ZONE_ID",
  "CTXPACK_EXPECTED_DEPLOYMENT_ID",
  "CTXPACK_EXPECTED_VERSION_ID",
  "CTXPACK_EXPECTED_WORKER_TAGS_JSON",
]) {
  test(`missing ${field} stops before metadata reads and invalidates both outputs`, (t) => {
    assertFailure(
      runSetup(t, {
        env: { [field]: undefined },
        stale: "cached stale",
        legacyStale: "legacy stale",
      }),
      [],
    );
  });
}

for (const [field, value] of [
  ["CLOUDFLARE_ACCOUNT_ID", "not-an-account"],
  ["CTXPACK_EXPECTED_KV_NAMESPACE_ID", "not-an-id"],
]) {
  test(`malformed ${field} stops before provider reads`, (t) => {
    assertFailure(
      runSetup(t, { env: { [field]: value }, stale: "cached stale", legacyStale: "legacy stale" }),
      [],
    );
  });
}

test("account mismatch has no provider requests", (t) => {
  assertFailure(
    runSetup(t, { env: { CTXPACK_EXPECTED_ACCOUNT_ID: otherId }, stale: "cached stale" }),
    [],
  );
});

for (const [stage, calls] of [
  ["worker", ["worker"]],
  ["deployments", normalCalls.slice(0, 2)],
  ["version", normalCalls.slice(0, 3)],
]) {
  test(`${stage} metadata denied does not fall back or emit an artifact`, (t) => {
    assertFailure(runSetup(t, { failAt: stage, stale: "cached stale" }), calls);
  });
}

test("wrong active binding stops local config generation", (t) => {
  const version = globalThis.structuredClone(versionMetadata);
  version.bindings[0].namespace_id = otherId;
  assertFailure(runSetup(t, { version, stale: "cached stale" }), normalCalls.slice(0, 3));
});

test("unexpected version URL setting stops local config generation", (t) => {
  const worker = globalThis.structuredClone(workerMetadata);
  worker.subdomain.previews_enabled = true;
  assertFailure(runSetup(t, { worker, stale: "cached stale" }), ["worker"]);
});

for (const [label, change] of [
  ["wrong Worker", (source) => source.replace('"name": "ctxpack"', '"name": "other"')],
  ["malformed JSONC", (source) => source.replace('"name": "ctxpack"', '"name": syntax-error')],
  [
    "source already pins an account",
    (source) =>
      source.replace('"name": "ctxpack"', `"name": "ctxpack", "account_id": "${accountId}"`),
  ],
  ["wrong route", (source) => source.replace("ctxpack.codebyben.dev", "other.example.test")],
  [
    "missing route",
    (source) =>
      source.replace(
        '"routes": [{ "pattern": "ctxpack.codebyben.dev", "custom_domain": true }]',
        '"routes": []',
      ),
  ],
  [
    "additional route",
    (source) =>
      source.replace(
        '"custom_domain": true }]',
        '"custom_domain": true }, { "pattern": "other.example.test", "custom_domain": true }]',
      ),
  ],
  [
    "non-custom route",
    (source) => source.replace('"custom_domain": true', '"custom_domain": false'),
  ],
  ["wrong KV binding", (source) => source.replace('"CTXPACK_META"', '"OTHER_META"')],
  ["wrong R2 binding", (source) => source.replace('"CTXPACK_BLOBS"', '"OTHER_BLOBS"')],
  ["wrong R2 bucket", (source) => source.replace('"ctxpack-blobs"', '"other-bucket"')],
  ["missing R2 bucket", (source) => source.replace(', "bucket_name": "ctxpack-blobs"', "")],
  [
    "live packing enabled",
    (source) => source.replace('"CTXPACK_LIVE_PACK": "false"', '"CTXPACK_LIVE_PACK": "true"'),
  ],
  [
    "prebound KV",
    (source) =>
      source.replace('"binding": "CTXPACK_META"', `"binding": "CTXPACK_META", "id": "${otherId}"`),
  ],
  ["additional resource", (source) => source.replace('"main":', '"d1_databases": [], "main":')],
  ["different compatibility date", (source) => source.replace("2026-12-16", "2026-12-17")],
  ["different compatibility flags", (source) => source.replace('"nodejs_compat"', '"other_flag"')],
  [
    "observability drift",
    (source) => source.replace('"head_sampling_rate": 1', '"head_sampling_rate": 0'),
  ],
  ["paid limit", (source) => source.replace('"main":', '"limits": { "cpu_ms": 30000 }, "main":')],
  ["migration", (source) => source.replace('"main":', '"migrations": [], "main":')],
  [
    "version URLs configured",
    (source) => source.replace('"main":', '"preview_urls": true, "main":'),
  ],
  ["workers.dev configured", (source) => source.replace('"main":', '"workers_dev": true, "main":')],
]) {
  test(`${label} fails configuration review before resource discovery`, (t) => {
    assertFailure(runSetup(t, { change, stale: "cached stale" }), []);
  });
}

test("does not follow a stale generated symlink", (t) => {
  const result = runSetup(t, { symlink: true, failAt: "worker" });
  assertFailure(result, ["worker"]);
  assert.equal(readFileSync(result.target, "utf8"), "outside synthetic marker");
});

test("refuses a generated output directory without deleting its contents", (t) => {
  const result = runSetup(t, { directory: true });
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.calls, []);
  assert.equal(readFileSync(join(result.output, "marker"), "utf8"), "directory marker");
});

test("invalidates a legacy generated symlink without modifying its outside target", (t) => {
  const result = runSetup(t, { legacySymlink: true });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, normalCalls);
  assert.equal(existsSync(result.legacy), false);
  assert.equal(readFileSync(result.target, "utf8"), "outside synthetic marker");
});

test("refuses a legacy output directory without deleting its contents or reading metadata", (t) => {
  const result = runSetup(t, { legacyDirectory: true, stale: "cached stale" });
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.calls, []);
  assert.equal(existsSync(result.output), false);
  assert.equal(readFileSync(join(result.legacy, "marker"), "utf8"), "legacy directory marker");
});

test("atomic publication refuses a concurrent output rather than replacing it", (t) => {
  const result = runSetup(t, { concurrent: true });
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.calls, normalCalls);
  assert.equal(readFileSync(result.output, "utf8"), "concurrent output");
  assert.doesNotMatch(result.stdout, /Verified CtxPack/);
  assert.deepEqual(readdirSync(dirname(result.output)).sort(), [
    "wrangler.jsonc",
    "wrangler.version.jsonc",
  ]);
});

test("refuses a concurrent legacy artifact without generating a new version config", (t) => {
  const result = runSetup(t, { legacyConcurrent: true });
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.calls, normalCalls);
  assert.equal(existsSync(result.output), false);
  assert.equal(readFileSync(result.legacy, "utf8"), "concurrent legacy output");
  assert.doesNotMatch(result.stdout, /Verified CtxPack/);
});

for (const parent of ["apps", "worker"]) {
  test(`refuses a symlinked ${parent} directory before invalidating an outside marker`, (t) => {
    const result = runSetup(t, { symlinkParent: parent });
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.calls, []);
    assert.equal(readFileSync(result.outsideOutput, "utf8"), "outside generated marker");
    assert.equal(readFileSync(result.outsideLegacy, "utf8"), "outside legacy marker");
    assert.equal(readFileSync(result.outsideConfig, "utf8"), result.source);
    assert.doesNotMatch(result.stdout, /Verified CtxPack/);
  });
}

test("refuses a symlinked source config before invalidating the local stale entry", (t) => {
  const result = runSetup(t, { symlinkConfig: true, stale: "cached stale" });
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.calls, []);
  assert.equal(readFileSync(result.output, "utf8"), "cached stale");
  assert.equal(readFileSync(result.outsideOutput, "utf8"), "outside generated marker");
  assert.equal(readFileSync(result.outsideLegacy, "utf8"), "outside legacy marker");
  assert.equal(readFileSync(result.outsideConfig, "utf8"), result.source);
});

for (const command of ["worker", "version"]) {
  test(`refuses a worker directory redirected during ${command} discovery`, (t) => {
    const result = runSetup(t, { swapDuring: command });
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.calls, command === "worker" ? ["worker"] : normalCalls.slice(0, 3));
    assert.equal(readFileSync(result.outsideOutput, "utf8"), "outside generated marker");
    assert.equal(readFileSync(result.outsideLegacy, "utf8"), "outside legacy marker");
    assert.equal(readFileSync(result.outsideConfig, "utf8"), result.source);
    assert.doesNotMatch(result.stdout, /Verified CtxPack/);
  });
}

test("refuses a source config redirected through a symlink during discovery", (t) => {
  const result = runSetup(t, { swapConfigDuring: true });
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.calls, normalCalls.slice(0, 3));
  assert.equal(existsSync(result.output), false);
  assert.equal(readFileSync(result.outsideOutput, "utf8"), "outside generated marker");
  assert.equal(readFileSync(result.outsideLegacy, "utf8"), "outside legacy marker");
  assert.equal(readFileSync(result.outsideConfig, "utf8"), result.source);
});

test("refuses publication when source config changes during discovery", (t) => {
  const result = runSetup(t, { mutateSource: true });
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.calls, normalCalls.slice(0, 3));
  assert.equal(existsSync(result.output), false);
  assert.match(readFileSync(result.config, "utf8"), /changed during discovery/);
  assert.doesNotMatch(result.stdout, /Verified CtxPack/);
});

function expectedConfig() {
  // Independent parser for the checked-in fixture's whole-line comments and trailing commas.
  const source = readFileSync(join(root, "apps/worker/wrangler.jsonc"), "utf8");
  const config = JSON.parse(
    source
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n")
      .replace(/,\s*([}\]])/g, "$1"),
  );
  return {
    ...config,
    account_id: accountId,
    dependencies_instrumentation: { enabled: false },
    send_metrics: false,
    kv_namespaces: [{ binding: "CTXPACK_META", id: namespaceId }],
  };
}

function assertFailure(result, calls) {
  assert.notEqual(result.status, 0, "setup must fail closed");
  assert.deepEqual(result.calls, calls);
  assert.equal(existsSync(result.output), false, "no stale config may survive");
  assert.equal(existsSync(result.legacy), false, "no legacy config may survive");
  assert.equal(readFileSync(result.config, "utf8"), result.source);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(token));
  assert.doesNotMatch(result.stdout, /Verified CtxPack/);
}

function runSetup(t, scenario = {}) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ctxpack-setup-")));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const dir = join(scratch, "repo");
  const scripts = join(dir, "scripts");
  const worker = join(dir, "apps/worker");
  for (const folder of [scripts, worker]) mkdirSync(folder, { recursive: true });
  const script = join(scripts, "setup-cloudflare.mjs");
  const config = join(worker, "wrangler.jsonc");
  const output = join(worker, "wrangler.version.jsonc");
  const legacy = join(worker, "wrangler.deploy.jsonc");
  const log = join(dir, "commands.log");
  const target = join(scratch, "outside.txt");
  const outsideApps = join(scratch, "outside-apps");
  const outsideWorker = join(outsideApps, "worker");
  const outsideConfig = join(outsideWorker, "wrangler.jsonc");
  const outsideOutput = join(outsideWorker, "wrangler.version.jsonc");
  const outsideLegacy = join(outsideWorker, "wrangler.deploy.jsonc");
  const parkedWorker = join(dir, "parked-worker");
  copyFileSync(join(root, "scripts/setup-cloudflare.mjs"), script);
  copyFileSync(
    join(root, "scripts/verify-cloudflare-worker-bindings.mjs"),
    join(scripts, "verify-cloudflare-worker-bindings.mjs"),
  );
  const original = readFileSync(join(root, "apps/worker/wrangler.jsonc"), "utf8");
  const source = scenario.change ? scenario.change(original) : original;
  writeFileSync(config, source);
  if (scenario.stale) writeFileSync(output, scenario.stale);
  if (scenario.legacyStale) writeFileSync(legacy, scenario.legacyStale);
  if (scenario.symlink) {
    writeFileSync(target, "outside synthetic marker");
    symlinkSync(target, output);
  }
  if (scenario.legacySymlink) {
    writeFileSync(target, "outside synthetic marker");
    symlinkSync(target, legacy);
  }
  if (scenario.legacyDirectory) {
    mkdirSync(legacy);
    writeFileSync(join(legacy, "marker"), "legacy directory marker");
  }
  if (scenario.directory) {
    mkdirSync(output);
    writeFileSync(join(output, "marker"), "directory marker");
  }
  mkdirSync(outsideWorker, { recursive: true });
  writeFileSync(outsideConfig, source);
  writeFileSync(outsideOutput, "outside generated marker");
  writeFileSync(outsideLegacy, "outside legacy marker");
  if (scenario.symlinkParent === "worker") {
    renameSync(worker, parkedWorker);
    symlinkSync(outsideWorker, worker);
  }
  if (scenario.symlinkParent === "apps") {
    renameSync(join(dir, "apps"), join(dir, "parked-apps"));
    symlinkSync(outsideApps, join(dir, "apps"));
  }
  if (scenario.symlinkConfig) {
    renameSync(config, join(worker, "parked-config.jsonc"));
    symlinkSync(outsideConfig, config);
  }
  // Preload a closed synthetic transport. No credentials or real network access are inherited.
  const stub = join(scripts, "offline-transport.mjs");
  writeFileSync(
    stub,
    `
import { appendFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
const scenario = JSON.parse(process.env.SETUP_TEST_SCENARIO);
const urls = ${JSON.stringify({ worker: `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/workers/${workerId}`, deployments: `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/ctxpack/deployments`, version: `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/workers/${workerId}/versions/${versionId}` })};
const records = { worker: scenario.worker, deployments: scenario.deployments, version: scenario.version };
let count = 0;
globalThis.fetch = async (url, init) => {
  const key = Object.keys(urls).find((key) => urls[key] === url);
  const expected = ${JSON.stringify(normalCalls)}[count++];
  if (key !== expected || !key || init.method !== "GET" || init.redirect !== "error" || init.headers.Authorization !== ${JSON.stringify(`Bearer ${token}`)} || init.body !== undefined) {
    appendFileSync(${JSON.stringify(log)}, "unexpected-provider-operation\\n");
    throw new Error("Unexpected operation in offline transport");
  }
  appendFileSync(${JSON.stringify(log)}, key + "\\n");
  if (scenario.swapDuring === key) {
    renameSync(${JSON.stringify(worker)}, ${JSON.stringify(parkedWorker)});
    symlinkSync(${JSON.stringify(outsideWorker)}, ${JSON.stringify(worker)});
  }
  if (key === "version") {
    if (scenario.swapConfigDuring) {
      renameSync(${JSON.stringify(config)}, ${JSON.stringify(join(worker, "parked-config.jsonc"))});
      symlinkSync(${JSON.stringify(outsideConfig)}, ${JSON.stringify(config)});
    }
    if (scenario.mutateSource) appendFileSync(${JSON.stringify(config)}, "// changed during discovery\\n");
  }
  if (count === 5 && scenario.concurrent) writeFileSync(${JSON.stringify(output)}, "concurrent output");
  if (count === 5 && scenario.legacyConcurrent) writeFileSync(${JSON.stringify(legacy)}, "concurrent legacy output");
  if (scenario.failAt === key) return new Response("synthetic denial", { status: 403 });
  return Response.json({ success: true, errors: [], result: records[key] });
};
`,
  );
  const env = {
    PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
    HOME: dir,
    CLOUDFLARE_API_TOKEN: token,
    CLOUDFLARE_ACCOUNT_ID: accountId,
    CTXPACK_EXPECTED_ACCOUNT_ID: accountId,
    CTXPACK_EXPECTED_KV_NAMESPACE_ID: namespaceId,
    CTXPACK_EXPECTED_WORKER_ID: workerId,
    CTXPACK_EXPECTED_DOMAIN_ID: domainId,
    CTXPACK_EXPECTED_ZONE_ID: zoneId,
    CTXPACK_EXPECTED_DEPLOYMENT_ID: deploymentId,
    CTXPACK_EXPECTED_VERSION_ID: versionId,
    CTXPACK_EXPECTED_WORKER_TAGS_JSON: "[]",
    SETUP_TEST_SCENARIO: JSON.stringify({
      worker: workerMetadata,
      deployments: deploymentMetadata,
      version: versionMetadata,
      ...scenario,
    }),
    ...scenario.env,
  };
  const cleanEnv = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined),
  );
  const result = spawnSync(process.execPath, ["--import", stub, script], {
    cwd: dir,
    env: cleanEnv,
    encoding: "utf8",
  });
  assert.equal(result.signal, null);
  assert.ifError(result.error);
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return {
    ...result,
    calls,
    source,
    config,
    output,
    legacy,
    target,
    outsideConfig,
    outsideOutput,
    outsideLegacy,
  };
}

test("reserved service tags never emit a version config", (t) => {
  const worker = globalThis.structuredClone(workerMetadata);
  worker.tags = ["cf:service=ctxpack"];
  assertFailure(runSetup(t, { worker, stale: "cached stale", legacyStale: "legacy stale" }), [
    "worker",
  ]);
});

test("paid CPU metadata never emits a version config", (t) => {
  const version = globalThis.structuredClone(versionMetadata);
  version.limits = { cpu_ms: 30000 };
  assertFailure(
    runSetup(t, { version, stale: "cached stale", legacyStale: "legacy stale" }),
    normalCalls.slice(0, 3),
  );
});

test("malformed expected tags JSON stops before metadata reads", (t) => {
  assertFailure(
    runSetup(t, { env: { CTXPACK_EXPECTED_WORKER_TAGS_JSON: "not-json" }, stale: "cached stale" }),
    [],
  );
});

for (const [label, field] of [
  ["dependency instrumentation", '"dependencies_instrumentation": { "enabled": false }'],
  ["CLI metrics", '"send_metrics": false'],
]) {
  test(`${label} is generated-only; even safe opt-out drift in checked-in config stops before reads`, (t) => {
    assertFailure(
      runSetup(t, {
        stale: "cached stale",
        change: (source) => source.replace('"main":', `${field}, "main":`),
      }),
      [],
    );
  });
}
