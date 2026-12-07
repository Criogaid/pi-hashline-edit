/**
 * Anchor parsing and row rendering: anchored rows for read, grep, and edit
 * failure diagnostics, plain rows for invalid UTF-8 grep previews, grep's
 * context-row separator, display-row parsing for the grep card, and the
 * carriage-return display shared with mutation diffs.
 *
 * @module pi-hashline-edit/pi
 */

import { computeLineHash, HASH_ALPHABET, HASH_LEN_MIN, HASH_LEN_MAX } from "../core/hash.ts";

const LINE_NUMBER = "([1-9][0-9]*)";

function anchorSource(hashQuantifier: string): string {
  return `${LINE_NUMBER}#([${HASH_ALPHABET}]${hashQuantifier})`;
}

/** Schema pattern for a `LINE#HASH` anchor whose hash has exactly `hashLen` characters. */
export function anchorPattern(hashLen: number): string {
  return `^${anchorSource(`{${hashLen}}`)}$`;
}

/**
 * Separates a row's line reference from its displayed content. Rows are split on LF only, so
 * row and header patterns use `s`: content may hold U+2028 or U+2029, which `.` skips otherwise.
 */
export const ROW_SEPARATOR = "§";
/**
 * Takes the place of `ROW_SEPARATOR` on a grep context row. Like `ROW_SEPARATOR`, it is a
 * character that source text rarely holds, so a row's reference stays apart from its content.
 */
export const CONTEXT_SEPARATOR = "¦";
const ANCHOR_TOKEN = new RegExp(`^${anchorSource("+")}$`);
/** Rows parse at any supported hash length. */
const ANY_HASH_LEN = `{${HASH_LEN_MIN},${HASH_LEN_MAX}}`;
const HASHLINE_ROW = new RegExp(`^${anchorSource(ANY_HASH_LEN)}${ROW_SEPARATOR}(.*)$`, "s");

/** Split a `LINE#HASH` token of any hash length; undefined when the shape is wrong. */
export function parseAnchorToken(value: string): { line: number; hash: string } | undefined {
  const match = ANCHOR_TOKEN.exec(value);
  return match ? { line: Number(match[1]), hash: match[2] } : undefined;
}

/** A numbered row of a read or grep payload. */
export interface HashlineRow {
  /** Line number as written in the anchor (string form). */
  lineNo: string;
  /** Line content with the `LINE#HASH§` prefix removed. */
  content: string;
  /** A grep context row, shown around a match; read rows and matching rows are false. */
  context: boolean;
}

/** Parse a read row at any supported hash length; return null for non-anchor text. */
export function parseHashline(line: string): HashlineRow | null {
  const match = HASHLINE_ROW.exec(line);
  return match ? { lineNo: match[1], content: match[3], context: false } : null;
}

/** The anchor is optional: invalid UTF-8 previews have plain `LINE§content` rows. */
const DISPLAY_ROW = new RegExp(
  `^${LINE_NUMBER}(?:#[${HASH_ALPHABET}]${ANY_HASH_LEN})?([${ROW_SEPARATOR}${CONTEXT_SEPARATOR}])(.*)$`,
  "s",
);

/** Parse a grep matching or context row, anchored or plain; null for other text. */
export function parseDisplayRow(line: string): HashlineRow | null {
  const match = DISPLAY_ROW.exec(line);
  return match
    ? { lineNo: match[1], content: match[3], context: match[2] === CONTEXT_SEPARATOR }
    : null;
}

/** The separator between a row's line reference and its content. */
export type RowSeparator = typeof ROW_SEPARATOR | typeof CONTEXT_SEPARATOR;

/** Anchor serialization bound to a caller-supplied hash length. */
export interface AnchorFormatter {
  reference(line: number, hash: string): string;
  row(line: number, content: string, displayContent?: string, separator?: RowSeparator): string;
}

/** Make CR visible without changing the source text used for checksums or patches. */
export function displayCarriageReturns(text: string): string {
  return text.replace(/\r/g, "␍");
}

/** Non-editable `LINE§content` or context `LINE¦content` row for text that cannot carry an anchor. */
export function plainRow(line: number, displayContent: string, separator: RowSeparator): string {
  return `${line}${separator}${displayCarriageReturns(displayContent)}`;
}

export function createAnchorFormatter(hashLen: number): AnchorFormatter {
  const reference = (line: number, hash: string) => `${line}#${hash}`;
  return {
    reference,
    row: (line, content, displayContent = content, separator = ROW_SEPARATOR) =>
      `${reference(line, computeLineHash(line, content, hashLen))}${separator}${displayCarriageReturns(displayContent)}`,
  };
}
