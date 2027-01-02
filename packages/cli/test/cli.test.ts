import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { estimateTokens } from "@ctxpack/core";
import { main } from "../src/main.js";

const originalWrite = process.stdout.write.bind(process.stdout);
let captured = "";

describe("ctxpack CLI", () => {
  afterEach(() => {
    process.stdout.write = originalWrite;
    captured = "";
  });

  it("prints help and rejects a missing query", async () => {
    capture();
    expect(await main(["--help"])).toBe(0);
    expect(captured).toContain("--query");
    expect(await main(["."])).toBe(1);
  });

  it("packs a directory to a file", async () => {
    const root = await mkdtemp(join(tmpdir(), "ctxpack-cli-"));
    await mkdir(join(root, "src"));
    await writeFile(
      join(root, "src", "client.ts"),
      "export class HttpClient {\n  get(path: string) { return path; }\n}\n",
    );
    const out = join(root, "pack.md");
    capture();
    const code = await main([
      root,
      "--query",
      "http client",
      "--budget",
      "4k",
      "--out",
      out,
      "--no-cache",
      "--quiet",
    ]);
    expect(code).toBe(0);
    expect(await readFile(out, "utf8")).toContain("HttpClient");
  });

  it("accepts the pnpm argument separator before the directory", async () => {
    capture();
    const code = await main([
      "--",
      "fixtures/shop",
      "--query",
      "add retry to the http client",
      "--budget",
      "400",
      "--no-cache",
      "--quiet",
    ]);
    expect(code).toBe(0);
    expect(captured).toContain("withRetry");
  });

  it("packs the shop fixture inside 400 tokens", async () => {
    capture();
    const code = await main([
      "fixtures/shop",
      "--query",
      "add retry to the http client",
      "--budget",
      "400",
      "--no-cache",
      "--quiet",
    ]);
    expect(code).toBe(0);
    expect(captured).toContain("used: 366");
    expect(captured).toContain("withRetry");
    expect(captured).toContain("HttpClient");
    expect(captured).not.toContain("invoiceTotal");
  });

  it("packs the migration fixture and leaves billing out", async () => {
    capture();
    const code = await main([
      "fixtures/migration",
      "--query",
      "resume backfill from a stale checkpoint",
      "--budget",
      "500",
      "--no-cache",
      "--quiet",
    ]);
    expect(code).toBe(0);
    expect(captured).toContain("used: 477");
    expect(captured).toContain("0 full, 1 excerpt, 2 signatures, 2 files");
    expect(captured).toContain("### backfill · function · excerpt");
    expect(captured).toContain("backfill");
    expect(captured).toContain("isStale");
    expect(captured).not.toContain("invoiceTotal");
  });

  it.each([
    ["markdown", 80, 100],
    ["xml", 90, 120],
    ["json", 150, 175],
  ] as const)(
    "fits the empty-result warning within the %s budget or fails cleanly",
    async (format, tight, enough) => {
      capture();
      const flags = [
        "fixtures/migration",
        "--query",
        "resume backfill from a stale checkpoint",
        "--format",
        format,
        "--no-cache",
        "--quiet",
      ];
      expect(await main([...flags, "--budget", String(tight)])).toBe(2);
      expect(captured).toBe("");

      expect(await main([...flags, "--budget", String(enough)])).toBe(0);
      expect(captured).toContain("No symbol fit the budget in this format.");
      const counted = estimateTokens(captured);
      const used =
        format === "json"
          ? (JSON.parse(captured) as { used: number }).used
          : Number(captured.match(format === "xml" ? /used="(\d+)"/ : /- used: (\d+)/)?.[1]);
      expect(used).toBe(counted);
      expect(counted).toBeLessThanOrEqual(enough);
    },
  );

  it("does not reuse a local cached pack whose rendered estimate exceeds the same budget", async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), "ctxpack-budget-cache-"));
    try {
      capture();
      const flags = [
        "fixtures/migration",
        "--query",
        "resume backfill from a stale checkpoint",
        "--budget",
        "100",
        "--cache-dir",
        cacheDir,
        "--quiet",
      ];
      expect(await main(flags)).toBe(0);
      const original = captured;
      const packDir = join(cacheDir, "pack");
      const [bucket] = await readdir(packDir);
      if (!bucket) throw new Error("Missing cached pack bucket");
      const [name] = await readdir(join(packDir, bucket));
      if (!name) throw new Error("Missing cached pack");
      const file = join(packDir, bucket, name);
      const cached = JSON.parse(await readFile(file, "utf8")) as {
        rendered: string;
        result: { used: number; budget: number };
      };
      // A previously written result can have a correct estimate but still run
      // over the budget, as the old empty-result warning did.
      cached.rendered += "extra ".repeat(20);
      cached.result.used = estimateTokens(cached.rendered);
      expect(cached.result.used).toBeGreaterThan(cached.result.budget);
      await writeFile(file, JSON.stringify(cached));

      capture();
      expect(await main(flags)).toBe(0);
      expect(captured).toBe(original);
      expect(estimateTokens(captured)).toBeLessThanOrEqual(100);
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  });

  it("warns when JSON cannot fit a matched symbol", async () => {
    capture();
    const code = await main([
      "fixtures/migration",
      "--query",
      "resume backfill from a stale checkpoint",
      "--budget",
      "500",
      "--format",
      "json",
      "--no-cache",
      "--quiet",
    ]);
    expect(code).toBe(0);
    const packed = JSON.parse(captured) as {
      files: unknown[];
      warnings: string[];
      used: number;
    };
    expect(packed.files).toEqual([]);
    expect(packed.warnings).toContain("No symbol fit the budget in this format.");
    expect(packed.used).toBeLessThanOrEqual(500);
    expect(packed.used).toBeGreaterThan(154);
  });
});

function capture(): void {
  captured = "";
  process.stdout.write = ((chunk: string | Uint8Array) => {
    captured += String(chunk);
    return true;
  }) as typeof process.stdout.write;
}
