import { cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { estimateTokens } from "@ctxpack/core";
import { packDirectory } from "@ctxpack/core/node";

// Exercise the real registered handler but not the SDK transport or a live server.
const registration = vi.hoisted(() => ({
  handler: undefined as
    | ((args: { path: string; query: string; budget: number }) => Promise<{
        isError?: boolean;
        content: { text: string }[];
      }>)
    | undefined,
}));
vi.mock("@modelcontextprotocol/sdk/server/mcp.js", () => ({
  McpServer: class {
    registerTool(name: string, _schema: unknown, handler: typeof registration.handler) {
      if (name === "pack_context") registration.handler = handler;
    }
  },
}));
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({ StdioServerTransport: vi.fn() }));
await import("../src/main.js");

describe("MCP local legacy pack cache", () => {
  it("returns the same honest excerpt count in the rendered document and summary", async () => {
    const root = await mkdtemp(join(tmpdir(), "ctxpack-mcp-legacy-"));
    try {
      await cp("fixtures/migration", root, { recursive: true });
      const query = "resume backfill from a stale checkpoint";
      const budget = 500;
      const fresh = await packDirectory(root, { query, budget });
      const packDir = join(root, ".ctxpack", "cache", "pack");
      const [bucket] = await readdir(packDir);
      if (!bucket) throw new Error("Missing cached pack bucket");
      const [name] = await readdir(join(packDir, bucket));
      if (!name) throw new Error("Missing cached pack");
      const old = structuredClone(fresh);
      old.rendered = fresh.rendered
        .replace("- used: 477", "- used: 475")
        .replace(
          "- 0 full, 1 excerpt, 2 signatures, 2 files",
          "- included: 1 full, 2 signatures, 2 files",
        )
        .replace("### backfill · function · excerpt", "### backfill · function · full");
      old.result.used = estimateTokens(old.rendered);
      expect(old.result.used).toBe(475);
      await writeFile(join(packDir, bucket, name), JSON.stringify(old));
      if (!registration.handler) throw new Error("Missing pack_context handler");
      const result = await registration.handler({ path: root, query, budget });
      expect(result.isError).not.toBe(true);
      expect(result.content[0]?.text).toBe(fresh.rendered);
      expect(result.content[0]?.text).toContain("0 full, 1 excerpt, 2 signatures");
      expect(result.content[1]?.text).toContain(
        "used 477/500 estimate-v1 tokens; 0 full; 1 excerpt; 2 signatures",
      );
      expect(estimateTokens(result.content[0]?.text ?? "")).toBe(477);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
