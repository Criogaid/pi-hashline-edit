import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { openTestSession, responseStream } from "../testing/session.testing.ts";
import { pairwise } from "../testing/pairwise.testing.ts";
import { callTool, createToolContext as ctx } from "./tool-call.testing.ts";
import { makeEditOverride, makeReplaceTool, makeWriteOverride } from "./tool-factories.testing.ts";
import { commandCompletion, commandOutput, createFusionContext } from "./action-fusion.testing.ts";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { ActionFusionProgress } from "./report-schema.ts";
import {
  ACTION_FUSION_GUIDELINES,
  createActionFusionScheduler,
  observeFusionToolCall,
} from "./action-fusion.ts";
import { loadConfig } from "./config.ts";
import { outputBudgetsFor } from "./budgets.ts";
import { ACTION_FUSION_PROGRESS_SCHEMA } from "./report-schema.ts";
import { Value } from "typebox/value";
import { reportOf } from "./report.ts";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { publishedMutation } from "./mutation-outcome.testing.ts";

type ProgressUpdate = AgentToolResult<{ actionFusion?: ActionFusionProgress }>;

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "hashline-action-fusion-"));
}

type Scheduler = Parameters<typeof makeWriteOverride>[1];
type CommandCompletion = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;
const mutationFactories = [
  (cwd: string, schedule?: Scheduler) => makeEditOverride(cwd, loadConfig(cwd), schedule),
  (cwd: string, schedule?: Scheduler) => makeReplaceTool(cwd, loadConfig(cwd), schedule),
  makeWriteOverride,
];

test("Action Fusion toggled → mutation descriptions stay identical without then_run instructions", () => {
  const fusion = createActionFusionScheduler(() => {});
  for (const makeTool of mutationFactories) {
    const disabled = makeTool("/tmp");
    const enabled = makeTool("/tmp", fusion);
    assert.equal(enabled.description, disabled.description, enabled.name);
    assert.doesNotMatch(enabled.description, /then_run|separate bash call/i);
  }
});

test("mutation tools expose Fusion schemas and guidance when Action Fusion is enabled", () => {
  const fusion = createActionFusionScheduler(() => {});
  for (const makeTool of mutationFactories) {
    const disabled = makeTool("/tmp");
    const enabled = makeTool("/tmp", fusion);
    assert.equal(Object.hasOwn(disabled.parameters.properties, "then_run"), false);
    assert.ok("then_run" in enabled.parameters.properties);
    const thenRun = enabled.parameters.properties.then_run;
    assert.partialDeepStrictEqual(thenRun, {
      description: `Command to run once after ${enabled.name} succeeds; failure does not roll back the file.`,
      properties: { command: { description: "Bash command to run." } },
    });
    assert.deepEqual(enabled.promptGuidelines, [
      ...(disabled.promptGuidelines ?? []),
      ...ACTION_FUSION_GUIDELINES,
    ]);
    assert.ok(
      !(disabled.promptGuidelines ?? []).some((line: string) =>
        ACTION_FUSION_GUIDELINES.includes(line),
      ),
    );
  }
});

test("Fusion platform guidance → only Windows gets the path note", async () => {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  assert.ok(original);
  const base =
    "Set then_run on edit, replace, or write for a check that can run right after that change. Use a separate bash call when the command requires approval, needs information from the tool's result, must wait for reload, or covers several changes; run that check once after all of them.";
  const windowsNote =
    " then_run commands run in Bash on Windows: avoid Unix-only paths such as /tmp.";
  try {
    for (const platform of ["win32", "linux"] as const) {
      Object.defineProperty(process, "platform", { ...original, value: platform });
      const fusion: typeof import("./action-fusion.ts") = await import(
        new URL(`./action-fusion.ts?platform=${platform}`, import.meta.url).href
      );
      assert.deepEqual(fusion.ACTION_FUSION_GUIDELINES, [
        base + (platform === "win32" ? windowsNote : ""),
      ]);
    }
  } finally {
    Object.defineProperty(process, "platform", original);
  }
});

test("invalid then_run with Fusion → publishes mutation and reports the argument failure", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const baseContext = await ctx(dir, t);
  const events: ActionFusionProgress[] = [];
  const scheduler = createActionFusionScheduler((event) => events.push(event));
  const tools = mutationFactories.map((makeTool) => makeTool(dir, scheduler));
  const invalidFollowUps = [
    [{ command: "check", timeout: 0 }, "timeout", /> 0|positive/i],
    [{ command: "" }, "command", /pattern|empty|blank/i],
    [{}, "command", /required/i],
    [{ command: "check", timeot: 1 }, "timeot", /not allowed|unknown/i],
    [42, "then_run", /object/i],
    [() => {}, "then_run", /clone|object/i],
    [{ command: "check", timeout: 2_147_483.648 }, "timeout", /2147483|maximum|<=/i],
  ] as const;
  for (const [tool, [then_run, field, reason], source] of pairwise(tools, invalidFollowUps, [
    "raw",
    "hook",
  ] as const)) {
    const path = `${tool.name}.txt`;
    const mutation =
      tool.name === "edit"
        ? { steps: [{ action: "append", lines: ["new"] }] }
        : tool.name === "replace"
          ? { replacements: [{ literal: true, find: "old", replace: "new" }] }
          : { content: "new\n", mode: "overwrite" };
    const expected = tool.name === "edit" ? "old\nnew\n" : "new\n";
    await t.test(`${tool.name}/${source}/${field}`, async () => {
      events.length = 0;
      await writeFile(join(dir, path), "old\n");
      let runs = 0;
      const context = {
        ...baseContext,
        executeTool: async () => {
          runs++;
          return commandCompletion({ content: [], details: undefined });
        },
      };
      const args = {
        path,
        ...mutation,
        then_run: source === "raw" ? then_run : { command: "check" },
      };
      const result = await callTool(tool, args, {
        ctx: context,
        ...(source === "hook" ? { afterValidation: { then_run } } : {}),
      });
      assert.equal(await readFile(join(dir, path), "utf8"), expected);
      assert.equal(reportOf(result, tool.name)?.publication, "PUBLISHED");
      assert.equal(reportOf(result, tool.name)?.then_run?.status, "failed");
      assert.equal(
        events.at(-1)?.commandText,
        typeof then_run === "object" && "command" in then_run ? then_run.command : "",
      );
      assert.match(JSON.stringify(result.content), new RegExp(field));
      assert.match(JSON.stringify(result.content), reason);
      assert.equal(runs, 0);
    });
  }
  for (const tool of tools) {
    const path = `${tool.name}.txt`;
    const mutation =
      tool.name === "edit"
        ? { steps: [{ action: "append", lines: ["new"] }] }
        : tool.name === "replace"
          ? { replacements: [{ literal: true, find: "old", replace: "new" }] }
          : { content: "new\n", mode: "overwrite" };
    const expected = tool.name === "edit" ? "old\nnew\n" : "new\n";
    await t.test(`${tool.name}/in-place hook repair`, async () => {
      await writeFile(join(dir, path), "old\n");
      let runs = 0;
      const context = {
        ...baseContext,
        executeTool: async (_name: string, input: Record<string, unknown>) => {
          runs++;
          assert.deepEqual(input, { command: "repaired" });
          return commandCompletion({ content: [{ type: "text", text: "ok" }], details: undefined });
        },
      };
      const args = { path, ...mutation, then_run: { command: "" } };
      const prepared: unknown = tool.prepareArguments(args);
      const rejected: unknown = Reflect.get(prepared as object, "then_run");
      assert.ok(rejected && typeof rejected === "object");
      const result = await callTool(tool, args, {
        ctx: context,
        afterValidation: { then_run: Object.assign(rejected, { command: "repaired" }) },
      });
      assert.equal(await readFile(join(dir, path), "utf8"), expected);
      assert.equal(reportOf(result, tool.name)?.publication, "PUBLISHED");
      assert.equal(reportOf(result, tool.name)?.then_run?.status, "succeeded");
      assert.equal(runs, 1);
    });
  }
  await t.test("budget shrink before execute → keeps prepared diagnostic", async () => {
    const path = "budget-shrink.txt";
    await writeFile(join(dir, path), "old\n");
    let budget = outputBudgetsFor(128_000);
    const tool = makeWriteOverride(dir, scheduler, () => budget);
    const unknownKey = `unknown_${"x".repeat(450)}`;
    const result = await callTool(
      tool,
      {
        path,
        content: "new\n",
        mode: "overwrite",
        then_run: { command: "check", timeout: 0, [unknownKey]: 1 },
      },
      {
        ctx: baseContext,
        afterValidation: {
          get path() {
            budget = outputBudgetsFor(1);
            return path;
          },
        },
      },
    );
    assert.equal(await readFile(join(dir, path), "utf8"), "new\n");
    assert.equal(reportOf(result, "write")?.publication, "PUBLISHED");
    assert.equal(reportOf(result, "write")?.then_run?.status, "failed");
    const diagnostic = JSON.stringify(result.content);
    assert.match(diagnostic, /then_run\.timeout/);
    assert.match(diagnostic, new RegExp(unknownKey));
    assert.doesNotMatch(diagnostic, /__hashlineThenRunError/);
  });
});

test("fused write → session Bash receives the original signal", async (t) => {
  const bashSignals: (AbortSignal | undefined)[] = [];
  const { cwd, model, session } = await openTestSession(t, {
    tools: ["bash"],
    configure(pi) {
      pi.registerTool({
        name: "bash",
        label: "bash",
        description: "Session Bash override",
        parameters: Type.Object({ command: Type.String() }),
        async execute(_id, _args, signal) {
          bashSignals.push(signal);
          return { content: [{ type: "text", text: "checked" }], details: {} };
        },
      });
    },
  });
  const tool = makeWriteOverride(
    cwd,
    createActionFusionScheduler(() => {}),
  );
  for (const [name, signal] of [
    ["undefined signal", undefined],
    ["provided signal", new AbortController().signal],
  ] as const) {
    await t.test(name, async () => {
      const before = bashSignals.length;
      const args = {
        path: `${name}.txt`,
        mode: "create",
        content: "saved\n",
        then_run: { command: "check" },
      };
      // Pi's nested dispatcher needs the assistant message for the parent call.
      session.agent.state.messages = [
        await responseStream(model, {
          content: [{ type: "toolCall", id: name, name: "write", arguments: args }],
          stopReason: "toolUse",
        }).result(),
      ];
      const result = await callTool(tool, args, {
        toolCallId: name,
        signal,
        ctx: session.extensionRunner.createToolContext(name, signal),
      });
      assert.equal(reportOf(result, "write")?.then_run?.status, "succeeded");
      assert.equal(bashSignals.length, before + 1);
      assert.equal(bashSignals.at(-1), signal);
    });
  }
});

test("edit and replace share one scheduler and preserve mutation results", async (t) => {
  const dir = await tempDir();
  try {
    const calls: string[] = [];
    const fusion = createActionFusionScheduler(() => {});
    const context = await createFusionContext(dir, t, async (name, input) => {
      assert.equal(name, "bash");
      assert.ok(input && typeof input === "object" && "command" in input);
      assert.equal(typeof input.command, "string");
      calls.push(String(input.command));
      return commandCompletion({ content: [{ type: "text", text: "checked" }] });
    });
    const edit = makeEditOverride(dir, loadConfig(dir), fusion);
    const replace = makeReplaceTool(dir, loadConfig(dir), fusion);
    await writeFile(join(dir, "edit.txt"), "before\n");
    await writeFile(join(dir, "replace.txt"), "before\n");
    const editResult = await callTool(
      edit,
      {
        path: "edit.txt",
        steps: [{ action: "append", lines: ["after"] }],
        then_run: { command: "check edit" },
      },
      { ctx: context },
    );
    const replaceResult = await callTool(
      replace,
      {
        path: "replace.txt",
        replacements: [{ literal: true, find: "before", replace: "after" }],
        then_run: { command: "check replace" },
      },
      { ctx: context },
    );
    const editOutput = editResult.content.at(-1);
    assert.ok(editOutput?.type === "text");
    assert.equal(reportOf(editResult, "edit")?.then_run?.status, "succeeded");
    assert.deepEqual(editResult.content.slice(0, -1), [{ type: "text", text: "checked" }]);
    const replaceOutput = replaceResult.content.at(-1);
    assert.ok(replaceOutput?.type === "text");
    assert.equal(reportOf(replaceResult, "replace")?.then_run?.status, "succeeded");
    assert.deepEqual(calls, ["check edit", "check replace"]);
    assert.equal(await readFile(join(dir, "edit.txt"), "utf8"), "before\nafter\n");
    assert.equal(await readFile(join(dir, "replace.txt"), "utf8"), "after\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("then_run returns a termination flag → parent results preserve its value and omit an absent flag", async (t) => {
  const dir = await tempDir();
  try {
    for (const terminate of [true, false, undefined]) {
      const fusion = createActionFusionScheduler(() => {});
      const context = await createFusionContext(dir, t, async () =>
        commandCompletion({
          content: [{ type: "text", text: "checked" }],
          ...(terminate === undefined ? {} : { terminate }),
        }),
      );
      for (const makeTool of mutationFactories) {
        const tool = makeTool(dir, fusion);
        const path = `${tool.name}.txt`;
        await writeFile(join(dir, path), "before\n");
        const mutation =
          tool.name === "edit"
            ? { steps: [{ action: "append", lines: ["after"] }] }
            : tool.name === "replace"
              ? { replacements: [{ literal: true, find: "before", replace: "after" }] }
              : { content: "after\n", mode: "overwrite" };
        const result = await callTool(
          tool,
          { path, ...mutation, then_run: { command: "check" } },
          { ctx: context },
        );
        assert.equal(result.terminate, terminate);
        assert.equal(Object.hasOwn(result, "terminate"), terminate !== undefined);
        assert.equal(reportOf(result, tool.name)?.then_run?.status, "succeeded");
        assert.equal(commandOutput(result), "checked");
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("target changes after publication → skips then_run and reports freshness without retry advice", async (t) => {
  const dir = await tempDir();
  try {
    for (const state of ["changed", "missing", "unknown"] as const) {
      const target = join(dir, `${state}.txt`);
      await writeFile(target, "before\n");
      let commands = 0;
      let disturbed = false;
      const context = await createFusionContext(dir, t, async () => {
        commands++;
        return commandCompletion({ content: [] });
      });
      const fusion = createActionFusionScheduler((progress) => {
        if (!progress.mutationCompleted || disturbed) return;
        disturbed = true;
        if (state === "changed") writeFileSync(target, "external\n");
        else {
          rmSync(target);
          if (state === "unknown") mkdirSync(target);
        }
      });
      const result = await callTool(
        makeEditOverride(dir, loadConfig(dir), fusion),
        {
          path: target,
          steps: [{ action: "append", lines: ["mutation"] }],
          then_run: { command: "check" },
        },
        { ctx: context },
      );
      const report = reportOf(result, "edit");
      assert.equal(disturbed, true);
      assert.equal(commands, 0);
      assert.doesNotMatch(JSON.stringify(result.content), /Updated anchors|\d+#[0-9A-Z]+§/);
      assert.equal(result.isError, undefined);
      assert.equal(report?.publication, "PUBLISHED");
      assert.equal(report?.freshness, state);
      assert.equal(report?.then_run?.status, "skipped");
      if (state === "missing") assert.equal(report?.next, undefined);
      else
        assert.match(report?.next ?? "", /Read the file with anchors: true before further edits/);
      assert.equal(result.content.length, 1);
      if (state === "unknown") assert.ok(report?.freshnessError);
      if (state === "changed") assert.equal(await readFile(target, "utf8"), "external\n");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("all mutation tools forward command progress before completion in RPC mode", async (t) => {
  const dir = await tempDir();
  try {
    const events: ActionFusionProgress[] = [];
    const updates: ProgressUpdate[] = [];
    const fusion = createActionFusionScheduler((event) => events.push(event));
    const rpcContext = await createFusionContext(
      dir,
      t,
      async (name, input, options) => {
        assert.equal(name, "bash");
        assert.deepEqual(input, { command: "check" });
        const onUpdate = options?.onUpdate;
        assert.equal(events.at(-1)?.command, "running");
        onUpdate?.({ content: [{ type: "text", text: "live output" }], details: undefined });
        assert.deepEqual(updates.at(-1)?.details.actionFusion?.result?.content, [
          { type: "text", text: "live output" },
        ]);
        assert.ok(
          updates.every(
            (update) =>
              !update.content.some(
                (block: { type: string; text?: string }) =>
                  block.type === "text" && /Updated anchors|\d+#[0-9A-Z]+/.test(block.text ?? ""),
              ),
          ),
        );
        assert.deepEqual(events.at(-1)?.result?.content, [{ type: "text", text: "live output" }]);
        return commandCompletion({ content: [{ type: "text", text: "final output" }] });
      },
      "rpc",
    );
    const cases = [
      () =>
        callTool(
          makeEditOverride(dir, loadConfig(dir), fusion),
          {
            path: "progress.txt",
            steps: [{ action: "append", lines: ["after"] }],
            then_run: { command: "check" },
          },
          {
            ctx: rpcContext,
            onUpdate: (update: ProgressUpdate) => updates.push(update),
          },
        ),
      () =>
        callTool(
          makeReplaceTool(dir, loadConfig(dir), fusion),
          {
            path: "progress.txt",
            replacements: [{ literal: true, find: "before", replace: "after" }],
            then_run: { command: "check" },
          },
          {
            ctx: rpcContext,
            onUpdate: (update: ProgressUpdate) => updates.push(update),
          },
        ),
      () =>
        callTool(
          makeWriteOverride(dir, fusion),
          {
            path: "progress.txt",
            content: "after\n",
            mode: "overwrite",
            then_run: { command: "check" },
          },
          {
            ctx: rpcContext,
            onUpdate: (update: ProgressUpdate) => updates.push(update),
          },
        ),
    ];
    for (const run of cases) {
      events.length = 0;
      updates.length = 0;
      await writeFile(join(dir, "progress.txt"), "before\n");
      const result = await run();
      assert.equal(Object.hasOwn(result.details, "actionFusion"), false);
      assert.equal(result.details.report.publication, "PUBLISHED");
      assert.equal(result.details.report.then_run?.status, "succeeded");
      assert.equal(Object.hasOwn(result.details.report, "freshness"), false);
      for (const update of updates)
        assert.equal(Value.Check(ACTION_FUSION_PROGRESS_SCHEMA, update.details.actionFusion), true);
      assert.deepEqual(
        events.map((event) => event.command),
        ["waiting", "waiting", "running", "running", "succeeded"],
      );
      assert.deepEqual(
        events.map((event) => event.mutationCompleted),
        [false, true, true, true, true],
      );
      assert.deepEqual(events.at(-1)?.result?.content, [{ type: "text", text: "final output" }]);
      assert.equal(updates.at(-1)?.details.actionFusion?.command, "succeeded");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("progress reports skipped mutations and failed commands without rolling back", async (t) => {
  const dir = await tempDir();
  try {
    const events: ActionFusionProgress[] = [];
    let commands = 0;
    const fusion = createActionFusionScheduler((event) => events.push(event));
    const context = await createFusionContext(dir, t, async () => {
      commands++;
      return commandCompletion(
        { content: [{ type: "text", text: "diagnostic\nCommand exited with code 7" }] },
        true,
      );
    });
    const skipped = await callTool(
      makeEditOverride(dir, loadConfig(dir), fusion),
      {
        path: "missing.txt",
        steps: [{ action: "append", lines: ["after"] }],
        then_run: { command: "check" },
      },
      { ctx: context },
    );
    assert.equal(skipped.isError, true);
    assert.equal(reportOf(skipped, "edit")?.then_run?.status, "skipped");
    assert.equal(reportOf(skipped, "edit")?.publication, "NOT_PUBLISHED");
    assert.equal(skipped.content.length, 1);
    assert.equal(commands, 0);
    assert.deepEqual(
      events.map((event) => event.command),
      ["waiting", "skipped"],
    );
    assert.equal(events.at(-1)?.result, undefined);
    assert.equal(events.at(-1)!.mutationCompleted, false);
    events.length = 0;
    await writeFile(join(dir, "replace.txt"), "original\n");
    const unmatched = await callTool(
      makeReplaceTool(dir, loadConfig(dir), fusion),
      {
        path: "replace.txt",
        replacements: [{ literal: true, find: "missing", replace: "changed" }],
        then_run: { command: "check" },
      },
      { ctx: context },
    );
    assert.equal(unmatched.isError, true);
    assert.equal(reportOf(unmatched, "replace")?.error, "NO_MATCH");
    assert.equal(commands, 0);
    assert.deepEqual(
      events.map((event) => event.command),
      ["waiting", "skipped"],
    );
    assert.equal(await readFile(join(dir, "replace.txt"), "utf8"), "original\n");
    events.length = 0;
    const failed = await callTool(
      makeWriteOverride(dir, fusion),
      {
        path: "failed.txt",
        content: "published\n",
        mode: "create",
        then_run: { command: "check" },
      },
      { ctx: context },
    );
    assert.equal(reportOf(failed, "write")?.then_run?.status, "failed");
    assert.equal(reportOf(failed, "write")?.publication, "PUBLISHED");
    assert.equal(commandOutput(failed), "diagnostic\nCommand exited with code 7");
    assert.equal(failed.content.length, 2);
    assert.equal(commands, 1);
    assert.deepEqual(
      events.map((event) => event.command),
      ["waiting", "waiting", "running", "failed"],
    );
    assert.deepEqual(events.at(-1)?.result, {
      content: [{ type: "text", text: "diagnostic\nCommand exited with code 7" }],
      details: {},
    });
    assert.equal(await readFile(join(dir, "failed.txt"), "utf8"), "published\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unreadable Bash image → timeout report and terminal progress keep the diagnostic", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const events: ActionFusionProgress[] = [];
  const fusion = createActionFusionScheduler((event) => events.push(event));
  const diagnostic = { type: "text", text: "Command timed out after 3 seconds" } as const;
  const context = await createFusionContext(dir, t, async () => {
    observeFusionToolCall({
      type: "tool_call",
      toolName: "bash",
      toolCallId: "test/1",
      parentToolCallId: "test",
      input: { command: "check", timeout: 3 },
    });
    return {
      ...commandCompletion(
        {
          content: [
            {
              type: "image",
              mimeType: "image/png",
              get data(): string {
                throw new Error("Unreadable image data");
              },
            },
            diagnostic,
          ],
        },
        true,
      ),
      durationMs: 1,
    };
  });
  const result = await callTool(
    makeWriteOverride(dir, fusion),
    {
      path: "saved.txt",
      mode: "create",
      content: "saved\n",
      then_run: { command: "check", timeout: 3 },
    },
    { ctx: context },
  );
  assert.equal(result.details.report.publication, "PUBLISHED");
  assert.equal(result.details.report.then_run?.status, "timeout");
  assert.equal(result.details.report.progressError?.message, "Unreadable image data");
  assert.equal(commandOutput(result), diagnostic.text);
  assert.equal(events.at(-1)?.command, "timeout");
  assert.deepEqual(events.at(-1)?.result?.content, [diagnostic]);
});

test("progress observer throws undefined first → retains the first failure in the final report", async (t) => {
  const dir = await tempDir();
  try {
    const context = await createFusionContext(dir, t, async () =>
      commandCompletion({ content: [] }),
    );
    for (const mutationFails of [false, true]) {
      await t.test(mutationFails ? "failed mutation" : "completed mutation", async () => {
        const path = join(dir, mutationFails ? "existing.txt" : "new.txt");
        if (mutationFails) await writeFile(path, "original\n");
        let notifications = 0;
        const fusion = createActionFusionScheduler(() => {
          if (notifications++ === 0) throw undefined;
          throw new Error("later progress failure");
        });
        const result = await callTool(
          makeWriteOverride(dir, fusion),
          { path, mode: "create", content: "saved\n", then_run: { command: "check" } },
          { ctx: context },
        );
        const report = result.details.report;
        assert.equal(report.then_run?.status, mutationFails ? "skipped" : "succeeded");
        assert.ok(notifications >= 2);
        assert.deepEqual(report.progressError, { message: "undefined" });
      });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("case-differing paths on Windows → the Fusion queue serializes mutation start and completion", {
  skip: process.platform !== "win32",
}, async (t) => {
  const dir = await tempDir();
  try {
    const fusion = createActionFusionScheduler(() => {});
    const order: string[] = [];
    const firstStarted = Promise.withResolvers<void>();
    let releaseFirst!: () => void;
    const firstRunning = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const p1 = fusion({
      toolCallId: "1",
      absolutePath: join(dir, "caseTest.txt"),
      thenRun: undefined,
      mutate: async () => {
        order.push("start-1");
        firstStarted.resolve();
        await firstRunning;
        order.push("end-1");
        return publishedMutation("first\n", { content: [], details: undefined });
      },
      signal: new AbortController().signal,
      onUpdate: () => {},
      recordCommand: () => {},
      ctx: await ctx(dir, t),
    });
    await firstStarted.promise;
    const p2 = fusion({
      toolCallId: "2",
      absolutePath: join(dir, "CASETEST.TXT"),
      thenRun: undefined,
      mutate: async () => {
        order.push("start-2");
        order.push("end-2");
        return publishedMutation("second\n", { content: [], details: undefined });
      },
      signal: new AbortController().signal,
      onUpdate: () => {},
      recordCommand: () => {},
      ctx: await ctx(dir, t),
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(order, ["start-1"]);
    releaseFirst();
    await Promise.all([p1, p2]);
    assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cancelled write waiting for a fused command → returns before the command and preserves its queue", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const commandStarted = Promise.withResolvers<void>();
  const releaseCommand = Promise.withResolvers<void>();
  const controller = new AbortController();
  const tool = makeWriteOverride(
    dir,
    createActionFusionScheduler(() => {}),
  );
  const path = "queue.txt";
  let nestedRejected = false;
  let commands = 0;
  const context = await createFusionContext(dir, t, async () => {
    commands++;
    commandStarted.resolve();
    await releaseCommand.promise;
    const nested = await callTool(tool, { path, mode: "overwrite", content: "nested\n" });
    nestedRejected = nested.isError === true;
    return commandCompletion({ content: [] });
  });
  const first = callTool(
    tool,
    { path, mode: "create", content: "first\n", then_run: { command: "hold" } },
    { ctx: context, toolCallId: "first" },
  );
  let second: typeof first | undefined;
  try {
    await Promise.race([
      commandStarted.promise,
      first.then(() => assert.fail("The first command did not start")),
    ]);
    const lookedUp = Promise.withResolvers<void>();
    const realpath = fs.realpath;
    const observeKey = t.mock.method(fs, "realpath", (target: string) =>
      realpath(target).finally(() => {
        // Resume after the resolved key has reached the queue.
        if (target === join(dir, path)) setImmediate(lookedUp.resolve);
      }),
    );
    syncBuiltinESMExports();
    try {
      second = callTool(
        tool,
        { path, mode: "overwrite", content: "second\n", then_run: { command: "unreachable" } },
        { ctx: context, toolCallId: "second", signal: controller.signal },
      );
      await Promise.race([
        lookedUp.promise,
        second.then(() => assert.fail("The waiting write finished before cancellation")),
      ]);
    } finally {
      observeKey.mock.restore();
      syncBuiltinESMExports();
    }
    controller.abort();
    const deadline = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => deadline.reject(new Error("The cancelled call still waits")),
      1_000,
    );
    try {
      const result = await Promise.race([second, deadline.promise]);
      const report = reportOf(result, "write");
      assert.equal(report?.error, "OPERATION_ABORTED");
      assert.equal(report?.publication, "NOT_PUBLISHED");
      assert.equal(report?.then_run?.status, "cancelled");
      assert.equal(commands, 1);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    releaseCommand.resolve();
    await Promise.all([first, second]);
  }
  assert.equal(nestedRejected, true);
  assert.equal(await readFile(join(dir, path), "utf8"), "first\n");
  const third = await callTool(tool, { path, mode: "overwrite", content: "third\n" });
  assert.equal(third.isError, undefined);
  assert.equal(await readFile(join(dir, path), "utf8"), "third\n");
});

test("timed command stays silent → heartbeat preserves output and stops after every terminal outcome", async (t) => {
  for (const outcome of ["succeeded", "failed", "timeout", "cancelled"] as const) {
    await t.test(outcome, async (t) => {
      const dir = await tempDir();
      t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 0 });
      const started = Promise.withResolvers<void>();
      const finished = Promise.withResolvers<CommandCompletion>();
      const controller = new AbortController();
      const events: ActionFusionProgress[] = [];
      const updates: unknown[] = [];
      try {
        const fusion = createActionFusionScheduler((event) => events.push(event));
        const context = await createFusionContext(dir, t, async (name, input, options) => {
          assert.equal(name, "bash");
          assert.deepEqual(input, { command: "check", timeout: 10 });
          observeFusionToolCall({
            type: "tool_call",
            toolName: "bash",
            toolCallId: `${outcome}/1`,
            parentToolCallId: outcome,
            input: { command: "check", timeout: 10 },
          });
          started.resolve();
          options?.onUpdate?.({
            content: [{ type: "text", text: "latest output" }],
            details: undefined,
          });
          return finished.promise;
        });
        const execution = fusion({
          toolCallId: outcome,
          absolutePath: join(dir, "target.txt"),
          thenRun: { command: "check", timeout: 10 },
          mutate: async () => {
            // Mutation time must not consume the command's timeout.
            t.mock.timers.tick(5_000);
            await writeFile(join(dir, "target.txt"), "saved\n");
            return publishedMutation("saved\n", { content: [], details: undefined });
          },
          signal: controller.signal,
          ctx: context,
          onUpdate: (update) => updates.push(update),
          recordCommand: () => {},
        });
        await started.promise;
        assert.equal(events[0].timing, undefined);
        assert.deepEqual(events.at(-1)?.timing, { timeoutSeconds: 10, remainingSeconds: 10 });
        const updateCount = updates.length;
        t.mock.timers.tick(2_000);
        assert.equal(updates.length, updateCount + 2);
        assert.equal(events.at(-1)?.timing?.remainingSeconds, 8);
        assert.deepEqual(events.at(-1)?.result?.content, [{ type: "text", text: "latest output" }]);
        if (outcome === "cancelled") controller.abort();
        finished.resolve({
          toolCall: { type: "toolCall", id: "test/1", name: "bash", arguments: {} },
          isError: outcome !== "succeeded",
          durationMs: 1,
          result: {
            details: undefined,
            content: [
              {
                type: "text",
                text:
                  outcome === "succeeded"
                    ? "complete"
                    : outcome === "timeout"
                      ? "Command timed out after 10 seconds"
                      : "command stopped\nunderlying cause",
              },
            ],
          },
        });
        await execution;
        assert.equal(events.at(-1)?.command, outcome);
        const terminalCount = updates.length;
        t.mock.timers.tick(20_000);
        assert.equal(updates.length, terminalCount);
      } finally {
        finished.resolve(commandCompletion({ content: [] }));
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

test("command omits timeout → no countdown events occur while it waits", async (t) => {
  const dir = await tempDir();
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 0 });
  const started = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<CommandCompletion>();
  const events: ActionFusionProgress[] = [];
  try {
    const fusion = createActionFusionScheduler((event) => events.push(event));
    const context = await createFusionContext(dir, t, async (name, input) => {
      assert.equal(name, "bash");
      assert.deepEqual(input, { command: "check" });
      started.resolve();
      return finished.promise;
    });
    const execution = fusion({
      toolCallId: "untimed",
      absolutePath: join(dir, "target.txt"),
      thenRun: { command: "check" },
      mutate: async () => {
        await writeFile(join(dir, "target.txt"), "saved\n");
        return publishedMutation("saved\n", { content: [], details: undefined });
      },
      signal: new AbortController().signal,
      onUpdate: () => {},
      recordCommand: () => {},
      ctx: context,
    });
    await started.promise;
    const count = events.length;
    t.mock.timers.tick(20_000);
    assert.equal(events.length, count);
    assert.equal(events.at(-1)?.timing, undefined);
    finished.resolve(commandCompletion({ content: [{ type: "text", text: "complete" }] }));
    await execution;
  } finally {
    finished.resolve(commandCompletion({ content: [] }));
    await rm(dir, { recursive: true, force: true });
  }
});

test("command returns a terminal status → reports its status and diagnostic once without rolling back", async (t) => {
  const dir = await tempDir();
  try {
    for (const status of ["failed", "timeout", "cancelled"] as const) {
      const target = join(dir, `${status}.txt`);
      let commands = 0;
      const controller = new AbortController();
      const output =
        status === "timeout"
          ? "command diagnostic\nCommand timed out after 10 seconds"
          : "command diagnostic";
      const fusion = createActionFusionScheduler(() => {});
      const context = await createFusionContext(dir, t, async (_name, _input, options) => {
        commands++;
        if (status === "cancelled") controller.abort();
        if (status === "timeout") {
          observeFusionToolCall({
            type: "tool_call",
            toolName: "bash",
            toolCallId: "test/1",
            parentToolCallId: "test",
            input: { command: "check", timeout: 10 },
          });
          options?.onUpdate?.({ content: [], details: undefined });
        }
        return {
          ...commandCompletion({ content: [{ type: "text", text: output }] }, true),
          durationMs: 1,
        };
      });
      const result = await callTool(
        makeWriteOverride(dir, fusion),
        {
          path: target,
          content: "published\n",
          mode: "create",
          then_run: { command: "check", timeout: 10 },
        },
        { ctx: context, signal: controller.signal },
      );
      const report = reportOf(result, "write");
      assert.equal(result.isError, undefined);
      assert.equal(report?.publication, "PUBLISHED");
      assert.equal(report?.then_run?.status, status);
      assert.equal(commandOutput(result), output);
      assert.equal(result.content.length, 2);
      const diagnostic = {
        text: result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
      };
      assert.equal((diagnostic.text.match(/"then_run"/g) ?? []).length, 1);
      assert.equal((diagnostic.text.match(/command diagnostic/g) ?? []).length, 1);
      assert.doesNotMatch(
        diagnostic.text,
        /the command was not run|then_run did not complete successfully/,
      );
      assert.equal(commands, 1);
      assert.equal(await readFile(target, "utf8"), "published\n");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
