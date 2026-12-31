import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyExistingWorkerBindings } from "./verify-cloudflare-worker-bindings.mjs";

// Synthetic identities only. No test passes global fetch or inherits credentials.
const accountId = "a".repeat(32);
const workerId = "b".repeat(32);
const namespaceId = "c".repeat(32);
const otherId = "d".repeat(32);
const deploymentId = "11111111-2222-4333-8444-555555555555";
const versionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const otherVersion = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const fakeToken = "synthetic-only-token";
const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers`;
const deploymentsUrl = `${base}/scripts/ctxpack/deployments`;
const versionUrl = `${base}/workers/${workerId}/versions/${versionId}`;
const normalCalls = [deploymentsUrl, versionUrl, deploymentsUrl];
const deployment = {
  id: deploymentId,
  strategy: "percentage",
  versions: [{ version_id: versionId, percentage: 100 }],
};
const live = () => ({ deployments: [structuredClone(deployment)] });
const activeVersion = () => {
  const bindings = [
    { name: "CTXPACK_META", type: "kv_namespace", namespace_id: namespaceId },
    { name: "CTXPACK_BLOBS", type: "r2_bucket", bucket_name: "ctxpack-blobs" },
    { name: "CTXPACK_LIVE_PACK", type: "plain_text", text: "false" },
  ];
  return {
    id: versionId,
    bindings,
    env: Object.fromEntries(bindings.map(({ name, ...metadata }) => [name, metadata])),
  };
};
const reply = (result) => globalThis.Response.json({ success: true, errors: [], result });

function scenario({
  options = {},
  steps = [() => reply(live()), () => reply(activeVersion()), () => reply(live())],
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
  const s = scenario({ steps: [() => reply(live()), () => reply(version), () => reply(live())] });
  assert.deepEqual(await s.run(), { deploymentId, versionId });
  assertRequests(s, normalCalls);
});

for (const [label, options] of [
  ["account mismatch", { expectedAccountId: otherId }],
  ["missing account", { accountId: undefined }],
  ["missing Worker id", { expectedWorkerId: undefined }],
  ["Worker name instead of reviewed id", { expectedWorkerId: "ctxpack" }],
  ["missing KV id", { expectedNamespaceId: undefined }],
  ["malformed namespace identity", { expectedNamespaceId: "not-an-id" }],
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
    await rejects(scenario({ steps: [() => reply(change(live()))] }), [deploymentsUrl]);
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
    await rejects(scenario({ steps: [() => reply(live()), () => reply(version)] }), [
      deploymentsUrl,
      versionUrl,
    ]);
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
    await rejects(scenario({ steps: [failure] }), [deploymentsUrl]);
  });
}

test("a deployment change before completion invalidates the process", async () => {
  const changed = live();
  changed.deployments[0].id = "66666666-7777-4888-8999-aaaaaaaaaaaa";
  await rejects(
    scenario({ steps: [() => reply(live()), () => reply(activeVersion()), () => reply(changed)] }),
    normalCalls,
  );
});
