import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";

it("drains a backpressured pack before reporting CLI success", async () => {
  // Exercise the shipped entrypoint itself without requiring a prebuilt CLI.
  // The stub writes a large deterministic pack, then returns just as main does.
  const root = await mkdtemp(join(tmpdir(), "ctxpack-pipe-"));
  try {
    await mkdir(join(root, "bin"));
    await mkdir(join(root, "dist"));
    await writeFile(join(root, "package.json"), '{"type":"module"}');
    await copyFile(new URL("../bin/ctxpack.js", import.meta.url), join(root, "bin", "ctxpack.js"));
    const expected = Buffer.alloc(4 * 1024 * 1024, "x");
    await writeFile(
      join(root, "dist", "main.js"),
      `export async function main() {
        process.stdout.write(Buffer.alloc(${expected.length}, "x"));
        process.stderr.write("pack ready\\n");
        return 0;
      }`,
    );
    const child = spawn(process.execPath, [join(root, "bin", "ctxpack.js")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = once(child, "close");
    const ready = once(child.stderr, "data");
    expect((await ready)[0].toString()).toContain("pack ready");
    // Leave stdout unread until the packer has returned. A forced exit drops
    // bytes that are still buffered when a consumer has applied backpressure.
    await delay(100);
    const chunks: Buffer[] = [];
    for await (const chunk of child.stdout) chunks.push(Buffer.from(chunk));
    expect((await exited)[0]).toBe(0);
    expect(Buffer.concat(chunks).equals(expected)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
