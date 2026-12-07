import { searchWithMockRg } from "../pi/grep-rg.testing.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { searchText, type GrepQuery } from "../core/search.ts";
import type { GrepFileMatch } from "../pi/grep-search.ts";
import { runRgLines, runRgPaths, type CandidateLines } from "../pi/rg-process.ts";
import { fileCandidateArgs } from "../pi/grep-rg.testing.ts";
import { lineCandidatePatterns } from "../pi/rg-regex.ts";

import { REGEX_TRANSLATION_CORPUS } from "../testing/regex-translation-corpus.ts";
import { unsupportedByHost } from "../testing/regex-host.testing.ts";

const timeoutMs = 10_000;
const sorted = (files: readonly Pick<GrepFileMatch, "filePath" | "rows">[]) =>
  files
    .flatMap(({ filePath, rows }) => rows.map((row) => ({ ...row, filePath })))
    .sort((a, b) => a.filePath.localeCompare(b.filePath) || a.lineNumber - b.lineNumber);

test("upstream regex witnesses × LF/CRLF/malformed bytes → sound candidates, intended selectivity and exact JS results", {
  timeout: 120_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hl-regex-upstream-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [index, example] of REGEX_TRANSLATION_CORPUS.entries()) {
    await t.test(
      `${example.pattern.slice(0, 90)} /${example.ignoreCase ? "mi" : "m"}`,
      { skip: unsupportedByHost([example.pattern], example.ignoreCase ? "mi" : "m") },
      async () => {
        const query: GrepQuery = {
          patterns: [example.pattern],
          ignoreCase: example.ignoreCase,
          literal: false,
        };
        for (const value of example.hits)
          assert.ok(
            searchText({ source: value, query, limit: 100 }).lines.length,
            `${example.source}: ${JSON.stringify(value)}`,
          );
        for (const value of example.misses)
          assert.equal(
            searchText({ source: value, query, limit: 100 }).lines.length,
            0,
            `${example.source}: ${JSON.stringify(value)}`,
          );
        const inputs = [];
        for (const [name, separator] of [
          ["lf", "\n"],
          ["crlf", "\r\n"],
        ]) {
          const source = [
            ...example.hits,
            ...example.misses,
            "a\rb",
            "\u0558",
            "éÉΣςKſ𐐀𐐨😀",
            "Σ",
            "a�b",
            "",
          ].join(separator);
          const bytes = Buffer.concat([
            Buffer.from(source),
            Buffer.from([0x80, 0xc3, 0xe2, 0x82, 0xed, 0xa0, 0x80, 0xf0, 0x9f, 0x98, 0xff]),
            Buffer.from(`${separator}tail\r`),
          ]);
          const filePath = join(directory, `${index}-${name}.txt`);
          await writeFile(filePath, bytes);
          inputs.push({ bytes, filePath });
        }
        const candidates = new Map<string, CandidateLines>();
        const result = await searchWithMockRg({
          backend: {
            runRgPaths: async () => assert.fail("unexpected file fallback"),
            runRgLines: (args, cwd, signal, maxLines, onFile) =>
              runRgLines(args, cwd, signal, maxLines, (path, lines) => {
                candidates.set(resolve(path), lines);
                return onFile(path, lines);
              }),
          },
          scope: {
            cwd: directory,
            globs: [],
            searchPaths: inputs.map((input) => input.filePath),
          },
          query,
          limit: 1000,
          timeoutMs,
          signal: AbortSignal.timeout(timeoutMs),
        });
        const expected = inputs.map(({ bytes, filePath }) => {
          const native = searchText({ source: bytes.toString("utf8"), query, limit: 1000 });
          const listed = candidates.get(filePath);
          for (const row of native.lines)
            assert.ok(
              listed !== undefined && listed !== "all" && listed.includes(row.lineNumber),
              `missing candidate ${filePath}:${row.lineNumber}`,
            );
          if (example.rejectCandidates)
            for (let offset = 0; offset < example.misses.length; offset++) {
              const line = example.hits.length + offset + 1;
              assert.equal(
                listed === "all" || listed?.includes(line) === true,
                false,
                `unfiltered ${JSON.stringify(example.misses[offset])}`,
              );
            }
          return { filePath, rows: native.lines };
        });
        assert.deepEqual(result.warnings, []);
        assert.deepEqual(sorted(result.files), sorted(expected));
      },
    );
  }
});

test("real rg AND/OR file prefilter → broad candidates retain exact JS results", {
  skip: unsupportedByHost(["(?s:foo.*bar|baz.*qux)"], "m"),
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hl-regex-conjunction-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixtures = ["foo bar", "baz qux", "foo qux", "baz bar", "foo", "bar", "unrelated"];
  const paths: string[] = [];
  for (const [index, source] of fixtures.entries()) {
    const path = join(directory, `${index}.txt`);
    await writeFile(path, source);
    paths.push(path);
  }
  const query: GrepQuery = {
    patterns: ["(?s:foo.*bar|baz.*qux)"],
    ignoreCase: false,
    literal: false,
  };
  const candidates: string[] = [];
  const listing = await runRgPaths(
    [...(await fileCandidateArgs(query)), "--null", "--", directory],
    directory,
    AbortSignal.timeout(timeoutMs),
    (path) => {
      candidates.push(resolve(path));
      return true;
    },
  );
  assert.equal(listing.code, 0);
  assert.equal(listing.stderr, "");
  assert.deepEqual(candidates.sort(), [paths[0], paths[1], paths[2], paths[3], paths[4]].sort());
  const result = await searchWithMockRg({
    backend: {
      runRgLines: async () => ({ code: 2, stderr: "", stopped: false }),
      rgRejectsPatterns: async () => true,
      runRgPaths,
    },
    scope: { cwd: directory, globs: [], searchPaths: [directory] },
    query,
    limit: 100,
    timeoutMs,
    signal: new AbortController().signal,
  });
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(
    sorted(result.files),
    sorted(
      fixtures.map((source, index) => ({
        filePath: paths[index],
        rows: searchText({ source, query, limit: 100 }).lines,
      })),
    ),
  );
});

test("oversized line translation → file prefilter fallback preserves JS results", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hl-regex-budget-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pattern = "a".repeat(30_000);
  const query: GrepQuery = {
    patterns: [pattern],
    ignoreCase: false,
    literal: true,
  };
  assert.equal(lineCandidatePatterns(query), undefined);
  const path = join(directory, "long.txt");
  await writeFile(path, pattern);
  let filePasses = 0;
  const result = await searchWithMockRg({
    backend: {
      runRgPaths: (...args) => {
        filePasses++;
        return runRgPaths(...args);
      },
      runRgLines: async () => assert.fail("translation budget must select file prefilter"),
    },
    scope: { cwd: directory, globs: [], searchPaths: [path] },
    query,
    limit: 10,
    timeoutMs,
    signal: new AbortController().signal,
  });
  assert.ok(filePasses > 0);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(
    sorted(result.files),
    sorted([{ filePath: path, rows: searchText({ source: pattern, query, limit: 10 }).lines }]),
  );
});
