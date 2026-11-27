import { availableJobs } from "../bench/index.ts";
import type { FormatName } from "../renderers/index.ts";
import { splitCommand } from "../spawn/index.ts";

/**
 * Thrown for a malformed flag; the dispatcher prints it with a `--help`
 * pointer and exits 2.
 */
export class CliUsageError extends Error {}

const DOCUMENT_FORMATS = [
  "table",
  "json",
  "jsonl",
  "markdown",
  "events",
  "concise",
] as const;

// The names a format went by, or shares with another tool: `minimal` was
// `events`' name until 0.5.0, and svelte-typecheck and svelte-lint call
// their agent format `agent`.
export const FORMAT_ALIASES: Readonly<Record<string, string>> = {
  minimal: "events",
  agent: "concise",
};

export const VIZ_FORMATS = [
  "collapsed",
  "mermaid",
  "speedscope",
  "cpuprofile",
] as const;

export const REPORT_FORMATS: readonly [
  ...typeof DOCUMENT_FORMATS,
  ...typeof VIZ_FORMATS,
] = [...DOCUMENT_FORMATS, ...VIZ_FORMATS] as const;

export function parseIntFlag(
  name: string,
  raw: string | undefined,
  opts: { min?: number; allowAuto?: boolean } = {},
): number {
  if (opts.allowAuto && raw === "auto") return availableJobs();
  const min = opts.min ?? 1;
  const n = raw?.trim() === "" ? Number.NaN : Number(raw);
  if (!Number.isInteger(n) || n < min) {
    throw new CliUsageError(
      `Invalid ${name} "${raw}": expected an integer ≥ ${min}${
        opts.allowAuto ? ` (or "auto")` : ""
      }`,
    );
  }
  return n;
}

function parseExitCodes(name: string, raw: string): number[] {
  return raw.split(",").map((part) => {
    const code = /^\d+$/.test(part) ? Number(part) : Number.NaN;
    if (!(code <= 255)) {
      throw new CliUsageError(
        `Invalid ${name} "${raw}": expected exit codes 0-255, comma-separated`,
      );
    }
    return code;
  });
}

type FlagSpec =
  | { kind: "string" }
  | { kind: "int"; min?: number; allowAuto?: boolean }
  | { kind: "number"; min: number }
  | { kind: "bool"; value: boolean }
  | {
      kind: "enum";
      values: readonly string[];
      aliases?: Readonly<Record<string, string>>;
    }
  | { kind: "const"; value: string }
  | { kind: "list" }
  | { kind: "words" }
  | { kind: "exitCodes" };

interface FlagDef {
  dest: string;
  spec: FlagSpec;
}

type FlagTable = Record<string, FlagDef>;

const def = (dest: string, spec: FlagSpec): FlagDef => ({ dest, spec });

export const flag = {
  str: (dest: string): FlagDef => def(dest, { kind: "string" }),
  int: (dest: string, min: number = 1, allowAuto: boolean = false): FlagDef =>
    def(dest, { kind: "int", min, allowAuto }),
  num: (dest: string, min: number): FlagDef =>
    def(dest, { kind: "number", min }),
  on: (dest: string): FlagDef => def(dest, { kind: "bool", value: true }),
  off: (dest: string): FlagDef => def(dest, { kind: "bool", value: false }),
  oneOf: (
    dest: string,
    values: readonly string[],
    aliases?: Readonly<Record<string, string>>,
  ): FlagDef =>
    def(dest, { kind: "enum", values, ...(aliases && { aliases }) }),
  /** Sets `dest` to `value`; `--flag=false` leaves it, as `--json=false`. */
  is: (dest: string, value: string): FlagDef =>
    def(dest, { kind: "const", value }),
  /** Repeatable; each occurrence appends one value. */
  list: (dest: string): FlagDef => def(dest, { kind: "list" }),
  /** Repeatable; each occurrence is whitespace-split and appended. */
  words: (dest: string): FlagDef => def(dest, { kind: "words" }),
  /** `--flag[=CODE,...]`: bare means every non-zero exit code. */
  exitCodes: (dest: string): FlagDef => def(dest, { kind: "exitCodes" }),
};

export interface OutputArgs {
  exportJson?: string;
  format: FormatName;
  quiet: boolean;
  help: boolean;
  /** `--color` or `--no-color`; absent, color follows the terminal. */
  color?: boolean;
}

export interface RunArgs extends OutputArgs {
  noiseCheck: boolean;
  noiseBudgetMs?: number;
}

export const OUTPUT_DEFAULTS = {
  format: "table",
  quiet: false,
  help: false,
} as const;

export const RUN_DEFAULTS: typeof OUTPUT_DEFAULTS & {
  readonly noiseCheck: true;
} = { ...OUTPUT_DEFAULTS, noiseCheck: true } as const;

export const HELP_FLAGS: FlagTable = {
  "--help": flag.on("help"),
  "-h": flag.on("help"),
};

export const COLOR_FLAGS: FlagTable = {
  "--color": flag.on("color"),
  "--no-color": flag.off("color"),
};

export const OUTPUT_FLAGS: FlagTable = {
  ...HELP_FLAGS,
  ...COLOR_FLAGS,
  "--export-json": flag.str("exportJson"),
  "--format": flag.oneOf("format", DOCUMENT_FORMATS, FORMAT_ALIASES),
  "--json": flag.is("format", "json"),
  "--quiet": flag.on("quiet"),
};

export const NOISE_CHECK_FLAGS: FlagTable = {
  "--no-noise-check": flag.off("noiseCheck"),
};

// Apart from NOISE_CHECK_FLAGS, since `ci` takes those but its noise
// check follows the config, so it must reject this one.
const NOISE_BUDGET_FLAGS: FlagTable = {
  "--noise-budget": flag.int("noiseBudgetMs"),
};

export const CONFIG_FLAGS: FlagTable = {
  "--config": flag.str("config"),
};

export interface ConfigArgs {
  config?: string;
}

// Every command that runs measurements takes these, except `ci`, which
// doesn't take per-run flags.
export const RUN_FLAGS: FlagTable = {
  ...OUTPUT_FLAGS,
  ...NOISE_CHECK_FLAGS,
  ...NOISE_BUDGET_FLAGS,
  "--timeout": flag.int("timeoutMs"),
  "--out-dir": flag.str("outDir"),
};

export const SUITE_FLAGS: FlagTable = {
  ...RUN_FLAGS,
  ...CONFIG_FLAGS,
  "--filter": flag.str("filter"),
  "--preload": flag.list("preload"),
  "--bun-flags": flag.words("bunFlags"),
};

// invariant: a repeatable flag's `dest` starts as an array in the
// command's defaults.
function listAt(args: object, dest: string): unknown[] {
  const list: unknown = Reflect.get(args, dest);
  if (!Array.isArray(list)) {
    throw new TypeError(`ostia: flag destination "${dest}" isn't an array`);
  }
  return list;
}

interface ParseSpec<T> {
  command: string;
  flags: FlagTable;
  args: T;
  /** Receives each bare word; omitted, a bare word is an unknown-flag error. */
  positional?: (arg: string, args: T) => void;
  /**
   * Receives everything after a `--`, verbatim; omitted, `--` is an
   * unknown flag.
   */
  rest?: (rest: string[], args: T) => void;
}

// Edits between two words, a swap of neighbors counting as one, since
// `--jsno` is a slip of one key, not two.
function editDistance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) =>
      i === 0 ? j : j === 0 ? i : 0,
    ),
  );
  const at = (i: number, j: number) => rows[i]?.[j] ?? Infinity;
  for (let i = 1; i <= a.length; i++) {
    const row = rows[i] ?? [];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(
        at(i - 1, j) + 1,
        at(i, j - 1) + 1,
        at(i - 1, j - 1) + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, at(i - 2, j - 2) + 1);
      }
      row[j] = best;
    }
  }
  return at(a.length, b.length);
}

// Within two edits and a third of the word's length, so a short typo
// isn't matched to an unrelated word.
function nearest(given: string, known: readonly string[]): string | undefined {
  const most = Math.min(2, Math.max(1, Math.floor(given.length / 3)));
  let best: { word: string; distance: number } | undefined;
  for (const word of known) {
    const distance = editDistance(given, word);
    if (distance <= most && (best === undefined || distance < best.distance)) {
      best = { word, distance };
    }
  }
  return best?.word;
}

// ` (did you mean --json?)`, or nothing when no known word is near, so a
// message reads the same either way.
export function didYouMean(given: string, known: readonly string[]): string {
  const near = nearest(given, known);
  return near === undefined ? "" : ` (did you mean ${near}?)`;
}

// Throws only `CliUsageError`, so the dispatcher can print a `--help`
// pointer for any parse failure. `--flag=value` equals `--flag value`.
export function parseFlags<T extends object>(
  argv: string[],
  { command, flags, args, positional, rest }: ParseSpec<T>,
): T {
  const set = (dest: string, value: unknown) => Reflect.set(args, dest, value);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--" && rest) {
      rest(argv.slice(i + 1), args);
      break;
    }
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    const flagDef = Object.hasOwn(flags, name) ? flags[name] : undefined;
    if (!flagDef) {
      if (arg.startsWith("-") || !positional) {
        throw new CliUsageError(
          `Unknown flag "${arg}" for "ostia ${command}"${didYouMean(name, Object.keys(flags))}.`,
        );
      }
      positional(arg, args);
      continue;
    }
    const value = (): string => {
      if (eq > 0) return arg.slice(eq + 1);
      if (i + 1 >= argv.length) {
        throw new CliUsageError(`Missing value for ${name}.`);
      }
      return argv[++i] ?? "";
    };
    const { dest, spec } = flagDef;
    switch (spec.kind) {
      case "string":
        set(dest, value());
        break;
      case "int":
        set(dest, parseIntFlag(name, value(), spec));
        break;
      case "number": {
        const raw = value();
        const n = Number(raw);
        if (raw === "" || !Number.isFinite(n) || n < spec.min) {
          throw new CliUsageError(
            `Invalid ${name} "${raw}": expected a number ≥ ${spec.min}`,
          );
        }
        set(dest, n);
        break;
      }
      case "bool": {
        // --flag=true and --flag=false, as a script that passes a variable
        // writes them; false inverts, so --no-color=false turns color on.
        const raw = eq > 0 ? arg.slice(eq + 1) : "true";
        if (raw !== "true" && raw !== "false") {
          throw new CliUsageError(
            `Invalid ${name} "${raw}": expected true or false`,
          );
        }
        set(dest, raw === "true" ? spec.value : !spec.value);
        break;
      }
      case "list":
        listAt(args, dest).push(value());
        break;
      case "words":
        listAt(args, dest).push(...splitCommand(value()));
        break;
      case "exitCodes":
        listAt(args, dest).push(
          ...(eq > 0
            ? parseExitCodes(name, arg.slice(eq + 1))
            : Array.from({ length: 255 }, (_, n) => n + 1)),
        );
        break;
      case "enum": {
        const raw = value();
        const resolved = spec.aliases?.[raw] ?? raw;
        if (!spec.values.includes(resolved)) {
          throw new CliUsageError(
            `Invalid ${name} "${raw}": expected one of: ${spec.values.join(", ")}`,
          );
        }
        set(dest, resolved);
        break;
      }
      case "const": {
        const raw = eq > 0 ? arg.slice(eq + 1) : "true";
        if (raw !== "true" && raw !== "false") {
          throw new CliUsageError(
            `Invalid ${name} "${raw}": expected true or false`,
          );
        }
        if (raw === "true") set(dest, spec.value);
        break;
      }
    }
  }
  return args;
}
