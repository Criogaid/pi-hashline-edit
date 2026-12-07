import { rejectsArgument } from "./argument-error.testing.ts";
import { createEditTool } from "@earendil-works/pi-coding-agent";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { makeStrictJsonSchema } from "@earendil-works/pi-ai/api/constrained-sampling";
import { makeEditOverride } from "./tool-factories.testing.ts";
import { makeReadOverride } from "./tool-factories.testing.ts";
import { loadConfig } from "./config.ts";
import { DEFAULT_CONFIG } from "./tool-factories.testing.ts";
import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import assert from "node:assert/strict";
import { test } from "node:test";
import registerHashline from "../index.ts";
import { initTheme } from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, TuiMainScreen } from "@earendil-works/pi-tui";
import { ToolExecutionComponent } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/tool-execution.js";
import { theme } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { computeLineHash } from "../core/hash.ts";
import { callTool } from "./tool-call.testing.ts";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ActionFusionProgress } from "./report-schema.ts";
import { reportOf } from "./report.ts";
import { formatByteSize } from "./budgets.ts";
import { expectToolFailure } from "./report-failure.testing.ts";
import { STRICT_SAMPLING } from "./schema.ts";
import { NEXT_GUIDELINE } from "./report-schema.ts";
import { ACTION_FUSION_GUIDELINES } from "./action-fusion.ts";
import { generateMutationDetails } from "./mutation-result.ts";

async function registerTools(dir: string, actionFusion: boolean): Promise<ToolDefinition[]> {
  await writeFile(
    join(dir, ".pi", "settings.json"),
    JSON.stringify({ hashlineEdit: { enabled: true, actionFusion } }),
  );
  const tools: ToolDefinition[] = [];
  const api: Pick<ExtensionAPI, "exec" | "on" | "registerEntryRenderer" | "registerTool"> = {
    async exec() {
      return { stdout: dir, stderr: "", code: 0, killed: false, truncated: false };
    },
    on() {
      return () => {};
    },
    registerEntryRenderer() {},
    registerTool(tool) {
      // Pi's card receives heterogeneous tool definitions and calls them with raw arguments.
      tools.push(tool as ToolDefinition);
    },
  };
  // The fixture implements the API methods used during registration.
  await registerHashline(api as ExtensionAPI);
  return tools;
}

test("registered tools with or without Fusion → expose prompt rules and convertible strict schemas", async (t) => {
  const guidelines = {
    read: ["Files containing NUL go to native read without a Hashline header."],
    edit: [
      "Batch all steps for one file into a single edit call, and send changes to different files in the same response; they do not interfere.",
      "Before citing a line after write, edit, or replace, get its anchor from a new read or grep. Only after edit, lines above the earliest changed line keep their anchors.",
    ],
    grep: [
      "When you need several independent searches, send them as separate grep calls in one response; they run in parallel.",
    ],
  };
  await withDir(async (dir) => {
    await mkdir(join(dir, ".pi"));
    for (const actionFusion of [false, true]) {
      const tools = await registerTools(dir, actionFusion);
      assert.equal(tools.length, 5);
      for (const tool of tools) {
        const { name } = tool;
        if (name === "read" || name === "edit" || name === "grep") {
          await t.test(`${name}/Fusion ${actionFusion} → registers the tool's prompt rules`, () => {
            assert.deepEqual(tool.promptGuidelines, [
              ...guidelines[name],
              ...(name === "edit" && actionFusion ? ACTION_FUSION_GUIDELINES : []),
              NEXT_GUIDELINE,
            ]);
          });
        }
        await t.test(`${tool.name}/Fusion ${actionFusion} → declares what scripts receive`, () => {
          assert.ok(tool.outputSchema);
        });
        await t.test(`${tool.name}/Fusion ${actionFusion} → supports strict sampling`, () => {
          assert.deepEqual(tool.constrainedSampling, STRICT_SAMPLING);
          const strict = makeStrictJsonSchema(tool.parameters);
          if (tool.name === "read") {
            assert.match(tool.description, /LINE#HASH/);
            assert.partialDeepStrictEqual(tool.parameters, {
              required: ["anchors"],
              properties: { anchors: { type: "boolean" } },
            });
            assert.partialDeepStrictEqual(strict, {
              properties: { anchors: { type: "boolean" } },
            });
          }
          if (tool.name === "grep") {
            assert.partialDeepStrictEqual(tool.parameters, {
              required: ["pattern", "literal"],
              properties: { anchors: { type: "boolean" } },
            });
            assert.partialDeepStrictEqual(strict, {
              properties: { anchors: { anyOf: [{ type: "boolean" }, { type: "null" }] } },
            });
          }
          if (tool.name === "edit") {
            assert.partialDeepStrictEqual(strict, {
              type: "object",
              additionalProperties: false,
              required: actionFusion ? ["path", "steps", "then_run"] : ["path", "steps"],
              properties: {
                steps: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["action", "anchor", "end", "lines"],
                    properties: {
                      anchor: { anyOf: [{ type: "string" }, { type: "null" }] },
                      end: { anyOf: [{ type: "string" }, { type: "null" }] },
                      lines: { anyOf: [{ type: "array" }, { type: "null" }] },
                    },
                  },
                },
                ...(actionFusion
                  ? { then_run: { anyOf: [{ type: "object" }, { type: "null" }] } }
                  : {}),
              },
            });
            const properties = strict.properties as Record<
              string,
              { items?: { properties?: Record<string, unknown> } }
            >;
            assert.deepEqual(
              Object.keys(properties),
              actionFusion ? ["path", "steps", "then_run"] : ["path", "steps"],
            );
            const stepProperties = properties.steps.items?.properties;
            assert.ok(stepProperties);
            assert.deepEqual(Object.keys(stepProperties), ["action", "anchor", "end", "lines"]);
          }
        });
      }
    }
  });
});

test("raw arguments Pi coerces → registered cards display the values used for execution", async (t) => {
  await withDir(async (dir) => {
    await mkdir(join(dir, ".pi"));
    const tools = await registerTools(dir, false);
    initTheme("dark");
    const tui = new TuiMainScreen(new ProcessTerminal());
    tui.requestRender = () => {};
    const cases = [
      {
        name: "grep",
        args: { pattern: 42, literal: true, path: [1] },
        header: "grep /42/ in 1",
      },
      {
        name: "edit",
        args: { path: "a", steps: { action: "append", lines: ["x"] } },
        header: "edit a — 1 op: append ×1",
        afterDiff: "edit a — 1 op: append ×1 +1 -1",
      },
      {
        name: "replace",
        args: { path: "a", replacements: { find: "old", replace: "new", literal: true } },
        header: "replace a — 1 rule",
        afterDiff: "replace a — 1 rule +1 -1",
      },
      {
        name: "write",
        args: { path: 123, content: 42, mode: "create" },
        header: "write 123",
        body: "42",
      },
    ];
    for (const { name, args, header, body, afterDiff } of cases) {
      await t.test(name, () => {
        const tool = tools.find((tool) => tool.name === name);
        assert.ok(tool);
        const card = new ToolExecutionComponent(name, name, args, {}, tool, tui, dir);
        card.setArgsComplete();
        card.markExecutionStarted();
        const lines = () =>
          card
            .render(100)
            .map((line) => stripVTControlCharacters(line).trim())
            .filter(Boolean);
        const initial = lines();
        if (afterDiff) {
          card.updateResult({
            content: [],
            details: generateMutationDetails("old\n", "new\n", []),
            isError: false,
          });
          assert.deepEqual([initial[0], lines()[0]], [header, afterDiff]);
        } else {
          assert.deepEqual(initial.slice(0, body ? 2 : 1), body ? [header, body] : [header]);
        }
      });
    }
  });
});

test("registered error card → expanded view preserves uncoerced raw arguments", async () => {
  await withDir(async (dir) => {
    await mkdir(join(dir, ".pi"));
    const tools = await registerTools(dir, true);
    const edit = tools.find((tool) => tool.name === "edit");
    assert.ok(edit);
    initTheme("dark");
    const tui = new TuiMainScreen(new ProcessTerminal());
    tui.requestRender = () => {};
    // Coercion would wrap the singleton `steps` into an array and drop `anchor: null`.
    const rawArgs = {
      path: "draft.md",
      steps: { action: "append", anchor: null, end: "", lines: ["line"] },
    };
    let errorText = "";
    await assert.rejects(callTool(edit, rawArgs), (error: unknown) => {
      assert.ok(error instanceof Error);
      errorText = error.message;
      return true;
    });
    const card = new ToolExecutionComponent("edit", "raw-error", rawArgs, {}, edit, tui, dir);
    card.setArgsComplete();
    card.markExecutionStarted();
    card.updateResult({
      content: [{ type: "text", text: errorText }],
      details: undefined,
      isError: true,
    });
    const collapsed = stripVTControlCharacters(card.render(160).join("\n"));
    assert.match(collapsed, /edit draft\.md — 1 op: append ×1/);
    assert.match(collapsed, /steps\[0\]\.anchor: is not allowed/);
    assert.match(collapsed, /steps\[0\]\.end: is not allowed/);
    assert.match(collapsed, /to show arguments/);
    assert.doesNotMatch(collapsed, /"anchor": null/);

    card.setExpanded(true);
    const expanded = stripVTControlCharacters(card.render(160).join("\n"));
    assert.match(expanded, /arguments:/);
    assert.match(expanded, /"steps": \{/);
    assert.match(expanded, /"anchor": null/);
    assert.match(expanded, /"end": ""/);
    assert.doesNotMatch(expanded, /to show arguments/);
  });
});

test("mutation cards use Fusion by default and explicit false removes command support", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hashline-registration-"));
  try {
    await mkdir(join(dir, ".pi"));
    await writeFile(
      join(dir, ".pi", "settings.json"),
      JSON.stringify({ hashlineEdit: { enabled: true } }),
    );
    const tools: any[] = [];
    const entries: any[] = [];
    const renderers = new Map<string, any>();
    const startListeners: ((event: unknown, ctx: unknown) => void)[] = [];
    await registerHashline({
      async exec() {
        return { stdout: dir, stderr: "", code: 0, killed: false, truncated: false };
      },
      on(event: string, handler: (event: unknown, ctx: unknown) => void) {
        if (event === "session_start") startListeners.push(handler);
      },
      getSettings() {
        return {};
      },
      registerEntryRenderer(type: string, renderer: any) {
        renderers.set(type, renderer);
      },
      appendEntry(customType: string, data: unknown) {
        entries.push({ customType, data });
      },
      registerTool(tool: any) {
        tools.push(tool);
      },
    } as any);
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["write", "edit", "replace", "read", "grep"],
    );
    const grep = tools.find((tool) => tool.name === "grep");
    assert.deepEqual(Object.keys(grep.parameters.properties).sort(), [
      "anchors",
      "context",
      "glob",
      "ignoreCase",
      "limit",
      "literal",
      "multiline",
      "outputMode",
      "path",
      "pattern",
    ]);
    assert.equal(grep.parameters.additionalProperties, false);
    assert.match(
      grep.parameters.properties.ignoreCase.description,
      /no pattern contains an uppercase letter/,
    );
    assert.doesNotMatch(grep.parameters.properties.ignoreCase.description, /flag/);
    await assert.rejects(
      callTool(grep, { pattern: "needle", literal: true, anchors: true, unexpected: true }),
      rejectsArgument("unexpected", /not allowed/),
    );
    for (const tool of tools.filter((tool) => ["edit", "replace", "write"].includes(tool.name))) {
      assert.ok(
        tool.parameters.properties.then_run,
        `${tool.name} should expose then_run when actionFusion is enabled`,
      );
      assert.doesNotMatch(tool.description, /then_run/);
    }
    initTheme("dark");
    const tui = new TuiMainScreen(new ProcessTerminal());
    tui.requestRender = () => {};
    assert.ok(startListeners.length);
    for (const start of startListeners)
      start(
        {},
        {
          cwd: dir,
          mode: "tui",
          sessionManager: { getBranch: () => entries },
          ui: {
            setWidget(_key: string, content: Parameters<ExtensionContext["ui"]["setWidget"]>[1]) {
              if (typeof content === "function") content(tui, theme);
            },
          },
        },
      );
    const cases = [
      { name: "write", args: { content: "published\n", mode: "create" } },
      { name: "edit", args: { steps: [{ action: "append", lines: ["appended"] }] } },
      {
        name: "replace",
        args: { replacements: [{ literal: true, find: "published", replace: "published" }] },
      },
    ] as const;
    for (const { name, args } of cases) {
      const tool = tools.find((tool) => tool.name === name);
      const params = { path: "published.txt", ...args, then_run: { command: "exit 7" } };
      const card = new ToolExecutionComponent(name, name, params, {}, tool, tui, dir);
      card.setArgsComplete();
      card.markExecutionStarted();
      const frames: {
        command: string;
        mutationCompleted: boolean;
        output: string;
        commandOutput: string;
        expandedOutput: string;
      }[] = [];
      const result = await callTool(tool, params, {
        toolCallId: name,
        onUpdate: (update: AgentToolResult<{ actionFusion: ActionFusionProgress }>) => {
          card.updateResult({ ...update, isError: false }, true);
          const entry = entries.find(
            (entry) => entry.customType === "hashline-then-run" && entry.data.toolCallId === name,
          );
          const commandCard = renderers.get(entry.customType)(entry, { expanded: false }, theme);
          card.setExpanded(true);
          const expandedOutput = card.render(100).join("\n");
          card.setExpanded(false);
          frames.push({
            ...update.details.actionFusion,
            output: card.render(100).join("\n"),
            commandOutput: commandCard.render(100).join("\n"),
            expandedOutput,
          });
        },
        ctx: { cwd: dir },
      });
      assert.equal(
        reportOf(result, name)?.publication,
        name === "replace" ? "NOT_PUBLISHED" : "PUBLISHED",
      );
      assert.equal(reportOf(result, name)?.then_run?.status, "failed");
      assert.ok(frames[0].output.includes(theme.getBgAnsi("toolPendingBg")));
      const running = frames.find((frame) => frame.command === "running")!;
      assert.ok(running, `${name} should emit running progress`);
      assert.ok(
        running.output.includes(theme.getBgAnsi("toolSuccessBg")),
        `${name} should finish its mutation card while then_run is running`,
      );
      assert.ok(!running.output.includes(theme.getBgAnsi("toolPendingBg")));
      assert.ok(running.commandOutput.includes(theme.getBgAnsi("toolPendingBg")));
      assert.ok(frames.at(-1)!.commandOutput.includes(theme.getBgAnsi("toolErrorBg")));
      const completed = frames.find(
        (frame) => frame.command === "waiting" && frame.mutationCompleted,
      )!;
      assert.ok(
        completed?.output.includes(theme.getBgAnsi("toolSuccessBg")),
        "mutation completion must finish its card before command checks",
      );
      for (const frame of frames) {
        const expectedBackground = theme.getBgAnsi(
          frame.mutationCompleted ? "toolSuccessBg" : "toolPendingBg",
        );
        assert.ok(frame.output.includes(expectedBackground));
        assert.ok(frame.expandedOutput.includes(expectedBackground));
      }
      if (name === "replace") {
        assert.match(running.output, /No diff available/);
      }
      card.updateResult({ ...result, isError: false });
      assert.ok(card.render(100).join("\n").includes(theme.getBgAnsi("toolSuccessBg")));
      if (name === "replace") assert.match(card.render(100).join("\n"), /No net change/);
      card.setExpanded(true);
      assert.doesNotMatch(card.render(100).join("\n"), /Command exited/);
      assert.ok(card.render(100).join("\n").includes(theme.getBgAnsi("toolSuccessBg")));

      const invalid = {
        ...params,
        path: "missing.txt",
        ...(name === "write" ? { mode: "overwrite" } : {}),
      };
      const failedCard = new ToolExecutionComponent(
        name,
        `${name}-bad`,
        invalid,
        {},
        tool,
        tui,
        dir,
      );
      const failed = await callTool(tool, invalid, {
        toolCallId: `${name}-bad`,
        onUpdate: (update: AgentToolResult<unknown>) =>
          failedCard.updateResult({ ...update, isError: false }, true),
        ctx: { cwd: dir },
      });
      assert.equal(failed.isError, true);
      const report = reportOf(failed, name);
      assert.equal(report?.error, "PATH_NOT_FOUND");
      failedCard.updateResult(failed);
      const output = failedCard.render(100).join("\n");
      assert.ok(
        output.includes(theme.getBgAnsi("toolErrorBg")),
        `${name} mutation failure should turn red`,
      );
      assert.ok(!output.includes(theme.getBgAnsi("toolPendingBg")));
      failedCard.setExpanded(true);
      const expandedError = failedCard.render(400).join("\n");
      assert.ok(expandedError.includes(report?.message ?? ""));
      if (report?.cause?.message) assert.ok(expandedError.includes(report.cause.message));
      assert.match(output, /PATH_NOT_FOUND/);
      const entry = entries.find(
        (entry) =>
          entry.customType === "hashline-then-run" && entry.data.toolCallId === `${name}-bad`,
      );
      const commandOutput = renderers
        .get(entry.customType)(entry, { expanded: true }, theme)
        .render(160)
        .join("\n");
      assert.match(commandOutput, /skipped[\s\S]*Not run.*mutation did not complete/);
      assert.doesNotMatch(commandOutput, /Error reading|does not exist/);
      assert.ok(!commandOutput.includes(theme.getBgAnsi("toolErrorBg")));
    }
    assert.deepEqual(
      entries.map((entry) => entry.data.command),
      cases.flatMap(() => ["waiting", "failed", "waiting", "skipped"]),
    );
    assert.ok(
      entries.every(
        (entry) =>
          !("publication" in entry.data) &&
          !("path" in entry.data) &&
          ["unchanged", "changed", "missing", "unknown"].includes(entry.data.freshness),
      ),
    );
    await writeFile(join(dir, "stale.txt"), "header\ntarget\n");
    const edit = tools.find((tool) => tool.name === "edit");
    const stale = {
      path: "stale.txt",
      steps: [
        { action: "replace", anchor: `1#${computeLineHash(1, "target", 4)}`, lines: ["changed"] },
      ],
      then_run: { command: "exit 99" },
    };
    const staleCard = new ToolExecutionComponent("edit", "stale", stale, {}, edit, tui, dir);
    const failed = await callTool(edit, stale, {
      toolCallId: "stale",
      onUpdate: (update: AgentToolResult<unknown>) =>
        staleCard.updateResult({ ...update, isError: false }, true),
      ctx: { cwd: dir },
    });
    assert.equal(failed.isError, true);
    assert.equal(reportOf(failed, "edit")?.failures?.[0].result, "shifted");
    staleCard.updateResult(failed);
    assert.match(staleCard.render(160).join("\n"), /ANCHOR_MISMATCH/);
    const entry = entries.find(
      (entry) => entry.customType === "hashline-then-run" && entry.data.toolCallId === "stale",
    );
    const commandOutput = renderers
      .get(entry.customType)(entry, { expanded: true }, theme)
      .render(160)
      .join("\n");
    assert.match(commandOutput, /skipped/);
    assert.doesNotMatch(commandOutput, /ANCHOR_MISMATCH|candidate/);
    assert.equal(await readFile(join(dir, "stale.txt"), "utf8"), "header\ntarget\n");
    await writeFile(
      join(dir, ".pi", "settings.json"),
      JSON.stringify({ hashlineEdit: { actionFusion: false } }),
    );
    const disabledTools: any[] = [];
    await registerHashline({
      async exec() {
        return { stdout: dir, stderr: "", code: 0, killed: false, truncated: false };
      },
      on() {},
      registerEntryRenderer() {},
      registerTool(tool: any) {
        disabledTools.push(tool);
      },
    } as any);
    assert.deepEqual(
      disabledTools.map((tool) => tool.name),
      tools.map((tool) => tool.name),
    );
    for (const tool of disabledTools.filter((tool) =>
      ["edit", "replace", "write"].includes(tool.name),
    )) {
      assert.equal(tool.parameters.properties.then_run, undefined);
      assert.equal(tool.renderShell, "default");
      assert.doesNotMatch(tool.description, /then_run/);
      assert.equal(
        tool.description,
        tools.find((enabled) => enabled.name === tool.name)?.description,
      );
      // Without Action Fusion the schema has no then_run, so Pi rejects it before execute.
      await assert.rejects(
        callTool(
          tool,
          { path: "published.txt", then_run: { command: "exit 0" } },
          { ctx: { cwd: dir } },
        ),
        rejectsArgument("then_run", /not allowed/),
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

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

/** Extract a `LINE#HASH` anchor from a read/edit result text block. */
function anchorLine(block: string, line: number) {
  const m = new RegExp(`^${line}#([0-9A-Z]+)(?:§|$)`, "m").exec(block);
  if (!m) throw new Error(`line ${line} anchor not found in block`);
  return `${line}#${m[1]}`;
}

test("disabled config registers no tools — built-ins remain", async () => {
  await withDir(async (dir) => {
    await mkdir(join(dir, ".pi"));
    await writeFile(
      join(dir, ".pi", "settings.json"),
      JSON.stringify({ hashlineEdit: { enabled: false } }),
    );
    await writeFile(join(dir, "f.txt"), "old value\n");
    const registered: string[] = [];
    await registerHashline({
      async exec() {
        return { stdout: dir, stderr: "", code: 0, killed: false, truncated: false };
      },
      on() {
        assert.fail("Disabled extension must not subscribe to events");
      },
      registerEntryRenderer() {
        assert.fail("Disabled extension must not register a replay renderer");
      },
      registerTool(tool: { name: string }) {
        registered.push(tool.name);
      },
    } as any);
    assert.deepEqual(registered, []);
    const builtin = createEditTool(dir);
    const params = validateToolArguments(builtin, {
      name: "edit",
      arguments: { path: "f.txt", edits: [{ oldText: "old value", newText: "new value" }] },
    } as any);
    await call(builtin, params);
    assert.equal(await readFile(join(dir, "f.txt"), "utf-8"), "new value\n");
  });
});

test("loaded configuration controls hash length and recovery radius", async () =>
  withDir(async (dir) => {
    const text = "changed\ntarget\npadding\ntarget\n";
    await mkdir(join(dir, ".pi"));
    await writeFile(join(dir, "configured.txt"), text);
    for (const [hashLen, shiftRadius, expected] of [
      [6, 0, "unresolved"],
      [6, 1, "shifted"],
      [8, 3, "ambiguous"],
    ] as const) {
      await writeFile(
        join(dir, ".pi", "settings.json"),
        JSON.stringify({ hashlineEdit: { hashLen, shiftRadius } }),
      );
      const config = loadConfig(dir);
      const read = await call(makeReadOverride(dir, config), {
        path: "configured.txt",
        anchors: true,
      });
      assert.equal(anchorLine(read.content[0].text, 1).split("#")[1].length, hashLen);
      await expectToolFailure(
        call(makeEditOverride(dir, config), {
          path: "configured.txt",
          steps: [{ action: "delete", anchor: `1#${computeLineHash(1, "target", hashLen)}` }],
        }),
        "ANCHOR_MISMATCH",
        (report) => {
          const failure = report.failures?.[0];
          assert.equal(failure?.result, expected);
          if (failure.result === "shifted") assert.match(failure.candidate, /^2#/);
        },
      );
      assert.equal(await readFile(join(dir, "configured.txt"), "utf8"), text);
    }
  }));

test("configured read defaults bound omitted limits and returned bytes", async () =>
  withDir(async (dir) => {
    const read = makeReadOverride(dir, {
      ...DEFAULT_CONFIG,
      read: { defaultLimit: 2, maxKiB: 1 },
    });
    const description: unknown = Reflect.get(read.parameters.properties.limit, "description");
    assert.ok(typeof description === "string");
    assert.match(description, /default 2\)/);
    await writeFile(join(dir, "short.txt"), "a\nb\nc\n");
    const paged = await call(read, { path: "short.txt", anchors: true });
    assert.equal(reportOf(paged, "read")?.nextOffset, 3);
    assert.match(reportOf(paged, "read")?.next ?? "", /offset.*nextOffset/);
    assert.match(paged.content[0].text, /^2#[0-9A-Z]+§b$/m);
    assert.doesNotMatch(paged.content[0].text, /^3#/m);
    const explicit = await call(read, { path: "short.txt", anchors: true, limit: 3 });
    assert.match(explicit.content[0].text, /^3#[0-9A-Z]+§c$/m);
    await writeFile(join(dir, "wide.txt"), `${"x".repeat(2048)}\n`);
    const wide = await call(read, { path: "wide.txt", anchors: true });
    assert.equal(reportOf(wide, "read")?.lineTooLong, formatByteSize(1024));
    assert.doesNotMatch(wide.content[0].text, /^\d+#/m);
  }));
