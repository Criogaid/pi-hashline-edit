import { commandCompletion, commandOutput, type SessionCommand } from "./action-fusion.testing.ts";
import { argumentError, rejectsArgument, rejectsArguments } from "./argument-error.testing.ts";
/** Tool-level edit and shared mutation workflow tests. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { initTheme } from "@earendil-works/pi-coding-agent";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import { makeEditOverride } from "./tool-factories.testing.ts";
import { makeReadOverride } from "./tool-factories.testing.ts";
import { makeWriteOverride } from "./tool-factories.testing.ts";
import { makeReplaceTool } from "./tool-factories.testing.ts";
import { makeGrepOverride } from "./tool-factories.testing.ts";
import { createActionFusionScheduler } from "./action-fusion.ts";
import { computeLineHash } from "../core/hash.ts";
import { ROW_SEPARATOR } from "./anchor-format.ts";
import { splitLines } from "../core/lines.ts";
import { callTool } from "./tool-call.testing.ts";
import { DEFAULT_CONFIG } from "./tool-factories.testing.ts";
import { formatByteSize } from "./budgets.ts";
import { DEFAULT_OUTPUT_BUDGETS } from "./tool-factories.testing.ts";
import { detailsReport, reportOf } from "./report.ts";
import type { diffCardRenderers } from "./render.ts";
import type { Report } from "./report-schema.ts";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { PATH_ERROR_MESSAGES } from "../core/errors.ts";
import { ERROR_DEFINITIONS } from "./report-schema.ts";

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "hl-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Call a tool through Pi's argument preparation and schema validation, as production does. */
const call = (tool: any, params: any) => callTool(tool, params, { toolCallId: "0" });

/** Anchor a model would copy from read output for `line` of `text` (1-based). */
function h(text: string, line: number) {
  return `${line}#${computeLineHash(line, splitLines(text)[line - 1], 4)}`;
}

/** Extract a `LINE#HASH` anchor from a read/edit result text block. */
function anchorLine(block: string, line: number) {
  const m = new RegExp(`^${line}#([0-9A-Z]+)(?:§|$)`, "m").exec(block);
  if (!m) throw new Error(`line ${line} anchor not found in block`);
  return `${line}#${m[1]}`;
}

function failureReport(
  result: AgentToolResult<unknown> & { isError?: boolean },
  tool = "edit",
): Report {
  assert.equal(result.isError, true);
  assert.ok(
    tool === "edit" || tool === "replace" || tool === "write" || tool === "read" || tool === "grep",
  );
  const report = detailsReport(result.details, tool);
  assert.ok(report?.error);
  return report;
}

test("edit guidance → refreshes mutation anchors with an edit-only exception above changes", () => {
  const guidance = makeEditOverride(process.cwd(), DEFAULT_CONFIG).promptGuidelines.join("\n");
  assert.match(guidance, /before citing a line after write, edit, or replace/i);
  assert.match(guidance, /anchor from a new read or grep/i);
  assert.match(
    guidance,
    /only after edit, lines above the earliest changed line keep their anchors/i,
  );
});

test("edit execute: a file without a final newline stays byte-exact", async () => {
  await withDir(async (dir) => {
    const f = join(dir, "f.txt");
    // The benchmark's literal-1-no-final-newline fixture: no terminator, plus a
    // word-joiner the model cannot see. Only line 2 may change; the missing
    // terminator must not turn into a new byte.
    const text = "guard\nold value\u2060";
    await writeFile(f, text);
    await call(makeReadOverride(dir, DEFAULT_CONFIG), { path: "f.txt", anchors: true });
    const r: any = await call(makeEditOverride(dir, DEFAULT_CONFIG), {
      path: "f.txt",
      steps: [{ action: "replace", anchor: h(text, 2), lines: ["new value\u2060"] }],
    });
    assert.equal(r.isError, undefined, "should not be an error");
    assert.equal(await readFile(f, "utf-8"), "guard\nnew value\u2060");
  });
});

test("edit execute: hashline round-trip (read → edit → file changed)", async () => {
  await withDir(async (dir) => {
    const f = join(dir, "f.txt");
    const text = "a\nb\nc\n";
    await writeFile(f, text);
    const read = await call(makeReadOverride(dir, DEFAULT_CONFIG), {
      path: "f.txt",
      anchors: true,
    });
    const r: any = await call(makeEditOverride(dir, DEFAULT_CONFIG), {
      path: "f.txt",
      steps: [{ action: "replace", anchor: anchorLine(read.content[0].text, 2), lines: ["B"] }],
    });
    assert.equal(r.isError, undefined, "should not be an error");
    assert.equal(await readFile(f, "utf-8"), "a\nB\nc\n");
  });
});

test("successful mutation → returns one report without anchor payload", async (t) => {
  for (const tool of ["edit", "replace", "write"] as const) {
    for (const count of [1, 3000]) {
      await t.test(`${tool}: ${count} changed lines`, async () =>
        withDir(async (dir) => {
          const path = "f.txt";
          const before = "old\n".repeat(count);
          const after = "new\n".repeat(count);
          await writeFile(join(dir, path), before);
          const inspection = await callTool(makeReadOverride(dir, DEFAULT_CONFIG), {
            anchors: true,
            path,
            limit: count,
          });
          assert.equal(inspection.content[0].type, "text");
          const rows = inspection.content[0].text;
          const fixture =
            tool === "edit"
              ? {
                  instance: makeEditOverride(dir, DEFAULT_CONFIG),
                  params: {
                    path,
                    steps: [
                      {
                        action: "replace",
                        anchor: anchorLine(rows, 1),
                        end: anchorLine(rows, count),
                        lines: Array.from({ length: count }, () => "new"),
                      },
                    ],
                  },
                }
              : tool === "replace"
                ? {
                    instance: makeReplaceTool(dir, DEFAULT_CONFIG),
                    params: {
                      path,
                      replacements: [{ literal: true, find: "old", replace: "new" }],
                    },
                  }
                : {
                    instance: makeWriteOverride(dir),
                    params: { path, mode: "overwrite", content: after },
                  };
          const result = await callTool(fixture.instance, fixture.params);
          assert.equal(result.isError, undefined);
          assert.equal(await readFile(join(dir, path), "utf8"), after);
          assert.equal(result.content.length, 1);
          assert.equal(result.content[0].type, "text");
          assert.deepEqual(JSON.parse(result.content[0].text), {
            publication: "PUBLISHED",
            ...(tool === "replace" ? { matches: count } : {}),
          });
          if (tool !== "write") {
            assert.ok("diff" in result.details && typeof result.details.diff === "string");
            assert.match(result.details.diff, /new/);
          } else {
            assert.deepEqual(result.details, {
              report: reportOf(result, "write"),
              reportBlockIndex: 0,
            });
          }
        }),
      );
    }
  }
});

test("edit on a line that changed externally → anchor mismatch", async () => {
  await withDir(async (dir) => {
    const f = join(dir, "f.txt");
    const text = "a\nb\nc\n";
    await writeFile(f, text);
    await writeFile(f, "a\nBCHANGED\nc\n"); // line 2 changed
    const report = failureReport(
      await call(makeEditOverride(dir, DEFAULT_CONFIG), {
        path: "f.txt",
        steps: [{ action: "replace", anchor: h(text, 2), lines: ["x"] }],
      }),
    );
    assert.equal(report.error, "ANCHOR_MISMATCH");
    assert.equal(await readFile(f, "utf8"), "a\nBCHANGED\nc\n");
  });
});

test("unresolved observations require target confirmation before retrying a moved target", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "recover.txt");
    const observed =
      ["one", "two", "three", "four", "old marker", "six", "seven", "eight"].join("\n") + "\n";
    await writeFile(
      file,
      ["one", "two", "three", "four", "changed", "six", "new marker", "eight"].join("\n") + "\n",
    );
    const edit = makeEditOverride(dir, DEFAULT_CONFIG);
    const report = failureReport(
      await call(edit, {
        path: "recover.txt",
        steps: [{ action: "replace", anchor: h(observed, 5), lines: ["updated"] }],
      }),
    );
    assert.equal(report.error, "ANCHOR_MISMATCH");
    assert.equal(report.publication, "NOT_PUBLISHED");
    assert.match(report.next ?? "", /confirm.*intended target.*before reusing/i);
    const failure = report.failures?.[0];
    assert.ok(failure && "observed" in failure);
    assert.match(failure.observed, /^5#[0-9A-Z]+§changed$/);
    const read = await call(makeReadOverride(dir, DEFAULT_CONFIG), {
      path: "recover.txt",
      anchors: true,
    });
    const retryAnchor = anchorLine(read.content[0].text, 7);
    await call(edit, {
      path: "recover.txt",
      steps: [{ action: "replace", anchor: retryAnchor, lines: ["updated"] }],
    });
    assert.equal(
      await readFile(file, "utf8"),
      "one\ntwo\nthree\nfour\nchanged\nsix\nupdated\neight\n",
    );
  });
});

test("edit execute: delete op", async () => {
  await withDir(async (dir) => {
    const f = join(dir, "f.txt");
    const text = "a\nb\nc\n";
    await writeFile(f, text);
    await call(makeReadOverride(dir, DEFAULT_CONFIG), { path: "f.txt", anchors: true });
    const r: any = await call(makeEditOverride(dir, DEFAULT_CONFIG), {
      path: "f.txt",
      steps: [{ action: "delete", anchor: h(text, 2) }],
    });
    assert.equal(r.isError, undefined);
    assert.equal(await readFile(f, "utf-8"), "a\nc\n");
  });
});

const stubTheme = { fg: (_k: string, s: string) => s, bold: (s: string) => s } as Theme;

// renderResult delegates to pi's renderDiff, which reads the global TUI theme
// singleton — initialize it once for this test process (watcher off by default).
initTheme();

test("deleting the first repeated row → the edit card marks the anchored deletion", async (t) => {
  for (const [name, before, after, line, displayedRow] of [
    ["LF", "\n\nsame\nsame\n", "\n\nsame\n", 3, "same"],
    [
      "BOM, mixed endings, and standalone CR",
      "\uFEFF🙂\r\nkeep\rX\nsame\r\r\nsame\r\r\n",
      "\uFEFF🙂\r\nkeep\rX\nsame\r\r\n",
      3,
      "same␍",
    ],
    [
      "duplicate at the BOM-prefixed first row",
      "\uFEFFsame\nsame\nsame\n",
      "\uFEFFsame\nsame\n",
      1,
      "\uFEFFsame",
    ],
  ] as const) {
    await t.test(name, async () =>
      withDir(async (dir) => {
        const path = "duplicate.txt";
        const file = join(dir, path);
        await writeFile(file, before);
        const tool = makeEditOverride(dir, DEFAULT_CONFIG);
        const args = { path, steps: [{ action: "delete" as const, anchor: h(before, line) }] };
        const result = await callTool(tool, args);
        assert.equal(result.isError, undefined);
        assert.deepEqual(await readFile(file), Buffer.from(after));
        const card = tool.renderResult(result, { expanded: true, isPartial: false }, stubTheme, {
          cwd: dir,
          args,
          state: {},
          isError: false,
          keyHint: (_key, description) => description,
        });
        const rows = card.render(120).map((row) => stripVTControlCharacters(row).trimEnd());
        assert.deepEqual(
          rows.filter((row) => row.startsWith("-")),
          [`-${line} ${displayedRow}`],
        );
        assert.ok(rows.includes(` ${line + 1} ${displayedRow.replace(/^\uFEFF/, "")}`));
      }),
    );
  }
});

test("deleting either repeated row without a final LF → edit and replace cards mark the chosen row", async (t) => {
  const before = "same\nsame";
  const path = "duplicate.txt";
  for (const line of [1, 2]) {
    const editArgs = { path, steps: [{ action: "delete" as const, anchor: h(before, line) }] };
    const replaceArgs = {
      path,
      replacements: [{ literal: true, find: line === 1 ? "same\n" : "\nsame", replace: "" }],
    };
    for (const [name, invoke] of [
      ["edit", (dir: string) => runCard(makeEditOverride(dir, DEFAULT_CONFIG), editArgs, dir)],
      ["replace", (dir: string) => runCard(makeReplaceTool(dir, DEFAULT_CONFIG), replaceArgs, dir)],
    ] as const) {
      await t.test(`${name} line ${line}`, () =>
        withDir(async (dir) => {
          const file = join(dir, path);
          await writeFile(file, before);
          const rows = await invoke(dir);
          assert.deepEqual(await readFile(file), Buffer.from("same"));
          assert.deepEqual(
            rows.filter((row) => /^[ +\-]\d+ /.test(row)),
            line === 1 ? ["-1 same", " 2 same"] : [" 1 same", "-2 same"],
          );
        }),
      );
    }
  }

  async function runCard<TArgs>(
    tool: Omit<
      ReturnType<typeof makeEditOverride> | ReturnType<typeof makeReplaceTool>,
      "renderResult"
    > &
      Pick<ReturnType<typeof diffCardRenderers<TArgs>>, "renderResult">,
    args: TArgs,
    cwd: string,
  ) {
    const result = await callTool(tool, args);
    assert.equal(result.isError, undefined);
    const card = tool.renderResult(result, { expanded: true, isPartial: false }, stubTheme, {
      cwd,
      args,
      state: {},
      isError: false,
      keyHint: (_key, description) => description,
    });
    return card.render(120).map((row) => stripVTControlCharacters(row).trimEnd());
  }
});

test("native read and write renderers preserve resource titles, previews, and full errors", async () =>
  withDir(async (dir) => {
    const context = {
      cwd: dir,
      state: {},
      argsComplete: true,
      expanded: false,
      isPartial: false,
      lastComponent: undefined,
    };
    const read = makeReadOverride(dir, DEFAULT_CONFIG);
    const readCall = read.renderCall!({ path: "SKILL.md", offset: 2, limit: 3 }, stubTheme, {
      ...context,
      args: { path: "SKILL.md" },
    } as Parameters<NonNullable<typeof read.renderCall>>[2]);
    assert.match(readCall.render(120).join("\n"), /\[skill\]/);
    const write = makeWriteOverride(dir);
    const writeCall = write.renderCall(
      { path: "preview.txt", content: "native content preview\n", mode: "create" },
      stubTheme,
      context as Parameters<typeof write.renderCall>[2],
    );
    assert.match(writeCall.render(120).join("\n"), /native content preview/);
    const error = write.renderResult(
      {
        content: [{ type: "text", text: "first error\nsecond error" }],
        details: {},
      },
      { isPartial: false, expanded: false },
      stubTheme,
      { ...context, isError: true } as Parameters<typeof write.renderResult>[3],
    );
    assert.match(error.render(120).join("\n"), /first error[\s\S]*second error/);
  }));

test("successful write, edit, or replace → scripts receive the report's stated fields", async () =>
  withDir(async (dir) => {
    const text = "a\nb\n";
    const cases = [
      [makeWriteOverride(dir), { path: "new.txt", content: text, mode: "create" }],
      [
        makeEditOverride(dir, DEFAULT_CONFIG),
        { path: "new.txt", steps: [{ action: "replace", anchor: h(text, 1), lines: ["A"] }] },
      ],
      [
        makeReplaceTool(dir, DEFAULT_CONFIG),
        { path: "new.txt", replacements: [{ find: "b", literal: true, replace: "B" }] },
      ],
    ] as const;
    for (const [tool, args] of cases) {
      const result = await call(tool, args);
      assert.equal(result.isError, undefined);
      assert.equal(result.content.length, 1);
      assert.deepEqual(result.structuredContent, {
        publication: "PUBLISHED",
        ...(tool.name === "replace" ? { matches: 1 } : {}),
      });
      assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
      assert.ok(tool.outputSchema);
      assert.ok(Value.Check(tool.outputSchema, result.structuredContent));
    }
    assert.equal(await readFile(join(dir, "new.txt"), "utf8"), "A\nB\n");
  }));

test("edit schema rejects misspelled range fields and invalid operation shapes", async () =>
  withDir(async (dir) => {
    const original = "a\nb\nc\n";
    await writeFile(join(dir, "range.txt"), original);
    const edit = makeEditOverride(dir, DEFAULT_CONFIG);
    const anchor = h(original, 2);
    const callArgs = {
      path: "range.txt",
      steps: [{ action: "replace", anchor, endd: h(original, 3), lines: ["merged"] }],
    };
    await assert.rejects(call(edit, callArgs), rejectsArgument("steps[0].endd", /not allowed/));
    assert.equal(await readFile(join(dir, "range.txt"), "utf8"), original);
    for (const [steps, expected] of [
      [[], rejectsArgument("steps")],
      [[{ action: "replace", anchor }], rejectsArgument("steps[0].lines", /required/)],
      [[{ action: "delete", anchor, lines: ["bad"] }], rejectsArguments()],
      [[{ action: "insert_after", lines: ["bad"] }], rejectsArguments()],
      [[{ action: "append", anchor, lines: ["bad"] }], rejectsArguments()],
    ] as const) {
      await assert.rejects(call(edit, { path: "range.txt", steps }), expected);
      assert.equal(await readFile(join(dir, "range.txt"), "utf8"), original);
    }
    const alternates: Parameters<typeof validateToolArguments>[1]["arguments"][] = [
      { path: "range.txt", action: "replace", anchor, lines: ["ok"] },
      { path: "range.txt", steps: JSON.stringify([{ action: "replace", anchor, lines: ["ok"] }]) },
    ];
    for (const alternate of alternates) {
      const before = structuredClone(alternate);
      await assert.rejects(call(edit, alternate), rejectsArguments());
      assert.deepEqual(alternate, before);
      assert.equal(await readFile(join(dir, "range.txt"), "utf8"), original);
    }
    await call(edit, { path: "range.txt", steps: [{ action: "replace", anchor, lines: ["B"] }] });
    assert.equal(await readFile(join(dir, "range.txt"), "utf8"), "a\nB\nc\n");
  }));

test("copied string anchors validate and replace an inclusive range", async () =>
  withDir(async (dir) => {
    const original = "a\nb\nc\nd\n";
    await writeFile(join(dir, "range.txt"), original);
    const read = await call(makeReadOverride(dir, DEFAULT_CONFIG), {
      path: "range.txt",
      anchors: true,
    });
    const edit = makeEditOverride(dir, DEFAULT_CONFIG);
    const args = validateToolArguments(edit as any, {
      type: "toolCall",
      id: "range",
      name: "edit",
      arguments: {
        path: "range.txt",
        steps: [
          {
            action: "replace",
            anchor: anchorLine(read.content[0].text, 2),
            end: anchorLine(read.content[0].text, 3),
            lines: ["merged"],
          },
        ],
      },
    });
    await call(edit, args);
    assert.equal(await readFile(join(dir, "range.txt"), "utf8"), "a\nmerged\nd\n");
  }));

test("invalid anchors and conflicting fields fail before changing the file", async () =>
  withDir(async (dir) => {
    const original = "a\nb\n";
    await writeFile(join(dir, "invalid.txt"), original);
    const edit = makeEditOverride(dir, DEFAULT_CONFIG);
    const anchor = h(original, 1);
    const invalid = [
      { action: "replace", anchor: { line: 1, hash: anchor.split("#")[1] }, lines: ["changed"] },
      ...["0#ABCD", "-1#ABCD", "1.5#ABCD", "1#", "1#abcd", "1#ABCD§a", "9007199254740993#ABCD"].map(
        (anchor) => ({ action: "replace", anchor, lines: ["changed"] }),
      ),
      { action: "insert_after", anchor, end: anchor, lines: ["changed"] },
      { action: "append", anchor, lines: ["changed"] },
      { action: "delete", anchor, lines: ["changed"] },
    ];
    for (const operation of invalid) {
      await assert.rejects(
        call(edit, { path: "invalid.txt", steps: [operation] }),
        /INVALID_ARGUMENTS|Invalid anchor/,
      );
      assert.equal(await readFile(join(dir, "invalid.txt"), "utf8"), original);
    }
  }));

test("edit rejects empty bodies before file access for arrays and Pi-converted objects", async () =>
  withDir(async (dir) => {
    const original = "a\nb\nc\n";
    const file = join(dir, "empty_body.txt");
    await writeFile(file, original);
    const edit = makeEditOverride(dir, DEFAULT_CONFIG);
    const anchor = h(original, 1);
    for (const operation of [
      { action: "insert_after", anchor, lines: [] },
      { action: "insert_before", anchor, lines: [] },
      { action: "append", lines: [] },
      { action: "prepend", lines: [] },
      { action: "replace", anchor, end: h(original, 2), lines: [] },
    ]) {
      for (const path of [file, join(dir, "missing.txt")]) {
        for (const steps of [[operation], operation]) {
          await assert.rejects(
            call(edit, { path, steps }),
            rejectsArgument("steps[0].lines", /empty/),
          );
          assert.equal(await readFile(file, "utf8"), original);
        }
      }
    }
  }));

test("mixed empty-lines batches name every rejected edit without publishing or running commands", async () =>
  withDir(async (dir) => {
    const file = join(dir, "batch.txt");
    const original = "a\nb\nc\nd\ne\n";
    await writeFile(file, original);
    let commandRuns = 0;
    const executeTool: SessionCommand = async () => {
      commandRuns++;
      return commandCompletion({ content: [{ type: "text", text: "ran" }] });
    };
    const fusion = createActionFusionScheduler(() => {});
    const edit = makeEditOverride(dir, DEFAULT_CONFIG, fusion);
    await assert.rejects(
      callTool(
        edit,
        {
          path: file,
          steps: [
            { action: "replace", anchor: h(original, 1), lines: ["must not be written"] },
            { action: "insert_before", anchor: h(original, 3), lines: [] },
            { action: "append", lines: ["must not be written"] },
            { action: "replace", anchor: h(original, 4), lines: [] },
          ],
          then_run: { command: "must-not-run" },
        },
        { ctx: { ...{ cwd: dir }, executeTool } },
      ),
      (error: Error) => {
        const issues = argumentError(error).issues;
        assert.match(issues.find((issue) => issue.field === "steps[1].lines")?.fix ?? "", /\[""\]/);
        assert.match(issues.find((issue) => issue.field === "steps[3].lines")?.fix ?? "", /delete/);
        return true;
      },
    );
    assert.equal(await readFile(file, "utf8"), original);
    assert.equal(commandRuns, 0);
  }));

test("blank edit lines preserve a real blank line for every line-bearing operation", async () =>
  withDir(async (dir) => {
    const file = join(dir, "blank_line.txt");
    const original = "a\nb\nc\n";
    const anchor = h(original, 1);
    const edit = makeEditOverride(dir, DEFAULT_CONFIG);
    for (const [operation, expected] of [
      [{ action: "replace", anchor, lines: [""] }, "\nb\nc\n"],
      [{ action: "insert_before", anchor, lines: [""] }, "\na\nb\nc\n"],
      [{ action: "insert_after", anchor, lines: [""] }, "a\n\nb\nc\n"],
      [{ action: "append", lines: [""] }, "a\nb\nc\n\n"],
      [{ action: "prepend", lines: [""] }, "\na\nb\nc\n"],
    ] as const) {
      await writeFile(file, original);
      await call(edit, { path: file, steps: [operation] });
      assert.equal(await readFile(file, "utf8"), expected);
    }
  }));

test("explicit delete → removes an inclusive range", async () =>
  withDir(async (dir) => {
    const original = "a\nb\nc\n";
    const file = join(dir, "delete_range.txt");
    await writeFile(file, original);
    await call(makeEditOverride(dir, DEFAULT_CONFIG), {
      path: file,
      steps: [{ action: "delete", anchor: h(original, 1), end: h(original, 2) }],
    });
    assert.equal(await readFile(file, "utf8"), "c\n");
  }));

test("local and full-file recovery return copyable anchors without changing the rejected batch", async (t) =>
  withDir(async (dir) => {
    const original = "a\nb\n";
    const edit = makeEditOverride(dir, DEFAULT_CONFIG);
    const file = join(dir, "shift.txt");
    for (const { name, prefixLines, nearbyLines } of [
      { name: "local", prefixLines: 1, nearbyLines: [1, 2] },
      { name: "full-file", prefixLines: 40, nearbyLines: [39, 40, 41] },
    ]) {
      await t.test(name, async () => {
        const prefix = "prefix\n".repeat(prefixLines);
        const before = prefix + original;
        await writeFile(file, before);
        const report = failureReport(
          await call(edit, {
            path: file,
            steps: [{ action: "replace", anchor: h(original, 2), lines: ["B"] }],
          }),
        );
        assert.equal(report.error, "ANCHOR_MISMATCH");
        assert.equal(report.publication, "NOT_PUBLISHED");
        const failure = report.failures?.[0];
        assert.ok(failure && "content" in failure);
        const replacement = failure.candidate;
        assert.equal(replacement, h(before, prefixLines + 2));
        assert.equal(failure.content, "b");
        const lines = splitLines(before);
        assert.deepEqual(
          report.candidateNeighborhoods?.flatMap(({ rows }) => rows),
          nearbyLines.map((line) => `${h(before, line)}${ROW_SEPARATOR}${lines[line - 1]}`),
        );
        assert.equal(report.omittedNeighborhoodRows, undefined);
        assert.deepEqual(await readFile(file), Buffer.from(before));
        await call(edit, {
          path: file,
          steps: [{ action: "replace", anchor: replacement, lines: ["B"] }],
        });
        assert.equal(await readFile(file, "utf8"), prefix + "a\nB\n");
      });
    }
  }));

test("shifted-anchor recovery keeps the read fallback for oversized candidates", async () =>
  withDir(async (dir) => {
    const oversized = "x".repeat(DEFAULT_OUTPUT_BUDGETS.fieldBytes);
    const original = `a\n${oversized}\n`;
    await writeFile(join(dir, "shift-large.txt"), `prefix\n${original}`);
    const edit = makeEditOverride(dir, DEFAULT_CONFIG);
    const report = failureReport(
      await call(edit, {
        path: "shift-large.txt",
        steps: [{ action: "replace", anchor: h(original, 2), lines: ["B"] }],
      }),
    );
    const failure = report.failures?.[0];
    assert.equal(failure?.result, "shifted");
    assert.ok("notShown" in failure);
    assert.match(
      failure.notShown,
      new RegExp(`exceeds ${formatByteSize(DEFAULT_OUTPUT_BUDGETS.fieldBytes)}`),
    );
    assert.match(report.next ?? "", /use read or grep/);
    assert.equal("content" in failure, false);
  }));

test("failed commands preserve mutation results and stay out of all main card renderers", async () =>
  withDir(async (dir) => {
    const commands: string[] = [];
    const executeTool: SessionCommand = async () => {
      return commandCompletion(
        {
          content: [{ type: "text", text: "command-only diagnostic\nCommand exited with code 7" }],
        },
        true,
      );
    };
    const fusion = createActionFusionScheduler((event) => commands.push(event.command));
    const cases = [
      {
        path: "edit.txt",
        run: async () => {
          const tool = makeEditOverride(dir, DEFAULT_CONFIG, fusion);
          const args = {
            path: "edit.txt",
            steps: [{ action: "append" as const, lines: ["after"] }],
          };
          const result = await callTool(
            tool,
            { ...args, then_run: { command: "check" } },
            { toolCallId: args.path, ctx: { ...{ cwd: dir }, executeTool } },
          );
          return {
            result,
            tool: tool.name,
            rendered: tool
              .renderResult(
                result,
                { expanded: true, isPartial: false },
                stubTheme as Theme,
                {
                  args,
                  state: {},
                  cwd: dir,
                  isError: false,
                  keyHint: (_key: string, description: string) => description,
                } as Parameters<typeof tool.renderResult>[3],
              )
              .render(120)
              .join("\n"),
          };
        },
        expected: "before\nafter\n",
      },
      {
        path: "replace.txt",
        run: async () => {
          const tool = makeReplaceTool(dir, DEFAULT_CONFIG, fusion);
          const args = {
            path: "replace.txt",
            replacements: [{ literal: true, find: "before", replace: "after" }],
          };
          const result = await callTool(
            tool,
            { ...args, then_run: { command: "check" } },
            { toolCallId: args.path, ctx: { ...{ cwd: dir }, executeTool } },
          );
          return {
            result,
            tool: tool.name,
            rendered: tool
              .renderResult(
                result,
                { expanded: true, isPartial: false },
                stubTheme as Theme,
                {
                  args,
                  state: {},
                  cwd: dir,
                  isError: false,
                  keyHint: (_key: string, description: string) => description,
                } as Parameters<typeof tool.renderResult>[3],
              )
              .render(120)
              .join("\n"),
          };
        },
        expected: "after\n",
      },
      {
        path: "write.txt",
        run: async () => {
          const tool = makeWriteOverride(dir, fusion);
          const args = { path: "write.txt", content: "after\n", mode: "overwrite" as const };
          const result = await callTool(
            tool,
            { ...args, then_run: { command: "check" } },
            { toolCallId: args.path, ctx: { ...{ cwd: dir }, executeTool } },
          );
          return {
            result,
            tool: tool.name,
            rendered: tool
              .renderResult(result, { expanded: true, isPartial: false }, stubTheme as Theme, {
                args,
                state: {},
                cwd: dir,
                toolCallId: args.path,
                invalidate() {},
                lastComponent: undefined,
                executionStarted: true,
                durationMs: undefined,
                outputPad: 1,
                keyText: () => "",
                keyHint: (_key, description) => description,
                argsComplete: true,
                isPartial: false,
                expanded: true,
                showImages: false,
                isError: false,
              })
              .render(120)
              .join("\n"),
          };
        },
        expected: "after\n",
      },
    ];
    for (const { path, run, expected } of cases) {
      await writeFile(join(dir, path), "before\n");
      const { result, rendered, tool } = await run();
      assert.equal("isError" in result, false);
      assert.ok(
        tool === "edit" ||
          tool === "replace" ||
          tool === "write" ||
          tool === "read" ||
          tool === "grep",
      );
      const report = detailsReport(result.details, tool);
      assert.equal(report?.publication, "PUBLISHED");
      const last = result.content.at(-1);
      assert.ok(last?.type === "text");
      assert.equal(report?.then_run?.status, "failed");
      assert.match(commandOutput(result) ?? "", /command-only diagnostic/);
      if (path !== "write.txt")
        assert.equal(typeof ("diff" in result.details ? result.details.diff : undefined), "string");
      assert.doesNotMatch(rendered, /command-only diagnostic|then_run:failed/);
      assert.equal(await readFile(join(dir, path), "utf8"), expected);
    }
    assert.deepEqual(
      commands,
      cases.flatMap(() => ["waiting", "waiting", "running", "failed"]),
    );
  }));

test("missing or directory targets → tools share path diagnostics without filesystem changes", async (t) => {
  await withDir(async (dir) => {
    const before = await readdir(dir);
    for (const target of [
      { name: "missing", path: "./missing.txt", code: "PATH_NOT_FOUND" },
      { name: "directory", path: ".", code: "NOT_REGULAR_FILE" },
    ] as const) {
      const path = target.path;
      const cases = [
        { tool: makeReadOverride(dir, DEFAULT_CONFIG), args: { path, anchors: true } },
        {
          tool: makeEditOverride(dir, DEFAULT_CONFIG),
          args: { path, steps: [{ action: "append", lines: ["changed"] }] },
        },
        {
          tool: makeReplaceTool(dir, DEFAULT_CONFIG),
          args: { path, replacements: [{ literal: true, find: "old", replace: "changed" }] },
        },
        { tool: makeWriteOverride(dir), args: { path, content: "changed", mode: "overwrite" } },
        ...(target.code === "PATH_NOT_FOUND"
          ? [
              {
                tool: makeGrepOverride(dir, DEFAULT_CONFIG),
                args: { path: [path], pattern: ["old"], literal: true, anchors: true },
              },
            ]
          : []),
      ];
      for (const { tool, args } of cases) {
        await t.test(`${tool.name}/${target.name}`, async () => {
          const report = failureReport(await callTool(tool, args), tool.name);
          assert.equal(report.error, target.code);
          assert.equal(report.message, PATH_ERROR_MESSAGES[target.code]);
          if (target.code === "PATH_NOT_FOUND") {
            assert.deepEqual(report.missing, [join(dir, "missing.txt").replaceAll("\\", "/")]);
            assert.equal(
              report.next,
              ERROR_DEFINITIONS.PATH_NOT_FOUND.next[
                tool.name === "write" ? "useCreate" : "default"
              ],
            );
          } else {
            assert.equal(report.missing, undefined);
            assert.equal(report.next, ERROR_DEFINITIONS.NOT_REGULAR_FILE.next.default);
          }
          assert.deepEqual(await readdir(dir), before);
        });
      }
    }
  });
});

test("text tools reject malformed UTF-8 and NUL bytes without rewriting source bytes", async () =>
  withDir(async (dir) => {
    const target = join(dir, "invalid-utf8.txt");
    const original = Buffer.from([0x61, 0x0a, 0xc3, 0x28, 0x0a]);
    await writeFile(target, original);
    for (const [tool, args] of [
      [makeReadOverride(dir, DEFAULT_CONFIG), { path: "invalid-utf8.txt", anchors: true }],
      [
        makeEditOverride(dir, DEFAULT_CONFIG),
        { path: "invalid-utf8.txt", steps: [{ action: "append", lines: ["x"] }] },
      ],
      [
        makeReplaceTool(dir, DEFAULT_CONFIG),
        { path: "invalid-utf8.txt", replacements: [{ literal: true, find: "a", replace: "b" }] },
      ],
    ] as const) {
      assert.equal(failureReport(await call(tool, args), tool.name).error, "UNSUPPORTED_ENCODING");
    }
    assert.deepEqual(await readFile(target), original);

    const nulTarget = join(dir, "nul.txt");
    const nulOriginal = Buffer.from([0x61, 0x00, 0x62]);
    await writeFile(nulTarget, nulOriginal);
    for (const [tool, args] of [
      [
        makeEditOverride(dir, DEFAULT_CONFIG),
        { path: "nul.txt", steps: [{ action: "append", lines: ["x"] }] },
      ],
      [
        makeReplaceTool(dir, DEFAULT_CONFIG),
        { path: "nul.txt", replacements: [{ literal: true, find: "a", replace: "b" }] },
      ],
    ] as const) {
      assert.equal(failureReport(await call(tool, args), tool.name).error, "UNSUPPORTED_TEXT");
    }
    assert.deepEqual(await readFile(nulTarget), nulOriginal);

    const nativeRead: any = await call(makeReadOverride(dir, DEFAULT_CONFIG), {
      path: "nul.txt",
      anchors: true,
    });
    assert.equal(nativeRead.content[0].text, "a\0b");

    const utf16Target = join(dir, "utf16.txt");
    await writeFile(utf16Target, Buffer.from([0xff, 0xfe, 0x49, 0x6c]));
    assert.equal(
      failureReport(
        await call(makeReadOverride(dir, DEFAULT_CONFIG), { path: "utf16.txt", anchors: true }),
        "read",
      ).error,
      "UNSUPPORTED_ENCODING",
    );
  }));

test("edit rejects embedded line terminators at its schema boundary", async () =>
  withDir(async (dir) => {
    const target = join(dir, "body.txt");
    await writeFile(target, "a\n");
    for (const line of ["x\ny", "x\ry"]) {
      await assert.rejects(
        call(makeEditOverride(dir, DEFAULT_CONFIG), {
          path: "body.txt",
          steps: [{ action: "append", lines: [line] }],
        }),
        rejectsArguments(),
      );
      assert.equal(await readFile(target, "utf8"), "a\n");
    }
  }));

test("edit rejects unwritable body lines before reading a missing target", async () =>
  withDir(async (dir) => {
    const target = join(dir, "missing.txt");
    const edit = makeEditOverride(dir, DEFAULT_CONFIG);
    const valid = { path: target, steps: [{ action: "append" as const, lines: ["ok"] }] };
    assert.deepEqual(edit.prepareArguments(valid), valid);
    for (const [line, expected] of [
      ["bad\0", rejectsArgument("steps[0].lines[1]", /NUL/)],
      ["\ud800", rejectsArgument("steps[0].lines[1]", /losslessly.*UTF-8/)],
    ] as const) {
      await assert.rejects(
        call(edit, { path: target, steps: [{ action: "append", lines: ["ok", line] }] }),
        expected,
      );
      await assert.rejects(readFile(target, "utf8"), { code: "ENOENT" });
    }
  }));

test("editing a BOM-prefixed file → publishes the changed bytes with the BOM intact", async () =>
  withDir(async (dir) => {
    const target = join(dir, "bom.txt");
    const source = "\ufeffguard\nold\n";
    const original = Buffer.from(source, "utf8");
    for (const line of [1, 2]) {
      await writeFile(target, original);
      const result = await call(makeEditOverride(dir, DEFAULT_CONFIG), {
        path: "bom.txt",
        steps: [{ action: "replace", anchor: h(source, line), lines: ["new"] }],
      });
      const expected = Buffer.from(line === 1 ? "\ufeffnew\nold\n" : "\ufeffguard\nnew\n", "utf8");
      assert.deepEqual(await readFile(target), expected);
      assert.equal(reportOf(result, "edit")?.publication, "PUBLISHED");
      assert.equal(reportOf(result, "edit")?.freshness, undefined);
    }
  }));

test("edit and replace reject NUL arguments without rewriting source bytes", async () =>
  withDir(async (dir) => {
    const target = join(dir, "output.txt");
    const original = Buffer.from("\ufeffbefore\r\n", "utf8");
    await writeFile(target, original);
    await assert.rejects(
      call(makeEditOverride(dir, DEFAULT_CONFIG), {
        path: "output.txt",
        steps: [{ action: "append", lines: ["bad\0text"] }],
      }),
      rejectsArgument("steps[0].lines[0]", /NUL/),
    );
    assert.deepEqual(await readFile(target), original);
    await assert.rejects(
      call(makeReplaceTool(dir, DEFAULT_CONFIG), {
        path: "output.txt",
        replacements: [{ literal: true, find: "before", replace: "bad\0text" }],
      }),
      rejectsArgument("replacements[0].replace", /NUL/),
    );
    assert.deepEqual(await readFile(target), original);
  }));

test("failed steps return candidate code for a verified fused retry", async () =>
  withDir(async (dir) => {
    const original = Array.from({ length: 14 }, (_, index) => `line-${index + 1}`);
    original[4] = "if (!fusion) throw new Error();";
    original[5] = "const absolutePath = canonicalPath(cwd, path);";
    const before = `prefix\n${original.join("\n")}\n`;
    const file = join(dir, "candidate.txt");
    await writeFile(file, before);
    let commands = 0;
    const executeTool: SessionCommand = async () => {
      commands++;
      return commandCompletion({ content: [{ type: "text", text: "checked" }] });
    };
    const fusion = createActionFusionScheduler(() => {});
    const edit = makeEditOverride(dir, DEFAULT_CONFIG, fusion);
    const stale = h(original.join("\n"), 5);
    const stable = h(before, 12);
    const candidate = h(before, 6);
    const report = failureReport(
      await callTool(
        edit,
        {
          path: file,
          steps: [
            { action: "insert_after", anchor: stale, lines: ["const hashLen = 4;"] },
            { action: "replace", anchor: stable, lines: ["changed"] },
          ],
          then_run: { command: "check" },
        },
        { toolCallId: "failed", ctx: { ...{ cwd: dir }, executeTool } },
      ),
    );
    assert.equal(report.then_run?.status, "skipped");
    assert.equal(report.publication, "NOT_PUBLISHED");
    const failure = report.failures?.[0];
    assert.ok(failure && "content" in failure);
    assert.equal(failure.field, "steps[0].anchor");
    assert.equal(failure.cited, stale);
    assert.equal(failure.candidate, candidate);
    assert.equal(failure.content, original[4]);
    const lines = splitLines(before);
    assert.deepEqual(
      report.candidateNeighborhoods?.flatMap(({ rows }) => rows),
      [3, 4, 5, 7, 8, 9].map((line) => `${h(before, line)}${ROW_SEPARATOR}${lines[line - 1]}`),
    );
    assert.equal(report.omittedFailures, undefined);
    assert.equal(await readFile(file, "utf8"), before);
    assert.equal(commands, 0);
    await callTool(
      edit,
      {
        path: file,
        steps: [
          {
            action: "insert_after",
            anchor: failure.candidate,
            lines: ["const hashLen = 4;"],
          },
          { action: "replace", anchor: stable, lines: ["changed"] },
        ],
        then_run: { command: "check" },
      },
      { toolCallId: "retry", ctx: { ...{ cwd: dir }, executeTool } },
    );
    const expected = splitLines(before);
    expected[11] = "changed";
    expected.splice(6, 0, "const hashLen = 4;");
    assert.equal(await readFile(file, "utf8"), `${expected.join("\n")}\n`);
    assert.equal(commands, 1);
  }));

test("ambiguous candidates include distinguishing neighborhoods for a verified retry", async () =>
  withDir(async (dir) => {
    const lines = Array.from({ length: 20 }, (_, index) => `line-${index + 1}`);
    lines[3] = "function primary() {";
    lines[4] = "  return value;";
    lines[13] = "function secondary() {";
    lines[14] = "  return value;";
    const before = lines.join("\n") + "\n";
    const file = join(dir, "ambiguous.txt");
    await writeFile(file, before);
    const edit = makeEditOverride(dir, DEFAULT_CONFIG);
    const report = failureReport(
      await call(edit, {
        path: file,
        steps: [
          {
            action: "replace",
            anchor: h("header\n  return value;\n", 2),
            lines: ["  return updated;"],
          },
        ],
      }),
    );
    assert.equal(report.failures?.[0].result, "ambiguous");
    assert.deepEqual(report.failures?.[0].candidates, [h(before, 5), h(before, 15)]);
    assert.deepEqual(
      report.candidateNeighborhoods?.map((group) => group.lines),
      ["2-8", "12-18"],
    );
    const context = report.candidateNeighborhoods?.flatMap((group) => group.rows).join("\n") ?? "";
    assert.ok(context.includes(`${h(before, 4)}${ROW_SEPARATOR}function primary() {`));
    assert.ok(context.includes(`${h(before, 14)}${ROW_SEPARATOR}function secondary() {`));
    assert.equal(anchorLine(context, 5), h(before, 5));
    assert.equal(await readFile(file, "utf8"), before);
    await call(edit, {
      path: file,
      steps: [{ action: "replace", anchor: anchorLine(context, 15), lines: ["  return updated;"] }],
    });
    lines[14] = "  return updated;";
    assert.equal(await readFile(file, "utf8"), lines.join("\n") + "\n");
  }));

test("schema-invalid bodies reject before anchor verification; retries revalidate", async () =>
  withDir(async (dir) => {
    const before = "a\nb\nc\n";
    const file = join(dir, "checks.txt");
    await writeFile(file, before);
    const edit = makeEditOverride(dir, DEFAULT_CONFIG);
    const stable = h(before, 1);
    for (const operation of [
      { action: "replace", anchor: stable, lines: ["bad\nline"] },
      { action: "append", lines: ["bad\nline"] },
    ]) {
      for (const laterAnchor of [h(before, 2), "2#XXXX"]) {
        await assert.rejects(
          call(edit, {
            path: file,
            steps: [operation, { action: "replace", anchor: laterAnchor, lines: ["B"] }],
          }),
          (error: Error) => {
            rejectsArguments()(error);
            const report = argumentError(error);
            assert.equal(report.failures, undefined);
            return true;
          },
        );
        assert.equal(await readFile(file, "utf8"), before);
      }
    }
    const rejected = failureReport(
      await call(edit, {
        path: file,
        steps: [
          { action: "replace", anchor: stable, lines: ["A"] },
          { action: "delete", anchor: h(before, 2), end: "3#ZZZZ" },
        ],
      }),
    );
    assert.equal(rejected.failures?.[0].field, "steps[1].end");
    assert.equal(rejected.failures?.[0].cited, "3#ZZZZ");
    assert.equal(await readFile(file, "utf8"), before);
    await writeFile(file, "changed\nb\nc\n");
    const retry = failureReport(
      await call(edit, {
        path: file,
        steps: [
          { action: "replace", anchor: stable, lines: ["A"] },
          { action: "replace", anchor: "3#ZZZZ", lines: ["B"] },
        ],
      }),
    );
    assert.deepEqual(
      retry.failures?.map(({ field, cited }) => ({ field, cited })),
      [
        { field: "steps[0].anchor", cited: stable },
        { field: "steps[1].anchor", cited: "3#ZZZZ" },
      ],
    );
    assert.equal(await readFile(file, "utf8"), "changed\nb\nc\n");
  }));

test("failed batches over forty steps → report every failed anchor and its candidate content", async () =>
  withDir(async (dir) => {
    const original = "a\ntarget\nz\n";
    const before = `prefix\n${original}`;
    const file = join(dir, "many-checks.txt");
    await writeFile(file, before);
    const steps = Array.from({ length: 45 }, () => ({
      action: "replace",
      anchor: h(original, 2),
      lines: ["changed"],
    }));
    const report = failureReport(
      await call(makeEditOverride(dir, DEFAULT_CONFIG), { path: file, steps }),
    );
    assert.equal(report.failures?.length, 45);
    assert.equal(report.omittedFailures, undefined);
    assert.deepEqual(
      report.failures?.map((failure) => failure.field),
      steps.map((_, index) => `steps[${index}].anchor`),
    );
    assert.ok(
      report.failures?.every(
        (failure) =>
          "content" in failure &&
          failure.candidate === h(before, 3) &&
          failure.content === "target",
      ),
    );
    assert.equal(await readFile(file, "utf8"), before);
  }));

test("unique candidate content is independent of oversized neighboring rows", async () =>
  withDir(async (dir) => {
    const original = "header\ntarget\ntail\n";
    const before = `header\n${"x".repeat(DEFAULT_OUTPUT_BUDGETS.blockBytes + 1)}\ntarget\ntail\n`;
    const file = join(dir, "fallback.txt");
    await writeFile(file, before);
    const report = failureReport(
      await call(makeEditOverride(dir, DEFAULT_CONFIG), {
        path: file,
        steps: [{ action: "replace", anchor: h(original, 2), lines: ["updated"] }],
      }),
    );
    const failure = report.failures?.[0];
    assert.ok(failure && "content" in failure);
    const { candidate, content } = failure;
    assert.equal(candidate, h(before, 3));
    assert.equal(content, "target");
    assert.deepEqual(
      report.candidateNeighborhoods?.flatMap(({ rows }) => rows),
      [`${h(before, 1)}${ROW_SEPARATOR}header`, `${h(before, 4)}${ROW_SEPARATOR}tail`],
    );
    assert.equal(report.omittedNeighborhoodRows, 1);
    assert.equal(report.omittedFailures, undefined);
    assert.deepEqual(await readFile(file), Buffer.from(before));
    await call(makeEditOverride(dir, DEFAULT_CONFIG), {
      path: file,
      steps: [{ action: "replace", anchor: candidate, lines: ["updated"] }],
    });
    assert.equal(await readFile(file, "utf8"), before.replace("target", "updated"));
  }));

test("standalone CR replacements remain visible in diffs and exact in file bytes", async () =>
  withDir(async (dir) => {
    const file = join(dir, "cr.txt");
    for (const [before, find, replacement] of [
      ["a\rb\n", "\r", "\n"],
      ["a\rb\n", "\r", "␍"],
    ]) {
      await writeFile(file, before);
      const result = await call(makeReplaceTool(dir, DEFAULT_CONFIG), {
        path: file,
        replacements: [{ find, replace: replacement, literal: false }],
      });
      assert.equal(await readFile(file, "utf8"), before.replaceAll(find, replacement));
      assert.match(result.details.diff, /^-1 a␍/m);
      assert.match(result.details.diff, /^\+1 a/m);
      assert.ok(!result.details.diff.includes("\r"));
    }
  }));

test("shifted unique candidate → displays standalone CR without altering its anchor", async () =>
  withDir(async (dir) => {
    const file = join(dir, "cr.txt");
    const before = "remove\na\rb\n";
    await writeFile(file, before);
    await call(makeEditOverride(dir, DEFAULT_CONFIG), {
      path: file,
      steps: [{ action: "delete", anchor: h(before, 1) }],
    });
    assert.equal(await readFile(file, "utf8"), "a\rb\n");
    const report = failureReport(
      await call(makeEditOverride(dir, DEFAULT_CONFIG), {
        path: file,
        steps: [{ action: "delete", anchor: h(before, 2) }],
      }),
    );
    const failure = report.failures?.[0];
    assert.ok(failure && "content" in failure);
    assert.equal(failure.candidate, h("a\rb\n", 1));
    assert.equal(failure.content, "a␍b");
  }));

test("edit receives multiple wrong-length anchors → reports each location with one recovery hint", async () =>
  withDir(async (dir) => {
    const text = "first\nsecond\n";
    const file = join(dir, "f.txt");
    await writeFile(file, text);
    const { hashLen } = DEFAULT_CONFIG;
    const edit = makeEditOverride(dir, DEFAULT_CONFIG);
    const anchor = h(text, 1);
    const short = h(text, 2).slice(0, -2);
    const args = {
      path: "f.txt",
      steps: [
        { action: "replace", anchor, end: short, lines: ["x"] },
        { action: "delete", anchor: short },
      ],
    };

    await assert.rejects(call(edit, args), (error: Error) => {
      rejectsArgument("steps[0].end")(error);
      rejectsArgument("steps[1].anchor")(error);
      const issues = argumentError(error).issues;
      assert.deepEqual(
        issues.map((issue) => issue.field),
        ["steps[0].end", "steps[1].anchor"],
      );
      assert.equal(issues.filter((issue) => issue.fix?.includes("Read or grep")).length, 1);
      assert.match(error.message, new RegExp(`${hashLen - 2} hash characters`));
      assert.match(error.message, new RegExp(`hashLen.*${hashLen}`));
      return true;
    });
    assert.equal(await readFile(file, "utf8"), text);
  }));

test("Pi-converted single-object steps execute as a canonical array", async () =>
  withDir(async (dir) => {
    const file = join(dir, "converted.txt");
    const original = "first\nsecond\n";
    await writeFile(file, original);
    const edit = makeEditOverride(dir, DEFAULT_CONFIG);
    const operation = { action: "replace", anchor: h(original, 2), lines: ["SECOND"] };
    const args = validateToolArguments(edit as any, {
      type: "toolCall",
      id: "converted",
      name: "edit",
      arguments: { path: "converted.txt", steps: operation },
    });
    assert.deepEqual(args.steps, [operation]);
    await call(edit, args);
    assert.equal(await readFile(file, "utf8"), "first\nSECOND\n");
  }));

test("unresolved snapshot rows support direct retry and revalidate after further changes", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "recover.txt");
    const observed = "\uFEFFguard\r\ntarget = old\r\n中文 literal \\n\\0\r\n";
    const current = observed.replace("old", "pending");
    await writeFile(file, current);
    const edit = makeEditOverride(dir, DEFAULT_CONFIG);
    const report = failureReport(
      await call(edit, {
        path: "recover.txt",
        steps: [{ action: "replace", anchor: h(observed, 2), lines: ["target = new"] }],
      }),
    );
    const failure = report.failures?.[0];
    assert.ok(failure && "observed" in failure);
    const diagnostic = failure.observed;
    assert.match(diagnostic, /^2#[0-9A-Z]+§target = pending$/);
    assert.deepEqual(await readFile(file), Buffer.from(current));
    const retryAnchor = anchorLine(diagnostic, 2);
    const changedAgain = current.replace("pending", "other");
    await writeFile(file, changedAgain);
    const retry = failureReport(
      await call(edit, {
        path: "recover.txt",
        steps: [{ action: "replace", anchor: retryAnchor, lines: ["target = new"] }],
      }),
    );
    assert.equal(retry.error, "ANCHOR_MISMATCH");
    assert.deepEqual(await readFile(file), Buffer.from(changedAgain));
    await writeFile(file, current);
    await call(edit, {
      path: "recover.txt",
      steps: [{ action: "replace", anchor: retryAnchor, lines: ["target = new"] }],
    });
    assert.deepEqual(await readFile(file), Buffer.from(observed.replace("old", "new")));
  });
});
test("unresolved oversized and out-of-range rows require more context without partial anchors", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "recover.txt");
    const current =
      "界".repeat(Math.ceil(DEFAULT_OUTPUT_BUDGETS.fieldBytes / Buffer.byteLength("界"))) + "\n";
    await writeFile(file, current);
    const edit = makeEditOverride(dir, DEFAULT_CONFIG);
    for (const anchor of [h("old\n", 1), "99#XXXX"]) {
      const report = failureReport(
        await call(edit, {
          path: "recover.txt",
          steps: [{ action: "replace", anchor, lines: ["new"] }],
        }),
      );
      assert.match(report.next ?? "", /read or grep/);
      const failure = report.failures?.[0];
      assert.equal(failure?.result, "unresolved");
      assert.ok("notShown" in failure);
      assert.equal("observed" in failure, false);
      assert.equal(
        failure.notShown,
        anchor.startsWith("99#")
          ? "cited line is out of range"
          : `row exceeds ${formatByteSize(DEFAULT_OUTPUT_BUDGETS.fieldBytes)}`,
      );
      assert.deepEqual(await readFile(file), Buffer.from(current));
    }
  });
});

test("edit rejects impossible checksum characters before accessing the file", async () =>
  withDir(async (dir) => {
    const tool = makeEditOverride(dir, DEFAULT_CONFIG);
    for (const char of ["I", "L", "O", "U"]) {
      await assert.rejects(
        call(tool, {
          path: "missing.txt",
          steps: [{ action: "delete", anchor: `1#${char.repeat(DEFAULT_CONFIG.hashLen)}` }],
        }),
        rejectsArguments(),
      );
    }
  }));

test("ambiguous failure lists and neighborhoods select the same first eight candidates", async () =>
  withDir(async (dir) => {
    const positions = [4, 14, 24, 34, 44, 54, 64, 74, 84];
    const lines = Array.from({ length: 90 }, (_, index) => `line-${index + 1}`);
    for (const position of positions) lines[position - 1] = "target";
    const text = lines.join("\n");
    await writeFile(join(dir, "candidates.txt"), text);
    const tool = makeEditOverride(dir, DEFAULT_CONFIG);
    const report = failureReport(
      await call(tool, {
        path: "candidates.txt",
        steps: [{ action: "delete", anchor: `200#${computeLineHash(200, "target", 4)}` }],
      }),
    );
    const failure = report.failures?.[0];
    assert.equal(failure?.result, "ambiguous");
    assert.equal(failure.omittedCandidates, 1);
    assert.deepEqual(
      failure.candidates,
      positions.slice(0, 8).map((position) => h(text, position)),
    );
    const rows = report.candidateNeighborhoods?.flatMap((group) => group.rows) ?? [];
    for (const position of positions.slice(0, 8))
      assert.ok(rows.includes(`${h(text, position)}${ROW_SEPARATOR}target`));
    assert.ok(!JSON.stringify(report).includes(h(text, 84)));
    assert.equal(await readFile(join(dir, "candidates.txt"), "utf8"), text);
  }));

test("edit verification → uses the supplied hash length", async () =>
  withDir(async (dir) => {
    const edit = makeEditOverride(dir, { ...DEFAULT_CONFIG, hashLen: 6 });
    await writeFile(join(dir, "registered.txt"), "before\n");
    const result = await call(edit, {
      path: "registered.txt",
      steps: [
        {
          action: "replace",
          anchor: `1#${computeLineHash(1, "before", 6)}`,
          lines: ["after"],
        },
      ],
    });
    assert.equal(result.isError, undefined);
    assert.equal(await readFile(join(dir, "registered.txt"), "utf8"), "after\n");
  }));
