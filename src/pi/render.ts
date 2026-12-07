/**
 * Shared helpers for the hashline-aware tool renderers.
 *
 * Mutation previews and the one TUI presentation of a report (report.ts): every
 * card renders its result's facts from the structured report in `details`,
 * never from the model text. Pi transports thrown argument rejections as text,
 * which the report codec decodes for their cards.
 *
 * @module pi-hashline-edit/pi
 */

import {
  getLanguageFromPath,
  highlightCode,
  renderDiff,
  type KeybindingHints,
  type Theme,
  type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { getCapabilities, hyperlink, Text, type Component } from "@earendil-works/pi-tui";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import type { HashlineRow } from "./anchor-format.ts";
import { canonicalPath, shortenHomePath } from "./path.ts";
import type { MutationToolName, Report, ReportTool } from "./report-schema.ts";
import { renderReport, reportEntries, reportOf, detailsReport } from "./report.ts";

/** Max diff lines shown when a result is rendered collapsed. */
const MAX_COLLAPSED_DIFF_LINES = 24;
/** Collapsed tool output and errors share a bounded preview. */
const MAX_COLLAPSED_OUTPUT_LINES = 15;

/** The host's keybinding formatter, which every tool render context carries. */
type ExpandHints = Pick<KeybindingHints, "keyHint">;
/** Failure rendering also receives the call's raw arguments when available. */
type ErrorRenderContext = ExpandHints & { readonly args?: unknown };

/** The last row of a collapsed preview that hides rows, in the form Pi's built-in cards use. */
function hiddenRowsMarker(hidden: number, theme: Theme, hints: ExpandHints): string {
  return `${theme.fg("muted", `... (${hidden} more lines,`)} ${hints.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}

/** Collapsed marker when all error lines fit, hinting that expanding shows the request arguments. */
function hiddenArgumentsMarker(theme: Theme, hints: ExpandHints): string {
  return `${theme.fg("muted", "... (")}${hints.keyHint("app.tools.expand", "to show arguments")}${theme.fg("muted", ")")}`;
}

/** Bound the input to Pi's highlighter while preserving the full diff's visible rows. */
function renderDiffPreview(
  diff: string,
  rows: readonly string[],
  expanded: boolean,
  theme: Theme,
  hints: ExpandHints,
  facts: readonly string[],
): Text {
  const hidden = expanded ? 0 : Math.max(0, rows.length - MAX_COLLAPSED_DIFF_LINES);
  // Pi emits one row per input row and highlights only a run of one deletion followed by
  // one addition. Two lookahead rows distinguish an offscreen partner from a longer run.
  const input = hidden ? rows.slice(0, MAX_COLLAPSED_DIFF_LINES + 2).join("\n") : diff;
  const body = renderDiff(escapeControls(input));
  const shown = hidden ? body.split("\n", MAX_COLLAPSED_DIFF_LINES) : [body];
  return renderCardBody(shown, theme, hints, facts, hidden);
}

/** Added/removed line counts of a pi-format diff string (`+N`/`-N` leading char). */
export interface DiffCounts {
  readonly added: number;
  readonly removed: number;
}

/** Row-local render state shared by the mutation call and result renderers. */
export interface MutationRenderState {
  diffCounts?: DiffCounts;
  callText?: Text;
}

/** Count added/removed lines in a pi-format diff (`+N content` / `-N content` / ` N content`). */
function countDiffLines(rows: readonly string[]): DiffCounts {
  let added = 0;
  let removed = 0;
  for (const line of rows) {
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}

/**
 * The call header's path as Pi's built-in cards show it: the home directory as `~`, linked to
 * the file where the terminal supports links. Arguments stream in the provider's key order, so
 * the path may arrive after the operations; until then it shows Pi's `...` placeholder.
 */
export function formatHeaderPath(path: unknown, theme: Theme, cwd: string): string {
  if (typeof path !== "string" || !path) return theme.fg("toolOutput", "...");
  const styled = theme.fg("accent", shortenHomePath(path));
  if (!getCapabilities().hyperlinks) return styled;
  try {
    return hyperlink(styled, pathToFileURL(canonicalPath(cwd, path)).href);
  } catch {
    // A path that is still streaming can be an incomplete file URL, which names no file to link.
    return styled;
  }
}

/** Format `+N -N` with the theme's diff colors for the tool call header. */
export function formatDiffCounts(counts: DiffCounts, theme: Theme): string {
  return ` ${theme.fg("toolDiffAdded", `+${counts.added}`)} ${theme.fg("toolDiffRemoved", `-${counts.removed}`)}`;
}

/**
 * Stash per-call diff counts into the row-local render state and refresh the
 * call header component in place — pi's own edit-tool pattern (renderResult
 * mutates the component stashed by renderCall; it never re-runs the renderer).
 *
 * `updateDisplay` runs renderCall before renderResult in every pass, so later
 * passes (expand/collapse, result updates) rebuild the header from
 * `state.diffCounts`; the in-place refresh covers the first result render,
 * where renderCall ran before the counts existed. renderResult cannot find the
 * header via `lastComponent` — there it is the *result* component — so
 * renderCall stashes it (e.g. `state.callText`).
 *
 * MUST NOT call `context.invalidate()`: it re-enters `updateDisplay`
 * synchronously (not re-entrant) and the outer pass then re-adds the result
 * component after the nested one — the diff renders twice.
 */
function publishDiffCounts(
  rows: readonly string[],
  context: { state: MutationRenderState },
  refreshHeader: (counts: DiffCounts) => void,
): void {
  const counts = countDiffLines(rows);
  const prev = context.state.diffCounts;
  context.state.diffCounts = counts;
  if (!prev || prev.added !== counts.added || prev.removed !== counts.removed)
    refreshHeader(counts);
}

/** Place already styled rows, the expand hint, and report rows in the Pi text component. */
export function renderCardBody(
  lines: readonly string[],
  theme: Theme,
  hints: ExpandHints,
  facts: readonly string[] = [],
  hidden = 0,
): Text {
  const more = hidden > 0 ? [hiddenRowsMarker(hidden, theme, hints)] : [];
  return new Text([...lines, ...more, ...facts].join("\n"), 0, 0);
}

/**
 * Render a bounded preview; expanding reveals every supplied line. `facts` follow the preview
 * and are never hidden, so a collapsed card still shows its report.
 */
export function renderOutputPreview(
  lines: readonly string[],
  expanded: boolean,
  theme: Theme,
  hints: ExpandHints,
  facts: readonly string[] = [],
): Text {
  const shown = expanded ? lines : lines.slice(0, MAX_COLLAPSED_OUTPUT_LINES);
  return renderCardBody(shown, theme, hints, facts, lines.length - shown.length);
}

/** A value on one line when it is a scalar; lists and objects continue on indented lines. */
function factLines(key: string, value: unknown, theme: Theme, indent = ""): string[] {
  const label = `${indent}${theme.fg("accent", escapeControls(key))}:`;
  if (value === null || typeof value !== "object") {
    const [first, ...rest] = escapeControls(String(value)).split("\n");
    return [`${label} ${first}`, ...rest.map((line) => `${indent}  ${line}`)];
  }
  if (!Array.isArray(value))
    return [
      label,
      ...Object.entries(value).flatMap(([k, v]) => factLines(k, v, theme, `${indent}  `)),
    ];
  return [
    label,
    ...value.flatMap((item: unknown) => {
      if (item === null || typeof item !== "object")
        return [`${indent}  - ${escapeControls(String(item))}`];
      // Scalar fields share the item's line; nested lists follow it.
      const entries = Object.entries(item);
      const scalars = entries.filter(([, v]) => v === null || typeof v !== "object");
      const nested = entries.filter(([, v]) => v !== null && typeof v === "object");
      const fields = scalars.map(([k, v]) => `${k}: ${String(v)}`).join(" · ");
      return [
        `${indent}  - ${escapeControls(fields)}`,
        ...nested.flatMap(([k, v]) => factLines(k, v, theme, `${indent}    `)),
      ];
    }),
  ];
}

/** Highlight field issues. */
function argumentLines(
  report: Extract<Report, { error: "INVALID_ARGUMENTS" }>,
  theme: Theme,
): string[] {
  const lines = [theme.fg("error", theme.bold(`Invalid arguments · ${report.tool} not executed`))];
  // Keep source omission notices ahead of the bounded collapsed preview.
  if (report.schemaLimited)
    lines.push(
      theme.fg("warning", "Schema diagnostic limit reached; additional issues may remain."),
    );
  if (report.omittedIssues)
    lines.push(theme.fg("warning", `${report.omittedIssues} issues omitted from diagnostic.`));
  for (const { field, reason, fix } of report.issues) {
    const [first, ...rest] = escapeControls(reason).split("\n");
    lines.push(
      `${theme.fg("accent", theme.bold(escapeControls(field)))}: ${theme.fg("error", first)}`,
    );
    for (const line of rest) lines.push(`  ${theme.fg("error", line)}`);
    if (fix) lines.push(`  ${theme.fg("dim", escapeControls(fix))}`);
  }
  return lines;
}

/** Fields every card shows in its own header or call line. */
const HEADER_FIELDS = ["error", "tool", "path", "publication", "message", "next"];

/**
 * The one TUI presentation of a report: for a failure, a header with the code,
 * tool, and path, the publication line, and the message; then one `key: value`
 * row per fact in report order, and `next` last. `shown` names facts the card
 * already presents another way (a diff, a separate command card).
 */
export function reportLines(
  report: Report,
  theme: Theme,
  shown: ReadonlySet<string> = new Set(),
): string[] {
  if (report.error === "INVALID_ARGUMENTS") return argumentLines(report, theme);
  const lines: string[] = [];
  if (report.error !== undefined) {
    const { path } = report;
    const target = path === undefined ? "" : ` ${Array.isArray(path) ? path.join(", ") : path}`;
    lines.push(
      theme.fg("error", theme.bold(`${report.error} · ${report.tool}${escapeControls(target)}`)),
    );
    if (report.publication !== undefined)
      lines.push(
        theme.fg(report.publication === "NOT_PUBLISHED" ? "dim" : "warning", report.publication),
      );
    for (const line of escapeControls(report.message).split("\n"))
      lines.push(theme.fg("error", line));
  }
  for (const [key, value] of reportEntries(report)) {
    if (HEADER_FIELDS.includes(key) || shown.has(key)) continue;
    for (const line of factLines(key, value, theme)) lines.push(line);
  }
  if (report.next !== undefined)
    lines.push(`${theme.fg("dim", "next:")} ${escapeControls(report.next)}`);
  return lines;
}

/**
 * A successful result's checked report and payload. Strip only a trailing block whose recorded
 * index and text agree with the result. A hook can remove the report and leave identical payload
 * text at an earlier index.
 */
export function splitReport(
  result: Pick<AgentToolResult<unknown>, "content" | "details">,
  tool: ReportTool,
): {
  content: AgentToolResult<unknown>["content"];
  report: Report | undefined;
} {
  const report = detailsReport(result.details, tool);
  const { content, details } = result;
  const reportBlockIndex: unknown =
    typeof details === "object" && details !== null
      ? Reflect.get(details, "reportBlockIndex")
      : undefined;
  const last = content.at(-1);
  const ours =
    report !== undefined &&
    reportBlockIndex === content.length - 1 &&
    last?.type === "text" &&
    last.text === renderReport(report);
  return { content: ours ? content.slice(0, -1) : content, report };
}

/** Serialize raw request arguments for error inspection, falling back for non-JSON values. */
function formatRequestArguments(args: unknown): string {
  try {
    const serialized = JSON.stringify(args, null, 2);
    if (serialized !== undefined) return serialized;
  } catch {
    // Hooks can supply cyclic objects, BigInts, or throwing getters.
  }
  try {
    return inspect(args, { depth: 6, colors: false, breakLength: 80 });
  } catch {
    return "[unserializable arguments]";
  }
}

/** Show terminal controls as `\uXXXX`, preserving tab and LF for layout. */
export function escapeControls(text: string): string {
  return text.replace(
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** Style a literal output row after escaping terminal controls. */
export function renderPlainOutputLine(line: string, theme: Theme): string {
  return theme.fg("toolOutput", escapeControls(line));
}

/**
 * Render one file's numbered rows for a read or grep card: dim line numbers padded to
 * `lineNoWidth` and followed by `-` on a grep context row or `:` on any other row, tabs
 * as three spaces as in Pi's cards, and the indentation that every non-blank row shares
 * folded behind a dim `›`. Each run of consecutive line numbers is
 * syntax-highlighted by the file's language as one block, so a multi-line construct
 * colors correctly inside a run and never across a gap. A run falls back to the
 * `toolOutput` color when the language is unknown or the highlighter returns a different
 * row count. Returns one display row per input row.
 */
export function renderCodeRows(
  path: string,
  rows: readonly HashlineRow[],
  lineNoWidth: number,
  theme: Theme,
): string[] {
  const texts = rows.map((row) => escapeControls(row.content.replace(/\t/g, "   ")));
  // Blank rows show no indentation, so they do not limit the fold.
  let base = Infinity;
  for (const text of texts) {
    const indent = /^ */.exec(text)![0].length;
    if (indent < text.length) base = Math.min(base, indent);
  }
  if (base === Infinity) base = 0;
  const marker = base > 0 ? `${theme.fg("dim", "›")} ` : "";
  const lang = getLanguageFromPath(path);
  const out: string[] = [];
  for (let start = 0; start < rows.length; ) {
    let end = start + 1;
    while (end < rows.length && Number(rows[end].lineNo) === Number(rows[end - 1].lineNo) + 1)
      end++;
    const run = texts.slice(start, end).map((text) => text.slice(base));
    const highlighted = lang ? highlightCode(run.join("\n"), lang) : undefined;
    const rendered =
      highlighted?.length === run.length
        ? highlighted
        : run.map((text) => theme.fg("toolOutput", text));
    for (let i = start; i < end; i++)
      out.push(
        theme.fg(
          "dim",
          `   ${rows[i].lineNo.padStart(lineNoWidth)}${rows[i].context ? "-" : ":"} `,
        ) +
          marker +
          rendered[i - start],
      );
    start = end;
  }
  return out;
}

/** Format raw call arguments under a dim label. */
function requestArgumentLines(args: unknown, theme: Theme): string[] {
  const safe = escapeControls(formatRequestArguments(args));
  return [
    theme.fg("dim", "arguments:"),
    ...safe.split("\n").map((line) => theme.fg("muted", `  ${line}`)),
  ];
}

/**
 * Render a failure from its report, or show the original diagnostic as literal text.
 * Expanded cards append raw request arguments when available; collapsed cards show an
 * expand hint whenever hidden error lines or request arguments remain.
 */
export function renderToolError(
  result: Pick<AgentToolResult<unknown>, "content"> &
    Partial<Pick<AgentToolResult<unknown>, "details">>,
  tool: ReportTool,
  theme: Theme,
  expanded: boolean,
  context: ErrorRenderContext,
): Text {
  const report = reportOf(result, tool);
  const rawLines =
    report?.error !== undefined
      ? reportLines(report, theme)
      : result.content.flatMap((block) =>
          block.type === "text" && block.text
            ? escapeControls(block.text)
                .split("\n")
                .map((line) => theme.fg("error", line))
            : [],
        );
  const lines = rawLines.length ? rawLines : [theme.fg("error", "Error")];
  let suffix: readonly string[] = [];
  if (context.args !== undefined) {
    if (expanded) suffix = requestArgumentLines(context.args, theme);
    else if (lines.length <= MAX_COLLAPSED_OUTPUT_LINES)
      suffix = [hiddenArgumentsMarker(theme, context)];
  }
  return renderOutputPreview(lines, expanded, theme, context, suffix);
}

/** Facts a mutation card presents another way: the command card owns then_run. */
export const MUTATION_CARD_SHOWN = new Set(["then_run"]);

/** How a mutation card states `publication: NOT_PUBLISHED`, which success reports keep off the fact rows. */
export const NO_NET_CHANGE = "No net change";

/** The cards of a tool that shows a diff (edit, replace); each supplies only its header and pending text. */
export function diffCardRenderers<TArgs>(
  tool: MutationToolName,
  pending: string,
  header: (args: TArgs, theme: Theme, cwd: string, counts?: DiffCounts) => string,
) {
  return {
    /** Reuse the call component and retain it for the result's in-place count refresh. */
    renderCall(
      args: TArgs,
      theme: Theme,
      context: { lastComponent?: Component; state: MutationRenderState; cwd: string },
    ) {
      const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      context.state.callText = text;
      text.setText(header(args, theme, context.cwd, context.state.diffCounts));
      return text;
    },
    /** Render mutation status or a diff, refreshing the call header's counts in place. */
    renderResult(
      result: AgentToolResult<{ diff?: string; report?: Report } | undefined>,
      { isPartial, expanded }: ToolRenderResultOptions,
      theme: Theme,
      context: {
        isError: boolean;
        args: TArgs;
        state: MutationRenderState;
        cwd: string;
      } & ExpandHints,
    ) {
      // withMutationStatus has already cleared isPartial once a fused mutation completed.
      if (isPartial) return new Text(theme.fg("warning", pending), 0, 0);
      if (context.isError) return renderToolError(result, tool, theme, expanded, context);
      const diff = result.details?.diff;
      const { report } = splitReport(result, tool);
      const facts = report ? reportLines(report, theme, MUTATION_CARD_SHOWN) : [];
      if (diff) {
        const rows = diff.split("\n");
        // Refresh in place: invalidation inside a renderer re-enters updateDisplay.
        publishDiffCounts(rows, context, (counts) => {
          context.state.callText?.setText(header(context.args, theme, context.cwd, counts));
        });
        return renderDiffPreview(diff, rows, expanded, theme, context, facts);
      }
      const emptyDiff =
        report?.publication === "NOT_PUBLISHED"
          ? NO_NET_CHANGE
          : report?.publication === "PUBLISHED"
            ? "Updated; no logical line diff"
            : "No diff available";
      return renderCardBody([theme.fg("success", emptyDiff)], theme, context, facts);
    },
  };
}
