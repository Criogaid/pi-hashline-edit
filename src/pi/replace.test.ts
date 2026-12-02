import { commandCompletion, commandOutput, type SessionCommand } from "./action-fusion.testing.ts";
import { rejectsArgument, rejectsArguments } from "./argument-error.testing.ts";
/** Tool-level replace contracts: byte preservation, matching, and failures. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { makeReplaceTool } from "./tool-factories.testing.ts";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { callTool } from "./tool-call.testing.ts";
import { createActionFusionScheduler } from "./action-fusion.ts";
import { runAlone } from "./mutation-runner.ts";
import { DEFAULT_CONFIG } from "./tool-factories.testing.ts";
import { reportOf } from "./report.ts";
import { outputBudgetsFor } from "./budgets.ts";

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "hl-replace-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const call = (tool: any, params: any) => callTool(tool, params, { toolCallId: "0" });

const stubTheme = { fg: (_k: string, s: string) => s, bold: (s: string) => s } as Theme;

// renderResult delegates to pi's renderDiff, which reads the global TUI theme
// singleton — initialize it once for this test process (watcher off by default).
initTheme();

test("replace rejects invalid rule shapes → precise fields and no publication or commands", async () =>
  withDir(async (dir) => {
    const path = join(dir, "f.txt");
    await writeFile(path, "old\n");
    let commands = 0;
    const executeTool: SessionCommand = async () => {
      commands++;
      return commandCompletion({ content: [] });
    };
    const fusion = createActionFusionScheduler(() => {});
    const rule = { literal: true, find: "old", replace: "new" };
    for (const schedule of [runAlone, fusion]) {
      const tool = makeReplaceTool(dir, DEFAULT_CONFIG, schedule);
      for (const [args, field, reason] of [
        [{ find: "old", replace: "new" }, "replacements", /required/],
        [{ replacements: [] }, "replacements", /./],
        [{ replacements: [rule], find: "old" }, "find", /not allowed/],
        [{ replacements: JSON.stringify([rule]) }, "replacements[0]", /object/],
        ...[1, null, false].map(
          (maxMatches) =>
            [
              { replacements: [{ ...rule, maxMatches }] },
              "replacements[0].maxMatches",
              /not allowed/,
            ] as const,
        ),
        [{ path: "", replacements: [rule] }, "path", /./],
        [{ replacements: [{ ...rule, find: "" }] }, "replacements[0].find", /./],
      ] as const) {
        await assert.rejects(
          callTool(
            tool,
            {
              path,
              ...args,
              ...(schedule !== runAlone ? { then_run: { command: "check" } } : {}),
            },
            { ctx: { cwd: dir, executeTool } },
          ),
          rejectsArgument(field, reason),
        );
        assert.equal(await readFile(path, "utf8"), "old\n");
      }
    }
    assert.equal(commands, 0);
  }));

test("replace rules omit literal or retain regex → reject before publication and fused commands", async () =>
  withDir(async (dir) => {
    const path = join(dir, "f.txt");
    await writeFile(path, "old\n");
    let commands = 0;
    const executeTool: SessionCommand = async () => {
      commands++;
      return commandCompletion({ content: [] });
    };
    const tool = makeReplaceTool(
      dir,
      DEFAULT_CONFIG,
      createActionFusionScheduler(() => {}),
    );
    for (const [rule, field, reason] of [
      [{ find: "old", replace: "new" }, "literal", /required/],
      [{ find: "old", replace: "new", literal: true, regex: true }, "regex", /not allowed/],
      [{ find: "old", replace: "new", literal: true, regex: false }, "regex", /not allowed/],
    ] as const) {
      await assert.rejects(
        callTool(
          tool,
          {
            path,
            replacements: [{ find: "old", literal: true, replace: "first" }, rule],
            then_run: { command: "check" },
          },
          { ctx: { cwd: dir, executeTool } },
        ),
        rejectsArgument(`replacements[1].${field}`, reason),
      );
      assert.equal(await readFile(path, "utf8"), "old\n");
    }
    assert.equal(commands, 0);
  }));

test("replace rejects unwritable text and invalid regex before reading a missing target", async () =>
  withDir(async (dir) => {
    const file = join(dir, "missing.txt");
    const tool = makeReplaceTool(dir, DEFAULT_CONFIG);
    for (const [rule, expected] of [
      [
        { literal: true, find: "x", replace: "\0" },
        rejectsArgument("replacements[0].replace", /NUL/),
      ],
      [
        { literal: true, find: "x", replace: "\ud800" },
        rejectsArgument("replacements[0].replace", /losslessly.*UTF-8/),
      ],
      [
        { find: "(", replace: "x", literal: false },
        rejectsArgument("replacements[0].find", /Invalid regular expression/i),
      ],
    ] as const) {
      await assert.rejects(callTool(tool, { path: file, replacements: [rule] }), expected);
      await assert.rejects(readFile(file, "utf8"), { code: "ENOENT" });
    }
  }));

test("replace literal: replaces all occurrences", async () => {
  await withDir(async (dir) => {
    const f = join(dir, "f.txt");
    await writeFile(f, "foo bar foo baz foo\n");
    const r: any = await call(makeReplaceTool(dir, DEFAULT_CONFIG), {
      path: "f.txt",
      replacements: [{ literal: true, find: "foo", replace: "qux" }],
    });
    assert.equal(r.isError, undefined);
    assert.equal(await readFile(f, "utf-8"), "qux bar qux baz qux\n");
    assert.equal(reportOf(r, "replace")?.matches, 3);
  });
});

test("literal multiline replace matches LF and CRLF while retaining local separators", async () =>
  withDir(async (dir) => {
    const file = join(dir, "mixed.txt");
    await writeFile(file, "\uFEFFhead\r\nold\r\none\r\nmid\nold\none\nend\r\n");
    const result: any = await call(makeReplaceTool(dir, DEFAULT_CONFIG), {
      path: "mixed.txt",
      replacements: [{ literal: true, find: "old\none", replace: "NEW\nX" }],
    });
    assert.equal(reportOf(result, "replace")?.matches, 2);
    assert.equal(await readFile(file, "utf8"), "\uFEFFhead\r\nNEW\r\nX\r\nmid\nNEW\nX\nend\r\n");
    await call(makeReplaceTool(dir, DEFAULT_CONFIG), {
      path: "mixed.txt",
      replacements: [{ literal: true, find: "NEW\r\nX", replace: "done" }],
    });
    assert.equal(await readFile(file, "utf8"), "\uFEFFhead\r\ndone\r\nmid\ndone\nend\r\n");
  }));

test("both replacement modes preserve each matched separator", async () =>
  withDir(async (dir) => {
    const file = join(dir, "mixed.txt");
    for (const literal of [true, false]) {
      await writeFile(file, "a\r\nb\nc\r\ntail\n");
      await call(makeReplaceTool(dir, DEFAULT_CONFIG), {
        path: "mixed.txt",
        replacements: [{ find: "a\nb\nc", replace: "x\ny\nz\nextra", literal }],
      });
      assert.equal(await readFile(file, "utf8"), "x\r\ny\nz\nextra\r\ntail\n");
    }
  }));

test("literal replacement uses one LF view and preserves raw bytes across query styles", async () =>
  withDir(async (dir) => {
    const file = join(dir, "f.txt");
    for (const find of ["a\nb\nc", "a\r\nb\r\nc", "a\r\nb\nc"]) {
      const before = "\uFEFFhead\r\na\r\nb\nc\rtail";
      await writeFile(file, before);
      const result = await call(makeReplaceTool(dir, DEFAULT_CONFIG), {
        path: file,
        replacements: [{ literal: true, find, replace: find }],
      });
      assert.equal(await readFile(file, "utf8"), before);
      assert.equal(reportOf(result, "replace")?.matches, 1);
      assert.equal(reportOf(result, "replace")?.publication, "NOT_PUBLISHED");
    }
    for (const [before, find, replacement, expected] of [
      ["a\r\nb", "a", "A\nextra", "A\r\nextra\r\nb"],
      ["a\nb", "a\r\nb", "A\r\nB", "A\nB"],
      ["a\r\nb", "\n", "", "ab"],
      ["a\r\nb", "\n", "\n", "a\r\nb"],
      ["a\rb\r\r\nc", "a\rb\r\r\nc", "x\ry\r\r\nz", "x\ry\r\r\nz"],
    ]) {
      await writeFile(file, before);
      await call(makeReplaceTool(dir, DEFAULT_CONFIG), {
        path: file,
        replacements: [{ literal: true, find, replace: replacement }],
      });
      assert.equal(await readFile(file, "utf8"), expected);
    }
  }));

test("mixed literal and regex batches share raw offsets after CRLF normalization", async () =>
  withDir(async (dir) => {
    const file = join(dir, "f.txt");
    await writeFile(file, "😀\r\na\r\nb\r\nc");
    await call(makeReplaceTool(dir, DEFAULT_CONFIG), {
      path: file,
      replacements: [
        { literal: true, find: "a\nb", replace: "A\nB" },
        { find: "(c)$", replace: "$1!", literal: false },
      ],
    });
    assert.equal(await readFile(file, "utf8"), "😀\r\nA\r\nB\r\nc!");
    const before = await readFile(file, "utf8");
    const failed = await call(makeReplaceTool(dir, DEFAULT_CONFIG), {
      path: file,
      replacements: [
        { literal: true, find: "A\nB", replace: "x" },
        { find: "\\nB", replace: "y", literal: false },
      ],
    });
    assert.equal(failed.isError, true);
    assert.equal(reportOf(failed, "replace")?.error, "OVERLAPPING_MATCHES");
    assert.deepEqual(reportOf(failed, "replace")?.conflict, ["replacements[0]", "replacements[1]"]);
    assert.equal(reportOf(failed, "replace")?.line, 2);
    assert.ok(reportOf(failed, "replace")?.next);
    assert.equal(await readFile(file, "utf8"), before);
  }));

test("replace literal: $ in replacement stays literal (no expansion)", async () => {
  await withDir(async (dir) => {
    const f = join(dir, "f.txt");
    await writeFile(f, "cost: $5 here\n");
    const r: any = await call(makeReplaceTool(dir, DEFAULT_CONFIG), {
      path: "f.txt",
      replacements: [{ literal: true, find: "$5", replace: "$1|$<name>|$&|$$" }],
    });
    assert.equal(r.isError, undefined);
    assert.equal(await readFile(f, "utf-8"), "cost: $1|$<name>|$&|$$ here\n");
  });
});

test("valid replace flags → publish all matches in the requested mode", async () =>
  withDir(async (dir) => {
    const path = join(dir, "f.txt");
    const tool = makeReplaceTool(dir, DEFAULT_CONFIG);
    for (const { flag, literal, find, before, after } of [
      { flag: "i", literal: true, find: "foo", before: "Foo fOo FOO\n", after: "X X X\n" },
      { flag: "g", literal: false, find: "foo", before: "foo FOO foo\n", after: "X FOO X\n" },
      { flag: "s", literal: false, find: "a.b", before: "a\nb a\nb\n", after: "X X\n" },
    ]) {
      await writeFile(path, before);
      const result = await callTool(tool, {
        path,
        replacements: [{ literal, find, flags: flag, replace: "X" }],
      });
      assert.equal(reportOf(result, "replace")?.publication, "PUBLISHED", flag);
      assert.equal(await readFile(path, "utf8"), after, flag);
    }
  }));

test("replace aborts catastrophic regex without blocking the event loop or publishing", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "f.txt");
    const before = `${"a".repeat(30)}!`;
    await writeFile(file, before);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 100);
    const start = performance.now();
    try {
      const failed = await callTool(
        makeReplaceTool(dir, DEFAULT_CONFIG),
        { path: file, replacements: [{ find: "^(a+)+$", replace: "x", literal: false }] },
        { toolCallId: "abort", signal: controller.signal, ctx: { cwd: dir } },
      );
      assert.equal(failed.isError, true);
      assert.equal(reportOf(failed, "replace")?.error, "OPERATION_ABORTED");
      assert.equal(reportOf(failed, "replace")?.publication, "NOT_PUBLISHED");
      assert.ok(performance.now() - start < 2000);
      assert.equal(await readFile(file, "utf8"), before);
    } finally {
      clearTimeout(timer);
    }
  });
});
test("replace times out catastrophic regex at the configured limit without publishing", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "f.txt");
    const before = `${"a".repeat(35)}!`;
    await writeFile(file, before);
    const config = { ...DEFAULT_CONFIG, replace: { regexTimeoutMs: 1_000 } };
    const failed = await call(makeReplaceTool(dir, config), {
      path: file,
      replacements: [{ find: "^(a+)+$", replace: "x", literal: false }],
    });
    assert.equal(failed.isError, true);
    assert.equal(reportOf(failed, "replace")?.error, "REGEX_TIMEOUT");
    assert.equal(reportOf(failed, "replace")?.timeoutMs, config.replace.regexTimeoutMs);
    assert.equal(reportOf(failed, "replace")?.publication, "NOT_PUBLISHED");
    assert.equal(await readFile(file, "utf8"), before);
  });
});

test("replace regex: capture groups in replacement", async () => {
  await withDir(async (dir) => {
    const f = join(dir, "f.txt");
    await writeFile(f, "name: alice\nname: bob\n");
    await call(makeReplaceTool(dir, DEFAULT_CONFIG), {
      path: "f.txt",
      replacements: [{ find: "name: (\\w+)", replace: "user: $1", literal: false }],
    });
    assert.equal(await readFile(f, "utf-8"), "user: alice\nuser: bob\n");
  });
});

test("replace regex: multiline flag matches line-anchored pattern", async () => {
  await withDir(async (dir) => {
    const f = join(dir, "f.txt");
    await writeFile(f, "a\nb\nc\n");
    // without `m`, ^a$ wouldn't match (a isn't at end of string); with `m` it does
    await call(makeReplaceTool(dir, DEFAULT_CONFIG), {
      path: "f.txt",
      replacements: [{ find: "^a$", replace: "A", literal: false, flags: "m" }],
    });
    assert.equal(await readFile(f, "utf-8"), "A\nb\nc\n");
  });
});

test("replace finds no matches → returns failure and leaves file untouched", async () => {
  await withDir(async (dir) => {
    const f = join(dir, "f.txt");
    await writeFile(f, "a\nb\n");
    const failed = await call(makeReplaceTool(dir, DEFAULT_CONFIG), {
      path: "f.txt",
      replacements: [{ literal: true, find: "zzz", replace: "y" }],
    });
    assert.equal(failed.isError, true);
    assert.equal(reportOf(failed, "replace")?.error, "NO_MATCH");
    assert.deepEqual(reportOf(failed, "replace")?.unmatched, ["replacements[0]"]);
    assert.equal(reportOf(failed, "replace")?.publication, "NOT_PUBLISHED");
    assert.equal(await readFile(f, "utf-8"), "a\nb\n", "file untouched on 0-match failure");
  });
});

test("replace unmatched rules exceed the diagnostic block → reports the fitting prefix and omission count", async () => {
  await withDir(async (dir) => {
    const path = "f.txt";
    const file = join(dir, path);
    const before = "original\n";
    await writeFile(file, before);
    const budget = outputBudgetsFor(8_192);
    const tool = makeReplaceTool(dir, DEFAULT_CONFIG, undefined, () => budget);
    const ruleNames = Array.from({ length: 128 }, (_, index) => `replacements[${index}]`);

    for (const literal of [true, false]) {
      const failed = await callTool(tool, {
        path,
        replacements: ruleNames.map((_, index) => ({
          literal,
          find: `missing-${index}`,
          replace: "new",
        })),
      });
      assert.equal(failed.isError, true);
      const report = reportOf({ content: failed.content }, "replace");
      assert.equal(report?.error, "NO_MATCH");
      assert.equal(report.publication, "NOT_PUBLISHED");
      assert.equal(await readFile(file, "utf8"), before);
      const { unmatched } = report;
      const bytes = Buffer.byteLength(JSON.stringify(unmatched));
      assert.ok(
        bytes <= budget.blockBytes,
        `Unmatched list is ${bytes} bytes; budget is ${budget.blockBytes}`,
      );
      assert.deepEqual(unmatched, ruleNames.slice(0, unmatched.length));
      assert.ok(
        Buffer.byteLength(JSON.stringify(ruleNames.slice(0, unmatched.length + 1))) >
          budget.blockBytes,
      );
      assert.equal(report.omittedUnmatched, ruleNames.length - unmatched.length);
    }
  });
});

test("replace: count-but-no-net-change does not rewrite and reports it", async () => {
  await withDir(async (dir) => {
    const f = join(dir, "f.txt");
    await writeFile(f, "xx\n");
    // $& = whole match = "x", so the text is unchanged despite 2 matches
    const r: any = await call(makeReplaceTool(dir, DEFAULT_CONFIG), {
      path: "f.txt",
      replacements: [{ find: "x", replace: "$&", literal: false }],
    });
    assert.equal(r.isError, undefined);
    assert.equal(await readFile(f, "utf-8"), "xx\n");
    assert.equal(reportOf(r, "replace")?.publication, "NOT_PUBLISHED");
    assert.equal(reportOf(r, "replace")?.matches, 2);
    assert.equal(r.details.diff, "");
  });
});

test("multiline replacement → preserves the surrounding file text", async () => {
  await withDir(async (dir) => {
    const f = join(dir, "f.txt");
    await writeFile(f, "a\nb\nc\n");
    await call(makeReplaceTool(dir, DEFAULT_CONFIG), {
      path: "f.txt",
      replacements: [{ literal: true, find: "b", replace: "B1\nB2" }],
    });
    assert.equal(await readFile(f, "utf-8"), "a\nB1\nB2\nc\n");
  });
});

test("replace header retains the rule count when a long path wraps", () => {
  const tool = makeReplaceTool(process.cwd(), DEFAULT_CONFIG);
  const args = {
    path: "x".repeat(68),
    replacements: [
      { literal: true, find: "first", replace: "second" },
      { literal: true, find: "third", replace: "fourth" },
    ],
  };
  const header = tool.renderCall(args, stubTheme, {
    state: {},
  } as Parameters<typeof tool.renderCall>[2]);
  assert.match(header.render(120).join("\n"), /2 rules/);
  assert.match(header.render(80).join("\n"), /2\s+rules/);
});

test("replacement batches → evaluate every rule against one snapshot", async () =>
  withDir(async (dir) => {
    const file = join(dir, "batch.txt");
    const tool = makeReplaceTool(dir, DEFAULT_CONFIG);
    const args = {
      path: file,
      replacements: [
        { literal: true, find: "foo", replace: "bar" },
        { literal: true, find: "bar", replace: "baz" },
      ],
    };
    validateToolArguments(tool, { type: "toolCall", id: "0", name: "replace", arguments: args });
    await writeFile(file, "\uFEFFfoo\r\nbar\nfoo");
    const result = await call(tool, args);
    assert.equal(await readFile(file, "utf8"), "\uFEFFbar\r\nbaz\nbar");
    assert.equal(reportOf(result, "replace")?.matches, 3);
    assert.match(result.details.diff, /^\+2 baz/m);
  }));

test("invalid batches reject every change and never run a fused command", async () =>
  withDir(async (dir) => {
    const file = join(dir, "batch.txt");
    const before = "foo bar foo";
    await writeFile(file, before);
    let commands = 0;
    const executeTool: SessionCommand = async () => {
      commands++;
      return commandCompletion({ content: [{ type: "text", text: "done" }] });
    };
    const tool = makeReplaceTool(
      dir,
      DEFAULT_CONFIG,
      createActionFusionScheduler(() => {}),
    );
    const first = { literal: true, find: "bar", replace: "changed" };
    const cases = [
      [
        rejectsArgument("replacements[1].find", /Invalid regular expression/i),
        [{ replacements: [first, { find: "(", replace: "x", literal: false }] }],
      ],
      [
        rejectsArgument("replacements[1].replace", /NUL/),
        [{ replacements: [first, { literal: true, find: "foo", replace: "\0" }] }],
      ],
      [
        rejectsArgument("replacements[1].replace", /losslessly.*UTF-8/),
        [{ replacements: [first, { literal: true, find: "foo", replace: "\ud800" }] }],
      ],
      [
        rejectsArguments(),
        [
          { replacements: [first, { literal: true, find: "", replace: "x" }] },
          { replacements: [first, { literal: true, find: "foo" }] },
          { replacements: [] },
          { replacements: [first], find: "foo", replace: "x" },
          { replacements: [first], flags: "i" },
          {},
        ],
      ],
    ] as const;
    for (const [rule, code] of [
      [{ literal: true, find: "missing", replace: "x" }, "NO_MATCH"],
      [{ literal: true, find: "bar foo", replace: "x" }, "OVERLAPPING_MATCHES"],
      [{ literal: true, find: "bar", replace: "x" }, "OVERLAPPING_MATCHES"],
    ] as const) {
      const failed = await callTool(
        tool,
        { path: file, replacements: [first, rule], then_run: { command: "check" } },
        { ctx: { ...{ cwd: dir }, executeTool } },
      );
      assert.equal(failed.isError, true);
      assert.equal(reportOf(failed, "replace")?.error, code);
      assert.equal(reportOf(failed, "replace")?.then_run?.status, "skipped");
      assert.equal(reportOf(failed, "replace")?.publication, "NOT_PUBLISHED");
      assert.equal(await readFile(file, "utf8"), before);
    }
    for (const [expected, inputs] of cases) {
      for (const args of inputs) {
        await assert.rejects(
          callTool(
            tool,
            { path: file, ...args, then_run: { command: "check" } },
            { ctx: { ...{ cwd: dir }, executeTool } },
          ),
          expected,
        );
        assert.equal(await readFile(file, "utf8"), before);
      }
    }
    assert.equal(commands, 0);
  }));

test("adjacent matches and zero-width boundaries have deterministic batch semantics", async () =>
  withDir(async (dir) => {
    const file = join(dir, "batch.txt");
    const tool = makeReplaceTool(dir, DEFAULT_CONFIG);
    for (const rules of [
      [
        { literal: true, find: "a", replace: "b" },
        { literal: true, find: "b", replace: "a" },
      ],
      [
        { literal: true, find: "b", replace: "a" },
        { literal: true, find: "a", replace: "b" },
      ],
    ]) {
      await writeFile(file, "ab");
      await call(tool, { path: file, replacements: rules });
      assert.equal(await readFile(file, "utf8"), "ba");
    }
    for (const find of ["^", "(?=b)", "$"]) {
      await writeFile(file, "ab");
      const args = {
        path: file,
        replacements: [
          { literal: true, find: "ab", replace: "X" },
          { find, replace: "!", literal: false },
        ],
      };
      if (find === "$") {
        await call(tool, args);
        assert.equal(await readFile(file, "utf8"), "X!");
      } else {
        const failed = await call(tool, args);
        assert.equal(failed.isError, true);
        assert.equal(reportOf(failed, "replace")?.error, "OVERLAPPING_MATCHES");
        assert.equal(await readFile(file, "utf8"), "ab");
      }
    }
    await writeFile(file, "ab");
    const failed = await call(tool, {
      path: file,
      replacements: [
        { find: "^", replace: "x", literal: false },
        { find: "(?=a)", replace: "y", literal: false },
      ],
    });
    assert.equal(failed.isError, true);
    assert.equal(reportOf(failed, "replace")?.error, "OVERLAPPING_MATCHES");
    assert.equal(await readFile(file, "utf8"), "ab");
  }));

test("regex templates agree with native replacement in single and snapshot batch modes", async () =>
  withDir(async (dir) => {
    const file = join(dir, "regex.txt");
    const tool = makeReplaceTool(dir, DEFAULT_CONFIG);
    const template =
      "$$|$&|$`|$'|$0|$00|$01|$1|$2|$10|$12|$99|$<x>|$<missing>|$<>|$<$&>|$<unclosed$1|$";
    for (const [source, find, flags] of [
      ["ab b#", "(?<x>a)?b", "g"],
      ["ab b#", "(a)?b", "g"],
      ["ab#", "ab", "g"],
      ["abcdefghijkl#", "(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)(k)(l)", "g"],
      ["ab ab#", "(?<=a)(b)", "g"],
      ["ab#", "(?=b)", "g"],
      ["😀#", "(?=[^#])", "gu"],
      ["aab#", "(a)", "gy"],
    ]) {
      const rule = { find, replace: template, literal: false, flags };
      const expected = source.replace(new RegExp(find, flags), template);
      for (const batch of [false, true]) {
        await writeFile(file, source);
        // The second rule changes only the original final sentinel, not copies inserted by $' or $`.
        const args = batch
          ? { replacements: [rule, { find: "#$", replace: "!", literal: false }] }
          : { replacements: [rule] };
        await call(tool, { path: file, ...args });
        assert.equal(
          await readFile(file, "utf8"),
          batch ? expected.slice(0, -1) + "!" : expected,
          `${find}/${flags}; batch=${batch}`,
        );
      }
    }
  }));

test("successful batches run one command against the complete result", async () =>
  withDir(async (dir) => {
    const file = join(dir, "batch.txt");
    await writeFile(file, "foo bar");
    let commands = 0;
    const executeTool: SessionCommand = async (_name, input) => {
      assert.deepEqual(input, { command: "check" });
      commands++;
      assert.equal(await readFile(file, "utf8"), "bar baz");
      return commandCompletion({ content: [{ type: "text", text: "checked" }] });
    };
    const tool = makeReplaceTool(
      dir,
      DEFAULT_CONFIG,
      createActionFusionScheduler(() => {}),
    );
    const result = await tool.execute(
      "0",
      {
        path: file,
        replacements: [
          { literal: true, find: "foo", replace: "bar" },
          { literal: true, find: "bar", replace: "baz" },
        ],
        then_run: { command: "check" },
      },
      undefined,
      undefined,
      { ...({ cwd: dir } as Parameters<typeof tool.execute>[4]), executeTool },
    );
    assert.equal(commands, 1);
    assert.equal(reportOf(result, "replace")?.then_run?.status, "succeeded");
    assert.equal(commandOutput(result), "checked");
  }));

test("regex captures and zero-width insertions use logical offsets without consuming CRLF bytes", async () =>
  withDir(async (dir) => {
    const path = join(dir, "f.txt");
    const before = "a\r\nb\rc\r\r\n";
    await writeFile(path, before);
    await call(makeReplaceTool(dir, DEFAULT_CONFIG), {
      path,
      replacements: [{ find: "(b\rc\r)\\n", replace: "$1\n", literal: false }],
    });
    assert.equal(await readFile(path, "utf8"), before);
    await call(makeReplaceTool(dir, DEFAULT_CONFIG), {
      path,
      replacements: [{ find: "(?=\\n)", replace: "!", literal: false }],
    });
    assert.equal(await readFile(path, "utf8"), "a!\r\nb\rc\r!\r\n");
  }));
