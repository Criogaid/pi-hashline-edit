import assert from "node:assert/strict";
import fs, { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createActionFusionScheduler } from "./action-fusion.ts";
import { pairwise } from "../testing/pairwise.testing.ts";
import { makeMockGrep } from "./grep-rg.testing.ts";
import { commandCompletion } from "./action-fusion.testing.ts";
import { callTool, createToolContext } from "./tool-call.testing.ts";
import { argumentError, rejectsArgument } from "./argument-error.testing.ts";
import { POSITIVE_SAFE_INTEGER } from "./schema.ts";
import { reportOf } from "./report.ts";
import { createAnchorFormatter } from "./anchor-format.ts";
import { computeLineHash } from "../core/hash.ts";

// Load candidate-dependent helpers only after grep-rg.testing registers the module mock.
const { grepCounts } = await import("./grep-output.testing.ts");

const {
  DEFAULT_CONFIG,
  makeReadOverride,
  makeGrepOverride,
  makeEditOverride,
  makeReplaceTool,
  makeWriteOverride,
} = await import("./tool-factories.testing.ts");

test('grep receives flags: "i" → rejects INVALID_ARGUMENTS before searching', async () => {
  let searches = 0;
  const discover = async () => {
    searches++;
    return { code: 1, stderr: "", stopped: false };
  };
  const tool = makeMockGrep(process.cwd(), DEFAULT_CONFIG, {
    runRgPaths: discover,
    runRgLines: discover,
  });
  await assert.rejects(
    callTool(tool, { anchors: true, pattern: ["text"], literal: true, flags: "i" }),
    (error: unknown) => {
      const report = argumentError(error);
      assert.equal(report.error, "INVALID_ARGUMENTS");
      assert.deepEqual(
        report.issues.map((issue) => issue.field),
        ["flags"],
      );
      assert.match(report.issues[0].reason, /not allowed/);
      return true;
    },
  );
  assert.equal(searches, 0);
});

test("path spelling names no local path → rejects the exact path field", async (t) => {
  const cwd = process.cwd();
  const invalidUrl = "file:///%";
  const fileUrl = process.platform === "win32" ? "file:///C:/x.txt" : "file:///x.txt";
  const nulReason = "Path contains a NUL character.";
  const read = makeReadOverride(cwd, DEFAULT_CONFIG);
  const grep = makeGrepOverride(cwd, DEFAULT_CONFIG);
  for (const { name, tool, args, field, reason } of [
    {
      name: "malformed file URL in read",
      tool: read,
      args: { anchors: true, path: invalidUrl },
      field: "path",
      reason: "URI malformed",
    },
    {
      name: "malformed file URL in grep",
      tool: grep,
      args: { anchors: true, path: [".", invalidUrl], pattern: ["text"], literal: true },
      field: "path[1]",
      reason: "URI malformed",
    },
    {
      name: "file URL decodes to NUL in read",
      tool: read,
      args: { anchors: true, path: "file:///C:/x%00y" },
      field: "path",
      reason: nulReason,
    },
    {
      name: "literal NUL in grep",
      tool: grep,
      args: { anchors: true, path: [".", "x\0y"], pattern: ["text"], literal: true },
      field: "path[1]",
      reason: nulReason,
    },
    {
      name: "home expansion would discard a segment containing NUL",
      tool: read,
      args: { anchors: true, path: "~/bad\u0000/../name" },
      field: "path",
      reason: nulReason,
    },
    {
      name: "file URL parsing would strip a trailing NUL",
      tool: read,
      args: { anchors: true, path: `${fileUrl}\u0000` },
      field: "path",
      reason: nulReason,
    },
  ]) {
    await t.test(name, async () => {
      await assert.rejects(callTool(tool, args), (error: unknown) => {
        assert.deepEqual(argumentError(error).issues, [{ field, reason }]);
        return true;
      });
    });
  }
});

const anchorHash = "A".repeat(DEFAULT_CONFIG.hashLen);
const invalidCommand = { command: "", timeout: 0 };
const cases = [
  {
    name: "read",
    make: (cwd: string, _schedule: ReturnType<typeof createActionFusionScheduler>) =>
      makeReadOverride(cwd, DEFAULT_CONFIG),
    args: { anchors: true, offset: -1, limit: 0 },
    fields: ["offset", "limit"],
  },
  {
    name: "grep",
    make: (cwd: string, _schedule: ReturnType<typeof createActionFusionScheduler>) =>
      makeGrepOverride(cwd, DEFAULT_CONFIG),
    args: { anchors: true, pattern: [], literal: true, limit: 0, context: -1 },
    fields: ["pattern", "limit", "context"],
  },
  {
    name: "edit",
    make: (cwd: string, schedule: ReturnType<typeof createActionFusionScheduler>) =>
      makeEditOverride(cwd, DEFAULT_CONFIG, schedule),
    args: {
      steps: [
        { action: "replace", anchor: `1#${anchorHash}`, lines: [] },
        { action: "append", lines: ["bad\0", "bad\ud800"] },
        { action: "delete", anchor: `${Number.MAX_SAFE_INTEGER + 1}#${anchorHash}`, end: "1#A" },
        { action: "append", lines: [] },
        { action: "replace", anchor: `3#${anchorHash}`, end: `1#${anchorHash}`, lines: ["text"] },
        { action: "delete", anchor: `4#${anchorHash}`, end: `2#${anchorHash}` },
      ],
      then_run: invalidCommand,
    },
    fields: [
      "steps[0].lines",
      "steps[1].lines[0]",
      "steps[1].lines[1]",
      "steps[2].anchor",
      "steps[2].end",
      "steps[3].lines",
      "steps[4].end",
      "steps[5].end",
    ],
    reasons: [
      { field: "steps[4].end", reason: /line 1 is before anchor line 3/ },
      { field: "steps[5].end", reason: /line 2 is before anchor line 4/ },
    ],
  },
  {
    name: "replace",
    make: (cwd: string, schedule: ReturnType<typeof createActionFusionScheduler>) =>
      makeReplaceTool(cwd, DEFAULT_CONFIG, schedule),
    args: {
      replacements: [
        { find: "(", replace: "bad\0", literal: false },
        { find: "[", replace: "bad\ud800", literal: false },
      ],
      then_run: invalidCommand,
    },
    fields: [
      "replacements[0].replace",
      "replacements[0].find",
      "replacements[1].replace",
      "replacements[1].find",
    ],
  },
  {
    name: "write",
    make: (cwd: string, schedule: ReturnType<typeof createActionFusionScheduler>) =>
      makeWriteOverride(cwd, schedule),
    args: { content: "bad\0", mode: "invalid", then_run: invalidCommand },
    fields: ["content", "mode"],
  },
] as const;

for (const scenario of cases) {
  test(`${scenario.name} receives independent argument errors → reports them together without effects`, async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "hashline-arguments-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const path = join(cwd, "target.txt");
    const original = "original\n";
    await writeFile(path, original);
    let commandRuns = 0;
    const schedule = createActionFusionScheduler(() => {});
    const ctx = {
      ...(await createToolContext(cwd, t)),
      executeTool: async () => {
        commandRuns++;
        return commandCompletion({ content: [{ type: "text", text: "ran" }], details: undefined });
      },
    };
    const tool = scenario.make(cwd, schedule);
    const args: unknown = JSON.parse(JSON.stringify({ path, ...scenario.args, unexpected: true }));
    const snapshot = structuredClone(args);
    const open = t.mock.method(fs, "open");
    syncBuiltinESMExports();
    try {
      await assert.rejects(callTool(tool, args, { ctx }), (error: unknown) => {
        const result = argumentError(error);
        assert.deepEqual(
          new Set(result.issues.map((issue) => issue.field)),
          new Set([...scenario.fields, "unexpected"]),
        );
        if ("reasons" in scenario) {
          for (const expected of scenario.reasons) {
            const issue = result.issues.find((issue) => issue.field === expected.field);
            assert.ok(issue);
            assert.match(issue.reason, expected.reason);
          }
        }
        return true;
      });
      assert.equal(open.mock.callCount(), 0);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.deepEqual(args, snapshot);
    assert.equal(await readFile(path, "utf8"), original);
    assert.equal(commandRuns, 0);
  });
}

test("replace flags → accept V8 modes and reject invalid flags before patterns or file reads", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "hashline-flags-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, "missing.txt");
  const tools = [
    {
      tool: makeReplaceTool(cwd, DEFAULT_CONFIG),
      args: (find: string, literal: boolean, flags: string) => ({
        replacements: [
          { literal: true, find: "valid", replace: "first" },
          { find, replace: "second", literal, flags },
        ],
      }),
      field: "replacements[1].flags",
    },
  ];
  for (const { tool, args, field } of tools) {
    for (const literal of [false, true]) {
      for (const flags of ["v", "uv", "x"]) {
        await t.test(`${tool.name}/${literal ? "literal" : "regex"}/${flags}`, async () => {
          const input = { path, ...args(flags === "v" ? "a" : "(", literal, flags) };
          if (flags === "v") {
            const result = await callTool(tool, input);
            assert.equal(reportOf(result, tool.name)?.error, "PATH_NOT_FOUND");
          } else {
            await assert.rejects(callTool(tool, input), (error: unknown) => {
              const report = argumentError(error);
              assert.equal(report.issues.length, 1);
              assert.equal(report.issues[0].field, field);
              assert.match(report.issues[0].reason, /Invalid flags supplied to RegExp constructor/);
              return true;
            });
          }
        });
      }
    }
  }
});

test("duplicate replace flags → both argument checks reject before opening the file", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "hashline-duplicate-flags-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, "target.txt");
  const original = "foo\n";
  await writeFile(path, original);
  const tool = makeReplaceTool(cwd, DEFAULT_CONFIG);
  const rule = { find: "foo", replace: "bar", literal: false };
  for (const flags of ["ii", "gg"]) {
    const replacements = [{ ...rule, flags }];
    for (const boundary of ["preparation", "execution"]) {
      await t.test(`${flags} at ${boundary}`, async (t) => {
        const open = t.mock.method(fs, "open");
        syncBuiltinESMExports();
        try {
          const fromHook = boundary === "execution";
          let hookRan = false;
          const result = callTool(
            tool,
            { path, replacements: fromHook ? [rule] : replacements },
            {
              afterValidation: {
                get replacements() {
                  hookRan = true;
                  return replacements;
                },
              },
            },
          );
          await assert.rejects(result, rejectsArgument("replacements[0].flags"));
          assert.equal(hookRan, fromHook);
          assert.equal(open.mock.callCount(), 0);
        } finally {
          t.mock.restoreAll();
          syncBuiltinESMExports();
        }
        assert.equal(await readFile(path, "utf8"), original);
      });
    }
  }
});

test("invalid regex pattern → explains literal recovery without changing the requested mode", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "hashline-regex-recovery-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, "missing.txt");
  const cases = [
    {
      tool: makeGrepOverride(cwd, DEFAULT_CONFIG),
      args: (find: string, literal: boolean) => ({ anchors: true, pattern: [find], literal }),
      field: "pattern[0]",
    },
    {
      tool: makeReplaceTool(cwd, DEFAULT_CONFIG),
      args: (find: string, literal: boolean) => ({
        replacements: [{ find, literal, replace: "updated" }],
      }),
      field: "replacements[0].find",
    },
  ];
  for (const { tool, args, field } of cases) {
    await t.test(tool.name, async () => {
      const input = { path, ...args("call(", false) };
      const original = structuredClone(input);
      await assert.rejects(callTool(tool, input), (error: unknown) => {
        const { issues } = argumentError(error);
        assert.equal(issues.length, 1);
        assert.equal(issues[0].field, field);
        assert.match(issues[0].reason, /Invalid regular expression/);
        assert.match(issues[0].fix ?? "", /literal.*true.*otherwise.*regex/);
        return true;
      });
      assert.deepEqual(input, original);
      for (const corrected of [args("call(", true), args("call\\(", false)]) {
        const result = await callTool(tool, { path, ...corrected });
        assert.equal(reportOf(result, tool.name)?.error, "PATH_NOT_FOUND");
      }
      await assert.rejects(readFile(path), { code: "ENOENT" });
    });
  }
});

const editFields = ["anchor", "end", "lines"] as const;
type EditField = (typeof editFields)[number];
const fieldValues = {
  anchor: `1#${anchorHash}`,
  end: `2#${anchorHash}`,
  lines: ["text"],
};
const actionCases: readonly {
  action: string;
  required: readonly EditField[];
  optional: readonly EditField[];
  expected: string;
}[] = [
  {
    action: "replace",
    required: ["anchor", "lines"],
    optional: ["end"],
    expected: "text\nbeta\ngamma\n",
  },
  { action: "delete", required: ["anchor"], optional: ["end"], expected: "beta\ngamma\n" },
  {
    action: "insert_after",
    required: ["anchor", "lines"],
    optional: [],
    expected: "alpha\ntext\nbeta\ngamma\n",
  },
  {
    action: "insert_before",
    required: ["anchor", "lines"],
    optional: [],
    expected: "text\nalpha\nbeta\ngamma\n",
  },
  { action: "append", required: ["lines"], optional: [], expected: "alpha\nbeta\ngamma\ntext\n" },
  { action: "prepend", required: ["lines"], optional: [], expected: "text\nalpha\nbeta\ngamma\n" },
];

for (const scenario of actionCases) {
  test(`${scenario.action} field matrix → requires its fields and rejects fields it does not take`, async (t) => {
    const tool = makeEditOverride(process.cwd(), DEFAULT_CONFIG);
    const fields = schemaProperties(tool).steps?.items?.properties;
    const choice = fields?.action?.anyOf?.find((option) => option.const === scenario.action);
    assert.ok(choice?.description);
    const description = choice.description;
    const valid = {
      action: scenario.action,
      ...Object.fromEntries(scenario.required.map((field) => [field, fieldValues[field]])),
    };
    for (const field of scenario.required) {
      for (const value of [undefined, null]) {
        await t.test(
          `${field} is ${value === null ? "null" : "missing"} → reports the required field`,
          async () => {
            const edit: Record<string, unknown> = Object.fromEntries(
              Object.entries(valid).filter(([key]) => key !== field),
            );
            if (value === null) edit[field] = null;
            const args = { path: "unused.txt", steps: [edit] };
            await assert.rejects(callTool(tool, args), (error: unknown) => {
              assert.deepEqual(argumentError(error).issues, [
                {
                  field: `steps[0].${field}`,
                  reason: `is required for "${scenario.action}"`,
                  fix: fields?.[field]?.description,
                },
              ]);
              return true;
            });
          },
        );
      }
    }
    for (const field of editFields.filter(
      (field) => !scenario.required.includes(field) && !scenario.optional.includes(field),
    )) {
      await t.test(`${field} is supplied → reports only that forbidden field`, async () => {
        await assert.rejects(
          callTool(tool, {
            path: "unused.txt",
            steps: [{ ...valid, [field]: fieldValues[field] }],
          }),
          (error: unknown) => {
            assert.deepEqual(argumentError(error).issues, [
              {
                field: `steps[0].${field}`,
                reason: "is not allowed",
                fix: `"${scenario.action}": ${description}`,
              },
            ]);
            assert.match(description, /Takes /);
            return true;
          },
        );
      });
    }
  });
}

test("edit action is missing → reports choices without guessing field permissions", async () => {
  const tool = makeEditOverride(process.cwd(), DEFAULT_CONFIG);
  const choices = schemaProperties(tool).steps?.items?.properties?.action?.anyOf ?? [];
  assert.deepEqual(
    choices.map((choice) => choice.const),
    actionCases.map(({ action }) => action),
  );
  await assert.rejects(
    callTool(tool, {
      path: "unused.txt",
      steps: [{ anchor: `1#${anchorHash}`, lines: ["valid"] }],
    }),
    (error: unknown) => {
      const { issues } = argumentError(error);
      assert.equal(issues.length, 1);
      const issue = issues[0];
      assert.equal(issue.field, "steps[0].action");
      assert.equal(issue.reason, "is required");
      for (const choice of choices) {
        assert.ok(choice.description);
        inOrder(issue.fix ?? "", [JSON.stringify(choice.const), choice.description]);
      }
      return true;
    },
  );
});

test("optional edit fields and then_run are null with Fusion → publishes bytes without rewriting caller arguments", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "hashline-null-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, "target.txt");
  let commandRuns = 0;
  const schedule = createActionFusionScheduler(() => {});
  const ctx = {
    ...(await createToolContext(cwd, t)),
    executeTool: async () => {
      commandRuns++;
      return commandCompletion({ content: [{ type: "text", text: "ran" }], details: undefined });
    },
  };
  const tool = makeEditOverride(cwd, DEFAULT_CONFIG, schedule);
  for (const scenario of actionCases) {
    await t.test(`${scenario.action} → accepts null optional fields`, async () => {
      await writeFile(path, "alpha\nbeta\ngamma\n");
      const edit = {
        action: scenario.action,
        ...Object.fromEntries(editFields.map((field) => [field, null])),
        ...Object.fromEntries(
          scenario.required.map((field) => [
            field,
            field === "lines" ? ["text"] : token(1, "alpha"),
          ]),
        ),
      };
      const args = { path, steps: [edit], then_run: null };
      const snapshot = structuredClone(args);
      const result = await callTool(tool, args, { ctx });
      assert.equal(result.isError, undefined);
      assert.equal(reportOf(result, "edit")?.publication, "PUBLISHED");
      assert.equal(reportOf(result, "edit")?.then_run, undefined);
      assert.deepEqual(await readFile(path), Buffer.from(scenario.expected));
      assert.deepEqual(args, snapshot);
    });
  }
  assert.equal(commandRuns, 0);
});

test("write then_run getter changes content before snapshot → publishes the observed content once", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "hashline-getter-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  let reads = 0;
  const args = {
    path: "target.txt",
    mode: "create",
    get then_run() {
      reads++;
      args.content = "updated\n";
      return null;
    },
    content: "original\n",
  };
  const tool = makeWriteOverride(
    cwd,
    createActionFusionScheduler(() => {}),
  );
  const result = await callTool(tool, args, { ctx: await createToolContext(cwd, t) });
  assert.equal(reportOf(result, "write")?.publication, "PUBLISHED");
  assert.equal(await readFile(join(cwd, args.path), "utf8"), "updated\n");
  assert.equal(reads, 1);
});

test("null optional fields → grep applies defaults without filename filters", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "hashline-grep-null-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, "target.txt");
  const config = DEFAULT_CONFIG;
  await writeFile(path, "x\n".repeat(config.grep.defaultLimit + 1));
  const rgCalls: (readonly string[])[] = [];
  const discover = async (
    args: readonly string[],
    onPath: (path: string) => boolean | Promise<boolean>,
  ) => {
    rgCalls.push(args);
    await onPath(path);
    return { code: 0, stderr: "", stopped: false };
  };
  const tool = makeMockGrep(cwd, config, {
    runRgPaths: (args, _cwd, _signal, onPath) => discover(args, onPath),
    runRgLines: (args, _cwd, _signal, _maxLines, onFile) =>
      discover(args, (file) => onFile(file, "all")),
  });
  const result = await callTool(tool, {
    anchors: true,
    pattern: "x",
    literal: true,
    glob: null,
    limit: null,
    context: null,
    ignoreCase: null,
  });
  assert.equal(result.isError, undefined);
  assert.equal(grepCounts(result).matches, config.grep.defaultLimit);
  assert.equal(reportOf(result, "grep")?.matchLimit, config.grep.defaultLimit);
  assert.ok(rgCalls.length > 0);
  for (const args of rgCalls) {
    const globs = args.flatMap((arg, index) => (arg === "--glob" ? [args[index + 1]] : []));
    // The built-in .git exclusion remains; null adds no filename filter.
    assert.deepEqual(globs, ["!.git"]);
  }
});

test("edit batch has 64 or 65 operations → publishes the maximum or rejects the oversized batch unchanged", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "hashline-edit-limit-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, "target.txt");
  const tool = makeEditOverride(cwd, DEFAULT_CONFIG);
  const maxEdits: unknown = Reflect.get(tool.parameters.properties.steps, "maxItems");
  assert.ok(typeof maxEdits === "number");
  assert.equal(maxEdits, 64);
  const lines = Array.from({ length: maxEdits + 2 }, (_, i) => `line ${i + 1}`);
  const original = Buffer.from(`${lines.join("\n")}\n`);
  for (const count of [maxEdits, maxEdits + 1]) {
    await t.test(
      `${count} steps → ${count === maxEdits ? "publishes distinct deletions" : `rejects steps above max${maxEdits}`}`,
      async () => {
        await writeFile(path, original);
        const args = {
          path,
          steps: lines
            .slice(0, count)
            .map((line, i) => ({ action: "delete", anchor: token(i + 1, line) })),
        };
        const snapshot = structuredClone(args);
        if (count === maxEdits) {
          const result = await callTool(tool, args);
          assert.equal(result.isError, undefined);
          assert.equal(reportOf(result, "edit")?.publication, "PUBLISHED");
          assert.deepEqual(await readFile(path), Buffer.from(`${lines.slice(count).join("\n")}\n`));
        } else {
          await assert.rejects(callTool(tool, args), (error: unknown) => {
            const report = argumentError(error);
            assert.equal(report.issues.length, 1);
            assert.equal(report.issues[0].field, "steps");
            assert.match(
              report.issues[0].reason,
              new RegExp(`must not have more than ${maxEdits} items`),
            );
            return true;
          });
          assert.deepEqual(await readFile(path), original);
        }
        assert.deepEqual(args, snapshot);
      },
    );
  }
});

test("edit item is not an object → report the item type once", async () => {
  for (const item of [null, 42, "bad", [], true]) {
    await assert.rejects(
      callTool(makeEditOverride(process.cwd(), DEFAULT_CONFIG), {
        path: "unused.txt",
        steps: [item],
      }),
      (error: unknown) => {
        const result = argumentError(error);
        assert.equal(result.issues.length, 1);
        return rejectsArgument("steps[0]", /object/)(error);
      },
    );
  }
});

test("grep union value has one applicable type → report only its constraint", async () => {
  for (const pattern of ["", [], [""]]) {
    await assert.rejects(
      callTool(makeGrepOverride(process.cwd(), DEFAULT_CONFIG), {
        anchors: true,
        pattern,
        literal: true,
      }),
      (error: unknown) => {
        const result = argumentError(error);
        assert.equal(result.issues.length, 1);
        assert.match(result.issues[0].field, /^pattern(?:\[0\])?$/);
        assert.doesNotMatch(result.issues[0].reason, /anyOf/);
        return true;
      },
    );
  }
});

test("unknown field names contain punctuation, numeric keys or newlines → quote property keys without treating them as array indices", async () => {
  for (const key of ["odd.\nfield/~", "0", "01", "a/b", "a~b", 'quote"field']) {
    await assert.rejects(
      callTool(makeReadOverride(process.cwd(), DEFAULT_CONFIG), {
        anchors: true,
        path: "unused.txt",
        [key]: true,
      }),
      (error: unknown) => {
        const result = argumentError(error);
        assert.equal(result.issues.length, 1);
        assert.equal(result.issues[0].field, `[${JSON.stringify(key)}]`);
        return true;
      },
    );
  }
});

test("one field exhausts native diagnostics → label the limit and retain another field", async () => {
  await assert.rejects(
    callTool(makeEditOverride(process.cwd(), DEFAULT_CONFIG), {
      path: "",
      steps: Array.from({ length: 30 }, () => ({ action: "unknown" })),
    }),
    (error: unknown) => {
      const result = argumentError(error);
      assert.ok(result.issues.some((issue) => issue.field === "path"));
      assert.ok(result.issues.some((issue) => issue.field === "steps[0].action"));
      assert.equal(result.schemaLimited, true);
      return true;
    },
  );
});

test("one field violates independent constraints → combine its reasons without losing either", async () => {
  await assert.rejects(
    callTool(makeEditOverride(process.cwd(), DEFAULT_CONFIG), {
      path: "unused.txt",
      steps: [{ action: "delete", anchor: `${Number.MAX_SAFE_INTEGER + 1}#A` }],
    }),
    (error: unknown) => {
      const result = argumentError(error);
      assert.equal(result.issues.length, 1);
      return rejectsArgument("steps[0].anchor", /safe integer[\s\S]*hash characters/)(error);
    },
  );
  await assert.rejects(
    callTool(makeReadOverride(process.cwd(), DEFAULT_CONFIG), {
      anchors: true,
      path: "unused.txt",
      offset: 0.5,
    }),
    (error: unknown) => {
      const result = argumentError(error);
      assert.equal(result.issues.length, 1);
      assert.match(
        result.issues[0].reason,
        new RegExp(`multiple of ${POSITIVE_SAFE_INTEGER.multipleOf}`),
      );
      assert.match(result.issues[0].reason, new RegExp(`>= ${POSITIVE_SAFE_INTEGER.minimum}`));
      return true;
    },
  );
});

test("edit receives a forbidden field with the wrong type → reports the field prohibition", async () => {
  const tool = makeEditOverride(process.cwd(), DEFAULT_CONFIG);
  await assert.rejects(
    callTool(tool, {
      path: "unused.txt",
      steps: [{ action: "append", lines: ["text"], anchor: {} }],
    }),
    (error: unknown) => {
      const { issues } = argumentError(error);
      assert.equal(issues.length, 1);
      assert.equal(issues[0].field, "steps[0].anchor");
      assert.equal(issues[0].reason, "is not allowed");
      assert.ok(issues[0].fix);
      return true;
    },
  );
});

test("edit fields contain semantic errors → checks only fields accepted by their action", async (t) => {
  const tool = makeEditOverride(process.cwd(), DEFAULT_CONFIG);
  const semanticFields = ["lines", "anchor", "end"] as const;
  const cases = [
    ...pairwise(actionCases, semanticFields, [0, 1, 2] as const),
    // Explicitly retain empty-lines on a line-forbidding action and short-hash end on range actions.
    [actionCases[1], "lines", 0] as const,
    [actionCases[0], "end", 1] as const,
    [actionCases[1], "end", 1] as const,
  ];
  for (const [scenario, field, variantIndex] of cases) {
    const valid = {
      action: scenario.action,
      ...Object.fromEntries(scenario.required.map((field) => [field, fieldValues[field]])),
    };
    const accepted = scenario.required.includes(field) || scenario.optional.includes(field);
    const values: readonly (readonly [unknown, RegExp])[] =
      field === "lines"
        ? [
            [[], /empty/],
            [["bad\0"], /NUL/],
            [["bad\ud800"], /surrogate|UTF-8/],
          ]
        : [
            [`${Number.MAX_SAFE_INTEGER + 1}#${anchorHash}`, /safe integer/],
            ["1#A", /hash characters/],
          ];
    const [value, reason] = values[variantIndex % values.length];
    await t.test(
      `${scenario.action}/${field}/${reason.source} → ${accepted ? "reports value error" : "reports only forbidden field"}`,
      async () => {
        const edit = { ...valid, [field]: value };
        await assert.rejects(
          callTool(tool, { path: "unused.txt", steps: [edit] }),
          (error: unknown) => {
            const report = argumentError(error);
            assert.equal(report.issues.length, 1, JSON.stringify(report));
            const issue = report.issues[0];
            assert.equal(
              issue.field,
              `steps[0].${field}${accepted && field === "lines" && Array.isArray(value) && value.length ? "[0]" : ""}`,
            );
            if (accepted) {
              assert.match(issue.reason, reason);
              if (field === "lines" && Array.isArray(value) && value.length === 0) {
                assert.match(
                  issue.fix ?? "",
                  scenario.action === "replace" ? /"action":"delete"/ : /supply at least one line/,
                );
              }
            } else {
              assert.equal(issue.reason, "is not allowed");
              assert.match(issue.fix ?? "", new RegExp(`^"${scenario.action}":.*Takes `));
            }
            return true;
          },
        );
      },
    );
  }
});

/** Tool schema properties, so expected fix text comes from the schema instead of the test. */
interface SchemaNode {
  readonly description?: string;
  readonly const?: unknown;
  readonly anyOf?: readonly SchemaNode[];
  readonly properties?: Readonly<Record<string, SchemaNode>>;
  readonly items?: SchemaNode;
}

const schemaProperties = (tool: {
  readonly parameters: unknown;
}): Readonly<Record<string, SchemaNode>> =>
  (tool.parameters as { properties: Readonly<Record<string, SchemaNode>> }).properties;

const inOrder = (fix: string, pieces: readonly string[]): void => {
  let cursor = -1;
  for (const piece of pieces) {
    const at = fix.indexOf(piece);
    assert.ok(at > cursor, `missing or out of order: ${piece} in ${fix}`);
    cursor = at;
  }
};

test("missing required parameter → fix states the parameter's role from its schema description", async () => {
  let discoveries = 0;
  const discover = async () => {
    discoveries++;
    return { code: 1, stderr: "", stopped: false };
  };
  const grep = makeMockGrep(process.cwd(), DEFAULT_CONFIG, {
    runRgPaths: discover,
    runRgLines: discover,
  });
  const write = makeWriteOverride(process.cwd());
  const edit = makeEditOverride(process.cwd(), DEFAULT_CONFIG);
  const cases = [
    {
      name: "grep literal",
      tool: grep,
      args: { anchors: true, pattern: "text" },
      field: "literal",
      verify: (fix: string) => assert.equal(fix, schemaProperties(grep).literal?.description),
    },
    {
      name: "write mode",
      tool: write,
      args: { path: "unused.txt", content: "text" },
      field: "mode",
      verify: (fix: string) => {
        const [create, overwrite] = schemaProperties(write).mode?.anyOf ?? [];
        assert.ok(create?.description && overwrite?.description);
        inOrder(fix, ['"create"', create.description, '"overwrite"', overwrite.description]);
      },
    },
  ] as const;
  for (const scenario of cases) {
    await assert.rejects(callTool(scenario.tool, scenario.args), (error: unknown) => {
      const result = argumentError(error);
      const issue = result.issues.find((candidate) => candidate.field === scenario.field);
      assert.ok(issue, JSON.stringify(result.issues));
      assert.match(issue.reason, /is required/);
      assert.ok(issue.fix, JSON.stringify(result.issues));
      scenario.verify(issue.fix);
      return true;
    });
  }
  assert.equal(discoveries, 0);
});

test("two operations miss the same required field → the shared fix appears once", async () => {
  const tool = makeEditOverride(process.cwd(), DEFAULT_CONFIG);
  await assert.rejects(
    callTool(tool, { path: "unused.txt", steps: [{ action: "replace" }, { action: "replace" }] }),
    (error: unknown) => {
      const result = argumentError(error);
      const anchors = result.issues.filter((issue) => issue.field.endsWith(".anchor"));
      assert.equal(anchors.length, 2);
      assert.equal(anchors.filter((issue) => issue.fix).length, 1);
      const fixes = result.issues.flatMap((issue) => (issue.fix ? [issue.fix] : []));
      assert.equal(new Set(fixes).size, fixes.length, JSON.stringify(fixes));
      const description = schemaProperties(tool).steps?.items?.properties?.anchor?.description;
      assert.ok(description);
      assert.ok(fixes.includes(description));
      return true;
    },
  );
});

test("out-of-choice value → reason lists values and fix explains each choice", async (t) => {
  const cwd = process.cwd();
  const cases = [
    {
      tool: makeEditOverride(cwd, DEFAULT_CONFIG),
      field: "steps[0].action",
      values: ["unknown", null, 42, {}],
      args: (action: unknown) => ({
        path: "unused.txt",
        steps: [{ action, anchor: `1#${anchorHash}`, lines: ["valid"] }],
      }),
      choices: [
        ["replace", "Replace the cited line(s)"],
        ["delete", "Delete the cited line(s)"],
        ["insert_after", "Insert lines after the anchor line"],
        ["insert_before", "Insert lines before the anchor line"],
        ["append", "Add lines at the end"],
        ["prepend", "Add lines at the start"],
      ],
    },
    {
      tool: makeWriteOverride(cwd),
      field: "mode",
      values: ["unknown"],
      args: (mode: unknown) => ({ path: "unused.txt", content: "ok", mode }),
      choices: [
        ["create", "Fail if the target already exists."],
        ["overwrite", "Fail if the target does not exist."],
      ],
    },
  ] as const;
  for (const scenario of cases) {
    await t.test(`${scenario.tool.name}/${scenario.field}`, async () => {
      for (const value of scenario.values) {
        await assert.rejects(callTool(scenario.tool, scenario.args(value)), (error: unknown) => {
          const { issues } = argumentError(error);
          assert.equal(issues.length, 1, JSON.stringify(issues));
          const issue = issues[0];
          assert.equal(issue.field, scenario.field);
          assert.equal(
            issue.reason,
            `expected one of: ${scenario.choices.map(([value]) => JSON.stringify(value)).join(", ")}`,
          );
          assert.ok(issue.fix, JSON.stringify(issues));
          inOrder(
            issue.fix,
            scenario.choices.flatMap(([value, ...meaning]) => [JSON.stringify(value), ...meaning]),
          );
          return true;
        });
      }
    });
  }
});

const acceptedFields = (shape: SchemaNode): string =>
  `Accepted fields: ${Object.keys(shape.properties ?? {}).join(", ")}.`;

test("unknown field is supplied → fix lists only the flat object's accepted fields", async () => {
  const edit = makeEditOverride(process.cwd(), DEFAULT_CONFIG);
  const grep = makeGrepOverride(process.cwd(), DEFAULT_CONFIG);
  for (const scenario of [
    {
      tool: edit,
      args: { path: "unused.txt", steps: [{ action: "append", lines: ["text"], op: "append" }] },
      field: "steps[0].op",
      fix: "Accepted fields: action, anchor, end, lines.",
    },
    ...["bogus", "multiline", "outputMode"].map((field) => ({
      tool: grep,
      args: { anchors: true, pattern: "text", literal: true, [field]: true },
      field,
      fix: acceptedFields({ properties: schemaProperties(grep) }),
    })),
  ]) {
    await assert.rejects(callTool(scenario.tool, scenario.args), (error: unknown) => {
      assert.deepEqual(argumentError(error).issues, [
        { field: scenario.field, reason: "is not allowed", fix: scenario.fix },
      ]);
      return true;
    });
  }
  for (const field of ["multiline", "outputMode"]) {
    await assert.rejects(
      callTool(
        grep,
        { anchors: true, pattern: "text", literal: true },
        { afterValidation: { [field]: true } },
      ),
      rejectsArgument(field, /not allowed/),
    );
  }
});

test("value mismatches the field pattern → fix states the field description from the schema", async () => {
  const edit = makeEditOverride(process.cwd(), DEFAULT_CONFIG);
  const fields = schemaProperties(edit).steps?.items?.properties;
  const cases = [
    {
      name: "line element with a newline",
      args: { path: "unused.txt", steps: [{ action: "append", lines: ["a\nb"] }] },
      field: "steps[0].lines[0]",
      fix: fields?.lines?.description,
    },
    {
      name: "anchor without the line-hash shape",
      args: { path: "unused.txt", steps: [{ action: "replace", anchor: "abc", lines: ["text"] }] },
      field: "steps[0].anchor",
      fix: fields?.anchor?.description,
    },
  ] as const;
  for (const scenario of cases) {
    await assert.rejects(callTool(edit, scenario.args), (error: unknown) => {
      const result = argumentError(error);
      const issue = result.issues.find((candidate) => candidate.field === scenario.field);
      assert.ok(issue, JSON.stringify(result.issues));
      assert.match(issue.reason, /^must match pattern/);
      assert.equal(issue.fix, scenario.fix, JSON.stringify(result.issues));
      return true;
    });
  }
});

test("two unknown fields in one object → the shared fix appears once", async () => {
  const edit = makeEditOverride(process.cwd(), DEFAULT_CONFIG);
  await assert.rejects(
    callTool(edit, {
      path: "unused.txt",
      steps: [{ action: "append", lines: ["text"], zzz: 1, yyy: 2 }],
    }),
    (error: unknown) => {
      const result = argumentError(error);
      assert.equal(result.issues.length, 2, JSON.stringify(result.issues));
      assert.ok(result.issues.every((issue) => issue.reason === "is not allowed"));
      assert.ok(result.issues[0].fix, JSON.stringify(result.issues));
      assert.equal(result.issues[1].fix, undefined);
      return true;
    },
  );
});

test("value has the wrong type → the reason carries no fix", async () => {
  await assert.rejects(
    callTool(makeReadOverride(process.cwd(), DEFAULT_CONFIG), {
      anchors: true,
      path: "unused.txt",
      limit: "abc",
    }),
    (error: unknown) => {
      const result = argumentError(error);
      assert.equal(result.issues.length, 1);
      assert.equal(result.issues[0].field, "limit");
      assert.match(result.issues[0].reason, /must be number/);
      assert.equal(result.issues[0].fix, undefined);
      return true;
    },
  );
});

function token(line: number, content: string): string {
  const hashLen = DEFAULT_CONFIG.hashLen;
  return createAnchorFormatter(hashLen).reference(line, computeLineHash(line, content, hashLen));
}

test("20 unknown keys including a slash → bounded issues retain one accepted-fields fix", async () => {
  const tool = makeReadOverride(process.cwd(), DEFAULT_CONFIG);
  const keys = Array.from({ length: 20 }, (_, index) =>
    index === 0 ? "unknown/key" : `unknown${index}`,
  );
  await assert.rejects(
    callTool(tool, {
      anchors: true,
      path: "unused.txt",
      ...Object.fromEntries(keys.map((key) => [key, true])),
    }),
    (error: unknown) => {
      const result = argumentError(error);
      assert.equal(result.schemaLimited, true);
      assert.ok(result.issues.length >= 8);
      assert.ok(result.issues.some((issue) => issue.field.includes("unknown/key")));
      for (const issue of result.issues) {
        assert.equal(issue.reason, "is not allowed");
      }
      assert.equal(result.issues[0].fix, acceptedFields({ properties: schemaProperties(tool) }));
      assert.ok(result.issues.slice(1).every((issue) => issue.fix === undefined));
      return true;
    },
  );
});

test("bounded additional-property diagnostics → preserve exact keys despite pointer-like spelling", async () => {
  const extras = Object.fromEntries([
    ...["a/b", "a", "a~1b"].map((key) => [key, true]),
    ...Array.from({ length: 20 }, (_, index) => [`extra${index}`, true]),
  ]);
  const tool = makeEditOverride(process.cwd(), DEFAULT_CONFIG);
  await assert.rejects(
    callTool(tool, { path: "unused.txt", steps: [{ action: "append", lines: ["ok"], ...extras }] }),
    (error: unknown) => {
      const report = argumentError(error);
      assert.equal(report.schemaLimited, true);
      const fields = report.issues.map((issue) => issue.field);
      assert.deepEqual(fields.slice(0, 3), ['steps[0]["a/b"]', "steps[0].a", 'steps[0]["a~1b"]']);
      return true;
    },
  );
});

test("required booleans receive other JSON types → reject before opening the file", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "hashline-booleans-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, "target.txt");
  await writeFile(path, "text\n");
  const grep = makeGrepOverride(cwd, DEFAULT_CONFIG);
  const scenarios = [
    {
      guard: "literal",
      field: "literal",
      tool: grep,
      args: (fields: Record<string, unknown>) => ({
        path: [path],
        pattern: ["text"],
        anchors: true,
        ...fields,
      }),
    },
    {
      guard: "literal",
      field: "replacements[0].literal",
      tool: makeReplaceTool(cwd, DEFAULT_CONFIG),
      args: (fields: Record<string, unknown>) => ({
        path,
        replacements: [{ find: "text", replace: "updated", ...fields }],
      }),
    },
    {
      guard: "anchors",
      field: "anchors",
      tool: makeReadOverride(cwd, DEFAULT_CONFIG),
      args: (fields: Record<string, unknown>) => ({ path, ...fields }),
    },
    {
      guard: "anchors",
      field: "anchors",
      tool: grep,
      args: (fields: Record<string, unknown>) => ({
        path: [path],
        pattern: ["text"],
        literal: true,
        ...fields,
      }),
    },
  ];
  const booleanReason = "must be a boolean (true or false)";
  const open = t.mock.method(fs, "open");
  syncBuiltinESMExports();
  try {
    for (const { tool, args, guard, field } of scenarios) {
      const rejectsBoolean = (reason: string) => (error: unknown) => {
        const { issues } = argumentError(error);
        assert.deepEqual(
          issues.map(({ field, reason }) => ({ field, reason })),
          [{ field, reason }],
        );
        return true;
      };
      for (const invalid of [null, "false", "true", 0, 1, undefined]) {
        const supplied = { [guard]: invalid };
        await assert.rejects(
          callTool(tool, args(invalid === undefined ? {} : supplied)),
          rejectsBoolean(invalid === undefined ? "is required" : booleanReason),
        );
        await assert.rejects(
          callTool(tool, args({ [guard]: true }), { afterValidation: args(supplied) }),
          rejectsBoolean(booleanReason),
        );
      }
    }
    assert.equal(open.mock.callCount(), 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
