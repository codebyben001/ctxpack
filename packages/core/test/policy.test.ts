import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { estimateTokens, packSources } from "@ctxpack/core";
import { discoverFiles, packDirectory } from "@ctxpack/core/node";
import { isIgnored, rulesFromGitignores, secretIgnore } from "../src/ignore-rules.js";
import { rateLimit, type CounterStore } from "../src/rate-limit.js";
import { ensureGrammars } from "./grammars.js";

describe("ignore rules, budgets, and rate limits", () => {
  it("keeps secrets ignored even when a gitignore negation tries to restore them", () => {
    const layers = rulesFromGitignores([
      { path: ".gitignore", text: "skip.ts\n!dist/kept.ts\n!.env\n" },
    ]);
    const secrets = secretIgnore();
    expect(isIgnored(layers, secrets, "skip.ts")).toBe(true);
    expect(isIgnored(layers, secrets, "dist/kept.ts")).toBe(false);
    expect(isIgnored(layers, secrets, ".env")).toBe(true);
    expect(isIgnored(layers, secrets, "node_modules/leftpad/index.js")).toBe(true);
    expect(isIgnored(layers, secrets, ".env.example")).toBe(false);
  });

  it("packs the relevant body and leaves ignored files out", async () => {
    await ensureGrammars();
    const output = await packSources(
      [
        { path: ".gitignore", text: "skip.ts\n" },
        { path: ".env", text: "TOKEN=secret\n" },
        { path: "node_modules/leftpad/index.js", text: "module.exports = () => 1;\n" },
        { path: "skip.ts", text: "export const skipped = true;\n" },
        {
          path: "src/client.ts",
          text: "export class HttpClient {\n  get(path: string) { return path; }\n}\n",
        },
        {
          path: "src/retry.ts",
          text: 'import { HttpClient } from "./client.js";\nexport async function withRetry(client: HttpClient, path: string) {\n  return client.get(path);\n}\n',
        },
      ],
      { query: "add retry to http client", budget: 4000 },
    );
    const rendered = output.rendered;
    expect(rendered).toContain("withRetry");
    expect(rendered).not.toContain("TOKEN=secret");
    expect(rendered).not.toContain("skipped");
    expect(rendered).not.toContain("leftpad");
    expect(output.result.used).toBeLessThanOrEqual(4000);
    expect(estimateTokens(rendered)).toBe(output.result.used);
    const again = await packSources(
      [
        {
          path: "src/client.ts",
          text: "export class HttpClient {\n  get(path: string) { return path; }\n}\n",
        },
        {
          path: "src/retry.ts",
          text: 'import { HttpClient } from "./client.js";\nexport async function withRetry(client: HttpClient, path: string) {\n  return client.get(path);\n}\n',
        },
      ],
      { query: "add retry to http client", budget: 4000 },
    );
    expect(again.rendered).toBe(
      (
        await packSources(
          [
            {
              path: "src/client.ts",
              text: "export class HttpClient {\n  get(path: string) { return path; }\n}\n",
            },
            {
              path: "src/retry.ts",
              text: 'import { HttpClient } from "./client.js";\nexport async function withRetry(client: HttpClient, path: string) {\n  return client.get(path);\n}\n',
            },
          ],
          { query: "add retry to http client", budget: 4000 },
        )
      ).rendered,
    );
  });

  it("shrinks a pack until it fits a tight budget", async () => {
    await ensureGrammars();
    const source = `export function ${"veryLongName".repeat(8)}(value: string) {\n${"  const line = value;\n".repeat(80)}}\n`;
    const tiny = await packSources([{ path: "src/huge.ts", text: source }], {
      query: "veryLongName",
      budget: 180,
    });
    expect(tiny.result.used).toBeLessThanOrEqual(180);
    expect(estimateTokens(tiny.rendered)).toBeLessThanOrEqual(180);
    const wide = Array.from({ length: 80 }, (_, index) => ({
      path: `src/file${index}.ts`,
      text: `export function feature${index}(input: string) {\n  return input + ${index};\n}\nexport const NAME_${index} = "feature${index}";\n`,
    }));
    const packed = await packSources(wide, { query: "feature12", budget: 800 });
    expect(packed.result.used).toBeLessThanOrEqual(800);
    expect(estimateTokens(packed.rendered)).toBe(packed.result.used);
    expect(packed.result.truncated).toBe(true);
    await expect(packSources(wide, { query: "feature12", budget: 1 })).rejects.toThrow(/Budget/);
  });

  it("discovers a directory without secrets or files outside the root", async () => {
    await ensureGrammars();
    const root = await mkdtemp(join(tmpdir(), "ctxpack-"));
    const outside = await mkdtemp(join(tmpdir(), "ctxpack-out-"));
    await writeFile(join(outside, "outside.ts"), "export const outside = 1;\n");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, ".gitignore"), "skip.ts\n");
    await writeFile(join(root, ".env"), "TOKEN=nope\n");
    await writeFile(join(root, "skip.ts"), "export const skip = 1;\n");
    await writeFile(join(root, "src", "app.ts"), "export function run() { return 1; }\n");
    await symlink(join(outside, "outside.ts"), join(root, "src", "linked.ts"));
    const files = await discoverFiles(root);
    const paths = files.map((file) => file.path);
    expect(paths).toContain("src/app.ts");
    expect(paths).toContain(".gitignore");
    expect(paths).not.toContain(".env");
    expect(paths).not.toContain("skip.ts");
    expect(paths.some((path) => path.includes("outside"))).toBe(false);
    const packed = await packDirectory(root, { query: "run the app", budget: 2000, cache: false });
    expect(packed.rendered).toContain("run");
    expect(packed.rendered).not.toContain("TOKEN=nope");
  });

  it("keeps all forced and secret physical targets out through file and directory aliases", async () => {
    const root = await mkdtemp(join(tmpdir(), "ctxpack-alias-"));
    const outside = await mkdtemp(join(tmpdir(), "ctxpack-out-"));
    try {
      await mkdir(join(root, "safe", "nested"), { recursive: true });
      await writeFile(join(root, "safe", "allowed.ts"), "export const allowed = 1;\n");
      const forcedDirectories = [
        ".git",
        "node_modules",
        ".ctxpack",
        "__pycache__",
        "target",
        "vendor",
      ];
      for (const [index, name] of forcedDirectories.entries()) {
        const hidden = join(root, "safe", "nested", name);
        for (const kind of ["direct", "chain", "file"]) {
          await mkdir(join(hidden, kind), { recursive: true });
          await writeFile(join(hidden, kind, "input.ts"), "export const omittedFixture = 1;\n");
        }
        await symlink(join(hidden, "direct"), join(root, "safe", `alias-dir-${index}`));
        await symlink(join(hidden, "file", "input.ts"), join(root, `alias-file-${index}.ts`));
        await symlink(join(hidden, "chain"), join(root, "safe", `alias-intermediate-${index}`));
        await symlink(
          join(root, "safe", `alias-intermediate-${index}`),
          join(root, `alias-chain-${index}`),
        );
      }
      const secretFiles = [
        ".env",
        ".env.local",
        "private.key",
        "private.pem",
        "private.p12",
        "private.pfx",
        "id_rsa",
        "id_ed25519",
        "credentials.json",
      ];
      for (const [index, name] of secretFiles.entries()) {
        const hidden = join(root, "safe", name);
        await writeFile(hidden, "export const omittedFixture = 1;\n");
        await symlink(hidden, join(root, `alias-secret-${index}.ts`));
      }
      // An otherwise allowed directory alias must still check its nested children.
      await symlink(join(root, "safe"), join(root, "alias-safe"));
      await writeFile(join(outside, "outside.ts"), "export const omittedFixture = 1;\n");
      await symlink(outside, join(root, "alias-outside"));
      const files = await discoverFiles(root);
      expect(files.map((file) => file.path)).toEqual(["alias-safe/allowed.ts"]);
      expect(files.every((file) => !file.text.includes("omittedFixture"))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("does not bypass containment or the denylist when reading a linked gitignore", async () => {
    const root = await mkdtemp(join(tmpdir(), "ctxpack-ignore-alias-"));
    const outside = await mkdtemp(join(tmpdir(), "ctxpack-out-"));
    try {
      await mkdir(join(root, "safe"));
      await writeFile(join(root, "safe", "app.ts"), "export const app = 1;\n");
      await writeFile(join(root, ".env"), "app.ts\n# omittedFixture\n");
      await writeFile(join(outside, "rules"), "safe/app.ts\n# omittedFixture\n");
      await symlink(join(outside, "rules"), join(root, ".gitignore"));
      await symlink(join(root, ".env"), join(root, "safe", ".gitignore"));
      const files = await discoverFiles(root);
      expect(files.map((file) => file.path)).toEqual(["safe/app.ts"]);
      expect(files.every((file) => !file.text.includes("omittedFixture"))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("preserves permitted aliases, nested gitignore rules, and ordinary noise overrides", async () => {
    const root = await mkdtemp(join(tmpdir(), "ctxpack-alias-allowed-"));
    try {
      await mkdir(join(root, "z-source", "dist"), { recursive: true });
      await writeFile(join(root, "z-source", ".gitignore"), "skip.ts\n!dist\n!dist/kept.ts\n");
      await writeFile(join(root, "z-source", "app.ts"), "export const app = 1;\n");
      await writeFile(join(root, "z-source", "skip.ts"), "export const skip = 1;\n");
      await writeFile(join(root, "z-source", "dist", "kept.ts"), "export const kept = 1;\n");
      await writeFile(join(root, "z-source", ".env.example"), "export const example = 1;\n");
      await symlink(join(root, "z-source", ".env.example"), join(root, "a-example.ts"));
      await symlink(join(root, "z-source"), join(root, "b-source"));
      await writeFile(join(root, ".gitignore"), "z-source/\n");
      const files = await discoverFiles(root);
      expect(files.map((file) => file.path)).toEqual([
        ".gitignore",
        "a-example.ts",
        "b-source/.gitignore",
        "b-source/app.ts",
        "b-source/dist/kept.ts",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rate limits a key inside the current window", async () => {
    const store = memoryStore();
    const now = 1_700_000_000_000;
    const first = await rateLimit(store, "203.0.113.4", 2, 600, now);
    const second = await rateLimit(store, "203.0.113.4", 2, 600, now + 1000);
    const third = await rateLimit(store, "203.0.113.4", 2, 600, now + 2000);
    expect(first.allowed).toBe(true);
    expect(second.remaining).toBe(0);
    expect(third.allowed).toBe(false);
    expect(third.retryAfterSec).toBeGreaterThan(0);
  });
});

function memoryStore(): CounterStore {
  const values = new Map<string, string>();
  return {
    async get(key) {
      return values.get(key) ?? null;
    },
    async put(key, value) {
      values.set(key, value);
    },
  };
}
