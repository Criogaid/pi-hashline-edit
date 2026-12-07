import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { computeLineHash } from "../core/hash.ts";
import { createActionFusionScheduler } from "./action-fusion.ts";
import { commandCompletion } from "./action-fusion.testing.ts";
import { makeEditOverride } from "./tool-factories.testing.ts";
import { makeGrepOverride } from "./tool-factories.testing.ts";
import { makeReadOverride } from "./tool-factories.testing.ts";
import { makeReplaceTool } from "./tool-factories.testing.ts";
import { makeWriteOverride } from "./tool-factories.testing.ts";
import { canonicalPath } from "./path.ts";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { callTool } from "./tool-call.testing.ts";
import { DEFAULT_CONFIG } from "./tool-factories.testing.ts";

test("canonicalPath resolves relative and absolute", () => {
  const cwd = resolve("/cwd");
  const absolute = resolve("/abs/x.ts");
  assert.equal(canonicalPath(cwd, "foo.ts"), join(cwd, "foo.ts"));
  assert.equal(canonicalPath(cwd, "./foo.ts"), join(cwd, "foo.ts"));
  assert.equal(canonicalPath(cwd, absolute), absolute);
});

test("canonicalPath expands ~ to home directory", () => {
  const home = homedir();
  assert.equal(canonicalPath("/cwd", "~"), home);
  assert.equal(canonicalPath("/cwd", "~/foo.ts"), join(home, "foo.ts"));
});

test("canonicalPath matches Pi's file URL, @ prefix, and Unicode space handling", () => {
  const cwd = resolve("/cwd");
  const target = join(cwd, "space name.txt");
  const fileUrl = pathToFileURL(target).href;
  for (const input of [
    "space name.txt",
    "space\u00a0name.txt",
    "space\u2009name.txt",
    "@space name.txt",
    fileUrl,
    `@${fileUrl}`,
  ]) {
    assert.equal(canonicalPath(cwd, input), target, input);
  }
  assert.throws(() => canonicalPath(cwd, "file:///bad%ZZ"));
});

test("canonicalPath follows Pi's Windows shell-path conventions", () => {
  const cwd = resolve("/cwd");
  if (process.platform === "win32") {
    const target = "C:\\src\\file.txt";
    for (const input of [
      "/c/src/file.txt",
      "/mnt/c/src/file.txt",
      "/cygdrive/c/src/file.txt",
      "@/c/src/file.txt",
    ]) {
      assert.equal(canonicalPath(cwd, input), target, input);
    }
    assert.equal(canonicalPath(cwd, "~\\file.txt"), join(homedir(), "file.txt"));
    assert.equal(canonicalPath(cwd, "@~\\file.txt"), join(homedir(), "file.txt"));
  } else {
    assert.equal(canonicalPath(cwd, "/c/src/file.txt"), "/c/src/file.txt");
  }
});

test("Windows drive-rooted input → uses the workspace volume", {
  skip: process.platform !== "win32",
}, () => {
  for (const drive of ["C:", "D:"]) {
    for (const input of ["/docs/file.txt", "\\docs\\file.txt"]) {
      assert.equal(canonicalPath(`${drive}/workspace`, input), `${drive}\\docs\\file.txt`);
    }
  }
});

test("Windows shell drive paths with Unicode line separators → preserve the filename", {
  skip: process.platform !== "win32",
}, () => {
  const cwd = resolve("/cwd");
  for (const prefix of ["/c", "/mnt/c", "/cygdrive/c"]) {
    for (const separator of ["\u2028", "\u2029"]) {
      const name = `before${separator}after.txt`;
      assert.equal(canonicalPath(cwd, `${prefix}/src/${name}`), join("C:/src", name));
    }
  }
});

test("file tools share Pi-style URL and @ path resolution", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hashline-path-"));
  try {
    const file = join(dir, "target.txt");
    const url = pathToFileURL(file).href;
    const ctx = { cwd: dir } as Parameters<ReturnType<typeof makeReadOverride>["execute"]>[4];
    await callTool(
      makeWriteOverride(dir),
      { path: `@${url}`, content: "before\n", mode: "create" },
      {
        toolCallId: "write",
        ctx,
      },
    );
    const read = await callTool(
      makeReadOverride(dir, DEFAULT_CONFIG),
      { path: url, anchors: true },
      { toolCallId: "read", ctx },
    );
    if (read.content[0]?.type !== "text") throw new Error("Expected a text read result");
    assert.match(read.content[0].text, /before/);
    await callTool(
      makeReplaceTool(dir, DEFAULT_CONFIG),
      { path: url, replacements: [{ literal: true, find: "before", replace: "after" }] },
      { toolCallId: "replace", ctx },
    );
    await callTool(
      makeEditOverride(dir, DEFAULT_CONFIG),
      {
        path: `@${url}`,
        steps: [
          { action: "replace", anchor: `1#${computeLineHash(1, "after", 4)}`, lines: ["edited"] },
        ],
      },
      { toolCallId: "edit", ctx },
    );
    const matches = await callTool(
      makeGrepOverride(dir, DEFAULT_CONFIG),
      { path: `@${url}`, pattern: "edited", literal: true, anchors: true },
      { toolCallId: "grep" },
    );
    assert.equal(matches.content[0].type, "text");
    assert.match(matches.content[0].text, /edited/);
    assert.equal(await readFile(file, "utf8"), "edited\n");
    let commands = 0;
    const fusion = createActionFusionScheduler(() => {});
    const fusionContext = {
      cwd: dir,
      executeTool: async () => {
        commands++;
        return commandCompletion({ content: [{ type: "text", text: "checked" }] });
      },
    };
    await callTool(
      makeWriteOverride(dir, fusion),
      {
        path: `@${url}`,
        content: "edited\n",
        mode: "overwrite",
        then_run: { command: "check" },
      },
      { toolCallId: "fused", ctx: fusionContext },
    );
    assert.equal(commands, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
