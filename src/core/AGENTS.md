# src/core

Internal pure engine: no Pi imports and no public API. It trusts input already filtered by the tool layer and does not re-validate it. Core's report references are type-only and erased at runtime.

## Modules

- `hash.ts` computes position-dependent line checksums (line number + content → `LINE#HASH`). `lines.ts` handles splitting, the separator for new line boundaries, and physical line counts. `text.ts` does strict and lossy UTF-8 decoding and decides which text cannot be written.
- `apply.ts` `applyEdits` validates a whole batch of `Edit` ops (see `types.ts`) against a single snapshot: anchor checks, overlap and conflict detection, and shifted-anchor recovery (`AnchorRecovery`: local `shiftRadius` search, then full file). It returns new text or structured anchor failures, throws `OVERLAPPING_EDITS` for an overlap, and never touches the filesystem.
- `regex.ts` builds JavaScript regexes on the LF view (`regexSource`, `buildRegex`) for both grep and replace; neither engine imports the other. Both tools' argument checks and both engines compile through `buildRegex`, so an engine meets no syntax error that the entry check accepted.
- `replace.ts` is replace's engine: literal and JavaScript-regex matching on the LF view, separator restoration, and overlap rejection. `replace-schema.ts` defines the tool's replacement schema and the engine's result schema, with their derived types.
- `search.ts` evaluates native JavaScript queries one physical line at a time in the LF view and returns bounded rows. `search-schema.ts` defines its result.
- `search-analysis.ts` parses patterns with regexpp (V8 has already accepted them at tool entry), decides smart case, and derives the literals every match must contain; `case-fold.ts` supplies JavaScript's case equivalence; `character-set.ts` owns character-class sets and shared AST surrogate-pair decoding for both candidate strategies.
- `errors.ts` holds the classified `HashlineError`, typed by code so its facts and `next` alternative must match the code's schema, and errno classification.
- `ranges.ts` provides overlap detection for both engines and range merging for failure neighborhoods.

## Constraints

- `text.ts` classifies only Node's confirmed malformed UTF-8 error as `UNSUPPORTED_ENCODING` and preserves other decoder failures and their causes. Streaming validity checks (`src/pi/text-stream.ts`) catch only `Utf8DecodingError`.
- In `edit`, an empty body line is a real logical line. A trailing empty line that needs a terminator to be preserved gets one, except a BOM-only single line. A non-empty last line keeps its original final-newline state.
- Own interval algebra and bounded membership caching in `character-set.ts`; derive class membership and case closure from the running V8 rather than separate Unicode tables. Grep regexes have no `u` or `v` flag, so a class matches single UTF-16 units and a supplementary character is a surrogate pair.
- Derive one necessary file condition in `search-analysis.ts`: an AND keeps its most selective side, because extra rg passes cost more than they save. Preserve every OR alternative, retain necessary prefixes or suffixes when expansion is too large, and cut literals where bytes can differ from the LF view. Unknown constructs widen candidates, never narrow them.
