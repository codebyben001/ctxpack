import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { estimateTokens, renderPack, type PackResult } from "@ctxpack/core";
import { playgroundHtml } from "../src/page.js";
import { sampleOutput } from "../src/sample.js";

function resultView(result: PackResult, rendered: string, livePack: boolean) {
  class Node {
    textContent = "";
    style: Record<string, string> = {};
    children: Node[] = [];
    appendChild(child: Node) {
      this.children.push(child);
    }
    replaceChildren() {
      this.children = [];
    }
    get text(): string {
      return this.textContent + this.children.map((child) => child.text).join(" ");
    }
  }
  const nodes = new Map<string, Node>();
  const document = {
    getElementById(id: string) {
      if (!nodes.has(id)) nodes.set(id, new Node());
      return nodes.get(id)!;
    },
    createElement() {
      return new Node();
    },
  };
  const html = playgroundHtml(livePack);
  const start = html.indexOf("function renderResult(body) {");
  const end = html.indexOf('document.getElementById("copy").addEventListener', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  runInNewContext(`${html.slice(start, end)}\nrenderResult(body);`, {
    document,
    resultBox: new Node(),
    packNode: document.getElementById("pack"),
    body: { result, rendered, format: "markdown", sample: true },
  });
  return {
    stats: document.getElementById("stats").text,
    why: document.getElementById("why").text,
    markdown: document.getElementById("pack").text,
  };
}

describe("actual precomputed sample completeness", () => {
  it("preserves body-selection metadata but identifies the clipped body as an excerpt in Markdown", () => {
    const { result, rendered } = sampleOutput();
    const selected = result.files
      .flatMap((file) => file.symbols)
      .filter((symbol) => symbol.inclusion === "full");
    expect(selected).toHaveLength(1);
    expect(selected[0]).toMatchObject({
      name: "client",
      truncated: true,
      tokens: 67,
      startLine: 102,
      endLine: 114,
    });
    expect(selected[0]?.text.endsWith("\n…")).toBe(true);
    expect(result.stats).toMatchObject({ includedFull: 1, includedSignature: 91 });
    expect(rendered).toContain("0 full, 1 excerpt, 91 signatures, 18 files");
    expect(rendered).toContain("### client · function · excerpt · 67 tokens · L102-L114");
    expect(rendered).not.toContain("### client · function · full");
    expect(rendered).toContain("- truncated: yes");
    expect(rendered).toBe(renderPack(result, "markdown"));
    expect(estimateTokens(rendered)).toBe(result.used);
    expect(result.used).toBeLessThanOrEqual(8000);
    const json = JSON.parse(renderPack(result, "json")) as PackResult;
    expect(json.files).toEqual(result.files);
    expect(json.stats).toEqual(result.stats);
    expect(renderPack(result, "xml")).toContain(
      'name="client" kind="function" inclusion="full" tokens="67" score="0.9693" startLine="102" endLine="114" truncated="true"',
    );
  });

  it.each([false, true])("projects honest sample completeness in the UI (live=%s)", (livePack) => {
    const { result, rendered } = sampleOutput();
    const view = resultView(result, rendered, livePack);
    expect(view.stats).toContain("0 full");
    expect(view.stats).toContain("1 excerpt");
    expect(view.stats).toContain("91 signatures");
    expect(view.why).toContain("test/resilience.ts  client  excerpt  67");
    expect(view.why).not.toContain("test/resilience.ts  client  full  67");
    expect(view.markdown).toBe(rendered);
  });
});
