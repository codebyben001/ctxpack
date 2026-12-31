import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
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
const kvCommand = "kv namespace list";
const r2Command = "r2 bucket list";
const both = [kvCommand, r2Command];
const validKV = JSON.stringify([{ id: namespaceId, title: "ctxpack-meta" }]);
const bucket = "name: ctxpack-blobs\ncreation_date: 2026-01-01T00:00:00Z";
const validR2 = `Listing buckets...\n${bucket}\n`;

test("verified existing identities emit only the same config with the reviewed KV id", (t) => {
  const result = runSetup(t, { stale: "cached stale config" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, both);
  assert.deepEqual(JSON.parse(readFileSync(result.output, "utf8")), expectedConfig());
  assert.equal(readFileSync(result.config, "utf8"), result.source);
  assert.match(readFileSync(result.output, "utf8"), /"name": "ctxpack"/);
  assert.match(readFileSync(result.output, "utf8"), /"CTXPACK_LIVE_PACK": "false"/);
  assert.match(readFileSync(result.output, "utf8"), /"pattern": "ctxpack.codebyben.dev"/);
  assert.match(readFileSync(result.output, "utf8"), /"bucket_name": "ctxpack-blobs"/);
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
  assert.deepEqual(result.calls, both);
  const generated = JSON.parse(readFileSync(result.output, "utf8"));
  assert.deepEqual(generated.kv_namespaces, [{ binding: "CTXPACK_META", id: namespaceId }]);
  assert.deepEqual(generated, expectedConfig());
  assert.equal(readFileSync(result.config, "utf8"), result.source);
});

test("accepts Wrangler's padded, colored R2 records without counting unrelated buckets", (t) => {
  const result = runSetup(t, {
    kv: JSON.stringify([
      { id: otherId, title: "other-namespace" },
      { id: namespaceId, title: "ctxpack-meta" },
    ]),
    r2: "banner\nListing buckets...\nname:           other-bucket\ncreation_date:  2026-01-01T00:00:00.123Z\n\n\x1b[32mname:\x1b[0m           ctxpack-blobs\ncreation_date:  2026-01-01T00:00:00.123Z\n",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, both);
  assert.ok(existsSync(result.output));
});

for (const [label, env] of [
  ["missing token", { CLOUDFLARE_API_TOKEN: undefined }],
  ["missing account", { CLOUDFLARE_ACCOUNT_ID: undefined }],
  ["missing reviewed account", { CTXPACK_EXPECTED_ACCOUNT_ID: undefined }],
  ["malformed account", { CLOUDFLARE_ACCOUNT_ID: "not-an-account" }],
  ["account mismatch", { CTXPACK_EXPECTED_ACCOUNT_ID: otherId }],
  ["missing reviewed namespace", { CTXPACK_EXPECTED_KV_NAMESPACE_ID: undefined }],
  ["malformed reviewed namespace", { CTXPACK_EXPECTED_KV_NAMESPACE_ID: "not-an-id" }],
]) {
  test(`${label} stops before metadata reads and invalidates a stale output`, (t) => {
    assertFailure(runSetup(t, { env, stale: "cached stale" }), []);
  });
}

for (const [label, kv, extra] of [
  ["KV 403", validKV, { kvStatus: 1 }],
  ["missing KV", "[]", {}],
  [
    "duplicate KV title",
    JSON.stringify([
      { id: namespaceId, title: "ctxpack-meta" },
      { id: namespaceId, title: "ctxpack-meta" },
    ]),
    {},
  ],
  ["wrong KV id", JSON.stringify([{ id: otherId, title: "ctxpack-meta" }]), {}],
  [
    "unrelated array ID",
    JSON.stringify([
      { id: namespaceId, title: "ctxpack-meta" },
      { id: [otherId], title: "unrelated" },
    ]),
    {},
  ],
  [
    "reviewed ID under two titles",
    JSON.stringify([
      { id: namespaceId, title: "ctxpack-meta" },
      { id: namespaceId, title: "alias" },
    ]),
    {},
  ],
  [
    "duplicate unrelated ID",
    JSON.stringify([
      { id: namespaceId, title: "ctxpack-meta" },
      { id: otherId, title: "unrelated-one" },
      { id: otherId, title: "unrelated-two" },
    ]),
    {},
  ],
  [
    "duplicate unrelated title",
    JSON.stringify([
      { id: namespaceId, title: "ctxpack-meta" },
      { id: otherId, title: "other" },
      { id: "d".repeat(32), title: "other" },
    ]),
    {},
  ],
  [
    "unrelated object title",
    JSON.stringify([
      { id: namespaceId, title: "ctxpack-meta" },
      { id: otherId, title: ["other"] },
    ]),
    {},
  ],
  [
    "blank unrelated title",
    JSON.stringify([
      { id: namespaceId, title: "ctxpack-meta" },
      { id: otherId, title: "  " },
    ]),
    {},
  ],
  [
    "unrelated title contains control",
    JSON.stringify([
      { id: namespaceId, title: "ctxpack-meta" },
      { id: otherId, title: "other\u0000" },
    ]),
    {},
  ],
  [
    "overlong unrelated title",
    JSON.stringify([
      { id: namespaceId, title: "ctxpack-meta" },
      { id: otherId, title: "x".repeat(513) },
    ]),
    {},
  ],
  ["malformed KV id", '[{"id":42,"title":"ctxpack-meta"}]', {}],
  ["malformed KV JSON", "not-json", {}],
  ["unexpected KV shape", '{"result":[]}', {}],
  ["KV only in stderr", "", { kvStderr: validKV }],
]) {
  test(`${label} never falls back to provisioning`, (t) => {
    assertFailure(runSetup(t, { kv, ...extra, stale: "cached stale" }), [kvCommand]);
  });
}

for (const [label, r2, extra] of [
  ["R2 403", validR2, { r2Status: 1 }],
  ["missing R2", "Listing buckets...\n", {}],
  [
    "wrong R2 name",
    "Listing buckets...\nname: other-bucket\ncreation_date: 2026-01-01T00:00:00Z\n",
    {},
  ],
  ["duplicate R2 names", `Listing buckets...\n${bucket}\n\n${bucket}\n`, {}],
  [
    "duplicate unrelated R2 names",
    `Listing buckets...\n${bucket}\n\nname: other-bucket\ncreation_date: 2026-01-01T00:00:00Z\n\nname: other-bucket\ncreation_date: 2026-01-02T00:00:00Z\n`,
    {},
  ],
  [
    "malformed unrelated R2 date",
    `Listing buckets...\n${bucket}\n\nname: other-bucket\ncreation_date: garbage\n`,
    {},
  ],
  [
    "short unrelated R2 name",
    `Listing buckets...\n${bucket}\n\nname: aa\ncreation_date: 2026-01-01T00:00:00Z\n`,
    {},
  ],
  [
    "overlong unrelated R2 name",
    `Listing buckets...\n${bucket}\n\nname: ${"a".repeat(65)}\ncreation_date: 2026-01-01T00:00:00Z\n`,
    {},
  ],
  ["malformed R2 record", "Listing buckets...\nname: ctxpack-blobs\n", {}],
  ["malformed R2 format", bucket, {}],
  ["R2 only in stderr", "", { r2Stderr: validR2 }],
]) {
  test(`${label} never falls back to provisioning or emits a deploy config`, (t) => {
    assertFailure(runSetup(t, { r2, ...extra, stale: "cached stale" }), both);
  });
}

for (const timestamp of [
  "garbage",
  "2026-01-01",
  "2026-13-01T00:00:00Z",
  "2026-00-01T00:00:00Z",
  "2026-01-00T00:00:00Z",
  "2026-02-29T00:00:00Z",
  "2024-02-30T00:00:00Z",
  "2026-04-31T00:00:00Z",
  "2026-01-01T24:00:00Z",
  "2026-01-01T00:60:00Z",
  "2026-01-01T00:00:60Z",
  "2026-01-01T00:00:00+24:00",
  "2026-01-01T00:00:00+05:60",
  "2026-01-01T00:00:00",
  "2026-01-01T00:00:00.1234567890Z",
  "2026-01-01T00:00:00Z extra",
]) {
  test(`rejects invalid R2 timestamp ${timestamp}`, (t) => {
    assertFailure(
      runSetup(t, {
        r2: `Listing buckets...\nname: ctxpack-blobs\ncreation_date: ${timestamp}\n`,
      }),
      both,
    );
  });
}

test("accepts legitimate full UTC, fractional, leap-day and offset R2 timestamps", (t) => {
  const result = runSetup(t, {
    r2: [
      "Listing buckets...",
      "name: ctxpack-blobs\ncreation_date: 2026-12-19T20:39:14.320Z",
      "name: other-a\ncreation_date: 2024-02-29T23:59:59Z",
      "name: other-b\ncreation_date: 2026-01-01T00:00:00.123456789Z",
      "name: other-c\ncreation_date: 2026-01-01T05:30:00+05:30",
      "name: other-d\ncreation_date: 2026-01-01T00:00:00-04:00",
    ].join("\n\n"),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, both);
  assert.deepEqual(JSON.parse(readFileSync(result.output, "utf8")), expectedConfig());
});

for (const [label, change] of [
  ["wrong Worker", (source) => source.replace('"name": "ctxpack"', '"name": "other"')],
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
]) {
  test(`${label} fails configuration review before resource discovery`, (t) => {
    assertFailure(runSetup(t, { change, stale: "cached stale" }), []);
  });
}

test("does not follow a stale generated symlink", (t) => {
  const result = runSetup(t, { symlink: true, kv: "[]" });
  assertFailure(result, [kvCommand]);
  assert.equal(readFileSync(result.target, "utf8"), "outside synthetic marker");
});

test("refuses a generated output directory without deleting its contents", (t) => {
  const result = runSetup(t, { directory: true });
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.calls, []);
  assert.equal(readFileSync(join(result.output, "marker"), "utf8"), "directory marker");
});

test("atomic publication refuses a concurrent output rather than replacing it", (t) => {
  const result = runSetup(t, { concurrent: true });
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.calls, both);
  assert.equal(readFileSync(result.output, "utf8"), "concurrent output");
  assert.doesNotMatch(result.stdout, /Verified existing/);
  assert.deepEqual(readdirSync(dirname(result.output)).sort(), [
    "wrangler.deploy.jsonc",
    "wrangler.jsonc",
  ]);
});

for (const parent of ["apps", "worker"]) {
  test(`refuses a symlinked ${parent} directory before invalidating an outside marker`, (t) => {
    const result = runSetup(t, { symlinkParent: parent });
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.calls, []);
    assert.equal(readFileSync(result.outsideOutput, "utf8"), "outside generated marker");
    assert.equal(readFileSync(result.outsideConfig, "utf8"), result.source);
    assert.doesNotMatch(result.stdout, /Verified existing/);
  });
}

test("refuses a symlinked source config before invalidating the local stale entry", (t) => {
  const result = runSetup(t, { symlinkConfig: true, stale: "cached stale" });
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.calls, []);
  assert.equal(readFileSync(result.output, "utf8"), "cached stale");
  assert.equal(readFileSync(result.outsideOutput, "utf8"), "outside generated marker");
  assert.equal(readFileSync(result.outsideConfig, "utf8"), result.source);
});

for (const command of ["kv", "r2"]) {
  test(`refuses a worker directory redirected during ${command} discovery`, (t) => {
    const result = runSetup(t, { swapDuring: command });
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.calls, command === "kv" ? [kvCommand] : both);
    assert.equal(readFileSync(result.outsideOutput, "utf8"), "outside generated marker");
    assert.equal(readFileSync(result.outsideConfig, "utf8"), result.source);
    assert.doesNotMatch(result.stdout, /Verified existing/);
  });
}

test("refuses a source config redirected through a symlink during discovery", (t) => {
  const result = runSetup(t, { swapConfigDuring: true });
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.calls, both);
  assert.equal(existsSync(result.output), false);
  assert.equal(readFileSync(result.outsideOutput, "utf8"), "outside generated marker");
  assert.equal(readFileSync(result.outsideConfig, "utf8"), result.source);
});

test("refuses publication when source config changes during discovery", (t) => {
  const result = runSetup(t, { mutateSource: true });
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.calls, both);
  assert.equal(existsSync(result.output), false);
  assert.match(readFileSync(result.config, "utf8"), /changed during discovery/);
  assert.doesNotMatch(result.stdout, /Verified existing/);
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
  return { ...config, kv_namespaces: [{ binding: "CTXPACK_META", id: namespaceId }] };
}

function assertFailure(result, calls) {
  assert.notEqual(result.status, 0, "setup must fail closed");
  assert.deepEqual(result.calls, calls);
  assert.equal(existsSync(result.output), false, "no stale config may survive");
  assert.equal(readFileSync(result.config, "utf8"), result.source);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(token));
  assert.doesNotMatch(result.stdout, /Verified existing/);
}

function runSetup(t, scenario = {}) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ctxpack-setup-")));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const dir = join(scratch, "repo");
  const scripts = join(dir, "scripts");
  const bin = join(dir, "bin");
  const worker = join(dir, "apps/worker");
  for (const folder of [scripts, bin, worker]) mkdirSync(folder, { recursive: true });
  const script = join(scripts, "setup-cloudflare.mjs");
  const config = join(worker, "wrangler.jsonc");
  const output = join(worker, "wrangler.deploy.jsonc");
  const log = join(dir, "commands.log");
  const target = join(scratch, "outside.txt");
  const outsideApps = join(scratch, "outside-apps");
  const outsideWorker = join(outsideApps, "worker");
  const outsideConfig = join(outsideWorker, "wrangler.jsonc");
  const outsideOutput = join(outsideWorker, "wrangler.deploy.jsonc");
  const parkedWorker = join(dir, "parked-worker");
  copyFileSync(join(root, "scripts/setup-cloudflare.mjs"), script);
  const original = readFileSync(join(root, "apps/worker/wrangler.jsonc"), "utf8");
  const source = scenario.change ? scenario.change(original) : original;
  writeFileSync(config, source);
  if (scenario.stale) writeFileSync(output, scenario.stale);
  if (scenario.symlink) {
    writeFileSync(target, "outside synthetic marker");
    symlinkSync(target, output);
  }
  if (scenario.directory) {
    mkdirSync(output);
    writeFileSync(join(output, "marker"), "directory marker");
  }
  mkdirSync(outsideWorker, { recursive: true });
  writeFileSync(outsideConfig, source);
  writeFileSync(outsideOutput, "outside generated marker");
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
  const stub = join(bin, "pnpm");
  writeFileSync(
    stub,
    `#!/usr/bin/env node
const { appendFileSync, renameSync, symlinkSync, writeFileSync } = require("node:fs");
const scenario = JSON.parse(process.env.SETUP_TEST_SCENARIO);
const args = process.argv.slice(2);
const key = args.slice(6).join(" ");
appendFileSync(${JSON.stringify(log)}, key + "\\n");
if (args.slice(0, 5).join(" ") !== "--filter @ctxpack/worker exec wrangler --config" || args[5] !== ${JSON.stringify(config)}) process.exit(98);
function redirectWorker() {
  renameSync(${JSON.stringify(worker)}, ${JSON.stringify(parkedWorker)});
  symlinkSync(${JSON.stringify(outsideWorker)}, ${JSON.stringify(worker)});
}
if (key === "kv namespace list") {
  if (scenario.swapDuring === "kv") redirectWorker();
  process.stdout.write(scenario.kv ?? "");
  process.stderr.write(scenario.kvStderr ?? "");
  process.exit(scenario.kvStatus ?? 0);
}
if (key === "r2 bucket list") {
  if (scenario.swapDuring === "r2") redirectWorker();
  if (scenario.swapConfigDuring) {
    renameSync(${JSON.stringify(config)}, ${JSON.stringify(join(worker, "parked-config.jsonc"))});
    symlinkSync(${JSON.stringify(outsideConfig)}, ${JSON.stringify(config)});
  }
  if (scenario.mutateSource) appendFileSync(${JSON.stringify(config)}, "// changed during discovery\\n");
  if (scenario.concurrent) writeFileSync(${JSON.stringify(output)}, "concurrent output");
  process.stdout.write(scenario.r2 ?? "");
  process.stderr.write(scenario.r2Stderr ?? "");
  process.exit(scenario.r2Status ?? 0);
}
process.stderr.write("Unexpected operation");
process.exit(99);
`,
  );
  chmodSync(stub, 0o755);
  const env = {
    PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
    HOME: dir,
    CLOUDFLARE_API_TOKEN: token,
    CLOUDFLARE_ACCOUNT_ID: accountId,
    CTXPACK_EXPECTED_ACCOUNT_ID: accountId,
    CTXPACK_EXPECTED_KV_NAMESPACE_ID: namespaceId,
    SETUP_TEST_SCENARIO: JSON.stringify({ kv: validKV, r2: validR2, ...scenario }),
    ...scenario.env,
  };
  const cleanEnv = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined),
  );
  const result = spawnSync(process.execPath, [script], {
    cwd: dir,
    env: cleanEnv,
    encoding: "utf8",
  });
  assert.equal(result.signal, null);
  assert.ifError(result.error);
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { ...result, calls, source, config, output, target, outsideConfig, outsideOutput };
}
