import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeReadOverride } from "../pi/tool-factories.testing.ts";
import { makeGrepOverride } from "../pi/tool-factories.testing.ts";
import { computeLineHash } from "../core/hash.ts";
import { ROW_SEPARATOR } from "../pi/anchor-format.ts";
import { callTool } from "../pi/tool-call.testing.ts";
import { DEFAULT_CONFIG } from "../pi/tool-factories.testing.ts";

const call = (tool: any, params: any) => callTool(tool, params, { toolCallId: "large-text" });

test("read and line-based grep retain anchors on LF and CRLF files over 100 MiB", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hashline-large-text-"));
  try {
    const read = makeReadOverride(directory, DEFAULT_CONFIG);
    const grep = makeGrepOverride(directory, DEFAULT_CONFIG);
    for (const ending of ["\n", "\r\n"]) {
      const path = join(directory, "large.txt");
      const handle = await open(path, "w");
      const line = "x".repeat(1024 - ending.length) + ending;
      const block = Buffer.from(line.repeat(1024));
      try {
        await handle.writeFile("needle" + ending);
        for (let i = 0; i < 101; i++) await handle.writeFile(block);
        await handle.writeFile("tail" + ending);
      } finally {
        await handle.close();
      }
      const first: any = await call(read, { path, anchors: true, limit: 1 });
      assert.match(first.content[0].text, /103426 lines/);
      assert.ok(
        first.content[0].text.includes(
          `1#${computeLineHash(1, "needle", 4)}${ROW_SEPARATOR}needle`,
        ),
      );
      const last: any = await call(read, { path, anchors: true, offset: 103426, limit: 1 });
      assert.ok(
        last.content[0].text.includes(
          `103426#${computeLineHash(103426, "tail", 4)}${ROW_SEPARATOR}tail`,
        ),
      );
      const result: any = await call(grep, {
        path,
        pattern: "needle",
        literal: true,
        anchors: true,
      });
      assert.ok(
        result.content[0].text.includes(
          `1#${computeLineHash(1, "needle", 4)}${ROW_SEPARATOR}needle`,
        ),
      );
      assert.doesNotMatch(result.content[0].text, /Search incomplete/);
      const tail: Awaited<ReturnType<typeof grep.execute>> = await callTool(grep, {
        path,
        pattern: "(?<=ta)il",
        literal: false,
        anchors: true,
      });
      assert.equal(tail.isError, undefined);
      const body = tail.content[0];
      assert.ok(body.type === "text");
      assert.ok(
        body.text.includes(`103426#${computeLineHash(103426, "tail", 4)}${ROW_SEPARATOR}tail`),
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("CRLF snapshots normalize terminators split across read chunks and preserve standalone CR", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hashline-snapshot-boundary-"));
  try {
    const path = join(directory, "boundary.txt");
    await writeFile(path, "x".repeat(65535) + "\r\nneedle\r\nstandalone\r");
    const grep = makeGrepOverride(directory, DEFAULT_CONFIG);
    const result: any = await call(grep, {
      path,
      pattern: ["needle", "standalone\r"],
      literal: true,
      anchors: true,
    });
    assert.ok(
      result.content[0].text.includes(`2#${computeLineHash(2, "needle", 4)}${ROW_SEPARATOR}needle`),
    );
    assert.ok(
      result.content[0].text.includes(`3#${computeLineHash(3, "standalone\r", 4)}${ROW_SEPARATOR}`),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
