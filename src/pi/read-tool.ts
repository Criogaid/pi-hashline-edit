/**
 * Override read: recognized images and NUL-containing files delegate to Pi's
 * built-in read; other valid UTF-8 text is a header and anchored rows, or with
 * `anchors: false` the lines alone.
 *
 * Hashes are computed from the current content on the fly — nothing is stored.
 * The hash is `(line number, content)`, recomputed and checked at edit time, so
 * no snapshot is needed to verify an anchor later.
 *
 * @module pi-hashline-edit/pi
 */

import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import {
  createReadToolDefinition,
  detectSupportedImageMimeTypeFromFile,
  getLanguageFromPath,
  highlightCode,
  type ReadToolDetails,
  type Theme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { IsString, IsUnion, Type, type TSchema } from "typebox";
import { scanTextLines } from "./text-stream.ts";
import {
  createAnchorFormatter,
  displayCarriageReturns,
  parseHashline,
  ROW_SEPARATOR,
} from "./anchor-format.ts";
import { serializePath } from "./path.ts";
import {
  escapeControls,
  renderCardBody,
  renderPlainOutputLine,
  renderToolError,
  reportLines,
  splitReport,
} from "./render.ts";
import { POSITIVE_SAFE_INTEGER, STRICT_SAMPLING } from "./schema.ts";
import { HashlineError } from "../core/errors.ts";
import { requireRegularFile } from "./file-read.ts";
import { callSignal, throwIfCancelled } from "./error-text.ts";
import { reportResult, runTool, type ReportDetails } from "./report.ts";
import { SCRIPT_OUTPUT_SCHEMAS } from "./report-schema.ts";
import { formatByteSize } from "./budgets.ts";
import type { ToolEnvironment } from "./config.ts";
import { createArgumentBoundary, noArgumentProduct } from "./argument-validation.ts";

const DEFAULT_OFFSET = 1;

/**
 * Pi's read details for a delegated native read; the report states this read's own facts.
 * `header` is the header line of a read with `anchors: false`: the TUI shows it and the
 * result text omits it.
 */
type ReadDetails = (ReadToolDetails & { nativeRead?: true; header?: string }) &
  Partial<ReportDetails>;

// Pi's public factory erases the output type. Its toReadOutput emits only these variants.
type NativeReadOutput = string | (Pick<ImageContent, keyof ImageContent> & { note: string });

/** This read's output schema: its own text result, and each result of Pi's read other than plain text. */
function readOutputSchema(native: TSchema | undefined): TSchema {
  const nativeVariants = native !== undefined && IsUnion(native) ? native.anyOf : [];
  return Type.Union([
    SCRIPT_OUTPUT_SCHEMAS.read,
    ...nativeVariants.filter((variant) => !IsString(variant)),
  ]);
}

/**
 * Header line: `<path> · <N> line(s)`, optionally ` (from line <offset>)` and
 * ` · no trailing newline`. A missing final newline is a byte-level fact the
 * numbered rows cannot show, so the header, which the model never copies into an
 * edit `lines`, states it. An anchored read's text starts with this line; a read with
 * `anchors: false` carries it in `details`. READ_HEADER is the TUI's parser for this
 * exact line.
 */
function formatReadHeader(
  path: string,
  totalLines: number,
  start: number,
  finalNewline: boolean,
): string {
  const shownFrom = start > DEFAULT_OFFSET ? ` (from line ${start})` : "";
  const count = `${totalLines} line${totalLines === 1 ? "" : "s"}`;
  return `${path} · ${count}${shownFrom}${finalNewline ? "" : " · no trailing newline"}`;
}
const READ_HEADER = /^(.+?) · ((\d+) lines?(?: \(from line (\d+)\))?(?: · no trailing newline)?)$/s;

/**
 * Render the expanded read body for the TUI: color the header, strip the
 * `LINE#HASH§` prefix from every anchor line to `   N: content` (rows read with
 * `anchors: false` have no prefix and are numbered from the header's offset), and
 * syntax-highlight the code block by the file's language (falls back to a
 * single `toolOutput` color when the language is unknown or the highlight
 * line count diverges). An unrecognized anchor row displays the entire body as literal text.
 * Notices are rendered from report facts.
 */
function renderReadBody(
  text: string,
  path: string,
  plainHeader: string | undefined,
  lineTooLong: string | undefined,
  theme: Theme,
): string {
  const plain = plainHeader !== undefined;
  // Interpolation also coerces text supplied by result hooks for unanchored reads.
  const lines = (plain ? `${plainHeader}\n${text}` : text).split("\n");
  const header = READ_HEADER.exec(lines[0]);
  // An anchored result with no rows still has an LF after its header.
  if (!plain && lines.at(-1) === "") lines.pop();
  const out = header
    ? [theme.fg("success", escapeControls(header[1])) + theme.fg("dim", ` · ${header[2]}`)]
    : [];

  const firstLine = Number(header?.[4] ?? DEFAULT_OFFSET);
  // Unanchored text cannot distinguish zero rows from one empty row. Use the read's metadata.
  let bodyStart = Number(header !== null);
  if (plain && (lineTooLong !== undefined || firstLine > Number(header?.[3] ?? 0)))
    bodyStart = lines.length;

  const parseRow = plain
    ? (content: string, index: number) => ({
        lineNo: String(firstLine + index - bodyStart),
        content,
      })
    : parseHashline;
  const lineNos: string[] = [];
  const detabbed: string[] = [];
  for (let i = bodyStart; i < lines.length; i++) {
    const row = parseRow(lines[i], i);
    if (!row)
      return out
        .concat(lines.slice(bodyStart).map((line) => renderPlainOutputLine(line, theme)))
        .join("\n");
    lineNos.push(row.lineNo);
    detabbed.push(escapeControls(row.content.replace(/\t/g, "   ")));
  }

  // Highlight the entire block for multi-line constructs; fall back if rows cannot be aligned.
  const lang = getLanguageFromPath(path);
  const highlighted = lang ? highlightCode(detabbed.join("\n"), lang) : undefined;
  const rendered =
    highlighted?.length === detabbed.length
      ? highlighted
      : detabbed.map((line) => theme.fg("toolOutput", line));
  // Line numbers ascend, so the last one is the widest.
  const lineNoWidth = lineNos.at(-1)?.length ?? 0;
  for (let i = 0; i < rendered.length; i++) {
    out.push(theme.fg("dim", `   ${lineNos[i].padStart(lineNoWidth)}: `) + rendered[i]);
  }

  return out.join("\n");
}

const BYTES_PER_KIB = 1024;

/** Build the read override (a ToolDefinition fragment for registerTool). */
export function makeReadOverride(
  { cwd, config, budgets }: ToolEnvironment,
  readAutoResize: () => boolean,
) {
  const { hashLen } = config;
  const { defaultLimit, maxKiB } = config.read;
  // An explicit read.maxKiB caps read output; otherwise the selected model's budget does.
  const configuredBytes = maxKiB === undefined ? undefined : maxKiB * BYTES_PER_KIB;
  const builtin = createReadToolDefinition(cwd);
  // A TypeBox object, not a spread of Pi's plain JSON schema: argument diagnostics pick
  // single fields from it, which needs TypeBox's own schema kinds.
  const parameters = Type.Object(
    {
      path: Type.String({ ...builtin.parameters.properties.path, minLength: 1 }),
      offset: Type.Optional(
        Type.Number({
          ...POSITIVE_SAFE_INTEGER,
          description: `1-based line to start from (default ${DEFAULT_OFFSET}). For a large file, set offset and limit to read only the relevant section.`,
        }),
      ),
      limit: Type.Optional(
        Type.Number({
          ...POSITIVE_SAFE_INTEGER,
          description: `Maximum lines to read (default ${defaultLimit}).`,
        }),
      ),
      anchors: Type.Optional(
        Type.Boolean({
          description: `false returns the lines as they are in the file, with no header or LINE#HASH${ROW_SEPARATOR} prefixes, for text you will read or parse but not edit; about a third fewer tokens (default true).`,
        }),
      ),
    },
    { additionalProperties: false },
  );

  const boundary = createArgumentBoundary(parameters, cwd, budgets, () => noArgumentProduct);
  return {
    name: "read" as const,
    label: "read",
    description: `Read a file's text; images return as attachments. Lines show as LINE#HASH${ROW_SEPARATOR}content anchors for edit after one header line; anchors: false returns the lines alone. CRLF line endings show as LF and standalone CR as ␍.`,
    promptSnippet: "Read file text, with line anchors for edit",
    promptGuidelines: ["Files containing NUL go to native read without a Hashline header."],
    parameters,
    // Scripts receive the report's object for text, and Pi's image block for a delegated image.
    outputSchema: readOutputSchema(builtin.outputSchema),
    prepareArguments: boundary.prepareArguments,
    constrainedSampling: STRICT_SAMPLING,
    renderShell: "default" as const,

    renderCall: builtin.renderCall,

    renderResult(
      result,
      options,
      theme,
      context: Parameters<NonNullable<typeof builtin.renderResult>>[3],
    ) {
      const { isPartial, expanded } = options;
      if (isPartial) return new Text(theme.fg("warning", "Reading…"), 0, 0);
      if (context.isError) return renderToolError(result, "read", theme, expanded, context);
      const { content, report } = splitReport(result, "read");
      if (result.details?.nativeRead)
        return builtin.renderResult!({ ...result, content }, options, theme, context);
      // Collapsed (not expanded): show nothing — the call line carries the
      // title, matching the built-in read's fold behavior.
      if (!expanded) return new Text("", 0, 0);
      const payload = content[0];
      const text = payload?.type === "text" ? payload.text : "";
      // Only a read with `anchors: false` carries its header in details, which records the call
      // that ran; arguments Pi cannot coerce do not describe it.
      const body = renderReadBody(
        text,
        String(context.args?.path ?? ""),
        result.details?.header,
        report?.lineTooLong,
        theme,
      );
      return renderCardBody([body], theme, context, report ? reportLines(report, theme) : []);
    },

    async execute(
      toolCallId,
      input,
      piSignal,
      onUpdate,
      ctx,
    ): Promise<AgentToolResult<ReadDetails | undefined>> {
      const {
        args,
        paths: [{ absolutePath: absPath }],
      } = boundary.afterHooks(input);
      const { anchors: anchored, ...params } = args;
      const signal = callSignal(piSignal);
      const budget = budgets();
      const maxBytes = configuredBytes ?? budget.readBytes;
      return runTool("read", { path: params.path, signal, budget }, async () => {
        throwIfCancelled(signal);
        const start = params.offset ?? DEFAULT_OFFSET;
        const limit = params.limit ?? defaultLimit;
        const plain = anchored === false;
        const formatRow = plain
          ? (_line: number, content: string) => displayCarriageReturns(content)
          : createAnchorFormatter(hashLen).row;
        const report = { tool: "read" as const, path: params.path };
        const readNative = async () => {
          // Bind I/O to our target: native resolution may normalize or try filename variants.
          const native = createReadToolDefinition(cwd, {
            autoResizeImages: readAutoResize(),
            operations: {
              access: () => access(absPath, constants.R_OK),
              readFile: () => readFile(absPath),
              // Recheck the delegated read's target, which can change after the dispatch probe.
              detectImageMimeType: () => detectSupportedImageMimeTypeFromFile(absPath),
            },
          });
          const result = await native.execute(
            toolCallId,
            { ...params, path: absPath },
            piSignal,
            onUpdate,
            ctx,
          );
          const delegated = reportResult(report, result.content, budget, {
            details: { ...result.details, nativeRead: true as const },
          });
          // Pi gives scripts an image as its image block; delegated text is the report's `text`.
          const output = result.structuredContent as NativeReadOutput;
          return typeof output === "string"
            ? delegated
            : { ...delegated, structuredContent: output };
        };

        // Opening a FIFO or device can block before any cancellation check runs.
        requireRegularFile(await stat(absPath));
        if (await detectSupportedImageMimeTypeFromFile(absPath)) return readNative();

        const rows: string[] = [];
        const crExpansion = Buffer.byteLength(displayCarriageReturns("\r")) - 1;
        let remainingBytes = maxBytes + 1; // The first row has no preceding LF.
        let budgetExceeded = false;
        const stats = await scanTextLines(
          absPath,
          (number) => !budgetExceeded && number >= start && number - start < limit,
          ({ number, byteLength, carriageReturns, text }) => {
            const rowBytes =
              byteLength + carriageReturns * crExpansion + Buffer.byteLength(formatRow(number, ""));
            const cost = rowBytes + 1;
            if (cost > remainingBytes) {
              budgetExceeded = true;
              return;
            }
            rows.push(formatRow(number, text));
            remainingBytes -= cost;
          },
          {
            signal,
            // A line longer than the whole budget ends the window.
            bound: { maxBytes, onExceeded: () => (budgetExceeded = true) },
          },
        );
        if (stats.hasNul) return readNative();
        // Rows without a header show no rows and one empty row as the same text, so a window that
        // starts past the last line is a failure. An empty file read from its first line is empty text.
        if (plain && start > Math.max(stats.totalLines, DEFAULT_OFFSET)) {
          throw new HashlineError("OFFSET_PAST_END", "Offset is past the last line.", {
            facts: { totalLines: stats.totalLines },
            ...(stats.totalLines === 0 ? { next: "emptyFile" as const } : {}),
          });
        }
        const nextOffset = start + rows.length;
        const hasMoreLines = rows.length > 0 && nextOffset <= stats.totalLines;
        const limitText = budgetExceeded ? formatByteSize(maxBytes) : undefined;
        const limitFact =
          rows.length === 0 ? { lineTooLong: limitText } : { outputLimit: limitText };
        const header = formatReadHeader(
          serializePath(cwd, absPath),
          stats.totalLines,
          start,
          stats.finalNewline,
        );
        const body = rows.join("\n");
        const text = plain ? body : `${header}\n${body}`;

        return reportResult(
          {
            ...report,
            nextOffset: hasMoreLines ? nextOffset : undefined,
            callShowsNextOffset: !budgetExceeded && params.limit !== undefined ? true : undefined,
            ...limitFact,
          },
          [{ type: "text", text }],
          budget,
          { details: plain ? { header } : undefined },
        );
      });
    },
  } satisfies ToolDefinition<typeof parameters, ReadDetails | undefined>;
}
