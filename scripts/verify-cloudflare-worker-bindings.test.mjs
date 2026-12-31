import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyExistingWorkerBindings } from "./verify-cloudflare-worker-bindings.mjs";

// Synthetic identities only. No test passes global fetch or inherits credentials.
const accountId = "a".repeat(32);
const workerId = "b".repeat(32);
const namespaceId = "c".repeat(32);
const domainId = "e".repeat(40);
const zoneId = "f".repeat(32);
const otherId = "d".repeat(32);
const deploymentId = "11111111-2222-4333-8444-555555555555";
const versionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const otherVersion = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const fakeToken = "synthetic-only-token";
const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers`;
const workerUrl = `${base}/workers/${workerId}`;
const deploymentsUrl = `${base}/scripts/ctxpack/deployments`;
const versionUrl = `${base}/workers/${workerId}/versions/${versionId}`;
const normalCalls = [workerUrl, deploymentsUrl, versionUrl, workerUrl, deploymentsUrl];
const worker = () => ({
  id: workerId,
  name: "ctxpack",
  tags: [],
  references: {
    domains: [
      {
        hostname: "ctxpack.codebyben.dev",
        zone_name: "codebyben.dev",
        id: domainId,
        zone_id: zoneId,
      },
    ],
  },
  subdomain: { enabled: false, previews_enabled: false },
});
const deployment = {
  id: deploymentId,
  strategy: "percentage",
  versions: [{ version_id: versionId, percentage: 100 }],
};
const live = () => ({ deployments: [globalThis.structuredClone(deployment)] });
const activeVersion = () => {
  const bindings = [
    { name: "CTXPACK_META", type: "kv_namespace", namespace_id: namespaceId },
    { name: "CTXPACK_BLOBS", type: "r2_bucket", bucket_name: "ctxpack-blobs" },
    { name: "CTXPACK_LIVE_PACK", type: "plain_text", text: "false" },
  ];
  return {
    id: versionId,
    number: 10,
    usage_model: "standard",
    urls: [],
    compatibility_date: "2026-12-16",
    compatibility_flags: ["nodejs_compat"],
    bindings,
    env: Object.fromEntries(bindings.map(({ name, ...metadata }) => [name, metadata])),
  };
};
const reply = (result) => globalThis.Response.json({ success: true, errors: [], result });

function scenario({
  options = {},
  steps = [
    () => reply(worker()),
    () => reply(live()),
    () => reply(activeVersion()),
    () => reply(worker()),
    () => reply(live()),
  ],
} = {}) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    const index = requests.length;
    requests.push({ url, init });
    if (!steps[index]) throw new Error("unexpected provider call");
    return steps[index]();
  };
  const run = () =>
    verifyExistingWorkerBindings({
      accountId,
      expectedAccountId: accountId,
      expectedWorkerId: workerId,
      expectedNamespaceId: namespaceId,
      expectedDomainId: domainId,
      expectedZoneId: zoneId,
      expectedDeploymentId: deploymentId,
      expectedVersionId: versionId,
      expectedWorkerTags: [],
      token: fakeToken,
      fetchImpl,
      ...options,
    });
  return { requests, run };
}

function assertRequests(s, calls) {
  // Check outside the fake transport so a swallowed assertion cannot pass a failure test.
  assert.deepEqual(
    s.requests.map(({ url }) => url),
    calls,
  );
  for (const { init } of s.requests) {
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers.Authorization, `Bearer ${fakeToken}`);
    assert.equal(init.headers.Accept, "application/json");
    assert.ok(init.signal instanceof globalThis.AbortSignal);
    assert.equal(init.body, undefined);
  }
}

async function rejects(s, calls) {
  await assert.rejects(s.run(), (error) => {
    assert.doesNotMatch(error.message, /synthetic-only-token|sensitive-provider-detail/);
    assert.equal(error.cause, undefined);
    return true;
  });
  assertRequests(s, calls);
}

test("checks the exact deployed version within the reviewed Worker, with no route or data calls", async () => {
  const s = scenario();
  assert.deepEqual(await s.run(), { deploymentId, versionId });
  assertRequests(s, normalCalls);
});

test("binding order and optional default R2 jurisdiction are harmless", async () => {
  const version = activeVersion();
  version.bindings.reverse();
  version.bindings.find((binding) => binding.name === "CTXPACK_BLOBS").jurisdiction = "default";
  version.env.CTXPACK_BLOBS.jurisdiction = "default";
  const s = scenario({
    steps: [
      () => reply(worker()),
      () => reply(live()),
      () => reply(version),
      () => reply(worker()),
      () => reply(live()),
    ],
  });
  assert.deepEqual(await s.run(), { deploymentId, versionId });
  assertRequests(s, normalCalls);
});

for (const [label, options] of [
  ["account mismatch", { expectedAccountId: otherId }],
  ["missing account", { accountId: undefined }],
  ["malformed account", { accountId: "not-an-account" }],
  ["malformed reviewed account", { expectedAccountId: "not-an-account" }],
  ["missing Worker id", { expectedWorkerId: undefined }],
  ["Worker name instead of reviewed id", { expectedWorkerId: "ctxpack" }],
  ["missing KV id", { expectedNamespaceId: undefined }],
  ["malformed namespace identity", { expectedNamespaceId: "not-an-id" }],
  ["missing domain id", { expectedDomainId: undefined }],
  ["malformed domain id", { expectedDomainId: otherId }],
  ["missing zone id", { expectedZoneId: undefined }],
  ["malformed zone id", { expectedZoneId: "not-a-zone" }],
  ["missing reviewed deployment", { expectedDeploymentId: undefined }],
  ["malformed reviewed deployment", { expectedDeploymentId: "latest" }],
  ["missing reviewed version", { expectedVersionId: undefined }],
  ["malformed reviewed version", { expectedVersionId: "latest" }],
  ["missing expected ordinary tags", { expectedWorkerTags: undefined }],
  ["invalid expected ordinary tags", { expectedWorkerTags: "[]" }],
  ["duplicate expected ordinary tags", { expectedWorkerTags: ["ordinary", "ordinary"] }],
  ["reserved expected service tag", { expectedWorkerTags: ["cf:service=ctxpack"] }],
  ["reserved expected environment tag", { expectedWorkerTags: ["cf:environment=production"] }],
  ["missing token", { token: undefined }],
  ["invalid token whitespace", { token: "  " }],
  ["no explicit transport", { fetchImpl: undefined }],
]) {
  test(`${label} stops before any read`, async () => {
    await rejects(scenario({ options }), []);
  });
}

for (const [label, change] of [
  ["no deployments", () => ({ deployments: [] })],
  ["missing versions", (value) => ({ deployments: [{ ...value.deployments[0], versions: [] }] })],
  [
    "split traffic",
    (value) => ({
      deployments: [
        {
          ...value.deployments[0],
          versions: [
            { version_id: versionId, percentage: 50 },
            { version_id: otherVersion, percentage: 50 },
          ],
        },
      ],
    }),
  ],
  [
    "partial traffic",
    (value) => ({
      deployments: [
        { ...value.deployments[0], versions: [{ version_id: versionId, percentage: 99 }] },
      ],
    }),
  ],
  [
    "wrong deployment strategy",
    (value) => ({ deployments: [{ ...value.deployments[0], strategy: "deferred" }] }),
  ],
  [
    "missing deployment identity",
    (value) => ({ deployments: [{ ...value.deployments[0], id: undefined }] }),
  ],
  [
    "mutable latest selector",
    (value) => ({
      deployments: [
        { ...value.deployments[0], versions: [{ version_id: "latest", percentage: 100 }] },
      ],
    }),
  ],
]) {
  test(`${label} stops without reading a version`, async () => {
    await rejects(scenario({ steps: [() => reply(worker()), () => reply(change(live()))] }), [
      workerUrl,
      deploymentsUrl,
    ]);
  });
}

for (const [label, change] of [
  [
    "wrong version",
    (value) => {
      value.id = otherVersion;
    },
  ],
  [
    "wrong namespace",
    (value) => {
      value.bindings[0].namespace_id = otherId;
    },
  ],
  [
    "malformed namespace ID",
    (v) => {
      v.bindings[0].namespace_id = 42;
    },
  ],
  [
    "array namespace ID",
    (v) => {
      v.bindings[0].namespace_id = [namespaceId];
    },
  ],
  [
    "malformed KV binding name",
    (v) => {
      v.bindings[0].name = " ";
    },
  ],
  [
    "wrong KV binding type",
    (v) => {
      v.bindings[0].type = "plain_text";
    },
  ],
  [
    "malformed R2 bucket name",
    (v) => {
      v.bindings[1].bucket_name = ["ctxpack-blobs"];
    },
  ],
  [
    "missing R2 metadata",
    (v) => {
      delete v.bindings[1].bucket_name;
    },
  ],
  [
    "malformed bindings shape",
    (v) => {
      v.bindings = {};
    },
  ],
  [
    "wrong R2 name",
    (value) => {
      value.bindings[1].bucket_name = "other-bucket";
    },
  ],
  [
    "wrong R2 jurisdiction",
    (value) => {
      value.bindings[1].jurisdiction = "eu";
    },
  ],
  [
    "incorrect live pack value",
    (value) => {
      value.bindings[2].text = "true";
    },
  ],
  [
    "missing binding",
    (value) => {
      value.bindings.pop();
    },
  ],
  [
    "extra resource",
    (value) => {
      value.bindings.push({ name: "ANOTHER", type: "kv_namespace", namespace_id: otherId });
    },
  ],
  [
    "duplicate binding",
    (value) => {
      value.bindings[2] = value.bindings[1];
    },
  ],
  [
    "unexpected secret binding",
    (value) => {
      value.bindings.push({ name: "ANOTHER", type: "secret_text" });
    },
  ],
  [
    "env mismatch",
    (value) => {
      value.env.CTXPACK_META.namespace_id = otherId;
    },
  ],
  [
    "unexpected code payload",
    (value) => {
      value.modules = [{ name: "index.js" }];
    },
  ],
]) {
  test(`${label} holds the release`, async () => {
    const version = activeVersion();
    change(version);
    await rejects(
      scenario({ steps: [() => reply(worker()), () => reply(live()), () => reply(version)] }),
      [workerUrl, deploymentsUrl, versionUrl],
    );
  });
}

for (const [label, failure] of [
  [
    "permission denied",
    () => new globalThis.Response("sensitive-provider-detail", { status: 403 }),
  ],
  [
    "unexpected redirect",
    () =>
      new globalThis.Response(null, { status: 302, headers: { Location: "https://example.test" } }),
  ],
  ["invalid JSON", () => new globalThis.Response("sensitive-provider-detail")],
  [
    "malformed provider result",
    () => globalThis.Response.json({ success: true, errors: [], result: [] }),
  ],
  ["missing result", () => globalThis.Response.json({ success: true, errors: [] })],
  [
    "contradictory provider result",
    () =>
      globalThis.Response.json({
        success: true,
        errors: [{ message: "sensitive-provider-detail" }],
        result: worker(),
      }),
  ],
  [
    "API failure envelope",
    () =>
      globalThis.Response.json({
        success: false,
        errors: [{ message: "sensitive-provider-detail" }],
      }),
  ],
  ["oversized response", () => new globalThis.Response("x".repeat(2 * 1024 * 1024 + 1))],
  [
    "transport failure",
    () => {
      throw new Error("sensitive-provider-detail");
    },
  ],
]) {
  test(`${label} is terminal and does not echo details`, async () => {
    await rejects(scenario({ steps: [failure] }), [workerUrl]);
  });
}

test("a deployment change before completion invalidates the process", async () => {
  const changed = live();
  changed.deployments[0].id = "66666666-7777-4888-8999-aaaaaaaaaaaa";
  await rejects(
    scenario({
      steps: [
        () => reply(worker()),
        () => reply(live()),
        () => reply(activeVersion()),
        () => reply(worker()),
        () => reply(changed),
      ],
    }),
    normalCalls,
  );
});

for (const [label, change] of [
  [
    "wrong Worker ID",
    (v) => {
      v.id = otherId;
    },
  ],
  [
    "wrong Worker name",
    (v) => {
      v.name = "other";
    },
  ],
  [
    "wrong custom domain",
    (v) => {
      v.references.domains[0].hostname = "other.example.test";
    },
  ],
  [
    "wrong custom domain ID",
    (v) => {
      v.references.domains[0].id = "d".repeat(40);
    },
  ],
  [
    "wrong zone ID",
    (v) => {
      v.references.domains[0].zone_id = otherId;
    },
  ],
  [
    "missing custom domain",
    (v) => {
      v.references.domains = [];
    },
  ],
  [
    "extra domain",
    (v) => {
      v.references.domains.push({ hostname: "other.example.test" });
    },
  ],
  [
    "version URLs enabled",
    (v) => {
      v.subdomain.previews_enabled = true;
    },
  ],
  [
    "version state omitted",
    (v) => {
      delete v.subdomain.previews_enabled;
    },
  ],
  [
    "workers.dev enabled",
    (v) => {
      v.subdomain.enabled = true;
    },
  ],
]) {
  test(`${label} stops before deployment/version reads`, async () => {
    const metadata = worker();
    change(metadata);
    await rejects(scenario({ steps: [() => reply(metadata)] }), [workerUrl]);
  });
}

test("reviewed baseline mismatch never reads the different active version", async () => {
  const changed = live();
  changed.deployments[0].versions[0].version_id = otherVersion;
  await rejects(scenario({ steps: [() => reply(worker()), () => reply(changed)] }), [
    workerUrl,
    deploymentsUrl,
  ]);
});

test("a version URL state change during reads stops before publication", async () => {
  const changed = worker();
  changed.subdomain.previews_enabled = true;
  await rejects(
    scenario({
      steps: [
        () => reply(worker()),
        () => reply(live()),
        () => reply(activeVersion()),
        () => reply(changed),
      ],
    }),
    normalCalls.slice(0, 4),
  );
});

for (const [label, change] of [
  [
    "wrong date",
    (v) => {
      v.compatibility_date = "2026-12-17";
    },
  ],
  [
    "wrong flags",
    (v) => {
      v.compatibility_flags.push("other");
    },
  ],
]) {
  test(`${label} holds the release`, async () => {
    const v = activeVersion();
    change(v);
    await rejects(
      scenario({ steps: [() => reply(worker()), () => reply(live()), () => reply(v)] }),
      normalCalls.slice(0, 3),
    );
  });
}

test("exact ordinary tags are accepted in their reviewed order", async () => {
  const metadata = worker();
  metadata.tags = ["ordinary-a", "ordinary-b"];
  const s = scenario({
    options: { expectedWorkerTags: ["ordinary-a", "ordinary-b"] },
    steps: [
      () => reply(metadata),
      () => reply(live()),
      () => reply(activeVersion()),
      () => reply(metadata),
      () => reply(live()),
    ],
  });
  assert.deepEqual(await s.run(), { deploymentId, versionId });
  assertRequests(s, normalCalls);
});

for (const [label, change, expectedWorkerTags] of [
  [
    "reserved tags that Wrangler would strip",
    (w) => {
      w.tags = ["cf:service=ctxpack", "cf:environment=production"];
    },
    [],
  ],
  [
    "unknown Cloudflare reserved tags",
    (w) => {
      w.tags = ["cf:unknown"];
    },
    [],
  ],
  [
    "missing tags metadata",
    (w) => {
      delete w.tags;
    },
    [],
  ],
  [
    "invalid tags metadata",
    (w) => {
      w.tags = null;
    },
    [],
  ],
  [
    "malformed tag entry",
    (w) => {
      w.tags = [4];
    },
    [],
  ],
  [
    "blank tag",
    (w) => {
      w.tags = [" "];
    },
    [],
  ],
  [
    "tag with control character",
    (w) => {
      w.tags = ["abc\u0000"];
    },
    [],
  ],
  [
    "duplicate ordinary tags",
    (w) => {
      w.tags = ["ordinary-a", "ordinary-a"];
    },
    ["ordinary-a"],
  ],
  [
    "ordinary tags added",
    (w) => {
      w.tags = ["ordinary-a"];
    },
    [],
  ],
  ["ordinary tags missing", () => {}, ["ordinary-a"]],
  [
    "ordinary tags reordered",
    (w) => {
      w.tags = ["ordinary-b", "ordinary-a"];
    },
    ["ordinary-a", "ordinary-b"],
  ],
]) {
  test(`${label} stops before deployment/version reads`, async () => {
    const metadata = worker();
    change(metadata);
    await rejects(scenario({ options: { expectedWorkerTags }, steps: [() => reply(metadata)] }), [
      workerUrl,
    ]);
  });
}

test("ordinary tag drift between the two Worker reads holds publication", async () => {
  const changed = worker();
  changed.tags = ["unexpected"];
  await rejects(
    scenario({
      steps: [
        () => reply(worker()),
        () => reply(live()),
        () => reply(activeVersion()),
        () => reply(changed),
      ],
    }),
    normalCalls.slice(0, 4),
  );
});

for (const [label, change] of [
  [
    "paid CPU limits",
    (v) => {
      v.limits = { cpu_ms: 30000 };
    },
  ],
  [
    "unknown limits shape",
    (v) => {
      v.limits = null;
    },
  ],
  [
    "missing usage model",
    (v) => {
      delete v.usage_model;
    },
  ],
  [
    "unreviewed usage model",
    (v) => {
      v.usage_model = "unbound";
    },
  ],
  [
    "missing version URLs metadata",
    (v) => {
      delete v.urls;
    },
  ],
  [
    "nonempty version URLs",
    (v) => {
      v.urls = ["https://example.test/preview"];
    },
  ],
  [
    "malformed version URLs",
    (v) => {
      v.urls = null;
    },
  ],
  [
    "missing version number",
    (v) => {
      delete v.number;
    },
  ],
  [
    "missing env metadata",
    (v) => {
      delete v.env;
    },
  ],
  [
    "unreviewed assets",
    (v) => {
      v.assets = {};
    },
  ],
  [
    "unreviewed containers",
    (v) => {
      v.containers = [{ class_name: "Other" }];
    },
  ],
  [
    "unreviewed migrations",
    (v) => {
      v.migrations = {};
    },
  ],
  [
    "unexpected exports",
    (v) => {
      v.exports = { Counter: { type: "durable-object" } };
    },
  ],
  [
    "exports reconciliation",
    (v) => {
      v.exports_reconciliation = {};
    },
  ],
  [
    "unreviewed cache settings",
    (v) => {
      v.cache_options = {};
    },
  ],
  [
    "unreviewed placement",
    (v) => {
      v.placement = {};
    },
  ],
  [
    "unknown resource field",
    (v) => {
      v.resources = {};
    },
  ],
  [
    "unknown metadata field",
    (v) => {
      v.future_capability = {};
    },
  ],
]) {
  test(`${label} holds the release`, async () => {
    const v = activeVersion();
    change(v);
    await rejects(
      scenario({ steps: [() => reply(worker()), () => reply(live()), () => reply(v)] }),
      normalCalls.slice(0, 3),
    );
  });
}
