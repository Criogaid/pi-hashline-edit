/**
 * grep's TUI rows: file headers and their aligned, highlighted, indentation-folded match rows.
 *
 * @module pi-hashline-edit/pi
 */
import type { Theme } from "@earendil-works/pi-coding-agent";
import { parseDisplayRow } from "./anchor-format.ts";
import { CONTEXT_GAP, parseFileHeader } from "./grep-output.ts";
import { escapeControls, renderCodeRows, renderPlainOutputLine } from "./render.ts";

/**
 * Render grouped grep results for the TUI. Anchored and plain preview rows render
 * through `renderCodeRows` per file with line numbers aligned across the card;
 * anchored rows lose their hashes, and a gap row keeps its place between two groups
 * of one file. Notices are report facts, which the card renders from the report.
 */
export function toDisplayLines(raw: string, theme: Theme): string[] {
  const lines = raw.split("\n");
  type Header = NonNullable<ReturnType<typeof parseFileHeader>>;
  type Row = NonNullable<ReturnType<typeof parseDisplayRow>>;
  const blocks: (string | { header: Header; rows: (Row | typeof CONTEXT_GAP)[] })[] = [];
  let lineNoWidth = 0;
  // A filename can look like a row, and a source row can end like a header.
  // Parse each group before measuring its rows so the header contributes no width.
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const header = parseFileHeader(line);
    if (!header) {
      blocks.push(line);
      continue;
    }
    const rows: (Row | typeof CONTEXT_GAP)[] = [];
    while (index + 1 < lines.length) {
      // A gap row belongs to the group only when a row follows it.
      const gap = rows.length > 0 && lines[index + 1] === CONTEXT_GAP ? 1 : 0;
      const row = parseDisplayRow(lines[index + 1 + gap] ?? "");
      if (!row) break;
      if (gap) rows.push(CONTEXT_GAP);
      rows.push(row);
      lineNoWidth = Math.max(lineNoWidth, row.lineNo.length);
      index += 1 + gap;
    }
    blocks.push({ header, rows });
  }

  const out: string[] = [];
  for (const group of blocks) {
    if (typeof group === "string") {
      out.push(renderPlainOutputLine(group, theme));
      continue;
    }
    const { path, summary } = group.header;
    out.push(theme.fg("success", escapeControls(path)) + theme.fg("dim", ` · ${summary}`));
    const rows = group.rows.filter((row) => row !== CONTEXT_GAP);
    const rendered = renderCodeRows(path, rows, lineNoWidth, theme);
    let next = 0;
    for (const row of group.rows)
      out.push(row === CONTEXT_GAP ? theme.fg("dim", `   ${CONTEXT_GAP}`) : rendered[next++]);
  }
  return out;
}
