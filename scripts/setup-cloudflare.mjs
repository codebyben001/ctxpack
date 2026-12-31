import { spawnSync } from "node:child_process";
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
import { stripVTControlCharacters } from "node:util";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const configPath = join(root, "apps/worker/wrangler.jsonc");
const outPath = join(root, "apps/worker/wrangler.deploy.jsonc");
const namespaceTitle = "ctxpack-meta";
const bucketName = "ctxpack-blobs";
const idPattern = /^[a-f0-9]{32}$/;
const workerDirectories = [root, join(root, "apps"), dirname(configPath)];

try {
  // Check paths before touching even the gitignored output. Builds may use cached files.
  const snapshot = captureTopology();
  invalidateOutput(snapshot);

  const namespaceId = requiredIdentity();
  const config = parseJsonc(readConfiguration(snapshot));
  verifyConfig(config);

  verifyNamespace(namespaceId, listMetadata(["kv", "namespace", "list"], snapshot));
  verifyBucket(listMetadata(["r2", "bucket", "list"], snapshot));

  // Generate from the verified semantic document, not a textual match that could be a comment.
  const generated = { ...config, kv_namespaces: [{ binding: "CTXPACK_META", id: namespaceId }] };
  const body = `${JSON.stringify(generated, null, 2)}\n`;
  verifyConfig(JSON.parse(body), namespaceId);
  publishConfig(body, snapshot);
  console.log("Verified existing CtxPack bindings and wrote the local deploy config.");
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

function invalidateOutput(snapshot) {
  checkTopology(snapshot);
  try {
    unlinkSync(outPath);
  } catch (error) {
    if (error.code !== "ENOENT")
      throw new Error("could not invalidate the generated deploy config", { cause: error });
  }
}

function requiredIdentity() {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const expectedAccount = process.env.CTXPACK_EXPECTED_ACCOUNT_ID;
  const expectedNamespace = process.env.CTXPACK_EXPECTED_KV_NAMESPACE_ID;
  if (!process.env.CLOUDFLARE_API_TOKEN?.trim()) {
    throw new Error("CLOUDFLARE_API_TOKEN is required");
  }
  if (!idPattern.test(account ?? "") || !idPattern.test(expectedAccount ?? "")) {
    throw new Error(
      "CLOUDFLARE_ACCOUNT_ID and CTXPACK_EXPECTED_ACCOUNT_ID must be valid account IDs",
    );
  }
  if (account !== expectedAccount) {
    throw new Error("Cloudflare account does not match the reviewed account");
  }
  if (!idPattern.test(expectedNamespace ?? "")) {
    throw new Error("CTXPACK_EXPECTED_KV_NAMESPACE_ID must be the reviewed namespace ID");
  }
  return expectedNamespace;
}

function parseJsonc(source) {
  // Preserve string literals while removing JSONC comments and trailing commas.
  const json = source
    .replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (part) =>
      part.startsWith('"') ? part : " ",
    )
    .replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g, (part) => (part.startsWith('"') ? part : ""));
  return JSON.parse(json);
}

function verifyConfig(config, namespaceId) {
  const expectedBinding =
    namespaceId === undefined
      ? { binding: "CTXPACK_META" }
      : { binding: "CTXPACK_META", id: namespaceId };
  const knownKeys = new Set([
    "$schema",
    "name",
    "main",
    "compatibility_date",
    "compatibility_flags",
    "observability",
    "routes",
    "vars",
    "kv_namespaces",
    "r2_buckets",
    "rules",
  ]);
  if (
    !config ||
    Object.keys(config).some((key) => !knownKeys.has(key)) ||
    config.name !== "ctxpack" ||
    config.main !== "src/index.ts" ||
    JSON.stringify(config.routes) !==
      JSON.stringify([{ pattern: "ctxpack.codebyben.dev", custom_domain: true }]) ||
    JSON.stringify(config.vars) !== JSON.stringify({ CTXPACK_LIVE_PACK: "false" }) ||
    JSON.stringify(config.kv_namespaces) !== JSON.stringify([expectedBinding]) ||
    JSON.stringify(config.r2_buckets) !==
      JSON.stringify([{ binding: "CTXPACK_BLOBS", bucket_name: bucketName }])
  ) {
    throw new Error("unreviewed Worker configuration or binding drift");
  }
}

function listMetadata(args, snapshot) {
  checkTopology(snapshot);
  const result = spawnSync(
    "pnpm",
    ["--filter", "@ctxpack/worker", "exec", "wrangler", "--config", configPath, ...args],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, CI: "true", NO_COLOR: "1" },
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  if (result.status !== 0 || result.error) {
    // Do not echo provider output or credential-bearing diagnostic context.
    throw new Error(`${args.join(" ")} failed; no resources will be created`);
  }
  checkTopology(snapshot);
  return stripVTControlCharacters(result.stdout ?? "");
}

function verifyNamespace(expectedId, stdout) {
  let records;
  try {
    records = JSON.parse(stdout);
  } catch {
    throw new Error("KV namespace list did not return valid JSON");
  }
  if (
    !Array.isArray(records) ||
    records.some(
      (item) =>
        !item ||
        typeof item !== "object" ||
        Array.isArray(item) ||
        typeof item.title !== "string" ||
        item.title.length === 0 ||
        item.title.length > 512 ||
        item.title !== item.title.trim() ||
        [...item.title].some(
          (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
        ) ||
        typeof item.id !== "string" ||
        !idPattern.test(item.id),
    )
  ) {
    throw new Error("KV namespace list returned malformed metadata");
  }
  if (
    new Set(records.map((item) => item.id)).size !== records.length ||
    new Set(records.map((item) => item.title)).size !== records.length
  ) {
    throw new Error("KV namespace list contains ambiguous identities");
  }
  const matches = records.filter((item) => item.title === namespaceTitle);
  if (matches.length !== 1 || matches[0].id !== expectedId) {
    throw new Error("KV namespace is missing, ambiguous or does not match the reviewed identity");
  }
}

function verifyBucket(stdout) {
  // Wrangler 4.175.0 emits labelled name/creation_date records after this heading.
  const lines = stdout.split(/\r?\n/).map((line) => line.trim());
  const headings = lines.flatMap((line, index) => (line === "Listing buckets..." ? [index] : []));
  if (headings.length !== 1) throw new Error("R2 bucket list returned an unexpected format");

  const body = lines
    .slice(headings[0] + 1)
    .join("\n")
    .trim();
  const records = body ? body.split(/\n\n+/) : [];
  const names = records.map((record) => {
    const [name, created, ...extra] = record.split("\n");
    const match = name.match(/^name:\s+([a-z0-9][a-z0-9-]{1,62}[a-z0-9])$/);
    const date = created?.match(/^creation_date:\s+(\S+)$/);
    if (!match || !date || !validTimestamp(date[1]) || extra.length) {
      throw new Error("R2 bucket list returned malformed metadata");
    }
    return match[1];
  });
  if (new Set(names).size !== names.length) {
    throw new Error("R2 bucket list contains ambiguous identities");
  }
  if (names.filter((name) => name === bucketName).length !== 1) {
    throw new Error("R2 bucket is missing or ambiguous");
  }
}

function validTimestamp(value) {
  // The R2 metadata creation timestamp is passed through by Wrangler. Require an
  // explicit RFC3339/ISO timestamp and validate the calendar rather than Date.parse,
  // which can silently normalize impossible dates such as February 30.
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$/.exec(
      value,
    );
  if (!match) return false;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return (
    year >= 1 &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= days[month - 1] &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    (match[7] === "Z" || (Number(match[8]) <= 23 && Number(match[9]) <= 59))
  );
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
    publishFailure = new Error("could not publish a fresh deploy config", { cause: error });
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
        "could not publish and safely clean up deploy config",
        { cause: error },
      );
    }
    throw error;
  }
  if (publishFailure) throw publishFailure;
}
