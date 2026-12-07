import { makeMockGrep } from "../pi/grep-rg.testing.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
const { DEFAULT_CONFIG, makeGrepOverride } = await import("../pi/tool-factories.testing.ts");
const MAX_MULTILINE_SEARCH_BYTES = 64 * 1024 * 1024;

import { reportOf } from "../pi/report.ts";
const { grepCounts } = await import("../pi/grep-output.testing.ts");
import { COMMON_RG_ARGS, runRgLines, runRgPaths, type CandidateLines } from "../pi/rg-process.ts";
import { searchText } from "../core/search.ts";
import { callTool } from "../pi/tool-call.testing.ts";

const query = { pattern: "^..$", literal: false, anchors: true, ignoreCase: false };

test("JS grep: rg discovery retains ignore, hidden, glob, and binary rules", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hl-grep-js-scope-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "nested"));
  for (const name of [
    "allowed.txt",
    ".hidden.txt",
    "ignored.txt",
    "excluded.txt",
    "nested/child.txt",
  ])
    await writeFile(join(directory, name), "😀\n");
  await writeFile(join(directory, ".ignore"), "ignored.txt\n");
  await writeFile(join(directory, "binary.txt"), "😀\n\0");
  const tool = makeGrepOverride(directory, DEFAULT_CONFIG);
  const result = await callTool(tool, {
    ...query,
    path: directory,
    glob: "!excluded.txt",
    outputMode: "files",
  });
  assert.equal(result.isError, undefined, JSON.stringify(reportOf(result, "grep")));
  assert.equal(grepCounts(result).files, 3);
  const body = result.content[0];
  assert.ok(body.type === "text");
  for (const name of ["allowed.txt", ".hidden.txt", "child.txt"])
    assert.ok(body.text.includes(name), name);
  assert.doesNotMatch(body.text, /ignored|excluded|binary/);
  const explicit = await callTool(tool, {
    ...query,
    path: join(directory, "ignored.txt"),
    glob: "*.txt",
  });
  assert.equal(grepCounts(explicit).matches, 1);
});

test("JS grep: physical rows, context, and limits agree across output modes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hl-grep-js-output-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "input.txt");
  await writeFile(path, "head\r\n😀\r\nab\ntail\n");
  const tool = makeGrepOverride(directory, DEFAULT_CONFIG);
  for (const outputMode of ["content", "files", "count"] as const) {
    const result = await callTool(tool, { ...query, path, outputMode, limit: 1, context: 1 });
    assert.equal(result.isError, undefined, JSON.stringify(reportOf(result, "grep")));
    assert.equal(grepCounts(result).matches, 1);
    assert.equal(grepCounts(result).files, 1);
    assert.equal(reportOf(result, "grep")?.matchLimit, 1);
    const body = result.content[0];
    assert.ok(body.type === "text");
    if (outputMode === "content") {
      assert.match(body.text, /1#[0-9A-Z]+§head/);
      assert.match(body.text, /2#[0-9A-Z]+§😀/);
      assert.match(body.text, /3#[0-9A-Z]+§ab/);
      assert.doesNotMatch(body.text, /§tail/);
    } else if (outputMode === "count") assert.match(body.text, /input\.txt: 1/);
    else assert.match(body.text, /input\.txt/);
  }
});

test("JS grep: malformed UTF-8 matches the preview text without editable anchors", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hl-grep-js-preview-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "invalid.txt");
  await writeFile(path, Buffer.from([0x61, 0xff, 0x62, 0x0a]));
  const tool = makeGrepOverride(directory, DEFAULT_CONFIG);
  const result = await callTool(tool, { path, pattern: "a.b", literal: false, anchors: true });
  assert.equal(result.isError, undefined, JSON.stringify(reportOf(result, "grep")));
  assert.equal(grepCounts(result).matches, 1);
  assert.equal(reportOf(result, "grep")?.invalidUtf8?.length, 1);
  const body = result.content[0];
  assert.ok(body.type === "text");
  assert.match(body.text, /1§a�b/);
  assert.doesNotMatch(body.text, /\d+#[0-9A-Z]+/);
});

test("line length at the limit → only LF and CRLF terminators are excluded", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hl-grep-line-bound-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "large.txt");
  const tool = makeGrepOverride(directory, DEFAULT_CONFIG);
  const maxLineUnits = 64 * 1024 * 1024;
  const body = Buffer.alloc(maxLineUnits, 0x61);
  // Put CR at the end of a 64 KiB scan chunk in the split case.
  const prefix = "x".repeat(64 * 1024 - 2) + "\n";
  for (const [leading, ending, accepted] of [
    ["", "\n", true],
    ["", "\r\n", true],
    [prefix, "\r\n", true],
    ["", "\r", false],
    ["", "a\r\n", false],
  ] as const) {
    await writeFile(path, Buffer.concat([Buffer.from(leading), body, Buffer.from(ending)]));
    const result = await callTool(tool, {
      path,
      pattern: "a",
      literal: true,
      anchors: true,
      outputMode: "count",
    });
    if (accepted) {
      assert.equal(result.isError, undefined, JSON.stringify(reportOf(result, "grep")));
      assert.equal(grepCounts(result).matches, 1);
    } else {
      assert.equal(reportOf(result, "grep")?.error, "SEARCH_INCOMPLETE");
    }
  }
});

test("oversized line or multiline input → explicit incomplete-search diagnostics", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hl-grep-js-bound-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "large.txt");
  const good = join(directory, "good.txt");
  const oversized = Buffer.alloc(MAX_MULTILINE_SEARCH_BYTES + 1, 0x61);
  await writeFile(good, "a\n");
  const tool = makeGrepOverride(directory, DEFAULT_CONFIG);
  for (const finalNewline of [false, true]) {
    await writeFile(path, finalNewline ? Buffer.concat([oversized, Buffer.from("\n")]) : oversized);
    for (const multiline of [false, true]) {
      for (const includeGood of [false, true]) {
        await t.test(
          `finalNewline=${finalNewline}, multiline=${multiline}, includeGood=${includeGood}`,
          async () => {
            const result = await callTool(tool, {
              path: includeGood ? [path, good] : path,
              pattern: "a",
              literal: true,
              anchors: true,
              multiline,
            });
            const diagnostics = reportOf(result, "grep")?.diagnostics ?? "";
            assert.match(diagnostics, /large\.txt/);
            assert.match(diagnostics, multiline ? /MiB/ : /UTF-16 code units/);
            if (includeGood) {
              assert.equal(result.isError, undefined);
              assert.equal(grepCounts(result).matches, 1);
            } else {
              assert.equal(result.isError, true);
              assert.equal(reportOf(result, "grep")?.error, "SEARCH_INCOMPLETE");
            }
          },
        );
      }
    }
  }
});

test("real rg candidates → include every JS row and preserve confirmed output in both paths", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hl-grep-prefilter-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixtures = [
    ["color.txt", Buffer.from("COLOR\r\ncolour\r\ncolouur\n")],
    ["invalid.txt", Buffer.from([0x61, 0xff, 0x62, 0x0d, 0x0a])],
    ["unicode.txt", Buffer.from("K\nk\nſ\ns\n😀\n")],
    ["span.txt", Buffer.from("alpha\r\nbeta\n")],
    ["miss.txt", Buffer.from("unrelated\n")],
  ] as const;
  for (const [name, bytes] of fixtures) await writeFile(join(directory, name), bytes);
  for (const [pattern, ignoreCase, multiline, matches] of [
    ["colou?r", true, false, 2],
    ["a\\uFFFDb", false, false, 1],
    ["alpha\\nbeta", false, true, 2],
  ] as const) {
    await t.test(`${pattern} ignoreCase=${ignoreCase} → identical confirmed results`, async () => {
      const candidates = new Map<string, CandidateLines>();
      const filtered = makeMockGrep(directory, DEFAULT_CONFIG, {
        runRgPaths(args, cwd, signal, onPath) {
          return runRgPaths(args, cwd, signal, (path) => {
            candidates.set(path, "all");
            return onPath(path);
          });
        },
        runRgLines(args, cwd, signal, maxLines, onFile) {
          return runRgLines(args, cwd, signal, maxLines, (path, lines) => {
            candidates.set(path, lines);
            return onFile(path, lines);
          });
        },
      });
      const full = makeMockGrep(directory, DEFAULT_CONFIG, {
        runRgPaths(args, cwd, signal, onPath) {
          const scopeStart = args.indexOf("--null");
          assert.ok(scopeStart >= 0);
          return runRgPaths(
            [...COMMON_RG_ARGS, "--files", ...args.slice(scopeStart)],
            cwd,
            signal,
            onPath,
          );
        },
        runRgLines(args, cwd, signal, _maxLines, onFile) {
          const scopeStart = args.indexOf("--hidden");
          assert.ok(scopeStart >= 0);
          return runRgPaths(
            [...COMMON_RG_ARGS, "--files", "--null", ...args.slice(scopeStart)],
            cwd,
            signal,
            (path) => onFile(path, "all"),
          );
        },
      });
      for (const outputMode of ["content", "files", "count"] as const) {
        const params = {
          path: directory,
          pattern,
          ignoreCase,
          multiline,
          literal: false,
          anchors: true,
          outputMode,
        };
        const actual = await callTool(filtered, params);
        const expected = await callTool(full, params);
        assert.equal(actual.isError, undefined, JSON.stringify(reportOf(actual, "grep")));
        assert.equal(expected.isError, undefined, JSON.stringify(reportOf(expected, "grep")));
        assert.equal(grepCounts(actual).matches, matches);
        assert.equal(grepCounts(expected).matches, matches);
        const actualText = actual.content[0];
        const expectedText = expected.content[0];
        assert.ok(actualText.type === "text" && expectedText.type === "text");
        assert.deepEqual(actualText.text.split("\n").sort(), expectedText.text.split("\n").sort());
      }
      assert.ok(candidates.size > 0 && candidates.size < fixtures.length);
      for (const [name, bytes] of fixtures) {
        const path = join(directory, name);
        const rows = searchText({
          source: bytes.toString("utf8"),
          query: { patterns: [pattern], literal: false, ignoreCase, multiline },
          limit: bytes.length,
        }).lines;
        if (!rows.length) continue;
        const listed = candidates.get(path);
        assert.ok(listed !== undefined, `rg dropped ${name}`);
        for (const row of rows)
          assert.ok(
            listed === "all" || listed.includes(row.lineNumber),
            `${name}:${row.lineNumber}`,
          );
      }
    });
  }
});

test("NUL past a search limit → skips oversized line and multiline files without diagnostics", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hl-grep-nul-limit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "large-nul.txt");
  // Place NUL beyond the chunk that first exceeds the search limit.
  const bytes = Buffer.alloc(MAX_MULTILINE_SEARCH_BYTES + 1024 * 1024, 0x61);
  const tool = makeGrepOverride(directory, DEFAULT_CONFIG);
  for (const hasNul of [true, false]) {
    bytes[bytes.length - 1] = hasNul ? 0 : 0x61;
    await writeFile(path, bytes);
    for (const multiline of [false, true]) {
      await t.test(`multiline=${multiline}, NUL=${hasNul}`, async () => {
        const result = await callTool(tool, {
          path,
          pattern: "a",
          literal: true,
          anchors: true,
          multiline,
        });
        const report = reportOf(result, "grep");
        if (hasNul) {
          assert.equal(result.isError, undefined, JSON.stringify(report));
          assert.deepEqual(grepCounts(result), { matches: 0, files: 0 });
          assert.equal(report?.diagnostics, undefined);
        } else {
          assert.equal(result.isError, true);
          assert.equal(report?.error, "SEARCH_INCOMPLETE");
          assert.match(report?.diagnostics ?? "", multiline ? /MiB/ : /UTF-16 code units/);
        }
      });
    }
  }
});
