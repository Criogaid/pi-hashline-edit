/**
 * The single definition of the tool report: every fact a tool result can state,
 * in the order the model reads it, each error code with its facts and recovery,
 * and the recovery that follows from a successful result's facts.
 *
 * One report describes every result of every tool, success or failure. A
 * failure report is the entire result; a success report follows the tool's
 * content payload (read rows, grep rows). Each field has one
 * owning layer, so no fact can be stated twice. report.ts
 * omits the call's tool and path from result text; render.ts uses the full report for the TUI.
 *
 * Types derive from these schemas. src/core imports only types from this module,
 * so engines stay independent of Pi. Workers do not load TypeBox; the host validates their replies.
 *
 * @module pi-hashline-edit/pi
 */

import { Type, type Static, type TObject, type TProperties, type TSchema } from "typebox";
import { literalUnion } from "./schema.ts";
import { BASH_OUTPUT_SCHEMA } from "./native-bash.ts";

const count = (description: string) => Type.Integer({ minimum: 1, description });
const opt = Type.Optional;

/** A failure reported beneath the step that failed: our code or Node's errno, its own message, and its causes. */
export const CAUSE_SCHEMA = Type.Cyclic(
  {
    Cause: Type.Object(
      {
        error: opt(Type.String({ description: "Error code of a classified cause." })),
        code: opt(Type.String({ description: "Node errno code, such as EACCES." })),
        message: Type.String(),
        cause: opt(Type.Ref("Cause")),
      },
      { additionalProperties: false },
    ),
  },
  "Cause",
);
export type Cause = Static<typeof CAUSE_SCHEMA>;

const PUBLICATION_SCHEMA = Type.Union([
  Type.Literal("NOT_PUBLISHED"),
  Type.Literal("PUBLISHED"),
  Type.Literal("UNKNOWN"),
]);
export type PublicationStatus = Static<typeof PUBLICATION_SCHEMA>;

const FRESHNESS_SCHEMA = Type.Union([
  Type.Literal("unchanged"),
  Type.Literal("changed"),
  Type.Literal("missing"),
  Type.Literal("unknown"),
]);
export type Freshness = Static<typeof FRESHNESS_SCHEMA>;

const EXIT_STATUS_SCHEMA = Type.Union([Type.Literal("succeeded"), Type.Literal("failed")]);
/** A then_run command's final status; `skipped` never started, `cancelled` may have. */
const COMMAND_STATUS_SCHEMA = Type.Union([
  ...EXIT_STATUS_SCHEMA.anyOf,
  Type.Literal("timeout"),
  Type.Literal("cancelled"),
  Type.Literal("skipped"),
]);
export type CommandStatus = Static<typeof COMMAND_STATUS_SCHEMA>;

export const COMMAND_IMAGE_SCHEMA = Type.Object(
  { type: Type.Literal("image"), data: Type.String(), mimeType: Type.String() },
  { additionalProperties: false },
);

/** A then_run command's session tool result, as the TUI renders it. */
const COMMAND_RESULT_SCHEMA = Type.Object(
  {
    content: Type.Array(
      Type.Union([
        Type.Object(
          {
            type: Type.Literal("text"),
            text: Type.String(),
            textSignature: opt(Type.String()),
          },
          { additionalProperties: false },
        ),
        COMMAND_IMAGE_SCHEMA,
      ]),
    ),
    details: opt(Type.Unknown()),
  },
  { additionalProperties: false },
);
export type CommandResult = Static<typeof COMMAND_RESULT_SCHEMA>;

/** Fusion updates cross RPC and transcript boundaries before a final tool report exists. */
export const ACTION_FUSION_PROGRESS_SCHEMA = Type.Object(
  {
    toolCallId: Type.String(),
    commandText: Type.String(),
    command: Type.Union([COMMAND_STATUS_SCHEMA, Type.Literal("waiting"), Type.Literal("running")]),
    freshness: FRESHNESS_SCHEMA,
    result: opt(COMMAND_RESULT_SCHEMA),
    mutationCompleted: Type.Boolean(),
    timing: opt(
      Type.Object(
        {
          timeoutSeconds: Type.Number({ exclusiveMinimum: 0 }),
          remainingSeconds: Type.Integer({ minimum: 0 }),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type ActionFusionProgress = Static<typeof ACTION_FUSION_PROGRESS_SCHEMA>;

/** One cited anchor's failure with the facts its result carries. */
function anchorFailureSchema<Result extends string, Facts extends TProperties>(
  result: Result,
  facts: Facts,
) {
  return Type.Object(
    {
      field: Type.String(),
      action: Type.String(),
      cited: Type.String(),
      result: Type.Literal(result),
      ...facts,
    },
    { additionalProperties: false },
  );
}

const NOT_SHOWN_SCHEMA = Type.String({
  description: "Why content (shifted) or observed (unresolved) is absent.",
});

const ANCHOR_FAILURE_SCHEMA = Type.Union([
  anchorFailureSchema("shifted", { candidate: Type.String(), content: Type.String() }),
  anchorFailureSchema("shifted", { candidate: Type.String(), notShown: NOT_SHOWN_SCHEMA }),
  anchorFailureSchema("ambiguous", {
    candidates: Type.Array(Type.String(), { minItems: 2 }),
    omittedCandidates: opt(Type.Integer({ minimum: 1 })),
  }),
  anchorFailureSchema("unresolved", { observed: Type.String() }),
  anchorFailureSchema("unresolved", { notShown: NOT_SHOWN_SCHEMA }),
]);
export type AnchorFailureFact = Static<typeof ANCHOR_FAILURE_SCHEMA>;

const ARGUMENT_ISSUE_SCHEMA = Type.Object(
  {
    field: Type.String({
      description: "Path of the field in Pi's prepared arguments; `$` for none.",
    }),
    reason: Type.String({ description: "What is wrong with the value; facts only." }),
    fix: opt(
      Type.String({ description: "How to correct it, when the reason alone does not say." }),
    ),
  },
  { additionalProperties: false },
);
export type ArgumentIssue = Static<typeof ARGUMENT_ISSUE_SCHEMA>;

/**
 * Every fact carries its schema and its audience contract here. Model-visible
 * facts must also state the decision their value changes; TUI-only facts omit it.
 */
type FactAudience = "model" | "tui";
type FactDefinition<T extends TSchema = TSchema, A extends FactAudience = FactAudience> = {
  schema: T;
  audience: A;
} & (A extends "model" ? { decision: string } : { decision?: never });

function modelFact<T extends TSchema, const D extends string>(
  schema: T,
  decision: D extends "" ? never : D,
): FactDefinition<T, "model"> {
  return { schema, audience: "model", decision };
}

function tuiFact<T extends TSchema>(schema: T): FactDefinition<T, "tui"> {
  return { schema, audience: "tui" };
}

/**
 * Every fact a report can carry beside the envelope, in output order: failure
 * facts first, then each tool's outcome, freshness, and the command.
 */
const FACT_FIELDS = {
  // Argument rejection (argument-error.ts).
  issues: modelFact(
    Type.Array(ARGUMENT_ISSUE_SCHEMA),
    "Correct the reported argument issues before retrying.",
  ),
  omittedIssues: modelFact(
    count("Issues omitted from the byte budget."),
    "Know that the bounded argument report is incomplete.",
  ),
  schemaLimited: modelFact(
    Type.Literal(true, {
      description: "A native diagnostic allowance was reached; more issues may exist.",
    }),
    "Know that native validation may have omitted additional issues.",
  ),
  missing: modelFact(
    Type.Array(Type.String(), {
      description: "Resolved paths that do not exist; shows where a relative path led.",
    }),
    "Correct the missing paths and search them again, or use create mode for a new file.",
  ),
  omittedMissing: modelFact(
    count("Missing paths omitted from the byte budget."),
    "Know that the missing list is incomplete.",
  ),

  // Anchor verification (failure-context.ts).
  failures: modelFact(
    Type.Array(ANCHOR_FAILURE_SCHEMA),
    "Choose a verified anchor or reread before retrying.",
  ),
  omittedFailures: modelFact(
    count("Failures omitted from the byte budget."),
    "Know that anchor evidence is incomplete.",
  ),
  candidateNeighborhoods: modelFact(
    Type.Array(
      Type.Object(
        { lines: Type.String(), rows: Type.Array(Type.String()) },
        { additionalProperties: false },
      ),
      {
        description: "Rows near shifted or ambiguous candidates, excluding rows shown in failures.",
      },
    ),
    "Use nearby rows to confirm a shifted or ambiguous candidate before retrying.",
  ),
  omittedNeighborhoodRows: modelFact(
    count("Neighborhood rows omitted from the byte budget."),
    "Know that candidate context is incomplete.",
  ),

  // Overlap (core/apply.ts, core/replace.ts).
  conflict: modelFact(
    Type.Array(Type.String(), {
      description: "The first conflicting pair of inputs found; more conflicts may exist.",
    }),
    "Merge or separate the conflicting edits or rules before retrying.",
  ),

  // Replacement rules (core/replace.ts).
  unmatched: modelFact(
    Type.Array(Type.String(), { description: "Rules that match nothing." }),
    "Correct the target rules using read or grep before retrying.",
  ),
  omittedUnmatched: modelFact(
    count("Unmatched rules omitted from the byte budget."),
    "Know that the unmatched list is incomplete.",
  ),
  line: modelFact(
    Type.Integer({ minimum: 1, description: "Line where the conflicting match starts." }),
    "Locate the first conflicting match when correcting the request.",
  ),

  // Regex workers (regex-worker.ts).
  timeoutMs: modelFact(
    Type.Integer({ minimum: 1 }),
    "Narrow or simplify the timed-out pattern before retrying.",
  ),
  exitCode: tuiFact(Type.Union([Type.Integer(), Type.Null()])),

  // read window (read-tool.ts).
  totalLines: modelFact(
    Type.Integer({ minimum: 0, description: "Lines in the file." }),
    "Set offset to a line the file has.",
  ),

  // read outcome; outputLimit below is shared with grep.
  nextOffset: modelFact(Type.Integer({ minimum: 1 }), "Use nextOffset to continue reading."),
  lineTooLong: modelFact(
    Type.String({ description: "Byte limit that prevented the first selected line from fitting." }),
    "Inspect the oversized line with an appropriate tool before editing it.",
  ),

  // grep outcome; matches is also replace's match count.
  matches: modelFact(
    Type.Integer({ minimum: 0 }),
    "Change the pattern or scope when zero; otherwise check the total against the rows shown or the replacements intended.",
  ),
  files: modelFact(
    Type.Integer({ minimum: 0 }),
    "Know how many files matched when the payload does not show every file.",
  ),
  matchLimit: modelFact(
    Type.Integer({ minimum: 1, description: "The match limit that stopped the search." }),
    "Raise the limit when more matches are needed.",
  ),
  scanLimit: modelFact(
    Type.String({
      description:
        "Bytes of files read when every file was a candidate; later files were not searched.",
    }),
    "Narrow the search or add text every match must contain to search the remaining files.",
  ),
  outputLimit: modelFact(
    Type.String({ description: "The output byte budget that cut the result." }),
    "Remove context or narrow the scope to see omitted output.",
  ),
  linePreviewLimit: modelFact(
    Type.Integer({ description: "UTF-16 units kept in a cut line preview." }),
    "Inspect the full line with a tool that supports its encoding before rewriting a partial preview.",
  ),
  invalidUtf8: modelFact(
    Type.Array(Type.String(), {
      description: "Files with invalid UTF-8 shown as plain previews.",
    }),
    "Do not use malformed preview rows as edit anchors.",
  ),
  diagnostics: modelFact(
    Type.String({ description: "Search diagnostics; results cover confirmed matches." }),
    "Treat the result as confirmed matches only; remove the stated cause or narrow the scope to search what was missed.",
  ),
  literalPipe: modelFact(
    Type.Literal(true, {
      description: "A literal pattern contains |, which matches only the | character.",
    }),
    "Separate pattern alternatives or keep the pattern literal.",
  ),

  // Commit-layer observation after publication.
  freshness: modelFact(
    FRESHNESS_SCHEMA,
    "Read the file before further edits when the current content is not known to be unchanged.",
  ),
  freshnessError: modelFact(
    CAUSE_SCHEMA,
    "Use the freshness recovery instruction when the post-commit observation failed.",
  ),

  // The model and TUI report only the follow-up status. Bash owns the command payloads.
  then_run: modelFact(
    Type.Object({ status: COMMAND_STATUS_SCHEMA }, { additionalProperties: false }),
    "Act on the failure the output shows, and run the command separately when it did not run.",
  ),
  progressError: tuiFact(CAUSE_SCHEMA),
} as const satisfies Record<string, FactDefinition>;

type FactName = keyof typeof FACT_FIELDS;

/**
 * List facts the report layer cuts to whole leading entries within the diagnostic block, each
 * with the fact that counts the entries it omitted.
 */
export const BOUNDED_LISTS = [
  ["missing", "omittedMissing"],
  ["unmatched", "omittedUnmatched"],
  ["failures", "omittedFailures"],
] as const satisfies readonly (readonly [FactName, FactName])[];
type FactSchema<Name extends FactName> = (typeof FACT_FIELDS)[Name]["schema"];
type TuiOnlyFactName = {
  [Name in FactName]: (typeof FACT_FIELDS)[Name]["audience"] extends "tui" ? Name : never;
}[FactName];
export type ModelOmittedField = "tool" | "path" | TuiOnlyFactName;

/** Fields whose values are kept for TUI/host but omitted from model text. */
export const MODEL_OMITTED_FIELDS: ReadonlySet<ModelOmittedField> = new Set<ModelOmittedField>([
  "tool",
  "path",
  ...Object.entries(FACT_FIELDS)
    .filter(([, definition]) => definition.audience === "tui")
    .map(([name]) => name as TuiOnlyFactName),
]);

/** Facts of one code: the named fields, each optional unless listed as required. */
function facts<const R extends readonly FactName[], const O extends readonly FactName[] = []>(
  required: R,
  optional?: O,
) {
  const properties: TProperties = {};
  for (const name of required) properties[name] = FACT_FIELDS[name].schema;
  for (const name of optional ?? []) properties[name] = opt(FACT_FIELDS[name].schema);
  // A single mapped property set preserves required keys in TypeBox's static inference.
  return Type.Object(
    properties as {
      [K in R[number] | O[number]]: K extends R[number]
        ? FactSchema<K>
        : ReturnType<typeof Type.Optional<FactSchema<K>>>;
    },
    { additionalProperties: false },
  );
}
const NONE = facts([]);

/**
 * Each error code: its facts and its recovery. `next.default` is the code's
 * recovery; other keys are the only alternatives a throw site may select.
 * Once a mutation reached or may have reached the file, PUBLICATION_NEXT replaces them.
 */
export const ERROR_DEFINITIONS = {
  INVALID_ARGUMENTS: { facts: facts(["issues"], ["omittedIssues", "schemaLimited"]) },
  OPERATION_ABORTED: { facts: NONE },
  PATH_NOT_FOUND: {
    facts: facts([], ["missing", "omittedMissing"]),
    next: {
      default: "Check the path.",
      useCreate: 'Use mode "create" to create a new file.',
      useGlob: "Use an existing directory as path and a filename wildcard as glob.",
    },
  },
  FILESYSTEM_ERROR: { facts: NONE },
  FILE_CHANGED: {
    facts: NONE,
    next: { default: "Retry the call." },
  },
  UNSUPPORTED_ENCODING: { facts: NONE },
  UNSUPPORTED_TEXT: { facts: NONE },
  INVALID_UNICODE: { facts: NONE },
  ANCHOR_MISMATCH: {
    facts: facts(
      ["failures"],
      ["omittedFailures", "candidateNeighborhoods", "omittedNeighborhoodRows"],
    ),
    next: {
      default:
        "Confirm a candidate or observed anchor is the intended target before reusing it. Otherwise use read or grep with anchors: true.",
    },
  },
  OVERLAPPING_EDITS: {
    facts: facts(["conflict"]),
    next: {
      default: "Merge them into one step per range or position.",
    },
  },
  NO_MATCH: {
    facts: facts(["unmatched"], ["omittedUnmatched"]),
    next: {
      default:
        "Verify the target text with read or grep; check case sensitivity or regex flags if applicable.",
    },
  },
  OVERLAPPING_MATCHES: {
    facts: facts(["conflict", "line"]),
    next: {
      default:
        "Change the conflicting rules so their matches do not overlap, or merge them into one rule.",
    },
  },
  REGEX_TIMEOUT: { facts: facts(["timeoutMs"]) },
  REGEX_WORKER_FAILED: { facts: facts([], ["exitCode"]) },
  TARGET_EXISTS: {
    facts: NONE,
    next: {
      default:
        'Check the path and read the existing file. Use mode "overwrite" only if replacing that file is intended.',
    },
  },
  OFFSET_PAST_END: {
    facts: facts(["totalLines"]),
    next: {
      default: "Set offset to at most totalLines, or omit it.",
      emptyFile: "Omit offset to read from the start.",
    },
  },
  NOT_REGULAR_FILE: {
    facts: NONE,
    next: { default: "Use the path of a regular file." },
  },
  MULTIPLE_HARD_LINKS: { facts: NONE },
  SYMLINK_UNRESOLVED: { facts: NONE },
  PUBLISH_FAILED: { facts: NONE },
  POST_PROCESS_FAILED: { facts: NONE },
  SEARCH_INCOMPLETE: {
    facts: facts(["diagnostics"], ["scanLimit", "missing", "omittedMissing"]),
  },
  RIPGREP_FAILED: { facts: NONE },
  UNSUPPORTED_PATH: { facts: NONE },
  UNCLASSIFIED: { facts: NONE },
} as const satisfies Record<
  string,
  { facts: TObject; next?: { default: string } & Record<string, string> }
>;

type Definitions = typeof ERROR_DEFINITIONS;
export type ErrorCode = keyof Definitions;
export const ERROR_CODES = Object.keys(ERROR_DEFINITIONS) as ErrorCode[];
/** The facts a failure of `code` carries. */
export type ErrorFacts<C extends ErrorCode> = C extends ErrorCode
  ? keyof Static<Definitions[C]["facts"]> extends never
    ? Readonly<Record<string, never>>
    : Static<Definitions[C]["facts"]>
  : never;
/** Recovery alternatives a throw site may select for `code`. */
export type NextVariant<C extends ErrorCode> = Definitions[C] extends {
  next: infer N;
}
  ? Exclude<keyof N, "default">
  : never;

/** The guideline that ranks a report's own `next` above the general guidelines, which never restate it. */
export const NEXT_GUIDELINE =
  "When a tool report includes next, follow it for that result; it takes precedence over these guidelines.";

/** Text shared by success and failure: a file whose current anchors are unknown must be read first. */
const REREAD = "Read the file with anchors: true before further edits.";

/** Once a mutation reached or may have reached the file, a retry could apply it twice. */
export const PUBLICATION_NEXT = {
  PUBLISHED: `The change is saved; do not repeat it. ${REREAD}`,
  UNKNOWN:
    "The change may or may not be saved. Read the file, and repeat the change only if it is missing.",
} as const satisfies Record<Exclude<PublicationStatus, "NOT_PUBLISHED">, string>;

/** The byte budget cut a grep payload: context rows go first, and without them only a narrower search helps. */
const OUTPUT_LIMIT_NEXT = {
  default: "Narrow path, glob, or pattern to see the omitted output.",
  contextRows: "Set context to 0 to see more of the omitted matches.",
} as const;

/** Recovery alternatives the producing layer may select for a successful result. */
export type OutcomeVariant = Exclude<keyof typeof OUTPUT_LIMIT_NEXT, "default">;

/** One recovery, or a default with the named alternatives its producer may select. */
type OutcomeNext =
  | string
  | ({ readonly default: string } & Partial<Record<OutcomeVariant, string>>);

/** One fact's recovery; `except` is a value of that fact which needs none. */
type OutcomeRule =
  | {
      [F in FactName]: readonly [fact: F, next: OutcomeNext, except?: Static<FactSchema<F>>];
    }[FactName]
  | readonly [fact: "publication", next: string, except?: PublicationStatus];

/**
 * Recovery after a successful result. The first listed fact present decides; its excepted value
 * yields no next. A fact absent from this list needs no recovery beyond itself.
 */
export const OUTCOME_NEXT: readonly OutcomeRule[] = [
  // A file that no longer exists has no anchors to refresh, and its earlier content is gone.
  ["freshness", REREAD, "missing"],
  [
    "publication",
    "The file already has this content; nothing was written, so do not repeat the call.",
    "PUBLISHED",
  ],
  [
    "lineTooLong",
    "Inspect the line in chunks with bash, or use replace for a known literal or regex change; a smaller limit cannot split a line.",
  ],
  ["nextOffset", "If you need more lines, set offset to nextOffset."],
  // Ahead of grep's limits: repeating the corrected search states them again.
  [
    "missing",
    "Only the existing paths were searched. Correct the missing paths and repeat the search.",
  ],
  // Ahead of matchLimit: once the byte budget cuts the output, raising limit shows nothing more.
  ["outputLimit", OUTPUT_LIMIT_NEXT],
  ["matchLimit", "If you need more matches, raise limit to include rows after the last one shown."],
  [
    "literalPipe",
    "If you meant alternatives, give each as its own pattern item. Otherwise, keep literal matching.",
  ],
  [
    "scanLimit",
    "Narrow path or glob, or add text every match must contain, to search the remaining files.",
  ],
  [
    "linePreviewLimit",
    "For paths listed in invalidUtf8, inspect the full line with bash; otherwise use read before rewriting a partial preview.",
  ],
];

/** The report envelope and facts, in output order; `next` is always last. */
export const REPORT_SCHEMA = Type.Object({
  error: opt(literalUnion(ERROR_CODES)),
  tool: Type.String(),
  path: opt(Type.Union([Type.String(), Type.Array(Type.String())])),
  publication: opt(PUBLICATION_SCHEMA),
  message: opt(Type.String()),
  cause: opt(CAUSE_SCHEMA),
  ...(Object.fromEntries(
    Object.entries(FACT_FIELDS).map(([name, definition]) => [name, opt(definition.schema)]),
  ) as { [K in FactName]: ReturnType<typeof Type.Optional<FactSchema<K>>> }),
  next: opt(Type.String()),
});
type ReportFields = Static<typeof REPORT_SCHEMA>;

const TEXT_OUTPUT = { text: Type.String() };
const FILE_PUBLICATION = { publication: PUBLICATION_SCHEMA };
const MUTATION_OUTPUT = {
  ...facts([], ["freshness", "freshnessError"]).properties,
  then_run: opt(
    Type.Union([
      FACT_FIELDS.then_run.schema,
      Type.Object(
        {
          status: EXIT_STATUS_SCHEMA,
          ...BASH_OUTPUT_SCHEMA.properties,
        },
        { additionalProperties: false },
      ),
    ]),
  ),
};

function scriptOutput<P extends TProperties>(properties: P) {
  const fields = { ...properties, next: REPORT_SCHEMA.properties.next };
  const order = Object.keys(REPORT_SCHEMA.properties);
  // The payload's text sorts first. Reordering preserves the exact property schemas.
  const ordered = Object.fromEntries(
    Object.entries(fields).sort(([a], [b]) => order.indexOf(a) - order.indexOf(b)),
  ) as typeof fields;
  return Type.Object(ordered, { additionalProperties: false });
}

/** The full facts of each success, in script output order. Reports may omit facts already shown. */
export const SCRIPT_OUTPUT_SCHEMAS = {
  read: scriptOutput({
    ...TEXT_OUTPUT,
    ...facts([], ["nextOffset", "lineTooLong", "outputLimit"]).properties,
  }),
  grep: scriptOutput({
    ...TEXT_OUTPUT,
    ...facts(
      ["matches", "files"],
      [
        "missing",
        "omittedMissing",
        "matchLimit",
        "scanLimit",
        "outputLimit",
        "linePreviewLimit",
        "invalidUtf8",
        "diagnostics",
        "literalPipe",
      ],
    ).properties,
  }),
  edit: scriptOutput({ ...FILE_PUBLICATION, ...MUTATION_OUTPUT }),
  replace: scriptOutput({
    ...FILE_PUBLICATION,
    ...facts(["matches"]).properties,
    ...MUTATION_OUTPUT,
  }),
  write: scriptOutput({ ...FILE_PUBLICATION, ...MUTATION_OUTPUT }),
};
export type ReportTool = keyof typeof SCRIPT_OUTPUT_SCHEMAS;
/** Tools whose reports carry publication, freshness, and the then_run outcome. */
const MUTATION_TOOLS = ["edit", "replace", "write"] as const satisfies readonly ReportTool[];
export type MutationToolName = (typeof MUTATION_TOOLS)[number];
/** Argument rejections may omit message; Pi supplies none for them. */
const MESSAGE_OPTIONAL = "INVALID_ARGUMENTS" satisfies ErrorCode;

const REPORT_TOOLS = Object.keys(SCRIPT_OUTPUT_SCHEMAS) as ReportTool[];
const isMutationTool = (tool: ReportTool): tool is MutationToolName =>
  (MUTATION_TOOLS as readonly ReportTool[]).includes(tool);
const NON_MUTATION_TOOLS = REPORT_TOOLS.filter((tool) => !isMutationTool(tool));
const COMMON_WIRE_FIELDS = {
  path: REPORT_SCHEMA.properties.path,
  next: REPORT_SCHEMA.properties.next,
};
const MUTATION_WIRE_FIELDS = {
  publication: REPORT_SCHEMA.properties.publication,
  then_run: REPORT_SCHEMA.properties.then_run,
  progressError: REPORT_SCHEMA.properties.progressError,
};
const MUTATION_PRESENTATION = { progressError: REPORT_SCHEMA.properties.progressError };
const FAILURE_SCHEMAS = [
  { tool: literalUnion(NON_MUTATION_TOOLS) },
  { tool: literalUnion(MUTATION_TOOLS), ...MUTATION_WIRE_FIELDS },
].flatMap((toolFields) =>
  ERROR_CODES.map((code) =>
    Type.Object(
      {
        ...COMMON_WIRE_FIELDS,
        ...toolFields,
        cause: REPORT_SCHEMA.properties.cause,
        error: Type.Literal(code),
        message: code === MESSAGE_OPTIONAL ? REPORT_SCHEMA.properties.message : Type.String(),
        ...ERROR_DEFINITIONS[code].facts.properties,
      },
      { additionalProperties: false },
    ),
  ),
);
const SUCCESS_SCHEMAS = REPORT_TOOLS.map((tool) =>
  Type.Object(
    {
      ...COMMON_WIRE_FIELDS,
      ...Type.Pick(REPORT_SCHEMA, Object.keys(SCRIPT_OUTPUT_SCHEMAS[tool].properties)).properties,
      ...(isMutationTool(tool) ? MUTATION_PRESENTATION : {}),
      tool: Type.Literal(tool),
    },
    { additionalProperties: false },
  ),
);
/** Closed records after the originating call supplies the tool; failure facts remain code-specific. */
export const WIRE_REPORT_SCHEMA = Type.Union([...FAILURE_SCHEMAS, ...SUCCESS_SCHEMAS]);

type SuccessFactNames = {
  [Tool in ReportTool]: keyof SuccessFacts<Tool>;
}[ReportTool];
type ErrorFactNames = {
  [Code in ErrorCode]: keyof Static<(typeof ERROR_DEFINITIONS)[Code]["facts"]>;
}[ErrorCode];
type UnusedFactNames = Exclude<
  FactName,
  SuccessFactNames | ErrorFactNames | keyof typeof MUTATION_PRESENTATION
>;
// Compilation fails here, naming the fact, when no tool, code, or mutation field carries it.
({}) satisfies Record<UnusedFactNames, never>;

// Static counterparts of the per-tool and per-code wire schemas above, built from the same fields.
type Fields<P extends TProperties> = Static<TObject<P>>;
type Envelope = Fields<typeof COMMON_WIRE_FIELDS>;
type FailureToolFields =
  | ({ tool: MutationToolName } & Fields<typeof MUTATION_WIRE_FIELDS>)
  | { tool: (typeof NON_MUTATION_TOOLS)[number] };

/** Success facts before projecting them into the model, script, and TUI results. */
export type SuccessFacts<T extends ReportTool> = Omit<
  Static<(typeof SCRIPT_OUTPUT_SCHEMAS)[T]>,
  "text" | "next"
>;

/** The tool's own part of a mutation outcome. Publication comes directly from the commit. */
export type MutationFacts<T extends MutationToolName> = {
  [K in T]: ReportVariant<
    { tool: K } & Omit<
      SuccessFacts<K>,
      keyof typeof FILE_PUBLICATION | keyof typeof MUTATION_OUTPUT
    >
  >;
}[T];

// Absent fields stay readable as undefined without admitting another variant's facts.
type ReportVariant<T> = T extends unknown
  ? T & { [K in Exclude<keyof ReportFields, keyof T>]?: never }
  : never;

type SuccessEnvelope<T extends ReportTool> = { tool: T } & Pick<Envelope, "path"> &
  (T extends MutationToolName ? Fields<typeof MUTATION_PRESENTATION> : unknown);

/** Producer facts are complete. The visibility flags only control what the report repeats. */
export type SuccessOutcome = {
  [T in ReportTool]: ReportVariant<SuccessEnvelope<T> & SuccessFacts<T>> & {
    callShowsNextOffset?: T extends "read" ? true : never;
    payloadShowsCounts?: T extends "grep" ? true : never;
  };
}[ReportTool];

/** A success report may leave out facts the payload or originating call already shows. */
export type SuccessReport = {
  [T in ReportTool]: ReportVariant<
    SuccessEnvelope<T> &
      Pick<ReportFields, Extract<keyof SuccessFacts<T>, keyof ReportFields> | "next">
  >;
}[ReportTool];

/** A failure report: its code's facts, with message required except where MESSAGE_OPTIONAL allows. */
export type FailureReport = {
  [C in ErrorCode]: ReportVariant<
    Envelope &
      FailureToolFields & { error: C } & Pick<ReportFields, "cause"> &
      (C extends typeof MESSAGE_OPTIONAL ? { message?: string } : { message: string }) &
      Static<Definitions[C]["facts"]>
  >;
}[ErrorCode];

/** A checked report retains the tool or error code that determines its facts. */
export type Report = SuccessReport | FailureReport;
