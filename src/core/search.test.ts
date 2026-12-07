import assert from "node:assert/strict";
import { test } from "node:test";
import { searchText } from "./search.ts";
import { unsupportedByHost } from "../testing/regex-host.testing.ts";

const cases = [
  { name: "dot counts UTF-16 units", pattern: "^..$", source: "😀\na\nab\n", lines: [1, 3] },
  {
    name: "negated class counts UTF-16 units",
    pattern: "^[^x]{2}$",
    source: "😀\nab\nx😀\n",
    lines: [1, 2],
  },
  { name: "surrogate half in a class", pattern: "[😀]", source: "😀\nx\n", lines: [1] },
  {
    name: "repeated capture resets",
    pattern: "^(?:(a)|b)+\\1$",
    source: "ab\naba\naa\n",
    lines: [1, 3],
  },
  { name: "unbounded lookbehind", pattern: "(?<=a+)b", source: "aab\nb\n", lines: [1] },
  {
    name: "backwards capture evaluation",
    pattern: "(?<=(a)\\1)b",
    source: "ab\naab\n",
    lines: [1, 2],
  },
  {
    name: "case folding in a referenced capture",
    pattern: "^(é)\\1$",
    source: "éÉ\nÉé\nee\n",
    lines: [1, 2],
    ignoreCase: true,
  },
  {
    name: "empty matches on consecutive empty lines",
    pattern: "(?=^$)",
    source: "\n\r\n\n",
    lines: [1, 2, 3],
  },
  { name: "physical lines exclude separators", pattern: "\\n", source: "a\nb\n", lines: [] },
  { name: "empty file has no physical rows", pattern: "^$", source: "", lines: [] },
  {
    name: "terminal empty match stays on the unterminated physical line",
    pattern: "(?=$)",
    source: "ab",
    lines: [1],
  },
  {
    name: "scoped flags stay native",
    pattern: "^(?i:a)(?-i:b)$",
    source: "Ab\nAB\nab\n",
    lines: [1, 3],
  },
];
for (const scenario of cases) {
  test(`JS search: ${scenario.name}`, { skip: unsupportedByHost([scenario.pattern], "m") }, () => {
    const result = searchText({
      source: scenario.source,
      query: {
        patterns: [scenario.pattern],
        literal: false,
        ignoreCase: scenario.ignoreCase ?? false,
      },
      limit: 100,
    });
    assert.deepEqual(
      result.lines.map(({ lineNumber }) => lineNumber),
      scenario.lines,
    );
  });
}

test("JS search: columns retain UTF-16 positions inside supplementary characters", () => {
  const result = searchText({
    source: "😀x\n",
    query: { patterns: ["\\uDE00"], literal: false, ignoreCase: false },
    limit: 1,
  });
  assert.deepEqual(result.lines, [{ lineNumber: 1, column: 1 }]);
});

test("CR before CRLF or at EOF → line matches point to the retained CR", () => {
  const result = searchText({
    source: "plain\r\nneedle\r\r\n\ntail\r",
    query: { patterns: ["\\r$"], literal: false, ignoreCase: false },
    limit: 10,
  });
  assert.deepEqual(result.lines, [
    { lineNumber: 2, column: 6 },
    { lineNumber: 4, column: 4 },
  ]);
});

test("alternatives under a row limit → return the first row with its leftmost match", () => {
  const result = searchText({
    source: "skip\nxba\nb\na\n",
    query: { patterns: ["a", "b"], literal: true, ignoreCase: false },
    limit: 1,
  });
  assert.deepEqual(result.lines, [{ lineNumber: 2, column: 1 }]);
});
