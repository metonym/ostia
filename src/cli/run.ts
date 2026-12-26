import { writeSync } from "node:fs";

import {
  ab,
  AbBaseError,
  type AbProgress,
  AbSetupError,
  AbSuiteError,
  cleanAbTrees,
} from "../ab/index.ts";
import { importsHarnessRelatively, unpairedReason } from "../ab/unpaired.ts";
import { listBaselines, saveBaseline } from "../baseline/index.ts";
import { bench, resolveBenchOptions } from "../bench/index.ts";
import { BaselineError, BaselineNotFoundError, runCi } from "../ci/index.ts";
import { compareDocuments, DEFAULT_THRESHOLDS } from "../compare/index.ts";
import { nowMs, processEnv } from "../config/env.ts";
import {
  baselinePath,
  CONFIG_FILES,
  ConfigError,
  configFilePath,
  loadConfig,
  type OstiaConfig,
} from "../config/index.ts";
import { errorMessage } from "../errors.ts";
import { type CommandSpec, time } from "../index.ts";
import { definedFields } from "../ir/defined.ts";
import {
  loadDocument,
  OstiaDocumentError,
  saveDocument,
} from "../ir/document.ts";
import type { AbSummary, ProfileDocument } from "../ir/types.ts";
import { exitCodeOf, handleInterrupt } from "../live.ts";
import { sideLabel } from "../measure/paired.ts";
import { isHarnessFailure } from "../measure/timing.ts";
import { formatGit, workloadLabel } from "../renderers/format.ts";
import {
  type FormatName,
  renderers,
  type TableOptions,
} from "../renderers/index.ts";
import type { MinimalProtocolContext } from "../renderers/minimal.ts";
import type { TimeSource, TimeUnit } from "../spawn/index.ts";
import {
  createProgress,
  isAgent,
  isDumb,
  type Paint,
  PLAIN,
  plural,
  type Progress,
  SILENT,
  truncatePath,
  truncateWords,
} from "../terminal.ts";
import { withDefaultFormat } from "./agent.ts";
import {
  CliUsageError,
  COLOR_FLAGS,
  CONFIG_FLAGS,
  type ConfigArgs,
  didYouMean,
  flag,
  FORMAT_ALIASES,
  HELP_FLAGS,
  NOISE_CHECK_FLAGS,
  OUTPUT_DEFAULTS,
  OUTPUT_FLAGS,
  type OutputArgs,
  parseFlags,
  REPORT_FORMATS,
  RUN_DEFAULTS,
  RUN_FLAGS,
  type RunArgs,
  SUITE_FLAGS,
  VIZ_FORMATS,
} from "./flags.ts";
import { type HelpTopic, paintFor, showHelp } from "./help.ts";
import {
  CliError,
  type CliErrorCode,
  emitDocument,
  exportDocument,
  orFail,
  out,
  writeCliError,
  writeRenderResult,
} from "./output.ts";

const isHelpArg = (arg: string | undefined) => arg === "--help" || arg === "-h";

// A missing argument is a usage error like any other: one line, naming
// what's missing and where the help is (`ostia time needs a command to
// time. Run "ostia time --help".`), so a program parses it as one.
const missingArgument = (command: string, what: string) => {
  const name = command === "" ? "ostia" : `ostia ${command}`;
  return new CliError(
    "invalid-flag",
    `${name} needs ${what}. Run "${name} --help".`,
  );
};

interface Human {
  paint: Paint;
  progress: Progress;
  startNs: number;
}

// Room for a progress step after its 20-cell bar and before its seconds,
// so the line fits 80 columns.
const PROGRESS_TEXT_WIDTH = 48;

const stepText = (text: string) => truncateWords(text, PROGRESS_TEXT_WIDTH);

const elapsedMsSince = (startNs: number) => (Bun.nanoseconds() - startNs) / 1e6;

// Color and the progress line only for the table on a terminal no coding
// agent reads, since every other format is read by a program.
async function humanFor(args: {
  format: FormatName;
  quiet: boolean;
  color?: boolean;
}): Promise<Human> {
  const startNs = Bun.nanoseconds();
  if (args.format !== "table") {
    return { paint: PLAIN, progress: SILENT, startNs };
  }
  const { isatty } = await import("node:tty");
  const shown =
    !args.quiet && isatty(2) && !isDumb(processEnv()) && !isAgent(processEnv());
  return {
    paint: await paintFor(1, args.color),
    progress: shown
      ? createProgress(
          (text) => writeSync(2, text),
          await paintFor(2, args.color),
          nowMs,
        )
      : SILENT,
    startNs,
  };
}

// Runs `run` with Ctrl-C and SIGTERM wired to its `AbortSignal`, so
// either stops it cleanly with what finished; `stopped` is then the exit
// code, 130, or 143 for SIGTERM, which the command returns once it has
// printed that. A second one exits at once, for a run slow to stop.
async function withSigintAbort<T>(
  failure: string,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<{ result: T; stopped?: number }> {
  const { isatty } = await import("node:tty");
  const interrupt = handleInterrupt({
    process,
    write: (text) => writeSync(2, text),
    terminal: isatty(2) && !isDumb(processEnv()),
    // The command prints the partial result and exits itself, once the
    // run resolves.
    exit: false,
  });
  try {
    const result = await orFail("spawn-failed", failure, () =>
      run(interrupt.signal),
    );
    const signal = await interrupt.settle();
    return signal === undefined
      ? { result }
      : { result, stopped: exitCodeOf(signal) };
  } finally {
    interrupt.dispose();
  }
}

// `--config PATH`, else discovery (`undefined` when it finds nothing); a
// `--config` path that doesn't exist is `config-missing`.
async function loadProjectConfig(
  configPath?: string,
): Promise<OstiaConfig | undefined> {
  const config = await loadConfig(configPath);
  if (!config && configPath !== undefined) {
    throw new CliError(
      "config-missing",
      `Config file ${configPath} not found.`,
    );
  }
  return config;
}

async function requireConfig(
  needsWorkloadsFor?: string,
  configPath?: string,
): Promise<OstiaConfig> {
  const config = await loadProjectConfig(configPath);
  if (!config) {
    const names = CONFIG_FILES.join(" or ");
    throw new CliError(
      "config-missing",
      needsWorkloadsFor
        ? `No ${names} found. "${needsWorkloadsFor}" needs configured workloads.`
        : `No ${names} found.`,
    );
  }
  if (needsWorkloadsFor && config.workloads.length === 0) {
    const configFile =
      configPath ?? (await configFilePath()) ?? CONFIG_FILES[1];
    throw new CliError(
      "config-missing",
      `${configFile} has no "workloads" configured.`,
    );
  }
  return config;
}

function gateExitCode(summary: { matched: number; verdict: string }): number {
  return summary.matched === 0 ? 2 : summary.verdict === "fail" ? 1 : 0;
}

const TIME_UNITS: readonly TimeUnit[] = ["ns", "us", "ms", "s"];

interface TimeArgs extends RunArgs {
  commands: string[];
  /**
   * Everything after `--`: one more command, whose argv is
   * never whitespace-split.
   */
  argvCommand: string[];
  /** One entry applies to every command; otherwise one per command. */
  prepare: string[];
  timeSource?: string;
  timeUnit?: TimeUnit;
  samples?: number;
  budgetMs?: number;
  minSamples?: number;
  warmup?: number;
  interleave: boolean;
  cpu: boolean;
  heap: boolean;
  cpuIntervalUs?: number;
  timeoutMs?: number;
  ignoreExitCodes: number[];
  outDir?: string;
  shell?: string;
  saveOutput?: string;
  showOutput?: boolean;
}

const TIME_FLAGS = {
  ...RUN_FLAGS,
  "--samples": flag.int("samples"),
  "--budget": flag.int("budgetMs"),
  "--min-samples": flag.int("minSamples"),
  "--warmup": flag.int("warmup", 0),
  "--no-interleave": flag.off("interleave"),
  "--prepare": flag.list("prepare"),
  "--shell": flag.str("shell"),
  "--save-output": flag.str("saveOutput"),
  "--show-output": flag.on("showOutput"),
  "--time-source": flag.str("timeSource"),
  "--time-unit": flag.oneOf("timeUnit", TIME_UNITS),
  "--cpu": flag.on("cpu"),
  "--heap": flag.on("heap"),
  "--cpu-interval": flag.int("cpuIntervalUs"),
  "--ignore-failure": flag.exitCodes("ignoreExitCodes"),
};

function parseTimeArgs(argv: string[]): TimeArgs {
  const args: TimeArgs = {
    ...RUN_DEFAULTS,
    commands: [],
    argvCommand: [],
    prepare: [],
    interleave: true,
    cpu: false,
    heap: false,
    ignoreExitCodes: [],
  };
  return parseFlags(argv, {
    command: "time",
    flags: TIME_FLAGS,
    args,
    positional: (arg, a) => a.commands.push(arg),
    rest: (rest, a) => {
      a.argvCommand = rest;
    },
  });
}

async function timeCommand(argv: string[]): Promise<number> {
  const parsed = parseTimeArgs(argv);
  const commandList: Array<string | string[]> = [
    ...parsed.commands,
    ...(parsed.argvCommand.length > 0 ? [parsed.argvCommand] : []),
  ];
  if (parsed.help) return showHelp("time", true);
  if (commandList.length === 0) {
    throw missingArgument("time", "a command to time");
  }

  if (
    parsed.prepare.length > 1 &&
    parsed.prepare.length !== commandList.length
  ) {
    throw new CliError(
      "invalid-flag",
      `--prepare given ${parsed.prepare.length} times for ${commandList.length} command(s): give it once (applies to all) or once per command.`,
    );
  }
  if (parsed.timeUnit !== undefined && parsed.timeSource === undefined) {
    throw new CliError(
      "invalid-flag",
      "--time-unit only applies with --time-source.",
    );
  }
  if (parsed.cpuIntervalUs !== undefined && !parsed.cpu) {
    throw new CliError(
      "invalid-flag",
      "--cpu-interval only applies with --cpu.",
    );
  }
  if (parsed.timeSource !== undefined) {
    try {
      new RegExp(parsed.timeSource);
    } catch (err) {
      throw new CliError(
        "invalid-flag",
        `Invalid --time-source regex: ${errorMessage(err)}`,
      );
    }
  }
  const timeSource: TimeSource | undefined =
    parsed.timeSource !== undefined
      ? {
          pattern: parsed.timeSource,
          ...definedFields({ unit: parsed.timeUnit }),
        }
      : undefined;
  const commands: CommandSpec[] = commandList.map((command, i) => ({
    command,
    ...definedFields({
      prepare:
        parsed.prepare.length === 1 ? parsed.prepare[0] : parsed.prepare[i],
    }),
  }));

  const human = await humanFor(parsed);
  const { result: doc, stopped } = await withSigintAbort(
    "Run failed",
    (signal) =>
      time({
        commands,
        ...(human.progress !== SILENT && {
          onProgress: (p) =>
            human.progress.step(
              stepText(`time ${p.command} of ${p.commands} · ${p.label}`),
              p.doneRatio,
            ),
        }),
        ...definedFields({
          timeSource,
          samples: parsed.samples,
          budgetMs: parsed.budgetMs,
          minSamples: parsed.minSamples,
          warmup: parsed.warmup,
          interleave: parsed.interleave,
          cpu: parsed.cpu,
          heap: parsed.heap,
          cpuIntervalUs: parsed.cpuIntervalUs,
          timeoutMs: parsed.timeoutMs,
          ignoreExitCodes: parsed.ignoreExitCodes,
          outDir: parsed.outDir,
          noiseCheck: parsed.noiseCheck,
          noiseBudgetMs: parsed.noiseBudgetMs,
          shell: parsed.shell,
          saveOutput: parsed.saveOutput,
          showOutput: parsed.showOutput,
        }),
        signal,
      }).finally(() => human.progress.clear()),
  );

  await emitDocument(
    doc,
    parsed,
    {},
    { paint: human.paint, elapsedMs: elapsedMsSince(human.startNs) },
  );
  if (stopped !== undefined) return stopped;

  // A failing command is exit 2 (couldn't measure), not 1, because 1 is
  // reserved for compare/ci's regression verdict.
  const timingRuns = doc.measurements.filter((m) => m.phase === "timing");
  const nonZero = timingRuns.some(
    (m) => m.timing && isHarnessFailure(m, parsed.ignoreExitCodes),
  );
  if (nonZero || timingRuns.some((m) => !m.timing)) {
    const warned = (code: string) =>
      doc.measurements.some((m) => m.warnings.some((w) => w.code === code));
    const code: CliErrorCode = nonZero
      ? "command-failed"
      : warned("timeout")
        ? "timeout"
        : warned("time-source-no-match")
          ? "time-source-no-match"
          : "command-failed";
    throw new CliError(
      code,
      "One or more commands failed to produce a clean measurement; see the report above for details.",
      undefined,
      { reported: true },
    );
  }
  return 0;
}

interface SuiteArgs extends RunArgs, ConfigArgs {
  suites: string[];
  filter?: string;
  preload: string[];
  bunFlags: string[];
  timeoutMs?: number;
  outDir?: string;
}

interface BenchArgs extends SuiteArgs {
  budgetMs?: number;
  samples?: number;
  minSamples?: number;
  jobs?: number;
  gc?: boolean;
  cpu?: boolean;
  cpuIntervalUs?: number;
  alloc?: boolean;
  peakMem?: boolean;
  isolate?: boolean;
}

const BENCH_FLAGS = {
  ...SUITE_FLAGS,
  "--budget": flag.int("budgetMs"),
  "--samples": flag.int("samples"),
  "--min-samples": flag.int("minSamples"),
  "--jobs": flag.int("jobs", 1, true),
  "--gc": flag.on("gc"),
  "--no-gc": flag.off("gc"),
  "--cpu": flag.on("cpu"),
  "--no-cpu": flag.off("cpu"),
  "--cpu-interval": flag.int("cpuIntervalUs"),
  "--alloc": flag.on("alloc"),
  "--no-alloc": flag.off("alloc"),
  "--peak-mem": flag.on("peakMem"),
  "--no-peak-mem": flag.off("peakMem"),
  "--isolate": flag.on("isolate"),
  "--no-isolate": flag.off("isolate"),
};

function parseBenchArgs(argv: string[]): BenchArgs {
  const args: BenchArgs = {
    ...RUN_DEFAULTS,
    suites: [],
    preload: [],
    bunFlags: [],
  };
  return parseFlags(argv, {
    command: "bench",
    flags: BENCH_FLAGS,
    args,
    positional: (arg, a) => a.suites.push(arg),
  });
}

// One suite names itself and several are counted, so the context stays
// one line.
async function anyImportsHarnessRelatively(
  suites: readonly string[],
): Promise<boolean> {
  for (const suite of suites) {
    const file = Bun.file(suite);
    if ((await file.exists()) && importsHarnessRelatively(await file.text())) {
      return true;
    }
  }
  return false;
}

function suitesRun(suites: readonly string[]): string {
  const [only] = suites;
  return suites.length === 1 && only !== undefined
    ? truncatePath(only, 40)
    : plural(suites.length, "suite");
}

async function benchCommand(argv: string[]): Promise<number> {
  const parsed = parseBenchArgs(argv);
  if (parsed.help) return showHelp("bench", true);

  const config = await loadProjectConfig(parsed.config);
  const resolved = await resolveBenchOptions(parsed, config?.bench);

  if (resolved.suites.length === 0) {
    throw missingArgument(
      "bench",
      'a suite file, or a config whose "bench" section names them',
    );
  }

  const human = await humanFor(parsed);
  const { result: doc, stopped } = await withSigintAbort(
    "Bench failed",
    (signal) =>
      bench({
        ...resolved,
        signal,
        ...(human.progress !== SILENT && {
          onProgress: (p) =>
            human.progress.step(
              stepText(
                p.suites > 1
                  ? `bench ${p.file} · ${p.task} of ${p.tasks} · ${p.label}`
                  : `bench ${p.task} of ${p.tasks} · ${p.label}`,
              ),
              (p.suite - 1 + (p.task - 1) / p.tasks) / p.suites,
            ),
        }),
      }).finally(() => human.progress.clear()),
  );

  await emitDocument(
    doc,
    parsed,
    {},
    {
      paint: human.paint,
      ran: suitesRun(resolved.suites),
      elapsedMs: elapsedMsSince(human.startNs),
    },
  );
  return stopped ?? 0;
}

const AB_METRICS: readonly AbSummary["metric"][] = ["time", "instructions"];

interface AbArgs extends SuiteArgs {
  base?: string;
  baseSetup: string[];
  rounds?: number;
  metric?: AbSummary["metric"];
  thresholdPct?: number;
  geomeanThresholdPct?: number;
  confirm?: number;
  alloc?: boolean;
  peakMem?: boolean;
  memThresholdPct?: number;
  keepTrees?: number;
  clean: boolean;
  progress?: boolean;
}

const AB_FLAGS = {
  ...SUITE_FLAGS,
  "--base": flag.str("base"),
  "--base-setup": flag.list("baseSetup"),
  "--rounds": flag.int("rounds", 3),
  "--metric": flag.oneOf("metric", AB_METRICS),
  "--threshold": flag.num("thresholdPct", 0),
  "--geomean-threshold": flag.num("geomeanThresholdPct", 0),
  "--confirm": flag.int("confirm", 0),
  "--alloc": flag.on("alloc"),
  "--no-alloc": flag.off("alloc"),
  "--peak-mem": flag.on("peakMem"),
  "--no-peak-mem": flag.off("peakMem"),
  "--mem-threshold": flag.num("memThresholdPct", 0),
  "--keep-trees": flag.int("keepTrees"),
  "--clean": flag.on("clean"),
  "--progress": flag.on("progress"),
  "--no-progress": flag.off("progress"),
};

// One line, so a terminal can overwrite it with the next:
// `[ab] suite 4/13 bench/search.bench.ts · task 3/7 search/regex`
function formatAbProgress(p: AbProgress): string {
  switch (p.phase) {
    case "setup":
      return `[ab] base setup: ${p.command}`;
    case "measure":
      return `[ab] suite ${p.suite}/${p.suites} ${p.file} · pass ${p.pass}/${p.passes} · task ${p.task}/${p.tasks} ${p.label}`;
    case "confirm":
      return `[ab] confirming flagged tasks · repeat ${p.repeat}/${p.repeats} ${p.label}`;
    case "memory":
      return `[ab] memory · process ${p.run}/${p.runs} ${sideLabel(p.side)} ${p.label}`;
  }
}

// Progress lines on stderr, so stdout stays the report alone. On a
// terminal, each line replaces the last, and `done()` clears it before the
// report prints; elsewhere (a log, an agent reading a pipe), one line
// each. Synchronous writes, so lines never interleave out of order.
function progressWriter(tty: boolean): {
  onProgress: (p: AbProgress) => void;
  done: () => void;
} {
  let shown = false;
  return {
    onProgress: (p) => {
      const line = formatAbProgress(p);
      if (!tty) {
        writeSync(2, `${line}\n`);
        return;
      }
      const width = process.stderr.columns || 80;
      writeSync(2, `\r\x1b[K${line.slice(0, width - 1)}`);
      shown = true;
    },
    done: () => {
      if (shown) writeSync(2, "\r\x1b[K");
      shown = false;
    },
  };
}

// The shared progress line: the step, and how far through every suite's
// two passes. Confirming and memory runs come after the passes, so they
// keep the bar where the passes left it.
function abProgressLine(line: Progress): {
  onProgress: (p: AbProgress) => void;
  done: () => void;
} {
  let doneRatio = 0;
  return {
    onProgress: (p) => {
      switch (p.phase) {
        case "setup":
          line.step(stepText(`ab base setup · ${p.command}`), 0);
          return;
        case "measure": {
          doneRatio =
            ((p.suite - 1) * p.passes + p.pass - 1 + (p.task - 1) / p.tasks) /
            (p.suites * p.passes);
          const suite = p.suites > 1 ? `${p.file} · ` : "";
          line.step(
            stepText(`ab ${suite}${p.task} of ${p.tasks} · ${p.label}`),
            doneRatio,
          );
          return;
        }
        case "confirm":
          line.step(
            stepText(`ab confirming ${p.repeat} of ${p.repeats} · ${p.label}`),
            doneRatio,
          );
          return;
        case "memory":
          line.step(
            stepText(
              `ab memory ${p.run} of ${p.runs} · ${sideLabel(p.side)} · ${p.label}`,
            ),
            doneRatio,
          );
      }
    },
    done: () => line.clear(),
  };
}

function parseAbArgs(argv: string[]): AbArgs {
  const args: AbArgs = {
    ...RUN_DEFAULTS,
    suites: [],
    baseSetup: [],
    preload: [],
    bunFlags: [],
    clean: false,
  };
  return parseFlags(argv, {
    command: "ab",
    flags: AB_FLAGS,
    args,
    positional: (arg, a) => a.suites.push(arg),
  });
}

async function abCommand(argv: string[]): Promise<number> {
  const parsed = parseAbArgs(argv);
  if (parsed.help) return showHelp("ab", true);

  const config = await loadProjectConfig(parsed.config);
  if (parsed.clean) {
    const removed = await cleanAbTrees(
      definedFields({ outDir: parsed.outDir ?? config?.bench?.outDir }),
    );
    if (!parsed.quiet) {
      await Bun.write(Bun.stderr, `Removed ${removed} cached base tree(s).\n`);
    }
    return 0;
  }
  // The config's suite-level `bench` settings apply; its sampling ones don't
  // (pairing has its own rounds).
  const {
    suites,
    filter,
    preload,
    bunFlags,
    projects,
    timeoutMs,
    outDir,
    noiseCheck,
    noiseBudgetMs,
  } = await resolveBenchOptions(parsed, config?.bench);
  if (suites.length === 0) {
    throw missingArgument(
      "ab",
      'a suite file, or a config whose "bench" section names them',
    );
  }

  const human = await humanFor(parsed);
  const { isatty } = await import("node:tty");
  // The redrawn line where a person watches; the plain lines only when
  // asked for, as for a log.
  const progress =
    parsed.progress === false
      ? undefined
      : human.progress !== SILENT
        ? abProgressLine(human.progress)
        : parsed.progress
          ? progressWriter(isatty(2))
          : undefined;

  const { result: doc, stopped } = await withSigintAbort(
    "A/B run failed",
    async (signal) => {
      try {
        return await ab({
          suites,
          ...definedFields({
            base: parsed.base,
            baseSetup:
              parsed.baseSetup.length > 0
                ? parsed.baseSetup
                : config?.ab?.setup,
            rounds: parsed.rounds,
            metric: parsed.metric ?? config?.ab?.metric,
            thresholdPct: parsed.thresholdPct,
            geomeanThresholdPct: parsed.geomeanThresholdPct,
            confirm: parsed.confirm,
            alloc: parsed.alloc ?? config?.ab?.alloc,
            peakMem: parsed.peakMem ?? config?.ab?.peakMem,
            memThresholdPct:
              parsed.memThresholdPct ?? config?.ab?.memThresholdPct,
            filter,
            preload,
            bunFlags,
            projects,
            timeoutMs,
            outDir,
            keepTrees: parsed.keepTrees ?? config?.ab?.keepTrees,
            noiseCheck,
            noiseBudgetMs,
          }),
          signal,
          ...definedFields({ onProgress: progress?.onProgress }),
        });
      } catch (err) {
        if (err instanceof AbBaseError) {
          throw new CliError("invalid-flag", `--base: ${err.message}`);
        }
        if (err instanceof AbSetupError) {
          throw new CliError("command-failed", err.message);
        }
        if (err instanceof AbSuiteError) {
          throw new CliError("suite-failed", err.message, { side: err.side });
        }
        throw err;
      } finally {
        progress?.done();
      }
    },
  );

  const summary = doc.ab;
  // invariant: ab() stamps its summary on every document it returns.
  if (!summary) throw new Error("ostia ab: the document has no ab summary");
  // Computed before rendering: `minimal`'s trailing `summary` event carries
  // it. A task that threw ran on both sides, so it counts as paired here.
  const exitCode =
    stopped ??
    gateExitCode({
      matched: summary.matched + summary.threw,
      verdict: summary.verdict,
    });
  const byId = new Map(doc.workloads.map((w) => [w.id, w]));
  const workloadsFor = (ids: string[] = []) =>
    ids.flatMap((id) => byId.get(id) ?? []);
  const paired = summary.matched + summary.threw;
  const unpaired =
    exitCode === 2 && paired === 0
      ? unpairedReason({
          ref: summary.base.ref,
          base: paired + (doc.unmatched?.baseOnly.length ?? 0),
          cand: paired + (doc.unmatched?.candOnly.length ?? 0),
          allNew: summary.newSuites?.length === suites.length,
          relativeHarness: await anyImportsHarnessRelatively(suites),
        })
      : undefined;
  await emitDocument(
    doc,
    parsed,
    {
      protocol: {
        command: "ab",
        exitCode,
        unmatched: {
          baseOnly: workloadsFor(doc.unmatched?.baseOnly),
          candOnly: workloadsFor(doc.unmatched?.candOnly),
        },
        ...(parsed.exportJson && { exportedTo: parsed.exportJson }),
      } satisfies MinimalProtocolContext,
    },
    {
      paint: human.paint,
      ran: suitesRun(suites),
      elapsedMs: elapsedMsSince(human.startNs),
      ...definedFields({ unpaired }),
    },
  );
  if (unpaired) {
    await writeCliError(
      "no-matches",
      `${unpaired.what}: ${unpaired.next}.`,
      undefined,
      { reported: true },
    );
  }
  return exitCode;
}

interface CompareArgs extends OutputArgs, ConfigArgs {
  paths: string[];
  baseline?: string;
}

const COMPARE_FLAGS = {
  ...OUTPUT_FLAGS,
  ...CONFIG_FLAGS,
  "--baseline": flag.str("baseline"),
};

function parseCompareArgs(argv: string[]): CompareArgs {
  const args: CompareArgs = { ...OUTPUT_DEFAULTS, paths: [] };
  return parseFlags(argv, {
    command: "compare",
    flags: COMPARE_FLAGS,
    args,
    positional: (arg, a) => a.paths.push(arg),
  });
}

async function compareCommand(argv: string[]): Promise<number> {
  const parsed = parseCompareArgs(argv);
  if (parsed.help) return showHelp("compare", true);

  const maxPaths = parsed.baseline ? 1 : 2;
  if (parsed.paths.length > maxPaths) {
    throw new CliUsageError(
      parsed.baseline
        ? `"ostia compare --baseline" takes one candidate path, got ${parsed.paths.length}.`
        : `"ostia compare" takes two document paths, got ${parsed.paths.length}.`,
    );
  }
  const [basePath, candPath] = parsed.baseline
    ? [parsed.baseline, parsed.paths[0]]
    : parsed.paths;
  if (!basePath || !candPath) {
    throw missingArgument("compare", "two documents, base and candidate");
  }

  const [base, cand] = await orFail(
    "document-load-failed",
    "Failed to load documents",
    () => Promise.all([loadDocument(basePath), loadDocument(candPath)]),
  );

  const config = await loadProjectConfig(parsed.config);
  const thresholds = config?.thresholds ?? DEFAULT_THRESHOLDS;
  const thresholdsSource = config
    ? (parsed.config ?? (await configFilePath()) ?? CONFIG_FILES[1])
    : "defaults";
  const result = compareDocuments(base, cand, thresholds);
  const outDoc: ProfileDocument = {
    ...cand,
    comparisons: result.comparisons,
    comparisonSummary: result.summary,
    unmatched: {
      baseOnly: result.unmatched.baseOnly.map((w) => w.id),
      candOnly: result.unmatched.candOnly.map((w) => w.id),
    },
    compared: result.compared,
  };

  // json/jsonl/minimal stay pure JSON on stdout, so only markdown gets
  // prose banners; the table puts the same facts in its context line.
  if (!parsed.quiet && parsed.format === "markdown") {
    await out(`thresholds: ${thresholdsSource}\n`);
    if (base.git && cand.git) {
      await out(`base ${formatGit(base.git)} → cand ${formatGit(cand.git)}\n`);
    }
  }
  const human = await humanFor(parsed);

  // Computed before rendering because `minimal`'s trailing `summary` event
  // carries it.
  const exitCode = gateExitCode(result.summary);

  await emitDocument(
    outDoc,
    parsed,
    {
      protocol: {
        command: "compare",
        exitCode,
        unmatched: result.unmatched,
        ...definedFields({ baseGit: base.git, candGit: cand.git }),
        ...(parsed.exportJson && { exportedTo: parsed.exportJson }),
      } satisfies MinimalProtocolContext,
    },
    {
      paint: human.paint,
      compare: {
        thresholds: thresholdsSource ?? "the config",
        baseGit: base.git,
        candGit: cand.git,
      },
    },
  );

  if (result.summary.matched === 0) {
    await writeCliError(
      "no-matches",
      "No workload matched between base and candidate; nothing was compared.",
      undefined,
      { reported: true },
    );
  }

  return exitCode;
}

interface ReportArgs extends ConfigArgs {
  path?: string;
  format: FormatName;
  measurementId?: string;
  outDir?: string;
  help: boolean;
  color?: boolean;
}

const REPORT_FLAGS = {
  ...HELP_FLAGS,
  ...COLOR_FLAGS,
  "--format": flag.oneOf("format", REPORT_FORMATS, FORMAT_ALIASES),
  "--measurement": flag.str("measurementId"),
  "--out-dir": flag.str("outDir"),
};

function parseReportArgs(argv: string[]): ReportArgs {
  const args: ReportArgs = { format: "table", help: false };
  return parseFlags(argv, {
    command: "report",
    flags: REPORT_FLAGS,
    args,
    positional: (arg, a) => {
      if (a.path !== undefined) {
        throw new CliUsageError(
          `"ostia report" takes exactly one document path, got "${a.path}" and "${arg}".`,
        );
      }
      a.path = arg;
    },
  });
}

const NO_CPU_EVIDENCE =
  "No CPU evidence in this document; rerun with --cpu (ostia time) or --cpu (ostia bench)";

async function renderReport(
  path: string,
  { format, measurementId, outDir, color }: ReportArgs,
): Promise<number> {
  const viz = VIZ_FORMATS.some((f) => f === format);
  const inapplicable = [
    measurementId !== undefined && "--measurement",
    outDir !== undefined && "--out-dir",
  ].filter((name) => name !== false);
  if (!viz && inapplicable.length > 0) {
    throw new CliUsageError(
      `${inapplicable.join(" and ")} only apply to the visualization formats (${VIZ_FORMATS.join(", ")}), not --format ${format}.`,
    );
  }

  const doc = await orFail(
    "document-load-failed",
    `Failed to load ${path}`,
    () => loadDocument(path),
  );

  if (
    viz &&
    !measurementId &&
    !doc.measurements.some((m) => m.phase === "cpu")
  ) {
    throw new CliError("no-cpu-evidence", NO_CPU_EVIDENCE);
  }

  const result =
    format === "table"
      ? await renderers.table.render(doc, {
          paint: await paintFor(1, color),
        })
      : await renderers[format].render(doc, definedFields({ measurementId }));
  if (!result.text && (!result.files || result.files.length === 0)) {
    throw new CliError(
      "no-cpu-evidence",
      measurementId
        ? `No CPU evidence found for measurement "${measurementId}".`
        : NO_CPU_EVIDENCE,
    );
  }
  await writeRenderResult(result, outDir);
  return 0;
}

async function reportCommand(argv: string[]): Promise<number> {
  const parsed = parseReportArgs(argv);
  if (parsed.help) return showHelp("report", true);
  if (!parsed.path) throw missingArgument("report", "a document");
  return renderReport(parsed.path, parsed);
}

interface CiArgs extends RunArgs, ConfigArgs {
  full: boolean;
  baseline?: string;
  saveBaseline: boolean;
}

const CI_FLAGS = {
  ...OUTPUT_FLAGS,
  ...NOISE_CHECK_FLAGS,
  ...CONFIG_FLAGS,
  "--full": flag.on("full"),
  "--baseline": flag.str("baseline"),
  "--save-baseline": flag.on("saveBaseline"),
};

function parseCiArgs(argv: string[]): CiArgs {
  const args: CiArgs = { ...RUN_DEFAULTS, full: false, saveBaseline: false };
  return parseFlags(argv, { command: "ci", flags: CI_FLAGS, args });
}

const baselineMissing = (err: BaselineError) =>
  new CliError("baseline-missing", err.message);

// Gives the two baseline problems and an unreadable baseline their own
// codes; anything else (a suite-not-found usage error included) falls
// through to `withSigintAbort`'s `orFail` like every other command.
function ciFailure(err: unknown): never {
  if (err instanceof BaselineError) throw baselineMissing(err);
  if (err instanceof OstiaDocumentError) {
    throw new CliError("document-load-failed", err.message);
  }
  throw err;
}

async function ciCommand(argv: string[]): Promise<number> {
  const parsed = parseCiArgs(argv);
  if (parsed.help) return showHelp("ci", true);

  const loaded = await requireConfig("ostia ci", parsed.config);
  const config: OstiaConfig = parsed.noiseCheck
    ? loaded
    : { ...loaded, noiseCheck: false };

  // A saved baseline must be fresh measurements, never a cached run.
  const full = parsed.full || parsed.saveBaseline;
  const human = await humanFor(parsed);
  const { result: outcome, stopped } = await withSigintAbort(
    "CI run failed",
    (signal) =>
      runCi({
        config,
        full,
        ...definedFields({ baselineName: parsed.baseline }),
        signal,
        ...(human.progress !== SILENT && {
          onProgress: (step: string, doneRatio: number) =>
            human.progress.step(stepText(step), doneRatio),
        }),
      })
        .catch(ciFailure)
        .finally(() => human.progress.clear()),
  );
  const { document, summary } = outcome;
  if (stopped !== undefined) {
    // Partial: no comparison, no gate, never a baseline.
    await emitDocument(document, parsed, {}, { paint: human.paint });
    return stopped;
  }
  const baselineName = parsed.baseline ?? config.baseline;
  const baselineFile = baselinePath(config, baselineName);

  const jsonText = await exportDocument(document, parsed);

  if (parsed.saveBaseline && summary.regressed === 0 && summary.failed === 0) {
    await saveDocument(document, baselineFile);
  }

  // Computed before rendering because `minimal`'s trailing `summary` event
  // carries it.
  const exitCode = summary.failed > 0 ? 2 : summary.regressed > 0 ? 1 : 0;

  if (summary.failed > 0) {
    const failedLabels = summary.results
      .filter((r) => r.harnessFailed)
      .map((r) => workloadLabel(r.workload));
    await writeCliError(
      "command-failed",
      `${summary.failed} workload(s) failed (harness error, a command exited non-zero or produced no samples): ${failedLabels.join(", ")}`,
      undefined,
      // The document follows on stdout, and is the one there.
      { reported: true },
    );
  }

  if (parsed.quiet) return exitCode;

  if (jsonText !== undefined) {
    await out(jsonText);
  } else if (parsed.format === "table") {
    const ci: NonNullable<TableOptions["ci"]> = {
      baseline: baselineName,
      workloads: summary.total,
      cached: summary.cached,
      executed: summary.executed,
      failed: summary.results
        .filter((r) => r.harnessFailed)
        .map((r) => workloadLabel(r.workload)),
      missingBaseline: summary.missingBaseline,
    };
    await writeRenderResult(
      await renderers.table.render(document, {
        paint: human.paint,
        elapsedMs: elapsedMsSince(human.startNs),
        ci,
      }),
    );
  } else if (parsed.format === "markdown") {
    await out(
      `## ostia ci\n\nBaseline: \`${baselineName}\` (\`${baselineFile}\`) · ${summary.cached} cached, ${summary.executed} executed\n\n`,
    );
    await writeRenderResult(await renderers.markdown.render(document, {}));
  } else {
    await writeRenderResult(
      await renderers[parsed.format].render(document, {
        protocol: {
          command: "ci",
          exitCode,
          unmatched: summary.unmatched,
          ...definedFields({
            baseGit: outcome.baseline.git,
            candGit: document.git,
          }),
          baseline: { name: baselineName, path: baselineFile },
          cached: summary.cached,
          executed: summary.executed,
          failed: summary.failed,
          missingBaseline: summary.missingBaseline,
          ...(parsed.exportJson && { exportedTo: parsed.exportJson }),
        } satisfies MinimalProtocolContext,
      }),
    );
  }
  return exitCode;
}

const BASELINE_NAME_RE = /^[A-Za-z0-9._-]+$/;

function baselineUsageError(message: string): CliError {
  return new CliError(
    "invalid-flag",
    `${message}\nRun 'ostia baseline --help'.`,
  );
}

// The name argument isn't flag-parsed, so reject a typo'd flag instead of
// using it as a filename.
function assertBaselineName(name: string): void {
  if (name.startsWith("-")) {
    throw baselineUsageError(
      `Invalid baseline name "${name}": names can't start with "-".`,
    );
  }
  if (!BASELINE_NAME_RE.test(name)) {
    throw baselineUsageError(
      `Invalid baseline name "${name}": expected to match ${BASELINE_NAME_RE}.`,
    );
  }
}

interface BaselineArgs extends ConfigArgs {
  name?: string;
  help: boolean;
}

const BASELINE_FLAGS = { ...HELP_FLAGS, ...CONFIG_FLAGS };

// `baseline save`/`list`: `--config`, and for `save` one optional name
// (`takesName`); anything else is a usage error.
function parseBaselineArgs(
  argv: string[],
  command: string,
  takesName: boolean,
): BaselineArgs {
  return parseFlags<BaselineArgs>(argv, {
    command,
    flags: BASELINE_FLAGS,
    args: { help: false },
    positional: (arg, a) => {
      if (!takesName) {
        throw baselineUsageError(
          `"ostia ${command}" takes no arguments, got "${arg}".`,
        );
      }
      if (a.name !== undefined) {
        throw baselineUsageError(
          `"ostia ${command}" takes at most one name argument, got "${a.name}" and "${arg}".`,
        );
      }
      a.name = arg;
    },
  });
}

async function baselineSaveCommand(argv: string[]): Promise<number> {
  const {
    name,
    help,
    config: configPath,
  } = parseBaselineArgs(argv, "baseline save", true);
  if (help) return showHelp("baseline", true);
  if (name !== undefined) assertBaselineName(name);

  const config = await requireConfig("ostia baseline save", configPath);
  await out(`Wrote ${await saveBaseline(config, name)}\n`);
  return 0;
}

async function baselineListCommand(argv: string[]): Promise<number> {
  const { help, config: configPath } = parseBaselineArgs(
    argv,
    "baseline list",
    false,
  );
  if (help) return showHelp("baseline", true);

  const config = await requireConfig(undefined, configPath);
  const infos = await orFail(
    "document-load-failed",
    "Failed to list the baselines",
    () => listBaselines(config),
  );
  if (infos.length === 0) {
    await out(`No baselines found in ${config.baselineDir}.\n`);
    return 0;
  }
  for (const info of infos) {
    const gitSuffix = info.git ? `\t${formatGit(info.git)}` : "";
    await out(
      `${info.name}\t${info.workloads} workloads\tcreated ${info.createdAt}\ttoolVersion ${info.toolVersion}${gitSuffix}\n`,
    );
  }
  return 0;
}

async function baselineShowCommand(argv: string[]): Promise<number> {
  const [name, ...rest] = argv;
  if (isHelpArg(name)) return showHelp("baseline", true);
  if (!name) throw missingArgument("baseline show", "a baseline name");
  assertBaselineName(name);

  const parsed = parseFlags<ReportArgs>(await addDefaultFormat(rest), {
    command: "baseline show",
    flags: { ...REPORT_FLAGS, ...CONFIG_FLAGS },
    args: { format: "table", help: false },
    positional: (arg) => {
      throw baselineUsageError(
        `"ostia baseline show" takes one name, got "${name}" and "${arg}".`,
      );
    },
  });
  if (parsed.help) return showHelp("report", true);

  const config = await requireConfig(undefined, parsed.config);
  const path = baselinePath(config, name);
  if (!(await Bun.file(path).exists())) {
    throw baselineMissing(new BaselineNotFoundError(path));
  }
  return renderReport(path, parsed);
}

type Handler = (argv: string[]) => Promise<number>;

// Shared by `main()` and `baselineCommand()`: no sub-name prints `help`, a
// known one runs, anything else is exit 2.
async function dispatchSubcommand(
  sub: string | undefined,
  rest: string[],
  handlers: Record<string, Handler>,
  help: HelpTopic,
  unknownMessage: (sub: string, known: readonly string[]) => string,
  commandPrefix = "",
): Promise<number> {
  if (isHelpArg(sub)) return showHelp(help, true);
  try {
    if (sub === undefined) {
      throw missingArgument(
        commandPrefix.trim(),
        `a command: ${Object.keys(handlers).join(", ")}`,
      );
    }
    const handler = Object.hasOwn(handlers, sub) ? handlers[sub] : undefined;
    if (!handler) {
      throw new CliError(
        "invalid-flag",
        unknownMessage(sub, Object.keys(handlers)),
      );
    }
    return await handler(rest);
  } catch (err) {
    if (err instanceof CliError) {
      await writeCliError(err.code, err.message, err.data, {
        reported: err.reported,
      });
    } else if (err instanceof ConfigError) {
      await writeCliError("config-invalid", err.message);
    } else if (err instanceof CliUsageError) {
      await writeCliError(
        "invalid-flag",
        `${err.message}\nRun 'ostia ${commandPrefix}${sub} --help'.`,
      );
    } else {
      await writeCliError(
        "internal",
        `Internal error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
      );
    }
    return 2;
  }
}

function baselineCommand(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  return dispatchSubcommand(
    sub,
    rest,
    {
      save: baselineSaveCommand,
      list: baselineListCommand,
      show: baselineShowCommand,
    },
    "baseline",
    (s, known) =>
      `Unknown "ostia baseline ${s}"${didYouMean(s, known)}. Run "ostia baseline --help".`,
    "baseline ",
  );
}

// Every flag a command takes, so a typo of one before the command, as
// `ostia --jsno`, names the flag it meant.
const EVERY_FLAG = Object.keys({
  ...TIME_FLAGS,
  ...BENCH_FLAGS,
  ...AB_FLAGS,
  ...COMPARE_FLAGS,
  ...REPORT_FLAGS,
  ...CI_FLAGS,
  ...BASELINE_FLAGS,
  "--version": true,
});

// A flag before the command is the likeliest slip, as `ostia --json`,
// so it says where the flag goes.
function unknownCommand(given: string, commands: readonly string[]): string {
  const name = given.split("=")[0] ?? "";
  if (EVERY_FLAG.includes(name)) {
    const example = Object.hasOwn(OUTPUT_FLAGS, name)
      ? `, as "ostia time ${given}"`
      : "";
    return `${given} goes after a command${example}: one of ${commands.join(", ")}. Run "ostia --help".`;
  }
  if (given.startsWith("-")) {
    // A long flag, since one letter is an edit from any other.
    const long = EVERY_FLAG.filter((flag) => flag.startsWith("--"));
    return `Unknown flag "${given}"${didYouMean(name, long)}. Run "ostia --help".`;
  }
  return `Unknown subcommand "${given}"${didYouMean(given, commands)}. Run "ostia --help".`;
}

async function addDefaultFormat(argv: string[]): Promise<string[]> {
  const chosen = withDefaultFormat(argv);
  if (chosen.notice) await Bun.write(Bun.stderr, chosen.notice);
  return chosen.argv;
}

// The commands that take `--format`, so the only ones a default
// format can be added to. `baseline show` adds its own, since `save` and
// `list` take none.
const FORMATTED = new Set(["time", "bench", "ab", "compare", "report", "ci"]);

export async function main(): Promise<number> {
  const [subcommand, ...given] = process.argv.slice(2);
  const rest =
    subcommand !== undefined && FORMATTED.has(subcommand)
      ? await addDefaultFormat(given)
      : given;
  return dispatchSubcommand(
    subcommand,
    rest,
    {
      time: timeCommand,
      bench: benchCommand,
      ab: abCommand,
      compare: compareCommand,
      report: reportCommand,
      ci: ciCommand,
      baseline: baselineCommand,
    },
    "main",
    unknownCommand,
  );
}
