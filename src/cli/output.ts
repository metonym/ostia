import { processEnv } from "../config/env.ts";
import { errorMessage, OstiaUsageError } from "../errors.ts";
import {
  saveDocument,
  saveDocumentText,
  serializeDocument,
} from "../ir/document.ts";
import type { ProfileDocument } from "../ir/types.ts";
import type {
  FormatName,
  RenderResult,
  TableOptions,
} from "../renderers/index.ts";
import { renderers } from "../renderers/index.ts";
import {
  MINIMAL_PROTOCOL_VERSION,
  type MinimalRenderOptions,
} from "../renderers/minimal.ts";

// Bun.write, because it skips the Node stream setup process.stdout and
// process.stderr cost at startup.
export const out = (text: string): Promise<number> =>
  Bun.write(Bun.stdout, text);
const errOut = (text: string) => Bun.write(Bun.stderr, text);

/**
 * One per distinct exit-2 cause, as the `code` of the machine-readable
 * `error` event.
 */
export type CliErrorCode =
  /** A flag, argument, command, ref or suite file is unknown or wrong. */
  | "invalid-flag"
  /** No config file, a `--config` that isn't there, or no workloads. */
  | "config-missing"
  /** The config file has a key or value ostia doesn't take. */
  | "config-invalid"
  /** A baseline that isn't saved, or workloads with none in it. */
  | "baseline-missing"
  /** A comparison or A/B run that paired no workload. */
  | "no-matches"
  /** A run failed outside its commands: a program not on $PATH. */
  | "spawn-failed"
  /** An A/B side's suite failed outside any task. */
  | "suite-failed"
  /** A command or an A/B setup failed, or measured nothing clean. */
  | "command-failed"
  /** A run was killed at `--timeout`. */
  | "timeout"
  /** `--time-source` matched none of a run's output. */
  | "time-source-no-match"
  /** A document to compare, report or check against won't load. */
  | "document-load-failed"
  /** A visualization of a document with no CPU profile. */
  | "no-cpu-evidence"
  /** A failure ostia didn't anticipate: a bug, or the environment. */
  | "internal";

/** Thrown to abort a command with exit 2; the dispatcher reports it. */
export class CliError extends Error {
  readonly code: CliErrorCode;
  // Structured detail for the `error` event's `data`.
  readonly data?: Record<string, unknown> | undefined;
  // Thrown after the command printed its report, so `--json`'s stdout
  // has its one document already.
  readonly reported: boolean;
  constructor(
    code: CliErrorCode,
    message: string,
    data?: Record<string, unknown>,
    options: { reported?: boolean } = {},
  ) {
    super(message);
    this.code = code;
    this.data = data;
    this.reported = options.reported ?? false;
  }
}

export async function orFail<T>(
  code: CliErrorCode,
  message: string,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof CliError) throw err;
    if (err instanceof OstiaUsageError) {
      throw new CliError("invalid-flag", `${message}: ${err.message}`);
    }
    throw new CliError(code, `${message}: ${errorMessage(err)}`);
  }
}

// `minimal` too, since this reads argv before the alias resolves.
const MACHINE_FORMATS = new Set(["events", "minimal", "json", "jsonl"]);

// ostia's own arguments: those before `--`, since what follows is a
// command's own argv.
function ownArgs(): string[] {
  const argv = process.argv.slice(2);
  const end = argv.indexOf("--");
  return end === -1 ? argv : argv.slice(0, end);
}

// Read from argv, since an error can come before the flags are parsed;
// the last flag wins, as in parseFlags, and `OSTIA_FORMAT` when argv
// names none, as `withDefaultFormat` adds it.
function askedFormat(): string | undefined {
  const own = ownArgs();
  let asked = false;
  let format: string | undefined;
  for (const [i, arg] of own.entries()) {
    if (arg === "--json" || arg === "--json=true") format = "json";
    else if (arg === "--format") format = own[i + 1];
    else if (arg.startsWith("--format=")) {
      format = arg.slice("--format=".length);
    } else if (!arg.startsWith("--json=")) continue;
    asked = true;
  }
  return asked ? format : processEnv().OSTIA_FORMAT;
}

// Machine errors are for scripts and agents: stderr isn't a terminal, or a
// machine `--format` was asked for.
async function wantsMachineErrors(): Promise<boolean> {
  // perf[import node:tty]: imported lazily, since loading node:tty up
  // front costs every invocation about 4 ms.
  const { isatty } = await import("node:tty");
  return !isatty(2) || MACHINE_FORMATS.has(askedFormat() ?? "");
}

// Writes `message` to stderr, then for a machine reader one JSON `error`
// line (first line of `message` only). With `--json`, stdout gets the
// error as its one document too, unless the report is there already
// (`reported`), so a program that parses stdout learns why instead of
// failing to parse.
export async function writeCliError(
  code: CliErrorCode,
  message: string,
  data?: Record<string, unknown>,
  options: { reported?: boolean } = {},
): Promise<void> {
  await errOut(message.endsWith("\n") ? message : `${message}\n`);
  if (!(await wantsMachineErrors())) return;
  const first = message.split("\n")[0] ?? "";
  await errOut(
    `${JSON.stringify({
      event: "error",
      protocolVersion: MINIMAL_PROTOCOL_VERSION,
      code,
      message: first,
      ...(data && { data }),
    })}\n`,
  );
  const quiet = ownArgs().includes("--quiet");
  if (askedFormat() !== "json" || options.reported === true || quiet) return;
  const schemaVersion: ProfileDocument["schemaVersion"] = 2;
  await out(
    `${JSON.stringify({
      schemaVersion,
      ok: false,
      error: { kind: code, message: first, ...(data && { data }) },
    })}\n`,
  );
}

export async function writeRenderResult(
  result: RenderResult,
  outDir?: string,
): Promise<void> {
  if (result.text) await out(result.text);

  if (!result.files || result.files.length === 0) return;

  const only = result.files.length === 1 ? result.files[0] : undefined;
  if (outDir) {
    for (const f of result.files) {
      const path = f.path ? `${outDir}/${f.path}` : outDir;
      await Bun.write(path, f.content);
      await out(`wrote ${path}\n`);
    }
  } else if (only) {
    await out(only.content);
  } else {
    for (const f of result.files) {
      await out(`--- ${f.path ?? "(unnamed)"} ---\n${f.content}\n`);
    }
  }
}

interface OutputOptions {
  exportJson?: string;
  format: FormatName;
  quiet: boolean;
}

// Honors `--export-json`; returns the JSON text when `--format json` will
// print it (the json renderer's output is exactly this, so
// serialize once).
export async function exportDocument(
  doc: ProfileDocument,
  { exportJson, format, quiet }: OutputOptions,
): Promise<string | undefined> {
  const jsonText =
    format === "json" && !quiet ? serializeDocument(doc) : undefined;
  if (exportJson) {
    if (jsonText !== undefined) await saveDocumentText(jsonText, exportJson);
    else await saveDocument(doc, exportJson);
  }
  return jsonText;
}

// Shared tail of time/bench/ab/compare: `--export-json`, then the report
// unless `--quiet`. `rendererOptions` reaches the event renderers
// verbatim, `tableOptions` the table.
export async function emitDocument(
  doc: ProfileDocument,
  args: OutputOptions,
  rendererOptions: MinimalRenderOptions = {},
  tableOptions: TableOptions = {},
): Promise<void> {
  const jsonText = await exportDocument(doc, args);
  if (args.quiet) return;
  if (jsonText !== undefined) await out(jsonText);
  else if (args.format === "table") {
    await writeRenderResult(await renderers.table.render(doc, tableOptions));
  } else {
    await writeRenderResult(
      await renderers[args.format].render(doc, rendererOptions),
    );
  }
}
