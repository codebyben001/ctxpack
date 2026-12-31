import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { verifyExistingWorkerBindings } from "./verify-cloudflare-worker-bindings.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const configPath = join(root, "apps/worker/wrangler.jsonc");
const outPath = join(root, "apps/worker/wrangler.version.jsonc");
const legacyOutPath = join(root, "apps/worker/wrangler.deploy.jsonc");
const workerDirectories = [root, join(root, "apps"), dirname(configPath)];

try {
  // Check paths before touching even the gitignored output. Builds may use cached files.
  const snapshot = captureTopology();
  invalidateOutput(snapshot, outPath);
  // Fail closed if anyone still runs the former automatic deploy command. Neither an old
  // cache nor this setup should leave its legacy generated file available.
  invalidateOutput(snapshot, legacyOutPath);

  const config = parseJsonc(readConfiguration(snapshot));
  verifyConfig(config);
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const namespaceId = process.env.CTXPACK_EXPECTED_KV_NAMESPACE_ID;
  await verifyExistingWorkerBindings({
    accountId,
    expectedAccountId: process.env.CTXPACK_EXPECTED_ACCOUNT_ID,
    expectedWorkerId: process.env.CTXPACK_EXPECTED_WORKER_ID,
    expectedNamespaceId: namespaceId,
    expectedDomainId: process.env.CTXPACK_EXPECTED_DOMAIN_ID,
    expectedZoneId: process.env.CTXPACK_EXPECTED_ZONE_ID,
    expectedDeploymentId: process.env.CTXPACK_EXPECTED_DEPLOYMENT_ID,
    expectedVersionId: process.env.CTXPACK_EXPECTED_VERSION_ID,
    expectedWorkerTags: readReviewedTags(),
    token: process.env.CLOUDFLARE_API_TOKEN,
    fetchImpl: async (url, init) => {
      checkTopology(snapshot);
      const response = await globalThis.fetch(url, init);
      checkTopology(snapshot);
      return response;
    },
  });
  checkTopology(snapshot);
  // Generate from the verified semantic document, not a textual match that could be a comment.
  const generated = {
    ...config,
    account_id: accountId,
    // CLI-only: preserve the reviewed absence of dependency metadata and disable optional
    // Wrangler usage telemetry for this one version upload, not for the account or Worker.
    dependencies_instrumentation: { enabled: false },
    send_metrics: false,
    kv_namespaces: [{ binding: "CTXPACK_META", id: namespaceId }],
  };
  const body = `${JSON.stringify(generated, null, 2)}\n`;
  verifyConfig(JSON.parse(body), namespaceId, accountId);
  // If a concurrently generated legacy file appears, fail rather than enable the former deploy.
  requireAbsent(legacyOutPath);
  publishConfig(body, snapshot);
  console.log("Verified CtxPack Worker and configured bindings; wrote local version-only config.");
} catch (error) {
  console.error(`CtxPack existing-only setup failed: ${error.message}`);
  process.exitCode = 1;
}

function directoryIdentity(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path) {
    throw new Error("Worker config directory is not a real in-project directory");
  }
  return `${stat.dev}:${stat.ino}`;
}

function captureDirectories() {
  return workerDirectories.map(directoryIdentity);
}

function configIdentity(stat) {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw new Error("Worker source config must be a regular, nonlinked file");
  }
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function captureTopology() {
  const directories = captureDirectories();
  const config = configIdentity(lstatSync(configPath));
  if (realpathSync(configPath) !== configPath) {
    throw new Error("Worker source config resolves outside its expected path");
  }
  return { directories, config };
}

function checkDirectories(snapshot) {
  if (JSON.stringify(captureDirectories()) !== JSON.stringify(snapshot.directories)) {
    throw new Error("Worker config directory changed during setup");
  }
}

function checkTopology(snapshot) {
  checkDirectories(snapshot);
  const current = configIdentity(lstatSync(configPath));
  if (current !== snapshot.config || realpathSync(configPath) !== configPath) {
    throw new Error("Worker source config changed during setup");
  }
}

function readConfiguration(snapshot) {
  checkTopology(snapshot);
  const descriptor = openSync(
    configPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (configIdentity(fstatSync(descriptor)) !== snapshot.config) {
      throw new Error("Worker source config changed before read");
    }
    const source = readFileSync(descriptor, "utf8");
    if (configIdentity(fstatSync(descriptor)) !== snapshot.config) {
      throw new Error("Worker source config changed during read");
    }
    checkTopology(snapshot);
    return source;
  } finally {
    closeSync(descriptor);
  }
}

function invalidateOutput(snapshot, path) {
  checkTopology(snapshot);
  try {
    unlinkSync(path);
  } catch (error) {
    if (error.code !== "ENOENT")
      throw new Error("could not invalidate the generated config", { cause: error });
  }
}

function readReviewedTags() {
  try {
    return JSON.parse(process.env.CTXPACK_EXPECTED_WORKER_TAGS_JSON ?? "");
  } catch {
    throw new Error("The exact reviewed Worker tags JSON array is required");
  }
}

function requireAbsent(path) {
  try {
    lstatSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  throw new Error("legacy deploy config appeared during version setup; stop for review");
}

function parseJsonc(source) {
  // Preserve string literals while removing JSONC comments and trailing commas.
  const json = source
    .replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (part) =>
      part.startsWith('"') ? part : " ",
    )
    .replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g, (part) => (part.startsWith('"') ? part : ""));
  try {
    return JSON.parse(json);
  } catch {
    throw new Error("Worker source config is not valid JSONC");
  }
}

function verifyConfig(config, namespaceId, accountId) {
  const expected = {
    $schema: "./node_modules/wrangler/config-schema.json",
    ...(accountId === undefined
      ? {}
      : {
          account_id: accountId,
          dependencies_instrumentation: { enabled: false },
          send_metrics: false,
        }),
    name: "ctxpack",
    main: "src/index.ts",
    compatibility_date: "2026-12-16",
    compatibility_flags: ["nodejs_compat"],
    observability: {
      enabled: true,
      logs: { enabled: true, head_sampling_rate: 1 },
      traces: { enabled: true, head_sampling_rate: 1 },
    },
    routes: [{ pattern: "ctxpack.codebyben.dev", custom_domain: true }],
    vars: { CTXPACK_LIVE_PACK: "false" },
    kv_namespaces: [
      namespaceId === undefined
        ? { binding: "CTXPACK_META" }
        : { binding: "CTXPACK_META", id: namespaceId },
    ],
    r2_buckets: [{ binding: "CTXPACK_BLOBS", bucket_name: "ctxpack-blobs" }],
    rules: [{ type: "CompiledWasm", globs: ["**/*.wasm"], fallthrough: false }],
  };
  // Any config change requires its own review. Key order/comments are immaterial; additional
  // resources, migration fields, paid flags, routes or runtime settings cannot pass this gate.
  if (!isDeepStrictEqual(config, expected)) {
    throw new Error("unreviewed Worker configuration or binding drift");
  }
}

function publishConfig(body, snapshot) {
  checkTopology(snapshot);
  const tempDir = mkdtempSync(join(dirname(outPath), ".ctxpack-config-"));
  const tempIdentity = directoryIdentity(tempDir);
  const file = join(tempDir, "config.jsonc");
  let publishFailure;
  try {
    checkTopology(snapshot);
    writeFileSync(file, body, { flag: "wx", mode: 0o600 });
    checkTopology(snapshot);
    if (directoryIdentity(tempDir) !== tempIdentity) {
      throw new Error("temporary config directory changed");
    }
    // Atomic, no clobber: never consume or overwrite a concurrent output.
    linkSync(file, outPath);
    checkTopology(snapshot);
  } catch (error) {
    publishFailure = new Error("could not publish a fresh version config", { cause: error });
  }
  try {
    // Refuse to clean up through a replaced directory. Never recurse into an unknown path.
    // Cleanup runs on success or failure; retain both causes if it also fails.
    checkDirectories(snapshot);
    if (directoryIdentity(tempDir) !== tempIdentity) {
      throw new Error("temporary config directory changed; cleanup refused");
    }
    try {
      unlinkSync(file);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    rmdirSync(tempDir);
  } catch (error) {
    if (publishFailure) {
      throw new AggregateError(
        [publishFailure, error],
        "could not publish and safely clean up version config",
        { cause: error },
      );
    }
    throw error;
  }
  if (publishFailure) throw publishFailure;
}
