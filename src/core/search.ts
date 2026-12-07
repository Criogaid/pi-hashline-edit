/** JavaScript matching on the LF view, returning bounded physical rows rather than match objects. */
import { normalizeLineEndings } from "./lines.ts";
import { buildRegex } from "./regex.ts";
import type { SearchResult } from "./search-schema.ts";

/** Every grep regex uses these flags; ignoreCase adds i. */
export const GREP_FLAGS = "m";

export interface GrepQuery {
  readonly patterns: readonly string[];
  readonly literal: boolean;
  readonly ignoreCase: boolean;
}
export interface SearchInput {
  /** Decoded physical lines with their terminators. Line numbers start at 1 in this input. */
  readonly source: string;
  readonly query: GrepQuery;
  readonly limit: number;
}
/** The first match column of one physical line, or undefined when no pattern matches it. */
function lineColumn(regexes: readonly RegExp[], text: string): number | undefined {
  let column = Infinity;
  for (const regex of regexes) {
    regex.lastIndex = 0;
    const match = regex.exec(text);
    if (match) column = Math.min(column, match.index);
  }
  return column === Infinity ? undefined : column;
}

/** Match each physical line independently using JavaScript regex semantics. */
export function searchText({ source: raw, query, limit }: SearchInput): SearchResult {
  const source = normalizeLineEndings(raw);
  const { patterns, literal, ignoreCase } = query;
  const flags = ignoreCase ? `${GREP_FLAGS}i` : GREP_FLAGS;
  const regexes = patterns.map((pattern) => buildRegex(pattern, literal, flags));
  const lines: SearchResult["lines"] = [];
  for (let start = 0, lineNumber = 1; start < source.length && lines.length < limit; lineNumber++) {
    const separator = source.indexOf("\n", start);
    const end = separator === -1 ? source.length : separator;
    const column = lineColumn(regexes, source.slice(start, end));
    if (column !== undefined) lines.push({ lineNumber, column });
    start = end + 1;
  }
  return { lines };
}
