<div align="center">
  <h1>pi-hashline-edit</h1>
  <p>
    <strong>Edit by line anchor, not by remembered text.</strong><br />
    Hash-anchored <code>read</code>, <code>grep</code>, <code>edit</code>, <code>replace</code>, and <code>write</code> for <a href="https://github.com/earendil-works/pi-coding-agent">Pi</a>.
  </p>
  <p>
    <a href="https://github.com/Criogaid/pi-hashline-edit/actions/workflows/ci.yml"><img src="https://github.com/Criogaid/pi-hashline-edit/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://www.npmjs.com/package/@criogaid/pi-hashline-edit"><img src="https://img.shields.io/npm/v/@criogaid/pi-hashline-edit" alt="npm version" /></a>
    <a href="https://www.npmjs.com/package/@criogaid/pi-hashline-edit"><img src="https://img.shields.io/npm/dm/@criogaid/pi-hashline-edit" alt="npm downloads" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/npm/l/@criogaid/pi-hashline-edit" alt="license" /></a>
  </p>
  <p>English · <a href="README.zh-CN.md">简体中文</a></p>
</div>

Pi's built-in `edit` finds what to change by matching old text that the model reproduces. **pi-hashline-edit** has the model cite a short `LINE#HASH` anchor instead, and checks every anchor against the file on disk before writing. A stale edit is rejected and points to where the line went, so the model retries instead of changing the wrong lines.

## Why

- **Edits land where the model meant.** One stale anchor rejects the whole call.
- **No text to reproduce.** Whitespace drift and duplicate snippets stop breaking edits.
- **Byte-faithful files.** BOMs, line endings, and untouched bytes are preserved; invalid UTF-8 and NUL bytes are rejected before any write.
- **Safe publication.** Writes are atomic and bound to the bytes the call read, and failures report whether publication happened.
- **Fewer round trips.** A change can run its check, such as `npm test`, in the same call.
- **One regex dialect.** `grep` and `replace` use JavaScript regex; ripgrep finds the candidate files.
- **Output sized to the model.** Result budgets scale with the model's context window.

## How it works

**1. Read with anchors.** `read` or `grep` with `anchors: true`:

```text
greet.ts · 3 lines
1#EV5B§export function greet(name: string) {
2#GFYR§  return "hello";
3#FNSZ§}
```

**2. Edit by anchor.**

```json
{
  "path": "greet.ts",
  "steps": [{ "action": "replace", "anchor": "2#GFYR", "lines": ["  return `hello, ${name}`;"] }]
}
```

The edit applies only if line 2 still matches `GFYR`. A changed line passes by chance in about 1 of 1 million cases at the default length (1 of 1,024 at `hashLen: 2`). The model gets `{ "publication": "PUBLISHED" }`; the TUI shows the diff.

**3. Stale edits are rejected.** If a line was added above after the read, nothing is written and the report points to the moved line (abridged):

```json
{
  "error": "ANCHOR_MISMATCH",
  "publication": "NOT_PUBLISHED",
  "failures": [{ "cited": "2#GFYR", "result": "shifted", "candidate": "3#CTW7", "content": "  return \"hello\";" }],
  "next": "Confirm a candidate or observed anchor is the intended target before reusing it. Otherwise use read or grep with anchors: true."
}
```

The model confirms the candidate and resubmits; the new anchor is verified like any other.

## Quick start

```bash
pi install npm:@criogaid/pi-hashline-edit
```

> [!NOTE]
> Requires Pi 1.5.0 or later and works on local files. For remote or custom storage, set `hashlineEdit.enabled` to `false` and reload Pi to restore the built-in tools.

## Tools

| Tool | What it does |
| --- | --- |
| `read` | Reads UTF-8 text in pages sized to the model. `anchors: false` drops anchors and saves about a third of the tokens. Images and files with NUL bytes go to Pi's built-in read. |
| `grep` | Searches lines with JavaScript regex or literal text, respecting ignore rules and skipping `.git`. `anchors: true` adds edit anchors. With `context`, matching rows keep `§` after the line number or anchor, and context rows use `¦`. |
| `edit` | Replaces, inserts, or deletes whole lines by anchor. All steps apply to one snapshot, or none do. |
| `replace` | Literal or regex substitutions in one file. Every rule must match; overlapping matches reject the batch. |
| `write` | Creates (`mode: "create"`) or overwrites (`mode: "overwrite"`) a file with the exact content given. |

`edit` actions are `replace` and `delete` (one line, or an inclusive range with `end`), `insert_before` and `insert_after`, and `prepend` and `append`. One call takes at most [64 operations](src/pi/edit-tool.ts), and ranges must not overlap. Range operations verify the `anchor` and `end` lines only, not each interior line; publication rechecks the bytes read and rejects a detected change.

Paths may be relative, absolute, `~`, `@`-prefixed, or `file://` URLs, plus `/c/...`-style drive paths on Windows. Required booleans (`anchors`, `literal`) take only JSON `true` or `false`. Scripts such as Pi's codemode receive each successful result as one object, defined in [`report-schema.ts`](src/pi/report-schema.ts).

## When an edit is rejected

Argument and anchor failures leave the file untouched. The report names the fields, gives each argument issue a `fix`, and gives anchor failures recovery candidates and one `next` step; resubmitted anchors are verified again. A failure during or after publication states `NOT_PUBLISHED`, `PUBLISHED`, or `UNKNOWN`, so follow `next` before retrying. A regex syntax error keeps V8's message; the tool never switches to literal matching on its own.

## Action Fusion

`edit`, `replace`, and `write` accept `then_run`, a command that runs right after a successful change:

```json
{
  "path": "src/foo.ts",
  "replacements": [{ "find": "oldName", "literal": true, "replace": "newName" }],
  "then_run": { "command": "npm test", "timeout": 60 }
}
```

The command runs through the session's own Bash tool, so approvals and hooks still apply. The report states publication and the command's status separately, and a failing command never rolls back the file.

## Configuration

Add `hashlineEdit` to `~/.pi/agent/settings.json` or a project's `.pi/settings.json`:

```json
{
  "hashlineEdit": {
    "enabled": true,
    "actionFusion": true,
    "hashLen": 4,
    "shiftRadius": 15,
    "read": { "defaultLimit": 2000 },
    "grep": { "defaultLimit": 100, "defaultContext": 0, "regexTimeoutMs": 5000 },
    "replace": { "regexTimeoutMs": 5000 }
  }
}
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Register the extension's tools. |
| `actionFusion` | `true` | Allow `then_run`. |
| `hashLen` | `4` | Anchor hash length, 2–8. |
| `shiftRadius` | `15` | Lines searched around a stale anchor before the whole file, 0–100; `0` disables recovery. |
| `read.defaultLimit` | `2000` | Lines per read without a `limit`. |
| `read.maxKiB` | Model-based | Fixed read cap, 1–4096 KiB. |
| `grep.defaultLimit` | `100` | Matches per grep without a `limit`. |
| `grep.defaultContext` | `0` | Context lines around each match, 0–20. |
| `grep.regexTimeoutMs` / `replace.regexTimeoutMs` | `5000` | Time limit per regex evaluation, 3000–300000 ms. |

A project's `hashlineEdit` replaces the global one as a whole, and invalid values fall back to their defaults. Reload Pi after changing settings. The [configuration schema](src/pi/config.ts) is the source of truth.

## Output budgets

Budgets come from the model's declared context window, counted as one byte per token up to 4 MiB: anchored read rows get a quarter and grep payloads an eighth. A 384,000-token model gets 93.8 KiB per read and 46.9 KiB per grep; when the window is unknown, the defaults are 64 KiB and 50 KiB. `read.maxKiB` overrides the read cap. Truncated results say how to continue, such as read's `nextOffset`. All budgets are defined in [`budgets.ts`](src/pi/budgets.ts).

## Limits

- Anchors are short checksums: they can collide, and they do not prove the model read the line.
- Only UTF-8 text is edited.
- There is no cross-process lock or multi-file transaction.
- Overwrites keep symlinks and publish only to a regular file with one hard link.
- Grep [allows lines](src/pi/grep-search.ts) up to 64 × 1024² UTF-16 code units and runs at most four workers with 512 MiB heaps. A whole-scope fallback stops queuing files at [256 MiB](src/pi/grep-candidates.ts), and ripgrep records are limited to [16 MiB](src/pi/rg-process.ts).

## Development

`npm run format:check`, `npm run typecheck`, and `npm run test:all` (both test suites, as in CI). Module responsibilities are in [`src/core/AGENTS.md`](src/core/AGENTS.md) and [`src/pi/AGENTS.md`](src/pi/AGENTS.md); [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) lists borrowed techniques.

Questions and bug reports go to [GitHub issues](https://github.com/Criogaid/pi-hashline-edit/issues). Pull requests are welcome; follow the conventions in [`AGENTS.md`](AGENTS.md).

## License

[MIT](LICENSE)
