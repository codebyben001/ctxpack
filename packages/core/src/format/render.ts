import { fenceLanguage } from "../parse/languages.js";
import { xmlEscape } from "../text.js";
import { estimateTokens } from "../tokens.js";
import type { Inclusion, PackFormat, PackResult, PackedFile, PackedSymbol } from "../types.js";

export function renderPack(result: PackResult, format: PackFormat): string {
  if (format === "json") return `${JSON.stringify(toJson(result), null, 2)}\n`;
  if (format === "xml") return renderXml(result);
  return renderMarkdown(result);
}

function toJson(result: PackResult): Omit<PackResult, "timings"> {
  return {
    version: result.version,
    query: result.query,
    budget: result.budget,
    used: result.used,
    tokenCounter: result.tokenCounter,
    truncated: result.truncated,
    warnings: result.warnings,
    stats: result.stats,
    files: result.files,
  };
}

/** Display complete bodies separately from clipped full-selection excerpts. */
export function inclusionLabels(result: PackResult): string[] {
  const excerpts = result.files.reduce(
    (count, file) =>
      count +
      file.symbols.filter((symbol) => symbol.inclusion === "full" && symbol.truncated).length,
    0,
  );
  return [
    `${result.stats.includedFull - excerpts} full`,
    ...(excerpts > 0 ? [`${excerpts} ${excerpts === 1 ? "excerpt" : "excerpts"}`] : []),
    `${result.stats.includedSignature} signatures`,
  ];
}

function renderMarkdown(result: PackResult): string {
  const included = inclusionLabels(result);
  const lines: string[] = [
    "# ctxpack",
    "",
    `- query: ${oneLine(result.query)}`,
    `- budget: ${result.budget} ${result.tokenCounter}`,
    `- used: ${result.used}`,
    `- ${included.length === 2 ? "included: " : ""}${included.join(", ")}, ${result.files.length} files`,
    `- truncated: ${result.truncated ? "yes" : "no"}`,
  ];
  if (result.warnings.length > 0) {
    lines.push("- warnings:");
    for (const warning of result.warnings) lines.push(`  - ${oneLine(warning)}`);
  }
  lines.push("");
  for (const file of result.files) {
    lines.push(`## ${file.path}`);
    lines.push("");
    lines.push(`score ${file.score.toFixed(4)} · ${oneLine(file.reason)}`);
    lines.push("");
    for (const symbol of file.symbols) {
      lines.push(
        `### ${symbol.name} · ${symbol.kind} · ${symbol.inclusion === "full" && symbol.truncated ? "excerpt" : symbol.inclusion} · ${symbol.tokens} tokens · L${symbol.startLine}-L${symbol.endLine}`,
      );
      lines.push("");
      lines.push(oneLine(symbol.reason));
      lines.push("");
      lines.push(fence(fenceLanguage(file.language), symbol.text));
      lines.push("");
    }
  }
  lines.push(`Token counter: ${result.tokenCounter}. See docs/ARCHITECTURE.md.`);
  lines.push("");
  return lines.join("\n");
}

function renderXml(result: PackResult): string {
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<ctxpack version="1" query="${xmlEscape(result.query)}" budget="${result.budget}" used="${result.used}" tokenCounter="${result.tokenCounter}" truncated="${result.truncated ? "true" : "false"}">`,
  ];
  if (result.warnings.length > 0) {
    lines.push("  <warnings>");
    for (const warning of result.warnings)
      lines.push(`    <warning>${xmlEscape(warning)}</warning>`);
    lines.push("  </warnings>");
  }
  for (const file of result.files) lines.push(renderXmlFile(file));
  lines.push("</ctxpack>");
  lines.push("");
  return lines.join("\n");
}

function renderXmlFile(file: PackedFile): string {
  const lines = [
    `  <file path="${xmlEscape(file.path)}" language="${file.language}" score="${file.score.toFixed(4)}">`,
    `    <reason>${xmlEscape(file.reason)}</reason>`,
  ];
  for (const symbol of file.symbols) lines.push(renderXmlSymbol(symbol));
  lines.push("  </file>");
  return lines.join("\n");
}

function renderXmlSymbol(symbol: PackedSymbol): string {
  return [
    `    <symbol name="${xmlEscape(symbol.name)}" kind="${symbol.kind}" inclusion="${symbol.inclusion}" tokens="${symbol.tokens}" score="${symbol.score.toFixed(4)}" startLine="${symbol.startLine}" endLine="${symbol.endLine}" truncated="${symbol.truncated ? "true" : "false"}" anchor="${symbol.anchor ? "true" : "false"}">`,
    `      <reason>${xmlEscape(symbol.reason)}</reason>`,
    `      <text>${xmlEscape(symbol.text)}</text>`,
    "    </symbol>",
  ].join("\n");
}

function fence(language: string, text: string): string {
  let size = 3;
  for (const match of text.matchAll(/`{3,}/g)) {
    const ticks = match[0]?.length ?? 0;
    if (ticks + 1 > size) size = ticks + 1;
  }
  const marker = "`".repeat(size);
  return `${marker}${language}\n${text.endsWith("\n") ? text : `${text}\n`}${marker}`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function emittedText(
  inclusion: Inclusion,
  body: string,
  signature: string,
  override?: string,
): string {
  if (override !== undefined) return override;
  return inclusion === "full" ? body : signature;
}

export function textTokens(text: string): number {
  return estimateTokens(text);
}
