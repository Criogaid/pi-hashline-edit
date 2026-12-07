/**
 * Override grep: content rows with anchors enabled can feed edit when UTF-8 is valid.
 * grep-scope admits paths, grep-candidates selects candidates with rg, grep-search matches
 * them with native JavaScript (core/search), grep-output states the payload and every report
 * fact, and grep-render draws the card. This module owns the schema and execution order.
 * @module pi-hashline-edit/pi
 */

import { resolve } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import {
  renderOutputPreview,
  renderPlainOutputLine,
  renderToolError,
  reportLines,
  splitReport,
} from "./render.ts";
import { shortenHomePath } from "./path.ts";
import { createAnchorFormatter } from "./anchor-format.ts";
import { GREP_OUTPUT_MODES, grepOutput, type GrepOutputMode } from "./grep-output.ts";
import { filterExplicitFilesByGlob, resolveSearchPaths } from "./grep-scope.ts";
import { searchFiles } from "./grep-search.ts";
import { toDisplayLines } from "./grep-render.ts";
import { smartIgnoreCase } from "../core/search-analysis.ts";
import { GREP_FLAGS } from "../core/search.ts";
import {
  GREP_CONTEXT_RANGE,
  literalUnion,
  POSITIVE_SAFE_INTEGER,
  STRICT_SAMPLING,
} from "./schema.ts";
import { callSignal, throwIfCancelled } from "./error-text.ts";
import { reportResult, runTool, type ReportDetails } from "./report.ts";
import { SCRIPT_OUTPUT_SCHEMAS } from "./report-schema.ts";
import type { HashlineEditConfig, ToolEnvironment } from "./config.ts";
import {
  checkRawAnchors,
  checkRegexArguments,
  createArgumentBoundary,
  noArgumentProduct,
  type ReportArgumentIssue,
} from "./argument-validation.ts";

const DEFAULT_OUTPUT_MODE = "content";

/** A list field: arrays only, because strict sampling cannot take a string-or-array union. */
const nonEmptyStrings = (description: string) =>
  Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description });

/** What each output mode returns; argument diagnostics list these beside the values. */
const OUTPUT_MODE_MEANING: Record<GrepOutputMode, string> = {
  content: "Default. Matches and context, formatted according to anchors and the file encoding.",
  files: "Paths of the files with a match; use it when only paths are needed.",
  count: "Matching lines per file and in total; use it when only counts are needed.",
};

/** Grep parameters; descriptions state the configured defaults. */
function createGrepSchema({ defaultLimit, defaultContext }: HashlineEditConfig["grep"]) {
  return Type.Object(
    {
      pattern: nonEmptyStrings(
        "Patterns; a line matches if any of them matches. With literal true, | is an ordinary character, so give alternatives as separate items. Regex syntax is JavaScript, as in replace.",
      ),
      path: Type.Optional(
        nonEmptyStrings(
          "Existing files or directories; omit to search the working directory. Wildcards are not expanded.",
        ),
      ),
      glob: Type.Optional(
        nonEmptyStrings(
          "Filename wildcards go here, not in path: ordered globs; prefix exclusions with !, e.g. ['*.ts', '!**/*.test.ts'].",
        ),
      ),
      literal: Type.Boolean({
        description:
          "true: match the text exactly, including regex punctuation; use it for names, paths, and code snippets. false: JavaScript regex, where foo(0) matches foo0; use it only for an intentional regex.",
      }),
      anchors: Type.Optional(
        Type.Boolean({
          description:
            "Required in content mode, which is the default. true adds LINE#HASH edit anchors for valid UTF-8. false shows plain numbered match and context lines. Omit for files and count modes.",
        }),
      ),
      ignoreCase: Type.Optional(
        Type.Boolean({
          description:
            "true ignores case, false matches case. When omitted, case is ignored only when no pattern contains an uppercase letter (a pattern that cannot be analyzed counts as uppercase).",
        }),
      ),
      multiline: Type.Optional(
        Type.Boolean({
          description:
            "Match across lines (default false); content mode returns every line a match touches. \\n matches LF and CRLF.",
        }),
      ),
      context: Type.Optional(
        Type.Number({
          ...GREP_CONTEXT_RANGE,
          description: `Lines shown before and after each match (${GREP_CONTEXT_RANGE.minimum}-${GREP_CONTEXT_RANGE.maximum}, default ${defaultContext}); display only, not matched; a -- row separates groups of rows that are not adjacent lines. Use 3-5 when searching code to edit.`,
        }),
      ),
      limit: Type.Optional(
        Type.Number({
          ...POSITIVE_SAFE_INTEGER,
          description: `Maximum matching lines, across all files (default ${defaultLimit}). Every outputMode counts them the same way, so files and count stop at the same cutoff as content.`,
        }),
      ),
      outputMode: Type.Optional(
        literalUnion(GREP_OUTPUT_MODES, (mode) => OUTPUT_MODE_MEANING[mode]),
      ),
    },
    { additionalProperties: false },
  );
}
type GrepSchema = ReturnType<typeof createGrepSchema>;
type GrepTool = ToolDefinition<GrepSchema, Partial<ReportDetails> | undefined>;
/** A list field as the call header sees it: streamed before Pi wraps a lone string. */
function streamedList(value: string | readonly string[] | null | undefined): readonly string[] {
  return value == null ? [] : typeof value === "string" ? [value] : value;
}

function checkGrepArguments(args: unknown, report: ReportArgumentIssue) {
  const { anchors, outputMode, pattern, literal } = (args ?? {}) as Record<string, unknown>;
  if ((outputMode ?? DEFAULT_OUTPUT_MODE) === "content" && anchors === undefined)
    report("anchors", "is required in content mode (true or false)");
  const fields = Array.isArray(pattern)
    ? Array.from(pattern, (value, index) => [`pattern[${index}]`, value] as const)
    : [];
  checkRegexArguments("flags", GREP_FLAGS, literal !== false, fields, report);
  return noArgumentProduct;
}

function checkRawGrepAnchors(args: unknown, report: ReportArgumentIssue): void {
  // Pi treats null as omission for optional fields. Content mode checks for the missing value.
  if (typeof args === "object" && args !== null && "anchors" in args && args.anchors === null)
    return;
  checkRawAnchors(args, report);
}

/** Build the grep override (a ToolDefinition fragment for registerTool). */
export function makeGrepOverride({ cwd, config, budgets }: ToolEnvironment) {
  const { hashLen } = config;
  const grepSchema = createGrepSchema(config.grep);
  const boundary = createArgumentBoundary(
    grepSchema,
    cwd,
    budgets,
    checkGrepArguments,
    checkRawGrepAnchors,
  );
  const defaultPaths = [{ absolutePath: resolve(cwd), spelling: "." }];

  return {
    name: "grep" as const,
    label: "grep",
    description:
      "Search file contents. Content mode requires anchors: true for LINE#HASH edit anchors on valid UTF-8 or anchors: false for plain numbered rows. Invalid UTF-8 has plain previews. For paths or matching-line counts, use files or count mode and omit anchors. NUL-containing files are skipped. Directory searches respect ignore rules except for files and directories a positive glob matches, and skip .git and linked directories, even beneath a directory named in path; to search an ignored file or one of those directories, name it itself in path. Use this tool instead of running rg or grep in a shell to search files.",
    promptSnippet: "Search file contents",
    promptGuidelines: [
      "When you need several independent searches, send them as separate grep calls in one response; they run in parallel.",
    ],
    parameters: grepSchema,
    outputSchema: SCRIPT_OUTPUT_SCHEMAS.grep,
    prepareArguments: boundary.prepareArguments,
    constrainedSampling: STRICT_SAMPLING,

    renderShell: "default" as const,

    renderCall(args, theme) {
      const paths = streamedList(args?.path);
      const globs = streamedList(args?.glob);
      let text =
        theme.fg("toolTitle", theme.bold("grep ")) +
        theme.fg("accent", `/${streamedList(args?.pattern).join(" | ")}/`) +
        theme.fg("toolOutput", ` in ${paths.length ? paths.map(shortenHomePath).join(" ") : "."}`);
      if (globs.length) text += theme.fg("toolOutput", ` (${globs.join(", ")})`);
      if (args?.outputMode && args.outputMode !== "content")
        text += theme.fg("success", ` → ${args.outputMode}`);
      // Strict sampling streams unused optional fields as null.
      if (args?.limit != null) text += theme.fg("toolOutput", ` limit ${args.limit}`);
      return new Text(text, 0, 0);
    },

    renderResult(result, { isPartial, expanded }, theme, context) {
      if (isPartial) return new Text(theme.fg("warning", "Searching…"), 0, 0);
      if (context.isError) return renderToolError(result, "grep", theme, expanded, context);
      const { content, report } = splitReport(result, "grep");
      const payload = content[0];
      const mode = context.args?.outputMode ?? DEFAULT_OUTPUT_MODE;
      const lines =
        payload?.type !== "text"
          ? []
          : mode === "content"
            ? toDisplayLines(payload.text, theme)
            : payload.text.split("\n").map((line) => renderPlainOutputLine(line, theme));
      return renderOutputPreview(
        lines,
        expanded,
        theme,
        context,
        report ? reportLines(report, theme) : [],
      );
    },

    async execute(_toolCallId, input, piSignal) {
      const { args: params, paths: requestedPaths } = boundary.afterHooks(input);
      const signal = callSignal(piSignal);
      const budget = budgets();
      return runTool("grep", { path: params.path, signal, budget }, async () => {
        throwIfCancelled(signal);
        const patterns = params.pattern;
        const effectiveLimit = params.limit ?? config.grep.defaultLimit;
        const outputMode = params.outputMode ?? DEFAULT_OUTPUT_MODE;
        const { literal } = params;
        const query = {
          patterns,
          literal,
          ignoreCase: params.ignoreCase ?? smartIgnoreCase(patterns, literal),
          multiline: params.multiline ?? false,
        };
        const globs = params.glob ?? [];
        const { paths, missing } = await resolveSearchPaths(
          params.path === undefined ? defaultPaths : requestedPaths,
        );
        const admitted = await filterExplicitFilesByGlob(cwd, globs, paths, signal);
        const { warnings: searchWarnings, ...search } = await searchFiles({
          scope: { cwd, globs, searchPaths: admitted.searchPaths },
          query,
          limit: effectiveLimit,
          timeoutMs: config.grep.regexTimeoutMs,
          signal,
        });
        const { payload, facts, payloadShowsCounts, next } = await grepOutput({
          cwd,
          search,
          outputMode,
          context: params.context ?? config.grep.defaultContext,
          anchors: params.anchors ? createAnchorFormatter(hashLen) : undefined,
          signal,
          // Each stage returns its warnings in order; the report states them in stage order.
          warnings: [...admitted.warnings, ...searchWarnings],
          missing,
          effectiveLimit,
          literalPipe: literal && patterns.some((pattern) => pattern.includes("|")),
          budget,
        });
        return reportResult(
          { tool: "grep", path: params.path, ...facts, payloadShowsCounts },
          payload === undefined ? [] : [{ type: "text" as const, text: payload }],
          budget,
          { variant: next },
        );
      });
    },
  } satisfies GrepTool;
}
