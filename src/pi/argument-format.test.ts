import assert from "node:assert/strict";
import { test } from "node:test";
import { makeEditOverride } from "./tool-factories.testing.ts";
import { makeReadOverride } from "./tool-factories.testing.ts";
import { makeGrepOverride } from "./tool-factories.testing.ts";
import { makeWriteOverride } from "./tool-factories.testing.ts";
import { makeReplaceTool } from "./tool-factories.testing.ts";
import { DEFAULT_CONFIG } from "./tool-factories.testing.ts";
import { outputBudgetsFor } from "./budgets.ts";
import { DEFAULT_OUTPUT_BUDGETS } from "./tool-factories.testing.ts";
import { callTool } from "./tool-call.testing.ts";
import { argumentError } from "./argument-error.testing.ts";

const cwd = process.cwd();

test("all tools receive invalid arguments → return field diagnostics without an argument copy or execution", async () => {
  const cases = [
    {
      tool: makeEditOverride(cwd, DEFAULT_CONFIG),
      args: { path: "unused", steps: [{ action: "append", lines: [] }] },
    },
    {
      tool: makeReadOverride(cwd, DEFAULT_CONFIG),
      args: { path: "unused", anchors: true, limit: 0 },
    },
    {
      tool: makeGrepOverride(cwd, DEFAULT_CONFIG),
      args: { pattern: "", literal: true, anchors: true },
    },
    { tool: makeWriteOverride(cwd), args: { path: "unused", content: "bad\0", mode: "create" } },
    {
      tool: makeReplaceTool(cwd, DEFAULT_CONFIG),
      args: { path: "unused", replacements: [{ literal: true, find: "a", replace: "bad\0" }] },
    },
  ];
  for (const { tool, args } of cases) {
    let executed = false;
    await assert.rejects(
      callTool(
        {
          ...tool,
          execute: async () => {
            executed = true;
            return { content: [] };
          },
        },
        args,
      ),
      (error: unknown) => {
        const result = argumentError(error);
        assert.ok(result.issues.length > 0);
        assert.equal(Object.hasOwn(result, "arguments"), false);
        return true;
      },
    );
    assert.equal(executed, false);
  }
});

test("Pi prepares a singleton operation → semantic and schema paths resolve to the prepared array", async () => {
  const tool = makeEditOverride(cwd, DEFAULT_CONFIG);
  await assert.rejects(
    callTool(tool, { path: "unused", steps: { action: "insert_after", lines: [] } }),
    (error: unknown) => {
      const result = argumentError(error);
      assert.deepEqual(
        result.issues.map((issue) => issue.field),
        ["steps[0].anchor", "steps[0].lines"],
      );
      return true;
    },
  );
  await assert.rejects(
    callTool(makeReadOverride(cwd, DEFAULT_CONFIG), {
      path: "unused",
      anchors: true,
      offset: "1",
      limit: 0,
    }),
    (error: unknown) => {
      const result = argumentError(error);
      assert.deepEqual(
        result.issues.map((issue) => issue.field),
        ["limit"],
      );
      assert.equal(result.schemaLimited, undefined);
      return true;
    },
  );
});

test("JSON diagnostics exceed the budget → retain whole opening and closing issues and label omissions", async () => {
  const budget = outputBudgetsFor(4096);
  const tool = makeEditOverride(cwd, DEFAULT_CONFIG, undefined, () => budget);
  const maxItems: unknown = Reflect.get(tool.parameters.properties.steps, "maxItems");
  assert.ok(typeof maxItems === "number");
  const steps = Array.from({ length: maxItems }, () => ({
    action: "append",
    lines: [],
  }));
  await assert.rejects(callTool(tool, { path: "", steps }), (error: unknown) => {
    const result = argumentError(error);
    assert.ok(error instanceof Error && Buffer.byteLength(error.message) <= budget.blockBytes);
    assert.equal(result.issues[0].field, "steps[0].lines");
    assert.equal(result.issues.at(-1)?.field, "path");
    assert.ok((result.omittedIssues ?? 0) > 0);
    assert.equal(result.issues.length + (result.omittedIssues ?? 0), steps.length + 1);
    return true;
  });
});

test("a reason contains an oversized anchor → keep its cause and recovery instruction inside valid JSON", async () => {
  const anchor = `${"9".repeat(DEFAULT_OUTPUT_BUDGETS.blockBytes)}#${"A".repeat(DEFAULT_CONFIG.hashLen)}`;
  await assert.rejects(
    callTool(makeEditOverride(cwd, DEFAULT_CONFIG), {
      path: "unused",
      steps: [{ action: "delete", anchor }],
    }),
    (error: unknown) => {
      const result = argumentError(error);
      assert.ok(
        error instanceof Error &&
          Buffer.byteLength(error.message) <= DEFAULT_OUTPUT_BUDGETS.blockBytes,
      );
      assert.equal(result.issues.length, 1);
      assert.equal(result.issues[0].field, "steps[0].anchor");
      assert.match(result.issues[0].reason, /^line number/);
      assert.match(result.issues[0].fix ?? "", /Copy a complete.*latest tool result/);
      assert.doesNotMatch(result.issues[0].reason, /Read|grep|Copy/);
      return true;
    },
  );
});

test("cyclic arguments → retain the field diagnostic", async () => {
  const args: { path: string; anchors: boolean; self?: unknown } = {
    path: "unused",
    anchors: true,
  };
  args.self = args;
  await assert.rejects(callTool(makeReadOverride(cwd, DEFAULT_CONFIG), args), (error: unknown) => {
    const result = argumentError(error);
    assert.equal(result.issues[0].field, "self");
    assert.match(result.issues[0].reason, /not allowed/);
    return true;
  });
});

test("Pi cannot clone an argument → report the original cause in the same JSON envelope", async () => {
  await assert.rejects(
    callTool(makeReadOverride(cwd, DEFAULT_CONFIG), {
      path: "unused",
      anchors: true,
      extra: () => undefined,
    }),
    (error: unknown) => {
      const result = argumentError(error);
      assert.equal(result.issues[0].field, "$");
      assert.match(result.issues[0].reason, /clone/i);
      return true;
    },
  );
});

test("a non-finite numeric argument → reports its field without JSON encoding the value", async () => {
  await assert.rejects(
    callTool(makeReadOverride(cwd, DEFAULT_CONFIG), {
      path: "unused",
      anchors: true,
      limit: Infinity,
    }),
    (error: unknown) => {
      const result = argumentError(error);
      assert.equal(result.issues[0].field, "limit");
      return true;
    },
  );
});

test("a property path exceeds the JSON budget → omit the whole issue and keep another field", async () => {
  await assert.rejects(
    callTool(makeReadOverride(cwd, DEFAULT_CONFIG), {
      anchors: true,
      path: "",
      ['"中🙂'.repeat(DEFAULT_OUTPUT_BUDGETS.blockBytes)]: true,
    }),
    (error: unknown) => {
      const result = argumentError(error);
      assert.ok(
        error instanceof Error &&
          Buffer.byteLength(error.message) <= DEFAULT_OUTPUT_BUDGETS.blockBytes,
      );
      assert.equal(result.issues.length, 1);
      assert.equal(result.issues[0].field, "path");
      assert.equal(result.omittedIssues, 1);
      return true;
    },
  );
});

test("a large valid argument → leaves the diagnostic budget for invalid fields", async () => {
  await assert.rejects(
    callTool(makeReadOverride(cwd, DEFAULT_CONFIG), {
      anchors: true,
      path: '"中🙂'.repeat(DEFAULT_OUTPUT_BUDGETS.blockBytes),
      limit: 0,
    }),
    (error: unknown) => {
      const result = argumentError(error);
      assert.ok(
        error instanceof Error &&
          Buffer.byteLength(error.message) <= DEFAULT_OUTPUT_BUDGETS.blockBytes,
      );
      assert.equal(result.issues.length, 1);
      assert.equal(result.issues[0].field, "limit");
      assert.equal(result.omittedIssues, undefined);
      return true;
    },
  );
});
