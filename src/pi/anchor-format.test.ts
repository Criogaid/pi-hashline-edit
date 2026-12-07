import assert from "node:assert/strict";
import { test } from "node:test";
import { computeLineHash } from "../core/hash.ts";
import {
  anchorPattern,
  CONTEXT_SEPARATOR,
  createAnchorFormatter,
  parseAnchorToken,
  parseHashline,
  parseDisplayRow,
  plainRow,
  ROW_SEPARATOR,
} from "./anchor-format.ts";

function token(line: number, content: string, hashLen: number): string {
  return createAnchorFormatter(hashLen).reference(line, computeLineHash(line, content, hashLen));
}

test("anchor formatter binds the supplied hash length and hashes undisplayed content", () => {
  const formatter = createAnchorFormatter(6);

  assert.equal(token(3, "full content", 6), `3#${computeLineHash(3, "full content", 6)}`);
  assert.equal(formatter.reference(3, "ABCDEF"), "3#ABCDEF");
  assert.match(token(3, "full content", 6), new RegExp(anchorPattern(6)));
  assert.doesNotMatch(token(3, "full content", 6), new RegExp(anchorPattern(4)));
  assert.equal(
    formatter.row(3, "full content", "full…"),
    `3#${computeLineHash(3, "full content", 6)}§full…`,
  );
  assert.equal(token(3, "full content", 4), `3#${computeLineHash(3, "full content", 4)}`);
});

test("anchor tokens parse at any hash length so wrong lengths can be explained", () => {
  assert.deepEqual(parseAnchorToken("12#GF"), { line: 12, hash: "GF" });
  assert.deepEqual(parseAnchorToken("12#GFYR"), { line: 12, hash: "GFYR" });
  assert.equal(parseAnchorToken("12#gfyr"), undefined);
  assert.equal(parseAnchorToken("0#GFYR"), undefined);
});

test("anchor rows expose carriage returns while checksums retain source content", () => {
  const formatter = createAnchorFormatter(4);
  assert.equal(formatter.row(1, "a\rb"), `1#${computeLineHash(1, "a\rb", 4)}§a␍b`);
  assert.notEqual(token(1, "a\rb", 4), token(1, "a␍b", 4));
});

test("anchor syntax rejects characters absent from the checksum alphabet", () => {
  const pattern = new RegExp(anchorPattern(4));
  for (const hash of ["IIII", "LLLL", "OOOO", "UUUU", "abcd"]) {
    assert.doesNotMatch(`1#${hash}`, pattern);
    assert.equal(parseAnchorToken(`1#${hash}`), undefined);
    assert.equal(parseHashline(`1#${hash}§content`), null);
  }
});

test("display rows accept supported hash lengths and preserve nested anchor-like content", () => {
  for (const hashLen of [2, 4, 6, 8]) {
    const formatter = createAnchorFormatter(hashLen);
    assert.deepEqual(parseHashline(formatter.row(12, "12#abc§│|content")), {
      lineNo: "12",
      content: "12#abc§│|content",
      context: false,
    });
  }
  for (const row of ["0#ABCD§text", "01#ABCD§text", "12#A§text", "12#AAAAAAAAA§text"]) {
    assert.equal(parseHashline(row), null);
  }
});

test("plain rows expose carriage returns without creating editable anchors", () => {
  assert.equal(plainRow(12, "a\rb│12#ABCD│nested", ROW_SEPARATOR), "12§a␍b│12#ABCD│nested");
  assert.equal(plainRow(1, "", ROW_SEPARATOR), "1§");
  assert.equal(parseHashline(plainRow(12, "content", ROW_SEPARATOR)), null);
  assert.equal(parseAnchorToken("12"), undefined);
});

test("plain and anchored grep rows → classify by separator and preserve leading separator characters", () => {
  for (const [separator, content, context] of [
    [ROW_SEPARATOR, "§nested 7#ABCD§│|content", false],
    [CONTEXT_SEPARATOR, "¦x", true],
    [CONTEXT_SEPARATOR, "-x", true],
  ] as const) {
    const expected = { lineNo: "5", content, context };
    assert.deepEqual(parseDisplayRow(`5${separator}${content}`), expected);
    for (const hashLen of [2, 4, 6, 8]) {
      const row = `5#${"A".repeat(hashLen)}${separator}${content}`;
      assert.deepEqual(parseDisplayRow(row), expected);
      assert.deepEqual(parseHashline(row), context ? null : expected);
    }
  }
  assert.deepEqual(parseDisplayRow(`1${ROW_SEPARATOR}`), {
    lineNo: "1",
    content: "",
    context: false,
  });
});

test("display row parsing rejects malformed rows, headers, and notices", () => {
  for (const row of [
    "",
    "--",
    "file.txt · 2 matches",
    "[Invalid UTF-8: plain preview]",
    "No matches found",
    "0§text",
    "01§text",
    "-1§text",
    " 1§text",
    "1:text",
    "12-text",
    "12#GF-text",
    "12│text",
    "12#GF│text",
    "0#ABCD§text",
    "01#ABCD§text",
    "1#A§text",
    "1#IIII§text",
  ]) {
    assert.equal(parseDisplayRow(row), null, row);
  }
});

test("Unicode line separators in display rows → preserves the complete content", async (t) => {
  const formatter = createAnchorFormatter(4);
  for (const separator of ["\u2028", "\u2029"]) {
    const content = `before${separator}after`;
    for (const [name, row, parse] of [
      ["anchored", formatter.row(12, content), parseHashline],
      ["anchored display", formatter.row(12, content), parseDisplayRow],
      ["plain display", plainRow(12, content, ROW_SEPARATOR), parseDisplayRow],
    ] as const) {
      await t.test(`${name} ${JSON.stringify(separator)}`, () => {
        assert.deepEqual(parse(row), { lineNo: "12", content, context: false });
      });
    }
  }
});
