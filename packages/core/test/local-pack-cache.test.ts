import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { estimateTokens, inclusionLabels, renderPack, type PackOutput } from "@ctxpack/core";
import { packDirectory } from "@ctxpack/core/node";

const source = "fixtures/migration";
const query = "resume backfill from a stale checkpoint";

async function cacheFile(cacheDir: string): Promise<string> {
  const packDir = join(cacheDir, "pack");
  const [bucket] = await readdir(packDir);
  if (!bucket) throw new Error("Missing cached pack bucket");
  const [name] = await readdir(join(packDir, bucket));
  if (!name) throw new Error("Missing cached pack");
  return join(packDir, bucket, name);
}

// Model the prior actual migration output without fabricating source metadata.
function oldMarkdown(current: PackOutput, budget: number): PackOutput {
  const old = structuredClone(current);
  old.result.budget = budget;
  old.rendered = current.rendered
    .replace("- budget: 500", `- budget: ${budget}`)
    .replace("- used: 477", "- used: 475")
    .replace(
      "- 0 full, 1 excerpt, 2 signatures, 2 files",
      "- included: 1 full, 2 signatures, 2 files",
    )
    .replace("### backfill · function · excerpt", "### backfill · function · full");
  old.result.used = estimateTokens(old.rendered);
  if (old.result.used !== 475) throw new Error("Legacy fixture changed");
  return old;
}

describe("local pack-cache renderer compatibility", () => {
  it.each([500, 475])(
    "rejects stale Markdown at budget %s and rebuilds within the budget",
    async (budget) => {
      const cacheDir = await mkdtemp(join(tmpdir(), "ctxpack-legacy-cache-"));
      try {
        const opts = { query, budget, cacheDir };
        const fresh = await packDirectory(source, { ...opts, cache: false });
        const highBudget = await packDirectory(source, { query, budget: 500, cache: false });
        await packDirectory(source, opts);
        const file = await cacheFile(cacheDir);
        const old = oldMarkdown(highBudget, budget);
        expect(old.result.used).toBeLessThanOrEqual(budget);
        expect(old.rendered).toContain("1 full, 2 signatures");
        expect(inclusionLabels(old.result)).toEqual(["0 full", "1 excerpt", "2 signatures"]);
        const recounted = estimateTokens(renderPack(old.result, "markdown"));
        expect(recounted).toBe(477);
        if (budget === 475) expect(recounted).toBeGreaterThan(budget);
        await writeFile(file, JSON.stringify(old));

        const rebuilt = await packDirectory(source, opts);
        expect(rebuilt.rendered).toBe(fresh.rendered);
        expect(rebuilt.rendered).not.toContain("### backfill · function · full");
        expect(rebuilt.rendered).toBe(renderPack(rebuilt.result, "markdown"));
        expect(rebuilt.result.used).toBe(estimateTokens(rebuilt.rendered));
        expect(rebuilt.result.used).toBeLessThanOrEqual(budget);
      } finally {
        await rm(cacheDir, { recursive: true, force: true });
      }
    },
  );

  it.each(["markdown", "xml", "json"] as const)(
    "keeps current canonical %s cache hits",
    async (format) => {
      const cacheDir = await mkdtemp(join(tmpdir(), "ctxpack-current-cache-"));
      try {
        const opts = { query, budget: 2000, format, cacheDir };
        const initial = await packDirectory(source, opts);
        const file = await cacheFile(cacheDir);
        const original = await readFile(file, "utf8");
        await utimes(file, 1000, 1000);
        const before = (await stat(file)).mtimeMs;
        const hit = await packDirectory(source, opts);
        expect(hit.rendered).toBe(initial.rendered);
        expect(hit.result.timings).toMatchObject({ parseMs: 0, rankMs: 0 });
        expect(await readFile(file, "utf8")).toBe(original);
        expect((await stat(file)).mtimeMs).toBe(before);
        expect(hit.result.used).toBe(estimateTokens(hit.rendered));
      } finally {
        await rm(cacheDir, { recursive: true, force: true });
      }
    },
  );
});
