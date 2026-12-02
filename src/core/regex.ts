/** JavaScript regex construction on the shared LF view, used by both grep and replace. */
import { normalizeLineEndings } from "./lines.ts";

/** JavaScript regex source on the shared LF view; literal text matches exactly. */
export function regexSource(find: string, literal: boolean): string {
  const logical = normalizeLineEndings(find);
  return literal ? logical.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : logical;
}

/**
 * Both matcher modes operate on the shared LF view. Replace's and grep's argument checks
 * compile their regexes with it before any file is read.
 */
export function buildRegex(find: string, literal: boolean, flags = ""): RegExp {
  // The engine's SyntaxError already names the pattern and flags it compiled.
  return new RegExp(regexSource(find, literal), flags.includes("g") ? flags : `${flags}g`);
}
