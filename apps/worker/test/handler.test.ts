import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { estimateTokens, packSources, type SourceFile } from "@ctxpack/core";
import { handle, type HandlerDeps, type WorkerBindings } from "../src/handler.js";
import { playgroundHtml } from "../src/page.js";
import { LIVE_PACK_OFF, sampleOutput } from "../src/sample.js";
import { ensureGrammars } from "../../../packages/core/test/grammars.ts";

const samplePath = join(dirname(fileURLToPath(import.meta.url)), "../src/sample-pack.json");

describe("worker API", () => {
  it("serves the public sample page without editable pack inputs", async () => {
    const response = await handle(
      new Request("https://ctxpack.codebyben.dev/"),
      memoryEnv(),
      fakeDeps(),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("connect-src 'self'");
    const html = await response.text();
    expect(html).toContain("https://codebyben.dev");
    expect(html).toContain("https://github.com/codebyben001/ctxpack");
    expect(html).toContain("#7C5CFF");
    expect(html).toContain("textContent");
    expect(html).not.toContain("innerHTML");
    expect(html).toContain("View example");
    expect(html).toContain("https://github.com/sindresorhus/ky");
    expect(html).toContain("add retry to the http client");
    expect(html).toContain("markdown");
    expect(html).toContain("8k");
    expect(html).toContain(
      "Find the changed code, callers and tests for this task. List what you left out.",
    );
    expect(html).toContain("https://codebyben.dev/plugin");
    expect(html).toContain("The model selects evidence");
    expect(html).toContain("estimate-v1");
    expect(html).not.toContain("<input");
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("run locally via CLI");
    expect(html).not.toContain("pnpm exec ctxpack");
    expect(playgroundHtml()).toBe(html);
    expect(playgroundHtml(true)).toContain('name="repo"');
    expect(playgroundHtml(true)).toContain("Live packing is on");
  });

  it("rejects non-GitHub URLs and redirect targets before reading an archive", async () => {
    const env = memoryEnv();
    const bad = await handle(
      post({ repo: "https://example.com/owner/repo", query: "retry" }),
      env,
      fakeDeps(),
    );
    expect(bad.status).toBe(400);
    const calls: string[] = [];
    const redirectDeps = fakeDeps(async (input) => {
      calls.push(String(input));
      return new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/archive" },
      });
    });
    redirectDeps.livePack = true;
    const redirected = await handle(
      post({ repo: "https://github.com/owner/repo", query: "retry" }),
      env,
      redirectDeps,
    );
    expect(redirected.status).toBe(502);
    expect(calls).toEqual(["https://codeload.github.com/owner/repo/tar.gz/HEAD"]);
  });

  it("packs a public archive and serves the second request from cache", async () => {
    await ensureGrammars();
    const archive = gzipSync(
      tar([
        {
          name: "demo-sha/src/client.ts",
          body: "export class HttpClient {\n  get(path: string) { return path; }\n}\n",
        },
      ]),
    );
    let fetches = 0;
    const deps = fakeDeps(async () => {
      fetches += 1;
      return new Response(archive, {
        status: 200,
        headers: { "content-type": "application/gzip" },
      });
    });
    deps.livePack = true;
    deps.pack = packSources;
    let inits = 0;
    deps.ensureInit = async () => {
      inits += 1;
      await ensureGrammars();
    };
    const env = memoryEnv();
    const first = await handle(
      post({ repo: "https://github.com/example/demo", query: "http client", budget: "4k" }),
      env,
      deps,
    );
    expect(first.status).toBe(200);
    const body = (await first.json()) as {
      rendered: string;
      cached: boolean;
      result: { used: number; budget: number };
    };
    expect(body.cached).toBe(false);
    expect(body.rendered).toContain("HttpClient");
    expect(body.result.used).toBeLessThanOrEqual(body.result.budget);
    expect(estimateTokens(body.rendered)).toBe(body.result.used);
    const second = await handle(
      post({ repo: "https://github.com/example/demo", query: "http client", budget: "4k" }),
      env,
      deps,
    );
    const again = (await second.json()) as { cached: boolean; timing: { parseMs: number } };
    expect(again.cached).toBe(true);
    expect(fetches).toBe(1);
    expect(inits).toBe(1);
    expect(again.timing.parseMs).toBe(0);
  });

  it("rate limits a repeated client", async () => {
    const env = memoryEnv();
    const deps = fakeDeps();
    deps.now = () => 1_700_000_000_000;
    let status = 200;
    for (let i = 0; i < 9; i++) {
      const response = await handle(
        post({ repo: "https://example.com/a/b", query: "x" }),
        env,
        deps,
      );
      status = response.status;
    }
    expect(status).toBe(429);
  });

  it("serves the ky sample without parsing and refuses other repos", async () => {
    let inits = 0;
    let packs = 0;
    let fetches = 0;
    const deps = fakeDeps(async () => {
      fetches += 1;
      return new Response("no", { status: 500 });
    });
    deps.ensureInit = async () => {
      inits += 1;
    };
    deps.pack = async () => {
      packs += 1;
      throw new Error("pack should not run");
    };
    const before = createHash("sha256").update(readFileSync(samplePath)).digest("hex");
    const firstSample = sampleOutput();
    const secondSample = sampleOutput();
    expect(firstSample.rendered).toBe(secondSample.rendered);
    expect(firstSample.result.used).toBe(7999);
    expect(firstSample.result.budget).toBe(8000);
    expect(firstSample.result.stats.includedFull).toBe(1);
    expect(firstSample.result.stats.includedSignature).toBe(91);
    expect(firstSample.result.files).toHaveLength(18);
    const started = process.cpuUsage();
    const response = await handle(
      post({
        repo: "https://github.com/sindresorhus/ky",
        query: "add retry to the http client",
        budget: "8k",
      }),
      memoryEnv(),
      deps,
    );
    const used = process.cpuUsage(started);
    const cpuMs = (used.user + used.system) / 1000;
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      sample: boolean;
      cached: boolean;
      rendered: string;
      timing: { parseMs: number };
      result: { used: number; budget: number };
    };
    expect(body.sample).toBe(true);
    expect(body.cached).toBe(false);
    expect(body.rendered).toBe(firstSample.rendered);
    expect(body.rendered).toContain("# ctxpack");
    expect(body.result.used).toBe(7999);
    expect(body.result.used).toBeLessThanOrEqual(body.result.budget);
    expect(body.timing.parseMs).toBe(0);
    expect(inits).toBe(0);
    expect(packs).toBe(0);
    expect(fetches).toBe(0);
    expect(cpuMs).toBeLessThan(10);
    const again = await handle(
      post({
        repo: "https://github.com/sindresorhus/ky",
        query: "add retry to the http client",
        budget: "8k",
        format: "markdown",
      }),
      memoryEnv(),
      deps,
    );
    const againBody = (await again.json()) as { rendered: string; result: { used: number } };
    expect(againBody.rendered).toBe(body.rendered);
    expect(againBody.result.used).toBe(7999);
    expect(createHash("sha256").update(readFileSync(samplePath)).digest("hex")).toBe(before);
    const refused = await handle(
      post({ repo: "https://github.com/example/demo", query: "http client", budget: "4k" }),
      memoryEnv(),
      deps,
    );
    expect(refused.status).toBe(403);
    const refusedText = await refused.text();
    expect(refusedText).toContain(LIVE_PACK_OFF);
    expect(refusedText).not.toContain("run locally via CLI");
    expect(inits).toBe(0);
    expect(fetches).toBe(0);
  });

  it("reports fixture health, keeps GET pack at 405, and fetches nothing for a non-sample", async () => {
    let fetches = 0;
    const deps = fakeDeps(async () => {
      fetches += 1;
      return new Response("no", { status: 500 });
    });
    const health = await handle(
      new Request("https://ctxpack.codebyben.dev/api/health"),
      memoryEnv(),
      deps,
    );
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, livePack: false });
    const getPack = await handle(
      new Request("https://ctxpack.codebyben.dev/api/pack"),
      memoryEnv(),
      deps,
    );
    expect(getPack.status).toBe(405);
    expect(await getPack.json()).toEqual({
      error: { code: "INVALID_ARGUMENT", message: "Use POST" },
    });
    const refused = await handle(
      post({
        repo: "https://github.com/codebyben001/ctxpack",
        query: "http client",
        budget: "4k",
      }),
      memoryEnv(),
      deps,
    );
    expect(refused.status).toBe(403);
    expect(fetches).toBe(0);
  });

  it("keeps backfill and drops unrelated billing in the migration fixture", async () => {
    await ensureGrammars();
    const packed = await packSources(await readMigration(), {
      query: "resume backfill from a stale checkpoint",
      budget: 500,
      format: "markdown",
    });
    expect(packed.rendered).toContain("backfill");
    expect(packed.rendered).toContain("isStale");
    expect(packed.rendered).not.toContain("invoiceTotal");
    expect(packed.rendered).toContain("0 full, 1 excerpt, 2 signatures, 2 files");
    expect(packed.rendered).toContain("### backfill · function · excerpt");
    expect(packed.result.used).toBe(477);
    expect(estimateTokens(packed.rendered)).toBe(packed.result.used);
  });

  it("keeps different subtrees in different cache entries", async () => {
    const archive = gzipSync(
      tar([
        {
          name: "demo-sha/src/http/client.ts",
          body: "export class HttpClient {\n  get(path: string) { return path; }\n}\n",
        },
        {
          name: "demo-sha/src/billing.ts",
          body: "export function invoiceTotal() { return 1; }\n",
        },
      ]),
    );
    let inits = 0;
    const deps = fakeDeps(async () => {
      return new Response(archive, {
        status: 200,
        headers: { "content-type": "application/gzip" },
      });
    });
    deps.livePack = true;
    deps.ensureInit = async () => {
      inits += 1;
    };
    deps.pack = async (_files, options) => ({
      rendered: `sub:${options.subpath ?? ""}`,
      result: {
        version: 1,
        query: options.query,
        budget: options.budget,
        used: 1,
        tokenCounter: "estimate-v1",
        truncated: false,
        warnings: [],
        stats: {
          filesDiscovered: 0,
          filesParsed: 0,
          symbols: 0,
          includedFull: 0,
          includedSignature: 0,
          skippedIgnored: 0,
        },
        files: [],
      },
    });
    const env = memoryEnv();
    const http = await handle(
      post({
        repo: "https://github.com/example/demo/tree/main/src/http",
        query: "client",
        budget: "4k",
      }),
      env,
      deps,
    );
    const billing = await handle(
      post({
        repo: "https://github.com/example/demo/tree/main/src/billing",
        query: "client",
        budget: "4k",
      }),
      env,
      deps,
    );
    const httpBody = (await http.json()) as { rendered: string; cached: boolean };
    const billingBody = (await billing.json()) as { rendered: string; cached: boolean };
    expect(http.status).toBe(200);
    expect(billing.status).toBe(200);
    expect(httpBody.cached).toBe(false);
    expect(billingBody.cached).toBe(false);
    expect(httpBody.rendered).toBe("sub:src/http");
    expect(billingBody.rendered).toBe("sub:src/billing");
    const repeat = await handle(
      post({
        repo: "https://github.com/example/demo/tree/main/src/http",
        query: "client",
        budget: "4k",
      }),
      env,
      deps,
    );
    const repeatBody = (await repeat.json()) as {
      rendered: string;
      cached: boolean;
      timing: { parseMs: number };
    };
    expect(repeatBody.cached).toBe(true);
    expect(repeatBody.rendered).toBe("sub:src/http");
    expect(repeatBody.timing.parseMs).toBe(0);
    expect(inits).toBe(2);
  });
});

function post(body: unknown): Request {
  return new Request("https://ctxpack.codebyben.dev/api/pack", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" },
    body: JSON.stringify(body),
  });
}

function fakeDeps(fetchImpl?: typeof fetch): HandlerDeps {
  return {
    ensureInit: async () => undefined,
    pack: async () => {
      throw new Error("pack should not run");
    },
    fetch: fetchImpl ?? (async () => new Response("no", { status: 500 })),
    now: () => 1_700_000_000_000,
    livePack: false,
  };
}

function memoryEnv(): WorkerBindings {
  const kv = new Map<string, string>();
  const blobs = new Map<string, string>();
  return {
    CTXPACK_META: {
      async get(key) {
        return kv.get(key) ?? null;
      },
      async put(key, value) {
        kv.set(key, value);
      },
    },
    CTXPACK_BLOBS: {
      async get(key) {
        const value = blobs.get(key);
        if (value === undefined) return null;
        return { text: async () => value };
      },
      async put(key, value) {
        blobs.set(key, value);
      },
    },
  };
}

async function readMigration(): Promise<SourceFile[]> {
  const root = join(dirname(fileURLToPath(import.meta.url)), "../../../fixtures/migration");
  const out: SourceFile[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith(".ts")) {
        out.push({
          path: path.slice(root.length + 1).replaceAll("\\", "/"),
          text: await readFile(path, "utf8"),
        });
      }
    }
  }
  await walk(root);
  return out;
}

function tar(files: { name: string; body: string }[]): Buffer {
  const chunks: Buffer[] = [];
  for (const file of files) {
    const body = Buffer.from(file.body);
    chunks.push(header(file.name, body.length));
    chunks.push(body);
    chunks.push(Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

function header(name: string, size: number): Buffer {
  const bytes = Buffer.alloc(512);
  bytes.write(name, 0, 100, "utf8");
  bytes.write(size.toString(8).padStart(11, "0"), 124, 12, "utf8");
  for (let i = 148; i < 156; i++) bytes[i] = 32;
  bytes[156] = "0".charCodeAt(0);
  bytes.write("ustar", 257, 6, "utf8");
  bytes.write("00", 263, 2, "utf8");
  let sum = 0;
  for (const byte of bytes) sum += byte;
  bytes.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "utf8");
  return bytes;
}
