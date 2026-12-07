import { stripVTControlCharacters } from "node:util";
import type { MockRg } from "./grep-rg.testing.ts";
import { rejectsArgument, rejectsArguments } from "./argument-error.testing.ts";
/**
 * Deterministic grep override tests. The ripgrep process module is mocked;
 * fixture files live only in a per-test system temporary directory.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, toNamespacedPath } from "node:path";
import { pathToFileURL } from "node:url";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { theme } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { computeLineHash } from "../core/hash.ts";
import { makeMockGrep } from "./grep-rg.testing.ts";
import { pairwise } from "../testing/pairwise.testing.ts";
import { Worker } from "node:worker_threads";
const { makeEditOverride } = await import("./tool-factories.testing.ts");
import { callTool } from "./tool-call.testing.ts";
const { DEFAULT_CONFIG } = await import("./tool-factories.testing.ts");
import { formatByteSize, outputBudgetsFor } from "./budgets.ts";
import { reportOf } from "./report.ts";
const { grepCounts } = await import("./grep-output.testing.ts");
const { CONTEXT_GAP, parseFileHeader } = await import("./grep-output.ts");
import { parseHashline, ROW_SEPARATOR } from "./anchor-format.ts";
import { expectToolFailure } from "./report-failure.testing.ts";
import { RegExpParser } from "@eslint-community/regexpp";
import { COMMON_RG_ARGS, LINE_LISTING_ARGS, type CandidateLines } from "./rg-process.ts";
import { fileCandidateArgs } from "./grep-rg.testing.ts";
const { DEFAULT_OUTPUT_BUDGETS } = await import("./tool-factories.testing.ts");

import { lineCandidatePatterns } from "./rg-regex.ts";

type FakeOptions = {
  code?: number | null;
  stderr?: string;
  error?: Error;
  onRun?: () => void | Promise<void>;
  paths?: string[];
  lines?: CandidateLines;
  rejectsPatterns?: boolean;
};

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "hl-grep-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function fakeBackend(options: FakeOptions = {}) {
  const calls: { kind: "paths" | "lines" | "probe"; args: readonly string[] }[] = [];
  const run = async (
    kind: "paths" | "lines",
    args: readonly string[],
    onPath: (file: string) => boolean | Promise<boolean>,
  ) => {
    calls.push({ kind, args });
    await options.onRun?.();
    if (options.error) throw options.error;
    for (const file of options.paths ?? []) {
      if (!(await onPath(file))) return { code: null, stderr: options.stderr ?? "", stopped: true };
    }
    return {
      code: options.code ?? (options.paths?.length ? 0 : 1),
      stderr: options.stderr ?? "",
      stopped: false,
    };
  };
  const backend = {
    runRgPaths: (args, _cwd, _signal, onPath) => run("paths", args, onPath),
    runRgLines: (args, _cwd, _signal, _maxLines, onFile) =>
      run("lines", args, (file) => onFile(file, options.lines ?? "all")),
    rgRejectsPatterns: async (args, _cwd, _signal) => {
      calls.push({ kind: "probe", args });
      return options.rejectsPatterns ?? false;
    },
  } satisfies MockRg;
  return { backend, calls };
}

const text = (result: any): string => result.content[0].text;
const call = (tool: any, params: any, signal?: AbortSignal) =>
  callTool(tool, params, { toolCallId: "0", signal });

test("regex patterns → call rendering shows the pattern without trailing flags", () => {
  initTheme("dark");
  const { backend } = fakeBackend();
  const tool = makeMockGrep(process.cwd(), DEFAULT_CONFIG, backend);
  const rendered = tool.renderCall!(
    { pattern: ["needle", "other"], literal: false, anchors: true, ignoreCase: true },
    theme,
  )
    .render(120)
    .join("\n");
  assert.match(stripVTControlCharacters(rendered), /\/needle \| other\/(?:\s|$)/);
});

test("streamed grep strings and null fields → render the pattern and default path without a limit", () => {
  initTheme("dark");
  const { backend } = fakeBackend();
  const tool = makeMockGrep(process.cwd(), DEFAULT_CONFIG, backend);
  for (const pattern of ["needle", null]) {
    const args: unknown = { pattern, literal: true, path: null, limit: null };
    const rendered = tool
      // Streaming arguments reach the renderer before Pi validates and coerces them.
      .renderCall(args as Parameters<typeof tool.renderCall>[0], theme)
      .render(120)
      .join("\n");
    assert.ok(rendered.includes(`/${pattern ?? ""}/`));
    assert.ok(rendered.includes("in ."));
    assert.doesNotMatch(rendered, /limit/);
  }
});

test("configured defaults → descriptions, limits, and context use registered values", async () =>
  withDir(async (dir) => {
    const file = join(dir, "configured.txt");
    const lines = [
      "before one",
      "needle one",
      "after one",
      "gap",
      "before two",
      "needle two",
      "after two",
    ];
    await writeFile(file, `${lines.join("\n")}\n`);
    const fake = fakeBackend({ paths: [file] });
    const config = {
      ...DEFAULT_CONFIG,
      grep: { ...DEFAULT_CONFIG.grep, defaultLimit: 1, defaultContext: 2 },
    };
    const tool = makeMockGrep(dir, config, fake.backend);
    for (const [field, expected] of [
      ["limit", 1],
      ["context", 2],
    ] as const) {
      const description: unknown = Reflect.get(tool.parameters.properties[field], "description");
      assert.ok(typeof description === "string");
      assert.match(description, new RegExp(`default ${expected}\\)`));
    }
    const expectedRow = (line: number) =>
      `${line}#${computeLineHash(line, lines[line - 1], config.hashLen)}${ROW_SEPARATOR}${lines[line - 1]}`;
    const rows = (result: unknown) =>
      text(result)
        .split("\n")
        .filter((line) => /^\d+#/.test(line));

    const defaults = await call(tool, {
      path: file,
      pattern: "needle",
      literal: true,
      anchors: true,
    });
    assert.deepEqual(rows(defaults), [1, 2, 3, 4].map(expectedRow));
    assert.match(text(defaults), /configured\.txt · 1 match\n/);
    assert.equal(reportOf(defaults, "grep")?.matchLimit, config.grep.defaultLimit);

    const explicit = await call(tool, {
      path: file,
      pattern: "needle",
      literal: true,
      anchors: true,
      limit: 2,
      context: 0,
    });
    assert.deepEqual(rows(explicit), [2, 6].map(expectedRow));
    assert.match(text(explicit), /configured\.txt · 2 matches\n/);
  }));

test("grep limit accepts only positive integers", async () => {
  await withDir(async (dir) => {
    const fake = fakeBackend();
    const tool = makeMockGrep(dir, DEFAULT_CONFIG, fake.backend);
    const limitSchema = tool.parameters.properties.limit;
    assert.equal(limitSchema.type, "number");
    assert.equal("minimum" in limitSchema ? limitSchema.minimum : undefined, 1);
    assert.equal("multipleOf" in limitSchema ? limitSchema.multipleOf : undefined, 1);
    for (const limit of [0, -3, 0.5, 2.5]) {
      await assert.rejects(
        call(tool, { literal: true, anchors: true, pattern: "needle", limit }),
        rejectsArgument("limit"),
      );
    }
    assert.equal(fake.calls.length, 0);
    await assert.doesNotReject(
      call(tool, { literal: true, anchors: true, pattern: "needle", limit: 1 }),
    );
  });
});

test("grep schema rejects empty search inputs and fractional context", async () =>
  withDir(async (dir) => {
    const fake = fakeBackend();
    const tool = makeMockGrep(dir, DEFAULT_CONFIG, fake.backend);
    const invalidArgs = [
      { literal: true, anchors: true, pattern: "" },
      { literal: true, anchors: true, pattern: [] },
      { literal: true, anchors: true, pattern: ["ok", ""] },
      { literal: true, anchors: true, pattern: "needle", path: "" },
      { literal: true, anchors: true, pattern: "needle", path: [] },
      { literal: true, anchors: true, pattern: "needle", glob: "" },
      { literal: true, anchors: true, pattern: "needle", glob: [] },
      { literal: true, anchors: true, pattern: "needle", limit: Number.MAX_SAFE_INTEGER + 1 },
    ];
    for (const args of invalidArgs) {
      await assert.rejects(call(tool, args), rejectsArguments(), JSON.stringify(args));
    }
    await assert.rejects(
      call(tool, { literal: true, anchors: true, pattern: "needle", context: 1.5 }),
      rejectsArgument("context"),
    );
    assert.equal(fake.calls.length, 0);
  }));

test("grep points wildcard paths to glob without changing ordinary missing-path errors", async () => {
  await withDir(async (dir) => {
    const tool = makeMockGrep(dir, DEFAULT_CONFIG, fakeBackend().backend);
    await expectToolFailure(
      call(tool, { literal: true, anchors: true, pattern: "value", path: "src/fusion-card*" }),
      "PATH_NOT_FOUND",
      (report) => {
        assert.deepEqual(report.path, ["src/fusion-card*"]);
        assert.match(report.next ?? "", /directory.*path.*wildcard.*glob/);
      },
    );
    await expectToolFailure(
      call(tool, { literal: true, anchors: true, pattern: "value", path: "src/missing" }),
      "PATH_NOT_FOUND",
      (report) => {
        assert.deepEqual(report.path, ["src/missing"]);
        assert.equal(report.next, "Check the path.");
      },
    );
  });
});

test("some grep paths are missing → searches existing paths and reports missing paths in input order", async (t) =>
  withDir(async (dir) => {
    const existing = ["present.txt", "second.txt"];
    await Promise.all(existing.map((name) => writeFile(join(dir, name), "value\n")));
    for (const [path, missing, limit] of [
      [["missing.txt", ...existing], ["missing.txt"], 10],
      [["other.txt", "present.txt", "missing.txt", "second.txt"], ["other.txt", "missing.txt"], 10],
      [["missing.txt", ...existing, "other.txt"], ["missing.txt", "other.txt"], 1],
    ] as const) {
      await t.test(`${path.join(", ")}; limit=${limit}`, async () => {
        const fake = fakeBackend({ paths: existing.map((name) => join(dir, name)) });
        const tool = makeMockGrep(dir, DEFAULT_CONFIG, fake.backend);
        const result = await callTool(tool, {
          literal: true,
          anchors: true,
          pattern: ["value"],
          path,
          limit,
          context: 0,
        });
        assert.equal(result.isError, undefined);
        const report = reportOf(result, "grep");
        assert.deepEqual(
          report?.missing,
          missing.map((name) => join(dir, name).replaceAll("\\", "/")),
        );
        assert.match(report?.next ?? "", /Correct the missing paths/);
        const payload = text(result);
        for (const name of existing.slice(0, limit))
          assert.ok(payload.includes(`${name} · 1 match`));
        assert.deepEqual(
          payload.split("\n").filter((line) => /^\d+#/.test(line)),
          existing
            .slice(0, limit)
            .map(
              () => `1#${computeLineHash(1, "value", DEFAULT_CONFIG.hashLen)}${ROW_SEPARATOR}value`,
            ),
        );
        assert.deepEqual(
          fake.calls[0].args.slice(-existing.length),
          existing.map((name) => join(dir, name)),
        );
        if (limit === 1) assert.equal(report?.matchLimit, 1);
      });
    }
  }));

test("missing file URL with a query and an @ mention → grep reports the missing path and searches existing files", async () =>
  withDir(async (dir) => {
    const file = join(dir, "present.txt");
    const absent = join(dir, "absent.txt");
    await writeFile(file, "value\n");
    const { backend } = fakeBackend({ paths: [file] });
    const result = await callTool(makeMockGrep(dir, DEFAULT_CONFIG, backend), {
      literal: true,
      anchors: true,
      pattern: "value",
      path: [file, `@${pathToFileURL(absent).href}?v=1`],
      outputMode: "count",
    });
    const report = reportOf(result, "grep");
    assert.equal(result.isError, undefined, JSON.stringify(report));
    assert.deepEqual(report?.missing, [absent.replaceAll("\\", "/")]);
    assert.equal(grepCounts(result).matches, 1);
  }));

test("question mark in the workspace path → a missing relative name does not hide existing matches", async () =>
  withDir(async (dir) => {
    const cwd = process.platform === "win32" ? toNamespacedPath(dir) : join(dir, "work?");
    if (process.platform !== "win32") await mkdir(cwd);
    const file = join(cwd, "present.txt");
    await writeFile(file, "value\n");
    const { backend } = fakeBackend({ paths: [file] });
    const result = await callTool(makeMockGrep(cwd, DEFAULT_CONFIG, backend), {
      literal: true,
      anchors: true,
      pattern: "value",
      path: ["missing.txt", "present.txt"],
      outputMode: "count",
    });
    assert.equal(result.isError, undefined, JSON.stringify(reportOf(result, "grep")));
    assert.equal(grepCounts(result).matches, 1);
    assert.deepEqual(reportOf(result, "grep")?.missing, [
      join(cwd, "missing.txt").replaceAll("\\", "/"),
    ]);
  }));

test("every grep path is missing → reports all resolved paths with default recovery", async (t) =>
  withDir(async (dir) => {
    for (const path of [["missing.txt"], ["other.txt", "missing.txt"]]) {
      await t.test(path.join(", "), async () => {
        const fake = fakeBackend();
        const tool = makeMockGrep(dir, DEFAULT_CONFIG, fake.backend);
        await expectToolFailure(
          callTool(tool, { literal: true, anchors: true, pattern: ["value"], path }),
          "PATH_NOT_FOUND",
          (report) => {
            assert.deepEqual(
              report.missing,
              path.map((name) => join(dir, name).replaceAll("\\", "/")),
            );
            assert.match(report.next ?? "", /Check the path/);
          },
        );
        assert.equal(fake.calls.length, 0);
      });
    }
  }));

test("missing grep paths exceed the diagnostic block → reports the fitting prefix and omitted count", async (t) =>
  withDir(async (dir) => {
    const budget = outputBudgetsFor(4096);
    const missing = Array.from({ length: 80 }, (_, index) => `missing-file-${index}.txt`);
    const resolved = missing.map((name) => join(dir, name).replaceAll("\\", "/"));
    const file = join(dir, "present.txt");
    await writeFile(file, "value\n");
    for (const { name, existing, error } of [
      { name: "all paths missing", existing: [], error: "PATH_NOT_FOUND" },
      { name: "one path exists", existing: [file], error: undefined },
    ]) {
      await t.test(name, async () => {
        const { backend } = fakeBackend({ paths: existing });
        const tool = makeMockGrep(dir, DEFAULT_CONFIG, backend, () => budget);
        const result = await callTool(tool, {
          literal: true,
          anchors: true,
          pattern: "value",
          path: [...missing, ...existing],
          outputMode: "count",
        });
        assert.equal(result.isError, error ? true : undefined);
        const report = reportOf({ content: result.content }, "grep");
        assert.equal(report?.error, error);
        assert.ok(report?.missing?.length);
        const bytes = Buffer.byteLength(JSON.stringify(report.missing));
        assert.ok(
          bytes <= budget.blockBytes,
          `missing uses ${bytes} bytes (budget ${budget.blockBytes})`,
        );
        const kept = report.missing.length;
        assert.deepEqual(report.missing, resolved.slice(0, kept));
        const next = resolved[kept];
        assert.ok(next !== undefined);
        assert.ok(Buffer.byteLength(JSON.stringify([...report.missing, next])) > budget.blockBytes);
        assert.equal(report.omittedMissing, resolved.length - kept);
        const detailsReport = reportOf(result, "grep");
        assert.deepEqual(detailsReport?.missing, report.missing);
        assert.equal(detailsReport?.omittedMissing, report.omittedMissing);
        if (error === undefined) {
          assert.deepEqual(result.structuredContent, {
            text: text(result),
            matches: 1,
            files: 1,
            missing: report.missing,
            omittedMissing: report.omittedMissing,
            next: report.next,
          });
        }
      });
    }
  }));

test("a missing grep path contains a wildcard alongside an existing path → reports all missing paths with glob recovery", async (t) =>
  withDir(async (dir) => {
    await writeFile(join(dir, "present.txt"), "value\n");
    for (const [path, missing] of [
      [
        ["missing.txt", "present.txt", "other*.txt"],
        ["missing.txt", "other*.txt"],
      ],
      [
        ["missing?.txt", "present.txt", "other.txt"],
        ["missing?.txt", "other.txt"],
      ],
    ] as const) {
      await t.test(path.join(", "), async () => {
        const fake = fakeBackend();
        const tool = makeMockGrep(dir, DEFAULT_CONFIG, fake.backend);
        await expectToolFailure(
          callTool(tool, { literal: true, anchors: true, pattern: ["value"], path }),
          "PATH_NOT_FOUND",
          (report) => {
            assert.deepEqual(
              report.missing,
              missing.map((name) => join(dir, name).replaceAll("\\", "/")),
            );
            assert.match(report.next ?? "", /directory.*path.*wildcard.*glob/);
          },
        );
        assert.equal(fake.calls.length, 0);
      });
    }
  }));

test("existing grep paths have no matches alongside a missing path → succeeds with zero totals and missing paths", async (t) =>
  withDir(async (dir) => {
    const file = join(dir, "present.txt");
    await writeFile(file, "other content\n");
    for (const outputMode of ["content", "files", "count"] as const) {
      await t.test(outputMode, async () => {
        const fake = fakeBackend({ paths: [file] });
        const tool = makeMockGrep(dir, DEFAULT_CONFIG, fake.backend);
        const result = await callTool(tool, {
          literal: true,
          anchors: true,
          pattern: ["value"],
          path: ["present.txt", "missing.txt"],
          outputMode,
        });
        assert.equal(result.isError, undefined);
        const report = reportOf(result, "grep");
        assert.equal(report?.matches, 0);
        assert.equal(report?.files, 0);
        assert.deepEqual(report?.missing, [join(dir, "missing.txt").replaceAll("\\", "/")]);
        assert.match(report?.next ?? "", /Correct the missing paths/);
      });
    }
  }));

test("matched files → full-line hash anchors", async () => {
  await withDir(async (dir) => {
    const a = join(dir, "a.ts");
    const b = join(dir, "b.ts");
    await writeFile(a, "alpha beta\ngamma\nalpha only\n");
    await writeFile(b, "alpha here\n");
    const fake = fakeBackend({ paths: [a, b] });

    const tool = makeMockGrep(dir, DEFAULT_CONFIG, fake.backend);
    assert.deepEqual(tool.parameters.required, ["pattern", "literal", "anchors"]);
    const result = await call(tool, { literal: true, anchors: true, pattern: "alpha" });
    const output = text(result);
    assert.match(output, /a\.ts · 2 matches/);
    assert.match(output, /b\.ts · 1 match/);
    assert.match(output, new RegExp(`1#${computeLineHash(1, "alpha beta", 4)}§alpha beta`));
    assert.match(output, /3#[0-9A-Z]+§alpha only/);
  });
});

test("grep payload blocks → only a single complete content or count block omits report totals", async () =>
  withDir(async (dir) => {
    const paths = [join(dir, "a.txt"), join(dir, "b.txt")];
    await Promise.all(paths.map((path) => writeFile(path, "needle\nneedle\n")));
    const truncatedBytes = Buffer.byteLength("a.txt · 2 matches\n");
    for (const [outputMode, fileCount, truncated, reported] of [
      ["content", 1, false, false],
      ["count", 1, false, false],
      ["content", 2, false, true],
      ["count", 2, false, true],
      ["files", 1, false, true],
      ["content", 1, true, true],
      ["content", 0, false, true],
      ["count", 0, false, true],
      ["files", 0, false, true],
    ] as const) {
      const { backend } = fakeBackend({ paths: paths.slice(0, fileCount) });
      const budget = {
        ...DEFAULT_OUTPUT_BUDGETS,
        grepBytes: truncated ? truncatedBytes : DEFAULT_OUTPUT_BUDGETS.grepBytes,
      };
      const tool = makeMockGrep(dir, DEFAULT_CONFIG, backend, () => budget);
      const result = await callTool(tool, {
        path: dir,
        pattern: "needle",
        literal: true,
        anchors: true,
        outputMode,
      });
      assert.equal(result.isError, undefined);
      const report = reportOf(result, "grep");
      assert.ok(report);
      const context = JSON.stringify({ outputMode, fileCount, truncated });
      assert.equal(Object.hasOwn(report, "matches"), reported, context);
      assert.equal(Object.hasOwn(report, "files"), reported, context);
      if (reported) {
        assert.equal(report.matches, fileCount * 2, context);
        assert.equal(report.files, fileCount, context);
      }
      assert.equal(
        report.outputLimit,
        truncated ? formatByteSize(budget.grepBytes) : undefined,
        context,
      );
      const blocks = fileCount === 0 || !reported ? 1 : 2;
      assert.equal(result.content.length, blocks, context);
      assert.ok(
        tool.outputSchema && Value.Check(tool.outputSchema, result.structuredContent),
        context,
      );
      assert.partialDeepStrictEqual(
        result.structuredContent,
        {
          text: fileCount === 0 ? "" : text(result),
          matches: fileCount * 2,
          files: fileCount,
        },
        context,
      );
    }
  }));

test("grep byte limit before a file header → keeps the separator with the header", async () =>
  withDir(async (dir) => {
    const paths = [join(dir, "a.txt"), join(dir, "b.txt")];
    await Promise.all(paths.map((path) => writeFile(path, "needle\n")));
    const { backend } = fakeBackend({ paths });
    const args = { path: dir, pattern: ["needle"], literal: true, anchors: true, context: 0 };
    const find = (grepBytes: number) =>
      callTool(
        makeMockGrep(dir, DEFAULT_CONFIG, backend, () => ({
          ...DEFAULT_OUTPUT_BUDGETS,
          grepBytes,
        })),
        args,
      );
    const [first, second] = text(await find(DEFAULT_OUTPUT_BUDGETS.grepBytes)).split("\n\n");
    const secondHeader = second.split("\n")[0];
    for (const [bytes, expected] of [
      [Buffer.byteLength(first) + 1, first],
      [
        Buffer.byteLength(first) + 2 + Buffer.byteLength(secondHeader),
        `${first}\n\n${secondHeader}`,
      ],
    ] as const) {
      const result = await find(bytes);
      assert.equal(result.isError, undefined);
      assert.equal(text(result), expected);
      assert.ok(reportOf(result, "grep")?.outputLimit);
      assert.deepEqual(grepCounts(result), { matches: 2, files: 2 });
    }
  }));

test("grep output byte limit → recovery follows output mode and effective context before match limit", async () =>
  withDir(async (dir) => {
    const paths = Array.from({ length: 8 }, (_, index) => join(dir, `file-${index}.txt`));
    await Promise.all(
      paths.map((path) => writeFile(path, "before\nneedle\nafter\nneedle\nafter\nneedle\nafter\n")),
    );
    // Room for the header and one hit, but not its preceding context as well.
    const hit = `2#${computeLineHash(2, "needle", DEFAULT_CONFIG.hashLen)}${ROW_SEPARATOR}needle`;
    const budget = {
      ...DEFAULT_OUTPUT_BUDGETS,
      grepBytes: Buffer.byteLength(`file-0.txt · 3 matches\n${hit}`),
    };
    const config = {
      ...DEFAULT_CONFIG,
      grep: { ...DEFAULT_CONFIG.grep, defaultContext: 2 },
    };
    for (const [outputMode, context, limit, expected] of [
      ["content", 2, 1000, "Set context to 0 to see more of the omitted matches."],
      ["content", undefined, 1000, "Set context to 0 to see more of the omitted matches."],
      ["content", 0, 1000, "Narrow path, glob, or pattern to see the omitted output."],
      ["files", undefined, 1000, "Narrow path, glob, or pattern to see the omitted output."],
      ["count", undefined, 1000, "Narrow path, glob, or pattern to see the omitted output."],
      ["content", 2, 12, "Set context to 0 to see more of the omitted matches."],
      ["content", 0, 12, "Narrow path, glob, or pattern to see the omitted output."],
    ] as const) {
      const { backend } = fakeBackend({ paths });
      const result = await callTool(
        makeMockGrep(dir, config, backend, () => budget),
        {
          path: dir,
          pattern: ["needle"],
          literal: true,
          anchors: true,
          outputMode,
          context,
          limit,
        },
      );
      const scenario = JSON.stringify({ outputMode, context, limit });
      assert.equal(result.isError, undefined, scenario);
      const report = reportOf(result, "grep");
      assert.ok(report, scenario);
      assert.equal(report.outputLimit, formatByteSize(budget.grepBytes), scenario);
      assert.equal(report.matchLimit, limit === 12 ? limit : undefined, scenario);
      assert.equal(report.next, expected, scenario);
    }
  }));

test("grep byte limit with every line matched → removing context is not suggested", async () =>
  withDir(async (dir) => {
    const path = join(dir, "all.txt");
    await writeFile(path, `needle ${"x".repeat(100)}\n`.repeat(200));
    const { backend } = fakeBackend({ paths: [path] });
    const tool = makeMockGrep(dir, DEFAULT_CONFIG, backend, () => outputBudgetsFor(4096));
    const args = { path, pattern: ["needle"], literal: true, anchors: true, limit: 200 };
    const withContext = await callTool(tool, { ...args, context: 1 });
    const withoutContext = await callTool(tool, { ...args, context: 0 });
    assert.equal(text(withContext), text(withoutContext));
    assert.ok(reportOf(withContext, "grep")?.outputLimit);
    assert.equal(reportOf(withContext, "grep")?.next, reportOf(withoutContext, "grep")?.next);
  }));

test("grep anchor selection → content rows retain context and metadata", async () =>
  withDir(async (dir) => {
    const path = join(dir, "context.txt");
    await writeFile(path, "before\nneedle\nafter\n");
    const { backend } = fakeBackend({ paths: [path] });
    const tool = makeMockGrep(dir, DEFAULT_CONFIG, backend);
    for (const anchors of [false, true]) {
      const result = await callTool(tool, {
        path,
        pattern: ["needle"],
        literal: true,
        anchors,
        context: 1,
      });
      const rows = text(result).split("\n");
      assert.match(rows[0], /context\.txt · 1 match/);
      for (const [index, content] of ["before", "needle", "after"].entries()) {
        const prefix = anchors
          ? `${index + 1}#${computeLineHash(index + 1, content, DEFAULT_CONFIG.hashLen)}`
          : `${index + 1}`;
        assert.equal(rows[index + 1], `${prefix}§${content}`);
      }
    }
  }));

test("context rows around matches that are far apart → a gap row separates the groups of one file", async () =>
  withDir(async (dir) => {
    const path = join(dir, "gaps.txt");
    const hits = new Set([2, 4, 10]);
    await writeFile(
      path,
      Array.from(
        { length: 12 },
        (_, i) => `${hits.has(i + 1) ? "needle" : "other"} ${i + 1}\n`,
      ).join(""),
    );
    const { backend } = fakeBackend({ paths: [path] });
    const tool = makeMockGrep(dir, DEFAULT_CONFIG, backend);
    const shown = async (context: number) =>
      text(
        await callTool(tool, { path, pattern: ["needle"], literal: true, anchors: true, context }),
      )
        .split("\n")
        .slice(1)
        .map((row) => (row === CONTEXT_GAP ? row : parseHashline(row)?.lineNo));
    // Lines 2 and 4 share the context row between them, so they form one group.
    assert.deepEqual(await shown(1), ["1", "2", "3", "4", "5", CONTEXT_GAP, "9", "10", "11"]);
    // Without context every row is a match, and no row marks the distance between them.
    assert.deepEqual(await shown(0), ["2", "4", "10"]);
  }));

test("small grep payload and a long multibyte path → keeps the only anchored match", async () =>
  withDir(async (dir) => {
    const subdir = join(dir, "项目".repeat(25));
    const path = join(subdir, `${"文档".repeat(25)}.md`);
    await mkdir(subdir);
    const pattern = "命中";
    const line = pattern + "文".repeat(600);
    await writeFile(path, `${line}\n`);
    const { backend } = fakeBackend({ paths: [path] });
    const budget = outputBudgetsFor(4_096);
    const result = await callTool(
      makeMockGrep(dir, DEFAULT_CONFIG, backend, () => budget),
      {
        path,
        pattern,
        literal: true,
        anchors: true,
        context: 0,
        limit: 1,
      },
    );

    const payload = text(result);
    const [, row = ""] = payload.split("\n");
    const parsedRow = parseHashline(row);
    assert.ok(parsedRow, `Expected an anchored match row after the header:\n${payload}`);
    assert.equal(parsedRow.lineNo, "1");
    assert.ok(Buffer.byteLength(payload) <= budget.grepBytes);

    const marker = /^\[partial, columns 1-(\d+)\]/.exec(parsedRow.content);
    assert.ok(marker);
    const width = Number(marker[1]);
    assert.equal(parsedRow.content, `${marker[0]} ${line.slice(0, width)}…`);
    const report = reportOf(result, "grep");
    assert.ok(report);
    assert.equal(report.linePreviewLimit, width);
    assert.equal(report.outputLimit, undefined);
  }));

test("grep preview ends between surrogate halves → stops before the complete character", async () =>
  withDir(async (dir) => {
    const path = join(dir, "a.txt");
    const units = DEFAULT_OUTPUT_BUDGETS.grepPreviewUnits - 1;
    const prefix = "x".repeat(units);
    await writeFile(path, `${prefix}🙂tail`);
    const { backend } = fakeBackend({ paths: [path] });
    const result = await callTool(makeMockGrep(dir, DEFAULT_CONFIG, backend), {
      path,
      pattern: "x",
      literal: true,
      anchors: true,
    });
    const [, row = ""] = text(result).split("\n");
    assert.equal(parseHashline(row)?.content, `[partial, columns 1-${units}] ${prefix}…`);
    assert.equal(reportOf(result, "grep")?.linePreviewLimit, units);
  }));

test("a tiny row budget at an astral match → shows the complete character or just an ellipsis", async () =>
  withDir(async (dir) => {
    const path = join(dir, "a.txt");
    const pattern = "🍊";
    await writeFile(path, pattern.repeat(20));
    const { backend } = fakeBackend({ paths: [path] });
    const args = { path, pattern, literal: true, anchors: true };
    const full = await callTool(makeMockGrep(dir, DEFAULT_CONFIG, backend), args);
    const prefix = text(full).split(pattern)[0];
    for (const [preview, kept] of [
      [`${pattern}…`, 2],
      ["…", 0],
    ] as const) {
      const expected = prefix + preview;
      const result = await callTool(
        makeMockGrep(dir, DEFAULT_CONFIG, backend, () => ({
          ...DEFAULT_OUTPUT_BUDGETS,
          grepBytes: Buffer.byteLength(expected),
        })),
        args,
      );
      assert.equal(text(result), expected);
      assert.equal(reportOf(result, "grep")?.linePreviewLimit, kept);
    }
  }));

test("grep output truncates preview rows → reports only displayed preview facts", async () =>
  withDir(async (dir) => {
    const paths = [join(dir, "a.txt"), join(dir, "z.txt")];
    const budget = DEFAULT_OUTPUT_BUDGETS;
    await writeFile(paths[0], "needle\n".repeat(3));
    await writeFile(
      paths[1],
      Buffer.concat([
        Buffer.from("needle\nneedle "),
        Buffer.from([0xff]),
        Buffer.from("z".repeat(budget.grepPreviewUnits + 1)),
      ]),
    );
    const { backend } = fakeBackend({ paths });
    const args = { path: dir, pattern: "needle", literal: true, anchors: true };
    const full = await callTool(
      makeMockGrep(dir, DEFAULT_CONFIG, backend, () => budget),
      args,
    );
    const rows = text(full).split("\n");
    const headerIndex = rows.findIndex((row) => row.startsWith("z.txt ·"));
    assert.ok(headerIndex > 0);
    for (const keptLines of [headerIndex - 1, headerIndex + 1, headerIndex + 2, rows.length]) {
      const expected = rows.slice(0, keptLines).join("\n");
      const result = await callTool(
        makeMockGrep(dir, DEFAULT_CONFIG, backend, () => ({
          ...budget,
          grepBytes: Buffer.byteLength(expected),
        })),
        args,
      );
      assert.equal(text(result), expected);
      const report = reportOf(result, "grep");
      assert.ok(report);
      assert.deepEqual(report.invalidUtf8, keptLines > headerIndex + 1 ? ["z.txt"] : undefined);
      assert.equal(
        report.linePreviewLimit,
        keptLines === rows.length ? budget.grepPreviewUnits : undefined,
      );
      assert.deepEqual(grepCounts(result), { matches: 5, files: 2 });
    }
  }));

test(
  "Windows absolute path outside cwd → grep header uses forward slashes",
  {
    skip: process.platform !== "win32",
  },
  async () =>
    withDir(async (dir) => {
      const cwd = join(dir, "workspace");
      await mkdir(cwd);
      const path = join(dir, "outside.txt");
      await writeFile(path, "needle\n");
      const { backend } = fakeBackend({ paths: [path] });
      const result = await callTool(makeMockGrep(cwd, DEFAULT_CONFIG, backend), {
        path,
        pattern: "needle",
        literal: true,
        anchors: true,
      });
      assert.equal(result.isError, undefined);
      assert.equal(text(result).split("\n")[0], `${path.replaceAll("\\", "/")} · 1 match`);
    }),
);

test("file changes after matching → summary modes retain the snapshot and content omits changed files", async (t) => {
  await withDir(async (dir) => {
    const file = join(dir, "grep.txt");
    const unchanged = join(dir, "unchanged.txt");
    await writeFile(unchanged, "needle\n");
    const mutations = [
      [Buffer.from("needle\nold context\n"), Buffer.from("changed\nnew context\n")],
      [Buffer.from("needle\n"), Buffer.alloc(0)],
      [
        Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x0a, 0xff]),
        Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x0a, 0xfe]),
      ],
    ] as const;
    const outputModes = [
      ["files", false],
      ["count", false],
      ["content", false],
      ["content", true],
    ] as const;
    for (const [[before, after], multiline, [outputMode, keepOtherFile]] of pairwise(
      mutations,
      [false, true] as const,
      outputModes,
    )) {
      await t.test(
        `${outputMode}, other file=${keepOtherFile}, multiline=${multiline}, bytes=${before.toString("hex")}`,
        async (t) => {
          await writeFile(file, before);
          const paths = keepOtherFile ? [file, unchanged] : [file];
          const emit = Worker.prototype.emit;
          let replies = 0;
          let changed = false;
          t.mock.method(
            Worker.prototype,
            "emit",
            function (this: Worker, event: string | symbol, ...args: unknown[]) {
              if (event === "message" && ++replies === paths.length) {
                changed = true;
                fs.writeFileSync(file, after);
              }
              return emit.call(this, event, ...args);
            },
          );
          const fake = fakeBackend({ paths });
          const result = await call(makeMockGrep(dir, DEFAULT_CONFIG, fake.backend), {
            pattern: "needle",
            literal: true,
            anchors: true,
            multiline,
            outputMode,
            context: 1,
          });
          assert.equal(changed, true);
          if (outputMode !== "content") {
            assert.equal(result.isError, undefined);
            assert.deepEqual(grepCounts(result), { matches: 1, files: 1 });
            assert.equal(reportOf(result, "grep")?.diagnostics, undefined);
            assert.match(text(result), /grep\.txt/);
          } else {
            assert.match(reportOf(result, "grep")?.diagnostics ?? "", /grep\.txt/);
            assert.match(
              reportOf(result, "grep")?.diagnostics ?? "",
              /File changed during search\./,
            );
            if (keepOtherFile) {
              assert.equal(result.isError, undefined);
              assert.deepEqual(grepCounts(result), { matches: 1, files: 1 });
              assert.match(text(result), /unchanged\.txt · 1 match/);
              assert.doesNotMatch(text(result), /grep\.txt ·/);
            } else {
              assert.equal(result.isError, true);
              assert.equal(reportOf(result, "grep")?.error, "SEARCH_INCOMPLETE");
            }
          }
        },
      );
    }
  });
});

test("excluded changed file → contributes no preview limit or recovery to complete output", async (t) => {
  await withDir(async (dir) => {
    const changedFile = join(dir, "changed.txt");
    const stableFile = join(dir, "stable.txt");
    const stableLines = ["before", "needle stable", "after"];
    await writeFile(changedFile, "needle\n");
    await writeFile(stableFile, `${stableLines.join("\n")}\n`);
    const paths = [changedFile, stableFile];
    const emit = Worker.prototype.emit;
    let replies = 0;
    t.mock.method(
      Worker.prototype,
      "emit",
      function (this: Worker, event: string | symbol, ...args: unknown[]) {
        if (event === "message" && ++replies === paths.length) {
          fs.writeFileSync(
            changedFile,
            `needle${"x".repeat(DEFAULT_OUTPUT_BUDGETS.grepPreviewUnits)}\n`,
          );
        }
        return emit.call(this, event, ...args);
      },
    );
    const { backend } = fakeBackend({ paths });
    const result = await callTool(makeMockGrep(dir, DEFAULT_CONFIG, backend), {
      pattern: "needle",
      literal: true,
      anchors: true,
      outputMode: "content",
      context: 1,
    });
    const report = reportOf(result, "grep");
    assert.equal(result.isError, undefined);
    assert.deepEqual(grepCounts(result), { matches: 1, files: 1 });
    assert.match(report?.diagnostics ?? "", /changed\.txt: File changed during search\./);
    assert.match(text(result), /^stable\.txt · 1 match\n/);
    assert.deepEqual(
      text(result).split("\n").slice(1),
      stableLines.map(
        (line, index) =>
          `${index + 1}#${computeLineHash(index + 1, line, DEFAULT_CONFIG.hashLen)}${ROW_SEPARATOR}${line}`,
      ),
    );
    assert.equal(report?.linePreviewLimit, undefined);
    assert.equal(report?.next, undefined);
  });
});

test("candidate selection → reports matches without internal strategy facts", async () =>
  withDir(async (dir) => {
    const file = join(dir, "input.txt");
    await writeFile(file, "abc \nneedle");
    for (const [pattern, multiline] of [
      ["needle", false],
      ["needle", true],
      ["[^x\\s]{3}\\s", true],
    ] as const) {
      const fake = fakeBackend({ paths: [file] });
      const result = await callTool(makeMockGrep(dir, DEFAULT_CONFIG, fake.backend), {
        path: file,
        pattern,
        literal: false,
        anchors: true,
        multiline,
      });
      assert.equal(result.isError, undefined);
      assert.equal(grepCounts(result).matches, 1);
      assert.equal(reportOf(result, "grep")?.scanLimit, undefined);
      assert.equal(fake.calls[0].kind, multiline ? "paths" : "lines");
    }
  }));

test("grep in a subdirectory returns a path that edits the matching file", async () => {
  await withDir(async (dir) => {
    await mkdir(join(dir, "src"));
    const original = "export const status = 1;\nexport const context = 1;\n";
    const rootFile = join(dir, "status.ts");
    const matchedFile = join(dir, "src", "status.ts");
    await writeFile(rootFile, original);
    await writeFile(matchedFile, original);
    const fake = fakeBackend({ paths: [matchedFile] });
    const result = await call(makeMockGrep(dir, DEFAULT_CONFIG, fake.backend), {
      literal: true,
      anchors: true,
      pattern: "status",
      path: "src",
      context: 1,
    });
    const output = text(result);
    const displayPath = output.split(" · ")[0];
    const contextAnchor = /^(2#[0-9A-Z]+)§/m.exec(output)?.[1];
    assert.ok(contextAnchor);
    const edit: any = makeEditOverride(dir, DEFAULT_CONFIG);
    await call(edit, {
      path: displayPath,
      steps: [
        {
          action: "replace",
          anchor: contextAnchor,
          lines: ["export const context = 2;"],
        },
      ],
    });
    assert.equal(
      await readFile(matchedFile, "utf-8"),
      "export const status = 1;\nexport const context = 2;\n",
    );
    assert.equal(await readFile(rootFile, "utf-8"), original);
  });
});

test("context preserves logical CRLF anchors around a matched line", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "a.ts");
    await writeFile(
      file,
      "outside-before\r\nalpha beta drop\r\nbefore survivor §│|\r\nalpha beta §│|\r\nafter survivor\r\nalpha only\r\noutside-after\r\n",
    );
    const fake = fakeBackend({ paths: [file] });

    const tool = makeMockGrep(dir, DEFAULT_CONFIG, fake.backend);
    const contextSchema: any = tool.parameters.properties.context;
    assert.equal(contextSchema.type, "number");
    assert.equal(contextSchema.minimum, 0);
    assert.equal(contextSchema.maximum, 20);
    assert.equal(contextSchema.multipleOf, 1);
    const result = await call(tool, {
      pattern: "beta §│\\|$",
      literal: false,
      anchors: true,
      context: 1,
    });
    assert.equal(
      text(result),
      [
        "a.ts · 1 match",
        `3#${computeLineHash(3, "before survivor §│|", 4)}${ROW_SEPARATOR}before survivor §│|`,
        `4#${computeLineHash(4, "alpha beta §│|", 4)}${ROW_SEPARATOR}alpha beta §│|`,
        `5#${computeLineHash(5, "after survivor", 4)}${ROW_SEPARATOR}after survivor`,
      ].join("\n"),
    );
  });
});

test("scope filters and output modes → confirmed files and counts are preserved", async () => {
  await withDir(async (dir) => {
    const a = join(dir, "a.ts");
    const b = join(dir, "b.ts");
    await writeFile(a, "Foo a.b\n");
    await writeFile(b, "foo a.b\n");
    const fake = fakeBackend({ paths: [a, b] });

    const files = await call(makeMockGrep(dir, DEFAULT_CONFIG, fake.backend), {
      pattern: ["Foo", "a.b"],
      path: ["a.ts", "b.ts"],
      glob: ["*.ts", "!**/*.test.ts"],
      literal: true,
      anchors: true,
      outputMode: "files",
    });
    assert.deepEqual(text(files).split("\n").sort(), ["a.ts", "b.ts"]);
    assert.ok(
      fake.calls.some(({ args }) => args.includes("*.ts") && args.includes("!**/*.test.ts")),
    );
    assert.deepEqual(fake.calls.at(-1)?.args.slice(-2), ["a.ts", "b.ts"]);

    const count = await call(makeMockGrep(dir, DEFAULT_CONFIG, fake.backend), {
      literal: true,
      anchors: true,
      pattern: "foo",
      outputMode: "count",
    });
    assert.deepEqual(text(count).split("\n").sort(), ["a.ts: 1", "b.ts: 1"]);
    assert.deepEqual(grepCounts(count), { matches: 2, files: 2 });
  });
});

for (const diagnosticLineCount of [0, 80]) {
  test(`grep renders ${diagnosticLineCount ? "long errors fully when expanded" : "short errors fully when collapsed"}`, async () => {
    initTheme("dark");
    const diagnostic = [
      "rg: initialization failed:",
      "    loading search engine",
      ...Array.from({ length: diagnosticLineCount }, (_, index) => `diagnostic ${index}`),
      "error: missing runtime library",
    ].join("\n");
    const fake = fakeBackend({ code: 2, stderr: diagnostic });
    const tool = makeMockGrep(process.cwd(), DEFAULT_CONFIG, fake.backend);
    const args = { pattern: ["(?<=a+)b"], literal: false, anchors: true };
    const failure: Awaited<ReturnType<typeof tool.execute>> = await callTool(tool, args);
    assert.equal(failure.isError, true);
    const errorText = failure.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");

    const render = (expanded: boolean) =>
      tool
        .renderResult(
          { content: [{ type: "text", text: errorText }], details: undefined },
          { isPartial: false, expanded },
          theme,
          {
            args,
            toolCallId: "test",
            invalidate() {},
            lastComponent: undefined,
            state: {},
            cwd: process.cwd(),
            executionStarted: true,
            durationMs: undefined,
            outputPad: 1,
            keyText: () => "",
            keyHint: (_key, description) => description,
            argsComplete: true,
            isPartial: false,
            expanded,
            showImages: false,
            isError: true,
          },
        )
        .render(120)
        .join("\n");

    const collapsed = render(false);
    const expanded = render(true);
    for (const line of diagnostic.split("\n")) {
      assert.ok(expanded.includes(line), `Expanded error omitted ${JSON.stringify(line)}`);
      if (!diagnosticLineCount) {
        assert.ok(collapsed.includes(line), `Collapsed error omitted ${JSON.stringify(line)}`);
      }
    }
    if (diagnosticLineCount) {
      assert.match(collapsed, /initialization failed/);
      assert.doesNotMatch(collapsed, /missing runtime library/);
      assert.ok(collapsed.split("\n").length < expanded.split("\n").length);
    }
  });
}

test("aligns TUI line numbers across files to the widest result", () => {
  const tool = makeMockGrep(process.cwd(), DEFAULT_CONFIG, fakeBackend().backend);
  const raw = [
    "a.ts · 2 matches",
    "99#ABCD§  alpha",
    "100#ABCD§    beta",
    "b.ts · 1 match",
    "7#ABCD§gamma",
  ].join("\n");
  const theme = { fg: (_color: string, value: string) => value };
  const rendered = tool.renderResult!(
    { content: [{ type: "text", text: raw }], details: undefined },
    { isPartial: false, expanded: true },
    theme as any,
    {} as any,
  )
    .render(80)
    .map((line: string) => line.trimEnd());
  const rows = rendered.filter((line: string) => /^\s+\d+:/.test(line));
  assert.deepEqual(
    rows.map((line: string) => line.indexOf(":")),
    [6, 6, 6],
  );
});

test("collapsed card with more rows than its preview → hides rows but still shows the report's facts", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "a.ts");
    await writeFile(file, Array.from({ length: 40 }, (_, index) => `alpha ${index}\n`).join(""));
    const tool = makeMockGrep(dir, DEFAULT_CONFIG, fakeBackend({ paths: [file] }).backend);
    const args = { pattern: ["alpha"], literal: true, anchors: true, limit: 30 };
    const result = await call(tool, args);
    const facts = reportOf(result, "grep");
    assert.equal(facts?.matchLimit, 30);
    const plain = { fg: (_color: string, value: string) => value, bold: (value: string) => value };
    const render = (expanded: boolean): string[] =>
      tool.renderResult!(
        result,
        { isPartial: false, expanded },
        plain as any,
        {
          args,
          isError: false,
          keyHint: (_key: string, description: string) => description,
        } as any,
      )
        .render(200)
        .map((line: string) => line.trimEnd());
    const collapsed = render(false);
    const expanded = render(true);
    assert.ok(collapsed.length < expanded.length);
    const stated = expanded.slice(
      expanded.findLastIndex((line) => /^\s+\d+: alpha /.test(line)) + 1,
    );
    assert.ok(stated.length > 0);
    assert.deepEqual(collapsed.slice(-stated.length), stated);
  });
});

test("matching rows exceed limit → bounded results offer optional continuation", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "a.ts");
    await writeFile(file, "alpha beta\nalpha only\nalpha later\n");
    const fake = fakeBackend({ paths: [file] });

    const limit = 1;
    const result = await call(makeMockGrep(dir, DEFAULT_CONFIG, fake.backend), {
      literal: true,
      anchors: true,
      pattern: "alpha",
      limit,
    });
    assert.match(text(result), /1#[0-9A-Z]+§alpha beta/);
    assert.equal(reportOf(result, "grep")?.matchLimit, limit);
    assert.match(
      reportOf(result, "grep")?.next ?? "",
      /if you need more matches.*raise limit.*after the last one shown/i,
    );
  });
});

test("literal punctuation → exact text is matched", async () =>
  withDir(async (dir) => {
    const file = join(dir, "literal.txt");
    await writeFile(file, "foo(0)\n");
    const fake = fakeBackend({ paths: [file] });
    const tool = makeMockGrep(dir, DEFAULT_CONFIG, fake.backend);
    const result = await call(tool, { pattern: "foo(0)", literal: true, anchors: true });
    assert.match(text(result), /1#[0-9A-Z]+§foo\(0\)/);
    assert.equal(fake.calls.length, 1);
  }));

test("literal pipe patterns find no match → alternatives recovery preserves literal intent", async () =>
  withDir(async (dir) => {
    const path = join(dir, "pipe.txt");
    const { backend } = fakeBackend({ paths: [path] });
    const tool = makeMockGrep(dir, DEFAULT_CONFIG, backend);
    for (const { pattern, literal, source, matches, literalPipe } of [
      { pattern: "foo|bar", literal: true, source: "foo\nbar\n", matches: 0, literalPipe: true },
      {
        pattern: ["foo", "bar"],
        literal: true,
        source: "foo\nbar\n",
        matches: 2,
        literalPipe: false,
      },
      { pattern: "foo|bar", literal: false, source: "unrelated\n", matches: 0, literalPipe: false },
      { pattern: "a||b", literal: true, source: "a||b\n", matches: 1, literalPipe: false },
      {
        pattern: ["missing", "foo|bar"],
        literal: true,
        source: "foo\nbar\n",
        matches: 0,
        literalPipe: true,
      },
    ]) {
      await writeFile(path, source);
      const result = await callTool(tool, { path, pattern, literal, anchors: true });
      const context = JSON.stringify({ pattern, literal, source });
      assert.equal(result.isError, undefined, context);
      assert.deepEqual(grepCounts(result), { matches, files: matches > 0 ? 1 : 0 }, context);
      const report = reportOf(result, "grep");
      assert.ok(report);
      assert.equal(Object.hasOwn(report, "literalPipe"), literalPipe, context);
      assert.equal(report.literalPipe, literalPipe ? true : undefined, context);
      if (literalPipe) {
        assert.match(
          report.next ?? "",
          /if you meant alternatives.*each as its own pattern item.*otherwise.*literal matching/i,
          context,
        );
      } else {
        assert.equal(report.next, undefined, context);
      }
    }
  }));

test("invalid JavaScript → its field rejects before file discovery", async () =>
  withDir(async (dir) => {
    for (const [pattern, field] of [
      ["(", "pattern[0]"],
      [["plain", "("], "pattern[1]"],
      ["(?m)^foo", "pattern[0]"],
      [["plain", "(?m)^foo"], "pattern[1]"],
      ["(?i)abc", "pattern[0]"],
      [["plain", "(?i)abc"], "pattern[1]"],
      ["queueTool(", "pattern[0]"],
      [["queueTool(", "\\bfoo\\b"], "pattern[0]"],
      ["*", "pattern[0]"],
    ] as const) {
      const fake = fakeBackend();
      const tool = makeMockGrep(dir, DEFAULT_CONFIG, fake.backend);
      await assert.rejects(
        call(tool, { path: "missing.txt", pattern, literal: false, anchors: true }),
        rejectsArgument(field, /Invalid regular expression/),
      );
      assert.equal(fake.calls.length, 0);
    }
  }));

test("grep OR arrays accept more than sixteen patterns in one line scan", async () => {
  await withDir(async (dir) => {
    const fake = fakeBackend();
    const tool = makeMockGrep(dir, DEFAULT_CONFIG, fake.backend);
    const patterns = Array.from({ length: 17 }, (_, index) => `pattern${index}`);
    assert.equal(
      reportOf(await call(tool, { literal: true, anchors: true, pattern: patterns }), "grep")
        ?.matches,
      0,
    );
    assert.equal(fake.calls.length, 1);
  });
});

test("character classes, literals, and empty-line searches → valid nonempty patterns", async () => {
  await withDir(async (dir) => {
    const fake = fakeBackend();
    const tool = makeMockGrep(dir, DEFAULT_CONFIG, fake.backend);
    for (const pattern of ["[\\w.*]*", "^[\\w.*]+$", "[\\w.*]?"]) {
      assert.equal(
        reportOf(await call(tool, { pattern, literal: false, anchors: true }), "grep")?.matches,
        0,
      );
    }

    assert.equal(
      reportOf(await call(tool, { pattern: ".*", literal: true, anchors: true }), "grep")?.matches,
      0,
    );
    assert.equal(
      reportOf(await call(tool, { pattern: "^$", literal: false, anchors: true }), "grep")?.matches,
      0,
    );
    assert.equal(fake.calls.length, 5);
  });
});

test("grep accepts nonempty whitespace literals", async () => {
  await withDir(async (dir) => {
    const fake = fakeBackend();
    const tool = makeMockGrep(dir, DEFAULT_CONFIG, fake.backend);
    for (const pattern of ["  ", "\t", ["word", " "]]) {
      assert.equal(
        reportOf(await call(tool, { pattern, literal: true, anchors: true }), "grep")?.matches,
        0,
      );
    }
    assert.equal(fake.calls.length, 3);
  });
});

test("reports empty output and ripgrep execution failures", async () => {
  await withDir(async (dir) => {
    const empty = fakeBackend({ code: 1 });
    const noMatches = await call(makeMockGrep(dir, DEFAULT_CONFIG, empty.backend), {
      literal: true,
      anchors: true,
      pattern: "missing",
    });
    assert.equal(noMatches.isError, undefined);
    assert.equal(reportOf(noMatches, "grep")?.matches, 0);
    assert.equal(reportOf(noMatches, "grep")?.files, 0);

    const failed = fakeBackend({ code: 2, stderr: "bad regex", rejectsPatterns: true });
    await expectToolFailure(
      call(makeMockGrep(dir, DEFAULT_CONFIG, failed.backend), {
        pattern: "x",
        literal: false,
        anchors: true,
      }),
      "SEARCH_INCOMPLETE",
      (report) => {
        assert.match(report.diagnostics ?? "", /bad regex/);
      },
    );

    const rejected = fakeBackend({ error: new Error("spawn failed") });
    await expectToolFailure(
      call(makeMockGrep(dir, DEFAULT_CONFIG, rejected.backend), {
        literal: true,
        anchors: true,
        pattern: "x",
      }),
      "UNCLASSIFIED",
      (report) => {
        assert.match(report.message ?? "", /spawn failed/);
      },
    );
  });
});

test("rejects calls aborted before or during rg execution", async () => {
  await withDir(async (dir) => {
    const alreadyAborted = fakeBackend();
    const first = new AbortController();
    first.abort();
    await expectToolFailure(
      call(
        makeMockGrep(dir, DEFAULT_CONFIG, alreadyAborted.backend),
        { literal: true, anchors: true, pattern: ["x", "y"] },
        first.signal,
      ),
      "OPERATION_ABORTED",
    );

    const controller = new AbortController();
    const interrupted = fakeBackend({ onRun: () => controller.abort() });
    await expectToolFailure(
      call(
        makeMockGrep(dir, DEFAULT_CONFIG, interrupted.backend),
        { literal: true, anchors: true, pattern: ["x", "y"] },
        controller.signal,
      ),
      "OPERATION_ABORTED",
    );
  });
});

test("overlapping OR patterns → each matched line counts once", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "fixture.ts");
    await writeFile(file, "foo bar\n".repeat(4097));
    const fake = fakeBackend({ paths: [file] });
    const result = await call(makeMockGrep(dir, DEFAULT_CONFIG, fake.backend), {
      pattern: ["foo", "bar"],
      literal: true,
      anchors: true,
      outputMode: "count",
      limit: 5000,
    });
    assert.match(text(result), /fixture\.ts: 4097/);
    assert.equal(fake.calls.length, 1);
  });
});

test("long matching lines → counts do not depend on content previews", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "large.ts");
    const line = `foo${"x".repeat(600_000)}\n`;
    await writeFile(file, line.repeat(3));
    const fake = fakeBackend({ paths: [file] });
    const result = await call(makeMockGrep(dir, DEFAULT_CONFIG, fake.backend), {
      pattern: "foo",
      literal: true,
      anchors: true,
      outputMode: "count",
    });
    assert.match(text(result), /large\.ts: 3/);
    assert.equal(fake.calls.length, 1);
  });
});

test("grep previews invalid UTF-8 without anchors and skips NUL hits in every mode", async () => {
  await withDir(async (dir) => {
    const invalid = join(dir, "invalid.txt");
    const source = Buffer.from([0x61, 0x0a, 0xc3, 0x28, 0x0a]);
    await writeFile(invalid, source);
    const fake = fakeBackend({
      paths: [invalid],
    });
    const result = await call(makeMockGrep(dir, DEFAULT_CONFIG, fake.backend), {
      literal: true,
      anchors: true,
      pattern: "a",
      path: invalid,
      context: 1,
    });
    assert.match(text(result), /1§a\n2§�\(/);
    assert.deepEqual(reportOf(result, "grep")?.invalidUtf8, ["invalid.txt"]);
    assert.doesNotMatch(text(result), /\d+#/);
    assert.equal(reportOf(result, "grep")?.diagnostics, undefined);
    assert.deepEqual(await readFile(invalid), source);

    const binary = join(dir, "nul.txt");
    const binarySource = Buffer.from("a\nb\0c");
    await writeFile(binary, binarySource);
    const binaryBackend = fakeBackend({ paths: [binary] });
    for (const { outputMode, multiline } of [
      { outputMode: "content", multiline: false },
      { outputMode: "content", multiline: true },
      { outputMode: "files", multiline: false },
      { outputMode: "count", multiline: false },
      { outputMode: "files", multiline: true },
      { outputMode: "count", multiline: true },
    ] as const) {
      const skipped = await call(makeMockGrep(dir, DEFAULT_CONFIG, binaryBackend.backend), {
        literal: true,
        anchors: true,
        pattern: "a",
        path: binary,
        outputMode,
        multiline,
      });
      assert.equal(reportOf(skipped, "grep")?.matches, 0);
      assert.equal(skipped.isError, undefined);
    }
    assert.deepEqual(await readFile(binary), binarySource);
  });
});

test("candidate file disappears before reading → summary modes report incomplete coverage", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "listed.txt");
    for (const outputMode of ["files", "count"] as const) {
      await writeFile(file, "needle\n");
      const fake = fakeBackend({ paths: [file], onRun: () => rm(file) });
      const backend = fake.backend;
      await expectToolFailure(
        call(makeMockGrep(dir, DEFAULT_CONFIG, backend), {
          literal: true,
          anchors: true,
          pattern: "needle",
          path: file,
          outputMode,
        }),
        "SEARCH_INCOMPLETE",
        (report) => {
          assert.match(report.diagnostics ?? "", /listed\.txt: ENOENT/);
        },
      );
      assert.equal(fake.calls.length, 1);
      await assert.rejects(readFile(file), { code: "ENOENT" });
    }
  });
});

test("candidate listing reports errors → all output modes retain confirmed matches and diagnostics", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "found.txt");
    const rows = ["needle one\n", "needle two\n"];
    await writeFile(file, rows.join(""));
    for (const outputMode of ["content", "files", "count"]) {
      for (const limit of [1, 10]) {
        const fake = fakeBackend({
          paths: [file],
          code: 2,
          stderr: "unreadable.txt: Permission denied",
        });
        const result = await call(makeMockGrep(dir, DEFAULT_CONFIG, fake.backend), {
          literal: true,
          anchors: true,
          pattern: "needle",
          outputMode,
          limit,
        });
        assert.match(text(result), /found\.txt/);
        assert.ok(reportOf(result, "grep")?.diagnostics);
        assert.match(
          JSON.stringify(reportOf(result, "grep")?.diagnostics),
          /unreadable\.txt: Permission denied/,
        );
      }
    }
  });
});

test("one candidate cannot be read → matches from other files remain available", async () =>
  withDir(async (dir) => {
    const good = join(dir, "good.txt");
    const gone = join(dir, "gone.txt");
    await writeFile(good, "needle\n");
    await writeFile(gone, "needle\n");
    const fake = fakeBackend({ paths: [good, gone], onRun: () => rm(gone) });
    const backend = fake.backend;
    const result = await call(makeMockGrep(dir, DEFAULT_CONFIG, backend), {
      literal: true,
      anchors: true,
      pattern: "needle",
    });
    assert.match(text(result), /good\.txt · 1 match/);
    assert.doesNotMatch(text(result), /gone\.txt · 1 match/);
    assert.match(JSON.stringify(reportOf(result, "grep")?.diagnostics), /gone\.txt/);
  }));

for (const admitted of [2, 1, 0]) {
  test(`explicit-file glob listing admits ${admitted}/2 files with stderr → diagnostics reflect excluded files`, async () =>
    withDir(async (dir) => {
      const files = [join(dir, "first.txt"), join(dir, "second.txt")];
      await Promise.all(files.map((file) => writeFile(file, "needle\n")));
      const fake = fakeBackend({ paths: files.slice(0, admitted) });
      const result = await call(
        makeMockGrep(dir, DEFAULT_CONFIG, {
          ...fake.backend,
          runRgPaths: async (...args) => {
            const listing = await fake.backend.runRgPaths(...args);
            return { ...listing, code: 2, stderr: "directory: Permission denied" };
          },
        }),
        { literal: true, anchors: true, pattern: "needle", path: files, glob: "*.txt" },
      );
      assert.ok(fake.calls[0].args.includes("--no-ignore"));
      assert.equal(fake.calls[0].args.includes("!.git"), false);
      if (admitted === files.length) {
        assert.equal(reportOf(result, "grep")?.diagnostics, undefined);
      } else {
        assert.match(reportOf(result, "grep")?.diagnostics ?? "", /directory: Permission denied/);
      }
      if (admitted > 0) {
        assert.equal(result.isError, undefined);
        assert.equal(grepCounts(result).matches, admitted);
      } else {
        assert.equal(result.isError, true);
        assert.equal(reportOf(result, "grep")?.error, "SEARCH_INCOMPLETE");
      }
    }));
}

test("concurrent file searches → all discovered matches remain present", async () => {
  await withDir(async (dir) => {
    const files: string[] = [];
    for (let i = 1; i <= 25; i++) {
      const file = join(dir, `file_${String(i).padStart(2, "0")}.txt`);
      await writeFile(file, `header\nmatch_${i}\nfooter\n`);
      files.push(file);
    }
    const fake = fakeBackend({ paths: files });
    const result = await call(makeMockGrep(dir, DEFAULT_CONFIG, fake.backend), {
      literal: true,
      anchors: true,
      pattern: "match",
    });
    const rows: { path: string; line: number; content: string }[] = [];
    const headers: string[] = [];
    let path = "";
    for (const line of text(result).split("\n")) {
      const header = parseFileHeader(line);
      if (header) {
        path = header.path;
        headers.push(header.summary);
      }
      const row = parseHashline(line);
      if (row) rows.push({ path, line: Number(row.lineNo), content: row.content });
    }
    assert.deepEqual(
      rows,
      files.map((_, index) => ({
        path: `file_${String(index + 1).padStart(2, "0")}.txt`,
        line: 2,
        content: `match_${index + 1}`,
      })),
    );
    assert.deepEqual(
      headers,
      files.map(() => "1 match"),
    );
    assert.equal(grepCounts(result).matches, files.length);
  });
});

test("scope inspection fails for access or traversal reasons → grep preserves the filesystem failure", async () =>
  withDir(async (dir) => {
    const path = join(dir, "source.txt");
    await writeFile(path, "needle中文\n");
    for (const code of ["EACCES", "ELOOP", "ENOTDIR"]) {
      const failure = Object.assign(new Error(`${code}: cannot inspect ${path}`), { code });
      const original = fsPromises.stat;
      fsPromises.stat = async () => {
        throw failure;
      };
      syncBuiltinESMExports();
      try {
        const fake = fakeBackend();
        const tool = makeMockGrep(dir, DEFAULT_CONFIG, fake.backend);
        await expectToolFailure(
          callTool(tool, { path, pattern: "needle", literal: true, anchors: true }),
          "FILESYSTEM_ERROR",
          (report) => {
            assert.equal(report.message, failure.message);
            assert.equal(report.cause, undefined);
            assert.doesNotMatch(report.message ?? "", /Path not found/);
          },
        );
        assert.equal(fake.calls.length, 0);
      } finally {
        fsPromises.stat = original;
        syncBuiltinESMExports();
      }
    }
  }));

test("invalid worker replies → the entire grep call fails", async (t) => {
  await withDir(async (dir) => {
    const path = join(dir, "input.txt");
    await writeFile(path, "😀\n");
    for (const result of [
      { lines: [{ lineNumber: 1, column: 0 }], extra: true },
      { lines: [{ lineNumber: 1, column: 0, extra: true }] },
      { lines: [{ lineNumber: 0, column: 0 }] },
      { lines: [{ lineNumber: 1, column: -1 }] },
      { lines: [{ lineNumber: 1.5, column: 0 }] },
      { lines: [{ lineNumber: 1, column: 0.5 }] },
      {},
    ]) {
      await t.test(`${JSON.stringify(result)} → REGEX_WORKER_FAILED`, async (t) => {
        const emit = Worker.prototype.emit;
        t.mock.method(
          Worker.prototype,
          "emit",
          function (this: Worker, event: string | symbol, ...args: unknown[]) {
            return emit.call(this, event, ...(event === "message" ? [{ result }] : args));
          },
        );
        const tool = makeMockGrep(dir, DEFAULT_CONFIG, fakeBackend({ paths: [path] }).backend);
        await expectToolFailure(
          callTool(tool, { pattern: "^..$", literal: false, anchors: true, path }),
          "REGEX_WORKER_FAILED",
        );
      });
    }
  });
});

test("catastrophic worker evaluation → timeout and cancellation fail the search and release workers", {
  timeout: 15_000,
}, async () => {
  await withDir(async (dir) => {
    const path = join(dir, "input.txt");
    await writeFile(path, `${"a".repeat(100)}!`);
    const config = { ...DEFAULT_CONFIG, grep: { ...DEFAULT_CONFIG.grep, regexTimeoutMs: 3_000 } };
    const tool = makeMockGrep(dir, config, fakeBackend({ paths: [path] }).backend);
    const params = { path, pattern: "(?=.)^(a+)+$", literal: false, anchors: true };
    await expectToolFailure(callTool(tool, params), "REGEX_TIMEOUT", (report) =>
      assert.equal(report.timeoutMs, config.grep.regexTimeoutMs),
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_000);
    try {
      await expectToolFailure(
        callTool(tool, params, { signal: controller.signal }),
        "OPERATION_ABORTED",
      );
    } finally {
      clearTimeout(timer);
    }
    const recovered = await callTool(tool, { ...params, pattern: "a." });
    assert.equal(recovered.isError, undefined);
    assert.equal(grepCounts(recovered).matches, 1);
  });
});

test("non-multiline or multiline query → use line candidates or the file prefilter with ordered arguments", async () =>
  withDir(async (dir) => {
    const file = join(dir, "input.txt");
    await writeFile(file, "a\na\n");
    for (const multiline of [false, true]) {
      const fake = fakeBackend({ paths: [file], lines: [1, 2] });
      const params = {
        path: dir,
        glob: ["*", "!*.bak"],
        pattern: ["a", "b"],
        literal: true,
        anchors: true,
        multiline,
        ignoreCase: false,
      };
      const result = await callTool(makeMockGrep(dir, DEFAULT_CONFIG, fake.backend), params);
      assert.equal(grepCounts(result).matches, 2);
      assert.equal(fake.calls.length, 1);
      assert.equal(fake.calls[0].kind, multiline ? "paths" : "lines");
      const query = { patterns: params.pattern, literal: true, ignoreCase: false, multiline };
      const candidates = lineCandidatePatterns(query);
      assert.ok(candidates);
      const prefix = multiline
        ? [...(await fileCandidateArgs(query)), "--null"]
        : [
            ...COMMON_RG_ARGS,
            "--engine=default",
            "--case-sensitive",
            "--encoding=none",
            ...LINE_LISTING_ARGS,
            ...candidates.flatMap((pattern) => ["-e", pattern]),
          ];
      assert.deepEqual(fake.calls[0].args, [
        ...prefix,
        "--hidden",
        "--glob",
        "*",
        "--glob",
        "!*.bak",
        "--glob",
        "!.git",
        "--",
        ".",
      ]);
    }
  }));

test("line listing succeeds or reports a file → no pattern probe or fallback", async () =>
  withDir(async (dir) => {
    const file = join(dir, "input.txt");
    await writeFile(file, "needle\n");
    for (const [code, paths] of [
      [0, [file]],
      [1, []],
      [2, [file]],
    ] as const) {
      const fake = fakeBackend({ code, paths: [...paths], lines: [1] });
      const result = await callTool(makeMockGrep(dir, DEFAULT_CONFIG, fake.backend), {
        path: dir,
        pattern: "needle",
        literal: true,
        anchors: true,
      });
      assert.deepEqual(
        fake.calls.map(({ kind }) => kind),
        ["lines"],
      );
      assert.equal(grepCounts(result).matches, paths.length);
    }
  }));

for (const multiline of [false, true]) {
  const stage = multiline ? "file prefilter" : "line listing";
  test(`${stage} exits 2 without candidates and its patterns are accepted → keep the path diagnostic without widening`, async () =>
    withDir(async (dir) => {
      const fake = fakeBackend({ code: 2, stderr: "unreadable.txt: Permission denied" });
      await expectToolFailure(
        callTool(makeMockGrep(dir, DEFAULT_CONFIG, fake.backend), {
          path: dir,
          pattern: "needle",
          literal: true,
          anchors: true,
          multiline,
        }),
        "SEARCH_INCOMPLETE",
        (report) => {
          assert.match(report.diagnostics ?? "", /unreadable\.txt: Permission denied/);
        },
      );
      assert.deepEqual(
        fake.calls.map(({ kind }) => kind),
        [multiline ? "paths" : "lines", "probe"],
      );
    }));
}

test("sparse, dense, all-line, and multiline requests → keep empty rows, standalone CR, and original line numbers", async () =>
  withDir(async (dir) => {
    const file = join(dir, "input.txt");
    await writeFile(file, "miss\r\nneedle\r\n\r\nmiss\nneedle\r\r\nmiss\nmiss\ntail\r");
    for (const [lines, multiline] of [
      [[2, 3, 5, 8], false],
      [[1, 2, 3, 4, 5, 8], false],
      ["all", false],
      ["all", true],
    ] as const) {
      const fake = fakeBackend({ paths: [file], lines });
      const result = await callTool(makeMockGrep(dir, DEFAULT_CONFIG, fake.backend), {
        path: file,
        pattern: ["^$", "\\r$"],
        literal: false,
        anchors: true,
        multiline,
        context: 0,
      });
      assert.deepEqual(
        fake.calls.map(({ kind }) => kind),
        [multiline ? "paths" : "lines"],
      );
      assert.equal(grepCounts(result).matches, 3);
      const rows = text(result)
        .split("\n")
        .map(parseHashline)
        .filter((row) => row !== null);
      assert.deepEqual(rows, [
        { lineNo: "3", content: "" },
        { lineNo: "5", content: "needle␍" },
        { lineNo: "8", content: "tail␍" },
      ]);
    }
  }));

test("native-valid pattern exceeds parser limits → use the all-file prefilter", async (t) =>
  withDir(async (dir) => {
    const file = join(dir, "input.txt");
    await writeFile(file, "a\n");
    t.mock.method(RegExpParser.prototype, "parsePattern", () => {
      throw new RangeError("parser stack limit");
    });
    const fake = fakeBackend({ paths: [file] });
    const result = await callTool(makeMockGrep(dir, DEFAULT_CONFIG, fake.backend), {
      path: file,
      pattern: "a",
      literal: false,
      anchors: true,
      ignoreCase: false,
    });
    assert.equal(grepCounts(result).matches, 1);
    assert.deepEqual(
      fake.calls.map(({ kind }) => kind),
      ["paths"],
    );
    assert.deepEqual(fake.calls[0].args, [
      ...COMMON_RG_ARGS,
      "--files",
      "--null",
      "--hidden",
      "--glob",
      "!.git",
      "--",
      file,
    ]);
  }));

test("rg rejects line patterns before listing files → successful file fallback discards the rejected-pattern diagnostic", async () =>
  withDir(async (dir) => {
    const file = join(dir, "input.txt");
    await writeFile(file, "needle\n");
    const lines = fakeBackend({ code: 2, stderr: "regex too large", rejectsPatterns: true });
    const paths = fakeBackend({ paths: [file] });
    const result = await callTool(
      makeMockGrep(dir, DEFAULT_CONFIG, {
        runRgLines: lines.backend.runRgLines,
        rgRejectsPatterns: lines.backend.rgRejectsPatterns,
        runRgPaths: paths.backend.runRgPaths,
      }),
      { path: dir, pattern: "needle", literal: true, anchors: true },
    );
    assert.equal(result.isError, undefined);
    assert.equal(grepCounts(result).matches, 1);
    assert.equal(reportOf(result, "grep")?.diagnostics, undefined);
    assert.deepEqual(
      [...lines.calls, ...paths.calls].map(({ kind }) => kind),
      ["lines", "probe", "paths"],
    );
    assert.ok(paths.calls[0].args.includes("--files-with-matches"));
  }));

test("rg rejects file prefilter patterns before listing paths → search unfiltered candidates", async () =>
  withDir(async (dir) => {
    const file = join(dir, "input.txt");
    await writeFile(file, "needle\n");
    const rejected = fakeBackend({ code: 2, stderr: "prefilter rejected", rejectsPatterns: true });
    const unfiltered = fakeBackend({ paths: [file] });
    const result = await callTool(
      makeMockGrep(dir, DEFAULT_CONFIG, {
        rgRejectsPatterns: rejected.backend.rgRejectsPatterns,
        runRgPaths: (...args) =>
          (args[0].includes("--files-with-matches") ? rejected : unfiltered).backend.runRgPaths(
            ...args,
          ),
      }),
      { path: dir, pattern: "needle", literal: true, anchors: true, multiline: true },
    );
    assert.equal(result.isError, undefined, JSON.stringify(reportOf(result, "grep")));
    assert.equal(grepCounts(result).matches, 1);
    assert.equal(reportOf(result, "grep")?.diagnostics, undefined);
    assert.deepEqual(
      rejected.calls.map(({ kind }) => kind),
      ["paths", "probe"],
    );
    assert.equal(unfiltered.calls.length, 1);
    assert.ok(unfiltered.calls[0].args.includes("--files"));
  }));
