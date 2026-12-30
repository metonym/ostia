import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { mkdir } from "node:fs/promises";
import { relative, sep } from "node:path";

import { resolveSuiteLaunches } from "../bench/projects.ts";
import { noMatchMessage } from "../bench/registry.ts";
import {
  absolutePath,
  assertSuiteExists,
  captureRunEnvironment,
  median,
  PEAK_MEM_PROCESSES,
  peakHiddenWarning,
  removeDir,
  runRunnerProcess,
  stampRunWarnings,
  uniqueTmpDir,
} from "../bench/support.ts";
import { mapLimit } from "../bounded.ts";
import { nowMs, processEnv } from "../config/env.ts";
import { type BenchProject, DEFAULT_OUT_DIR } from "../config/index.ts";
import { errorMessage, OstiaUsageError } from "../errors.ts";
import { definedFields } from "../ir/defined.ts";
import { createDocument, loadDocument } from "../ir/document.ts";
import { fp } from "../ir/fp.ts";
import type {
  AbSummary,
  Measurement,
  PairedEvidence,
  ProfileDocument,
  Workload,
} from "../ir/types.ts";
import { instructionCounter } from "../measure/instructions.ts";
import {
  comparable,
  memoryChange,
  metricRatios,
  pairedEvidence,
  type Side,
} from "../measure/paired.ts";
import { assertSamplingOptions } from "../measure/timing.ts";
import { computeTimingStats } from "../stats/index.ts";
import type {
  AbMemoryResult,
  AbMemoryTask,
  AbRunnerOpts,
  AbRunnerPlan,
  AbRunnerProgress,
} from "./ab-runner.ts";

// Files read at once, so a run with many suites or saved baselines stays
// under any limit on open files.
const READS_IN_FLIGHT = 32;

/** What `ab()` is doing, for `onProgress`. Counts start at 1. */
export type AbProgress =
  | { phase: "setup"; command: string }
  | {
      phase: "measure";
      suite: number;
      suites: number;
      file: string;
      /** Each suite runs twice, once with each side first. */
      pass: number;
      passes: number;
      task: number;
      tasks: number;
      label: string;
    }
  | { phase: "confirm"; repeat: number; repeats: number; label: string }
  | { phase: "memory"; run: number; runs: number; side: Side; label: string };

export interface AbOptions {
  suites: string[];
  /** Git ref whose committed tree is the base side (default: `"HEAD"`); the
   * candidate is the working tree, uncommitted changes included. */
  base?: string;
  /** Rounds per workload, each one base batch and one candidate batch of
   * about 10ms (default: 15). */
  rounds?: number;
  /** What to judge each round by: the candidate/base time ratio
   * (`"time"`, the default), or the ratio of instructions each side retired
   * per call (`"instructions"`), which a loaded machine barely moves, so a
   * lower `thresholdPct` holds. Instructions are recorded either way where
   * the machine counts them (see `PairedEvidence.instructions`); asking to
   * judge by them where it can't throws an `OstiaUsageError`. */
  metric?: "time" | "instructions";
  /** Flag a workload whose median candidate/base ratio moves past this many
   * percent (default: 10). */
  thresholdPct?: number;
  /** Fail when the geometric mean of all workloads' ratios is slower than
   * this many percent (default: 1.5): a broad slowdown too small to flag any
   * one workload. */
  geomeanThresholdPct?: number;
  /** Fresh-process repeats of each flagged workload, which only counts when
   * every repeat flags it the same way (default: 2; 0 trusts the first). */
  confirm?: number;
  filter?: string;
  preload?: string[];
  bunFlags?: string[];
  /** Per-suite `preload` / `bunFlags`; see `BenchOptions.projects`. */
  projects?: BenchProject[];
  outDir?: string;
  cwd?: string;
  noiseCheck?: boolean;
  /** Sample the noise floor for exactly this many ms instead. */
  noiseBudgetMs?: number;
  /** Also compare each side's retained heap per call (see
   * `bench({ alloc })`) and how far its first call raises RSS (see
   * `bench({ peakMem })`), each the median of 3 fresh processes per side.
   * Task/group options override these. */
  alloc?: boolean;
  peakMem?: boolean;
  /**
   * Flag a memory reading that moves past this many percent of the base's
   * and past its noise floor (default: 10). A memory regression fails
   * the run.
   */
  memThresholdPct?: number;
  /** Shell commands run once, in order, in a freshly extracted base tree
   * before it's used: to build what the suites import but git doesn't hold
   * (generated or gitignored files). Each runs with its cwd at the tree's
   * counterpart of `cwd`, the project's `node_modules` linked in, and
   * `OSTIA_AB_SHA` / `OSTIA_AB_CANDIDATE_DIR` (the working tree's `cwd`) in
   * its environment. The tree is cached per commit and command list. */
  baseSetup?: string | string[];
  /** Base trees to keep under `.ostia/ab`, counting this run's: after a
   * run, older ones go, least recently used first, unless one was used in
   * the last hour (another run may still need it). Default: 5. */
  keepTrees?: number;
  /** SIGKILLs a runner process (one suite file or repeat), or a `baseSetup`
   * command, after this many ms. */
  timeoutMs?: number;
  /** Aborting kills the running process and resolves with the suites that
   * had finished, plus an `aborted` warning; unrun repeats leave their
   * workloads unconfirmed. */
  signal?: AbortSignal;
  /** Called as each setup command, task, confirmation repeat and memory
   * process starts. */
  onProgress?: (progress: AbProgress) => void;
}

/** `ab()` can't run: not in a git repository, or `base` isn't a commit. */
export class AbBaseError extends OstiaUsageError {}

/** One side's suite failed outside any task: on import, with no tasks, or
 * while a task's memory was measured. */
export class AbSuiteError extends Error {
  readonly side: Side;
  constructor(message: string, side: Side) {
    super(message);
    this.side = side;
  }
}

/** A `baseSetup` command exited non-zero or timed out. The message names
 * the command and ends with the tail of its output. */
export class AbSetupError extends Error {}

const RUNNER_PATH = new URL("./ab-runner.ts", import.meta.url).pathname;

const DEFAULT_METRIC: AbSummary["metric"] = "time";

const DEFAULTS = {
  keepTrees: 5,
  base: "HEAD",
  rounds: 15,
  metric: DEFAULT_METRIC,
  thresholdPct: 10,
  geomeanThresholdPct: 1.5,
  memThresholdPct: 10,
  confirm: 2,
};

// RSS moves by pages and allocator chunks, and fresh processes differ by
// a few hundred KiB on small readings. A peak change smaller than this
// isn't counted.
const PEAK_NOISE_BYTES = 1024 * 1024;
// The JSC heap grows in blocks, so a batch that keeps nothing can still
// read a block or two of growth. A retained change smaller than this over
// the batch isn't counted.
const RETAINED_NOISE_BYTES = 16 * 1024;

function git(args: string[], cwd: string): string | undefined {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "ignore",
  });
  return proc.success ? proc.stdout.toString().trim() : undefined;
}

// Appended to every base-tree script so no file is byte-identical to its
// working-tree copy: JSC's code cache shares compiled code between
// identical sources, and whichever copy was imported (and warmed) first
// ran 5-15% faster in A/A runs. A statement, not a comment: Bun's
// transpiler strips comments and inert expressions.
const BASE_SALT = "\n;globalThis.__ostia_ab_base__;\n";
const SCRIPT_GLOB = "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}";

async function saltScripts(dir: string): Promise<void> {
  for await (const file of new Bun.Glob(SCRIPT_GLOB).scan({
    cwd: dir,
    dot: true,
    absolute: true,
  })) {
    // A committed symlink can point outside the tree.
    if (/\.d\.[mc]?ts$/.test(file) || !lstatSync(file).isFile()) continue;
    appendFileSync(file, BASE_SALT);
  }
}

interface TreeSetup {
  commands: string[];
  /**
   * The project root and the directory `ab()` runs from, in the
   * working tree.
   */
  toplevel: string;
  cwd: string;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  onProgress?: ((progress: AbProgress) => void) | undefined;
}

// Where the base tree for `sha` lives: `<sha>`, or with setup commands,
// `<sha>-<hash of the commands>`, so changing them builds a new tree. The
// sha is shortened: code that works on absolute paths costs more on the
// longer ones, so every character the base tree adds reads as a slowdown.
function treeDir(abDir: string, sha: string, commands: string[]): string {
  const short = sha.slice(0, 12);
  if (commands.length === 0) return `${abDir}/${short}`;
  return `${abDir}/${short}-${fp("ab-setup", commands).slice(-8)}`;
}

// Where the base trees of the project at `toplevel` live: inside it, so
// a bare import walks up to the project's own `node_modules` by its real
// path, but not under `node_modules`, which code under test (bundler
// plugins, resolvers, globbers) often skips or treats differently.
export function abTreesDir(toplevel: string): string {
  return `${toplevel}/.ostia/ab`;
}

function ignoreTrees(abDir: string): void {
  if (existsSync(`${abDir}/.gitignore`)) return;
  mkdirSync(abDir, { recursive: true });
  writeFileSync(`${abDir}/.gitignore`, "*\n");
}

const SETUP_OUTPUT_LINES = 20;
// A failed command shows only the tail of its output, so no more is kept.
const SETUP_OUTPUT_BYTES = 64 * 1024;
// How long a command's output may stay open once its process group is
// killed. Only a descendant that left the group can hold it open longer.
const SETUP_DRAIN_MS = 1000;

function readTail(stream: ReadableStream<Uint8Array>): {
  done: Promise<void>;
  stop: () => Promise<string>;
} {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const done = (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return;
        text = (text + decoder.decode(chunk.value, { stream: true })).slice(
          -SETUP_OUTPUT_BYTES,
        );
      }
    } catch {
      // Cancelled by `stop()`.
    }
  })();
  return {
    done,
    stop: async () => {
      await reader.cancel().catch(() => {});
      await done;
      return text;
    },
  };
}

// Runs one setup command in its own process group. A timeout, a cancel,
// or the command's own exit kills the whole group, so no child it started
// can hold the output pipes open or write into the tree later.
async function runSetupCommand(
  command: string,
  dir: string,
  env: Record<string, string | undefined>,
  setup: TreeSetup,
): Promise<{ exitCode: number; timedOut: boolean; output: string }> {
  const proc = Bun.spawn(["sh", "-c", command], {
    cwd: dir,
    env,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    detached: true,
  });
  const killGroup = () => {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // The whole group has exited already.
    }
  };
  let timedOut = false;
  const timer =
    setup.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          killGroup();
        }, setup.timeoutMs);
  setup.signal?.addEventListener("abort", killGroup);
  if (setup.signal?.aborted) killGroup();
  const stdout = readTail(proc.stdout);
  const stderr = readTail(proc.stderr);
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const exitCode = await proc.exited;
    killGroup();
    await Promise.race([
      Promise.all([stdout.done, stderr.done]),
      new Promise((resolve) => {
        drainTimer = setTimeout(resolve, SETUP_DRAIN_MS);
      }),
    ]);
    const [out, err] = await Promise.all([stdout.stop(), stderr.stop()]);
    return { exitCode, timedOut, output: err.trim() || out.trim() };
  } finally {
    clearTimeout(timer);
    clearTimeout(drainTimer);
    setup.signal?.removeEventListener("abort", killGroup);
  }
}

// Runs `setup.commands` in the extracted tree at `tree`. Build scripts
// often read `./node_modules/...` by relative path, which walking up to
// the project's `node_modules` doesn't satisfy, so the project's is linked
// into the tree while they run and unlinked before the salt pass. Returns
// false when `signal` aborted a command.
async function runSetup(
  tree: string,
  sha: string,
  setup: TreeSetup,
): Promise<boolean> {
  const toplevel = realpathSync(setup.toplevel);
  const cwd = realpathSync(setup.cwd);
  const sub = relative(toplevel, cwd);
  const dir = sub && existsSync(`${tree}/${sub}`) ? `${tree}/${sub}` : tree;
  const links: string[] = [];
  for (const [from, to] of [
    [`${toplevel}/node_modules`, `${tree}/node_modules`],
    [`${cwd}/node_modules`, `${dir}/node_modules`],
  ] as const) {
    if (!existsSync(from) || existsSync(to)) continue;
    symlinkSync(from, to);
    links.push(to);
  }
  try {
    for (const command of setup.commands) {
      setup.onProgress?.({ phase: "setup", command });
      const { exitCode, timedOut, output } = await runSetupCommand(
        command,
        dir,
        { ...processEnv(), OSTIA_AB_SHA: sha, OSTIA_AB_CANDIDATE_DIR: cwd },
        setup,
      );
      if (setup.signal?.aborted) return false;
      if (exitCode === 0 && !timedOut) continue;
      const excerpt = output.split("\n").slice(-SETUP_OUTPUT_LINES).join("\n");
      const why = timedOut
        ? `timed out after ${setup.timeoutMs}ms`
        : `exited ${exitCode}`;
      throw new AbSetupError(
        `Base setup ${why}: ${command}${excerpt ? `\n${excerpt}` : ""}`,
      );
    }
    return true;
  } finally {
    for (const link of links) unlinkSync(link);
  }
}

// The committed tree at `sha`, extracted once under `dir` and reused by
// every later run against the same commit (and setup commands), with each
// script salted (see `BASE_SALT`). Extracted and set up in a temp
// directory and renamed into place, so a directory at `dir` is always
// complete; a failed or cancelled setup leaves nothing behind. Returns
// false when `setup.signal` aborted a setup command.
async function extractTree(
  sha: string,
  dir: string,
  setup: TreeSetup,
): Promise<boolean> {
  if (existsSync(dir)) return true;
  const tmp = `${dir}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  await removeDir(tmp);
  await mkdir(tmp, { recursive: true });
  // From the top: in a subdirectory, git archives only that directory,
  // and the tree is cached for the whole repo.
  const archive = Bun.spawn(["git", "archive", "--format=tar", sha], {
    cwd: setup.toplevel,
    stdout: "pipe",
    stderr: "pipe",
  });
  const tar = Bun.spawn(["tar", "-x", "-C", tmp], {
    stdin: archive.stdout,
    stderr: "pipe",
  });
  const [archiveCode, tarCode] = await Promise.all([
    archive.exited,
    tar.exited,
  ]);
  if (archiveCode !== 0 || tarCode !== 0) {
    const stderr = await new Response(
      archiveCode !== 0 ? archive.stderr : tar.stderr,
    ).text();
    await removeDir(tmp);
    throw new Error(`Could not extract ${sha}: ${stderr.trim()}`);
  }
  try {
    if (!(await runSetup(tmp, sha, setup))) {
      await removeDir(tmp);
      return false;
    }
  } catch (err) {
    await removeDir(tmp);
    throw err;
  }
  await saltScripts(tmp);
  try {
    renameSync(tmp, dir);
  } catch {
    // Another run extracted the same commit first.
    await removeDir(tmp);
  }
  return true;
}

// Never pruned within this long of its last use, since the tree may
// belong to a run still going.
const PRUNE_GRACE_MS = 60 * 60 * 1000;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err instanceof Error && "code" in err && err.code === "EPERM";
  }
}

// Sets the modification time because pruning goes by it: unlike access
// time, every filesystem keeps it.
function touchTree(dir: string): void {
  const now = new Date();
  try {
    utimesSync(dir, now, now);
  } catch {
    // Gone already: nothing to keep fresh.
  }
}

async function pruneAbTrees(abDir: string, keep: number): Promise<number> {
  if (!existsSync(abDir)) return 0;
  const now = nowMs();
  const doomed: string[] = [];
  const trees: { path: string; mtimeMs: number }[] = [];
  for (const name of readdirSync(abDir)) {
    if (name === ".gitignore") continue;
    const path = `${abDir}/${name}`;
    const tmp = /\.tmp-(\d+)(?:-\w+)?$/.exec(name);
    if (tmp) {
      if (!pidAlive(Number(tmp[1]))) doomed.push(path);
      continue;
    }
    try {
      trees.push({ path, mtimeMs: statSync(path).mtimeMs });
    } catch {
      // Removed by another run in the meantime.
    }
  }
  trees.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const tree of trees.slice(keep)) {
    if (now - tree.mtimeMs > PRUNE_GRACE_MS) doomed.push(tree.path);
  }
  for (const path of doomed) await removeDir(path);
  return doomed.length;
}

// compat: base trees were cached under `<outDir>/ab` before they moved
// out of node_modules; this matches their names (`<sha>`, `<sha>-<hash>`,
// or a temp directory for one).
const LEGACY_TREE = /^[0-9a-f]{40}(?:-[0-9a-f]{8})?(?:\.tmp-\d+(?:-\w+)?)?$/;

// Removes the base trees left under `dir` by earlier versions, and `dir`
// once nothing else is in it. Returns how many it removed.
async function removeLegacyTrees(dir: string): Promise<number> {
  if (!existsSync(dir)) return 0;
  const names = readdirSync(dir);
  const trees = names.filter((name) => LEGACY_TREE.test(name));
  for (const name of trees) await removeDir(`${dir}/${name}`);
  if (trees.length === names.length) await removeDir(dir);
  return trees.length;
}

// compat: also removes the trees left under `<outDir>/ab`, where they were
// cached before.
export async function cleanAbTrees(
  opts: { outDir?: string; cwd?: string } = {},
): Promise<number> {
  const cwd = opts.cwd ?? process.cwd();
  let count = await removeLegacyTrees(
    `${absolutePath(cwd, opts.outDir ?? DEFAULT_OUT_DIR)}/ab`,
  );
  const toplevel = git(["rev-parse", "--show-toplevel"], cwd);
  const dir = toplevel === undefined ? undefined : abTreesDir(toplevel);
  if (dir && existsSync(dir)) {
    count += readdirSync(dir).filter((name) => name !== ".gitignore").length;
    await removeDir(dir);
  }
  return count;
}

// invariant: a memory process asked for a reading always writes it, so a
// missing one is a bug, not a result.
function reading<T>(value: T | undefined, what: string): T {
  if (value === undefined) {
    throw new Error(`ab: a memory process wrote no ${what} reading`);
  }
  return value;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function isMemoryResult(v: unknown): v is AbMemoryResult {
  if (!isRecord(v)) return false;
  const { peak, alloc } = v;
  return (
    (peak === undefined ||
      (isRecord(peak) &&
        typeof peak.peakBytes === "number" &&
        typeof peak.slackBytes === "number" &&
        typeof peak.wallNs === "number")) &&
    (alloc === undefined ||
      (isRecord(alloc) &&
        typeof alloc.bytesPerOp === "number" &&
        typeof alloc.calls === "number"))
  );
}

function isRunnerPlan(v: unknown): v is AbRunnerPlan {
  return (
    isRecord(v) &&
    Array.isArray(v.memory) &&
    v.memory.every(
      (m) =>
        isRecord(m) &&
        typeof m.workloadId === "string" &&
        typeof m.baseWorkloadId === "string" &&
        typeof m.alloc === "boolean" &&
        typeof m.peakMem === "boolean",
    )
  );
}

function isSide(v: string): v is Side {
  return v === "base" || v === "cand";
}

function judgeMemory(
  m: Measurement,
  p: PairedEvidence,
  task: AbMemoryTask,
  readings: Record<Side, AbMemoryResult[]>,
  thresholdPct: number,
): void {
  const all = [...readings.base, ...readings.cand];
  const judge = (read: (r: AbMemoryResult) => number, floorBytes: number) => {
    const change = memoryChange(
      median(readings.base.map(read)),
      median(readings.cand.map(read)),
      thresholdPct,
      floorBytes,
    );
    if (!comparable(p)) change.verdict = "unchanged";
    return change;
  };
  if (task.alloc) {
    const calls = Math.min(...all.map((r) => reading(r.alloc, "alloc").calls));
    p.retained = judge(
      (r) => reading(r.alloc, "alloc").bytesPerOp,
      RETAINED_NOISE_BYTES / calls,
    );
  }
  if (task.peakMem) {
    const peaks = all.map((r) => reading(r.peak, "peak"));
    // Memory freed before the call can hide up to `slackBytes` of its peak,
    // so a warned reading's noise floor rises to the slack.
    const warning = peakHiddenWarning(peaks);
    const slack = Math.max(...peaks.map((r) => r.slackBytes));
    p.peak = judge(
      (r) => reading(r.peak, "peak").peakBytes,
      warning ? Math.max(PEAK_NOISE_BYTES, slack) : PEAK_NOISE_BYTES,
    );
    if (warning) m.warnings.push(warning);
  }
}

// Pools a suite's base-first run `a` with its candidate-first run `b`. The
// side that goes first in a process can run several percent faster, the
// same way every time, so one order alone reads as a change on identical
// code; pooled, the bias pulls both ways and cancels. A throw in either
// run counts.
export function poolOrders(
  a: ProfileDocument,
  b: ProfileDocument,
  thresholdPct: number,
  metric: AbSummary["metric"] = DEFAULTS.metric,
): ProfileDocument {
  const second = new Map(b.measurements.map((m) => [m.workloadId, m]));
  const pooled = a.measurements.map((m): Measurement => {
    const other = second.get(m.workloadId);
    if (!other) return m;
    if (m.threw && other.threw && m.threw.side !== other.threw.side) {
      return {
        ...m,
        threw: {
          side: "both",
          message: `${m.threw.message}\n${other.threw.message}`,
        },
      };
    }
    if (m.threw) return m;
    if (other.threw) return other;
    const p = m.paired;
    const q = other.paired;
    if (!p || !q || !m.timing || !other.timing) return m;
    const timing = computeTimingStats([
      ...m.timing.samples,
      ...other.timing.samples,
    ]);
    if (p.batch > 1) timing.batch = p.batch;
    return {
      ...m,
      timing,
      diagnosticWallNs:
        (m.diagnosticWallNs ?? 0) + (other.diagnosticWallNs ?? 0),
      paired: pairedEvidence(
        {
          rounds: p.rounds + q.rounds,
          batch: p.batch,
          baseSamples: [...p.baseSamples, ...q.baseSamples],
          ratios: [...p.ratios, ...q.ratios],
          ...(p.instructions &&
            q.instructions && {
              instructions: {
                baseSamples: [
                  ...p.instructions.baseSamples,
                  ...q.instructions.baseSamples,
                ],
                candSamples: [
                  ...p.instructions.candSamples,
                  ...q.instructions.candSamples,
                ],
              },
            }),
          sameOutput: p.sameOutput && q.sameOutput,
        },
        thresholdPct,
        metric,
      ),
    };
  });
  return { ...a, measurements: pooled };
}

// `metric`'s median ratio over the main run and any fresh-process repeats,
// A task measured after another that calls the same function can run at
// a speed the JIT gave it for the other's input, which a fresh process,
// running only it, doesn't reproduce: so the factor between them, when
// every repeat falls outside the paired rounds' middle half and they
// differ by 1.5× or more.
export function repeatsApart(
  p: PairedEvidence,
  metric: AbSummary["metric"],
): number | undefined {
  const main = metricRatios(p, metric);
  const repeats = (p.repeats ?? []).flatMap((r) => {
    const ratio = metricRatios(r, metric)?.medianRatio;
    return ratio === undefined ? [] : [ratio];
  });
  if (main === undefined || repeats.length === 0) return undefined;
  const outside = repeats.every((r) => r < main.ratioP25 || r > main.ratioP75);
  const factor = Math.max(
    main.medianRatio / median(repeats),
    median(repeats) / main.medianRatio,
  );
  return outside && factor >= REPEATS_APART ? factor : undefined;
}

// Below 1.5×, a gap is the ordinary drift between one process and the
// next; past it, the paired run measured something a fresh one doesn't.
const REPEATS_APART = 1.5;

// so one process's JIT luck moves the geomean less; undefined when the
// task has no `metric` reading.
function ratioEstimate(
  p: PairedEvidence,
  metric: AbSummary["metric"],
): number | undefined {
  const [main, ...repeats] = [p, ...(p.repeats ?? [])].map(
    (r) => metricRatios(r, metric)?.medianRatio,
  );
  if (main === undefined) return undefined;
  return median([main, ...repeats.filter((r) => r !== undefined)]);
}

export function summarizePaired(
  measurements: Measurement[],
  settings: {
    base: AbSummary["base"];
    newSuites?: string[];
    rounds: number;
    metric?: AbSummary["metric"];
    thresholdPct: number;
    geomeanThresholdPct: number;
    memThresholdPct?: number;
  },
): AbSummary {
  // A task that threw, even in a confirmation repeat, isn't judged on time.
  const paired = measurements
    .filter((m) => !m.threw)
    .map((m) => m.paired)
    .filter((p): p is PairedEvidence => p !== undefined);
  const count = (verdict: PairedEvidence["verdict"]) =>
    paired.filter((p) => p.verdict === verdict).length;
  const metric = settings.metric ?? DEFAULTS.metric;
  const judged = paired.filter(comparable);
  const estimates = judged
    .map((p) => ratioEstimate(p, metric))
    .filter((r) => r !== undefined);
  const logSum = estimates.reduce((sum, r) => sum + Math.log(r), 0);
  const geomeanPct =
    estimates.length > 0
      ? (Math.exp(logSum / estimates.length) - 1) * 100
      : null;
  const regressed = count("regressed");
  const improved = count("improved");
  const threw = measurements.filter((m) => m.threw);
  const candThrew = threw.some((m) => m.threw?.side === "cand");
  const { memThresholdPct, ...rest } = settings;
  // One verdict pair per task, so a task counts once even when both its
  // readings regressed.
  const memVerdicts = paired
    .filter((p) => p.retained || p.peak)
    .map((p) => [p.retained?.verdict, p.peak?.verdict]);
  const memRegressed = memVerdicts.filter((v) => v.includes("regressed"));
  const memory = memVerdicts.length > 0 && {
    thresholdPct: memThresholdPct ?? DEFAULTS.memThresholdPct,
    regressed: memRegressed.length,
    improved: memVerdicts.filter(
      (v) => v.includes("improved") && !v.includes("regressed"),
    ).length,
  };
  return {
    ...rest,
    metric,
    matched: paired.length,
    regressed,
    improved,
    unchanged: paired.length - regressed - improved,
    unconfirmed: paired.filter((p) => p.confirmed === false).length,
    outputDiffers: paired.filter((p) => !p.sameOutput).length,
    notComparable: paired.length - judged.length,
    threw: threw.length,
    ...(memory && { memory }),
    geomeanPct,
    verdict:
      regressed > 0 ||
      candThrew ||
      memRegressed.length > 0 ||
      (geomeanPct !== null && geomeanPct > settings.geomeanThresholdPct)
        ? "fail"
        : "pass",
  };
}

/** Paired A/B timing of suite files against a git ref: every task runs on
 * the ref's committed tree (base) and the working tree (candidate) in one
 * process, alternating short batches, and is judged on the per-round time
 * ratio. Drift between two runs minutes apart cancels within a round. What
 * pairing can't cancel is how the JIT compiled each side in that process,
 * so every flagged workload is re-measured in `confirm` fresh processes
 * and only counts when they all agree. */
export async function ab(opts: AbOptions): Promise<ProfileDocument> {
  const ref = opts.base ?? DEFAULTS.base;
  const rounds = opts.rounds ?? DEFAULTS.rounds;
  const metric = opts.metric ?? DEFAULTS.metric;
  const thresholdPct = opts.thresholdPct ?? DEFAULTS.thresholdPct;
  const geomeanThresholdPct =
    opts.geomeanThresholdPct ?? DEFAULTS.geomeanThresholdPct;
  const memThresholdPct = opts.memThresholdPct ?? DEFAULTS.memThresholdPct;
  const confirm = opts.confirm ?? DEFAULTS.confirm;
  const keepTrees = opts.keepTrees ?? DEFAULTS.keepTrees;
  if (!Number.isInteger(keepTrees) || keepTrees < 1) {
    throw new RangeError(
      `ab: keepTrees must be an integer >= 1, got ${keepTrees}`,
    );
  }
  if (!Number.isInteger(rounds) || rounds < 3) {
    throw new RangeError(`ab: rounds must be an integer >= 3, got ${rounds}`);
  }
  if (!Number.isInteger(confirm) || confirm < 0) {
    throw new RangeError(`ab: confirm must be an integer >= 0, got ${confirm}`);
  }
  if (metric !== "time" && metric !== "instructions") {
    throw new RangeError(
      `ab: metric must be "time" or "instructions", got ${JSON.stringify(metric)}`,
    );
  }
  const uncounted =
    metric === "instructions" && instructionCounter().unavailable;
  if (uncounted) {
    throw new OstiaUsageError(
      `ab: can't judge by instructions on this machine: ${uncounted}.`,
    );
  }
  for (const [key, value] of Object.entries({
    thresholdPct,
    geomeanThresholdPct,
    memThresholdPct,
  })) {
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(`ab: ${key} must be >= 0, got ${value}`);
    }
  }
  assertSamplingOptions("ab", definedFields({ timeoutMs: opts.timeoutMs }));

  const cwd = opts.cwd ?? process.cwd();
  const absOutDir = absolutePath(cwd, opts.outDir ?? DEFAULT_OUT_DIR);
  const tmpDir = uniqueTmpDir(absOutDir, "ab");

  // Same path join as `bench()`, so workload ids match `ostia bench`'s.
  const candSuites = opts.suites.map((file) => absolutePath(cwd, file));
  for (const file of opts.suites) {
    assertSuiteExists(file, absolutePath(cwd, file));
  }

  const toplevel = git(["rev-parse", "--show-toplevel"], cwd);
  if (toplevel === undefined) {
    throw new AbBaseError(`${cwd} is not inside a git repository.`);
  }
  const sha = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd);
  if (sha === undefined) {
    throw new AbBaseError(`"${ref}" is not a commit in ${toplevel}.`);
  }
  const setup =
    typeof opts.baseSetup === "string"
      ? [opts.baseSetup]
      : (opts.baseSetup ?? []);
  const treesDir = abTreesDir(toplevel);
  ignoreTrees(treesDir);
  const checkout = treeDir(treesDir, sha, setup);
  const extracted = await extractTree(sha, checkout, {
    commands: setup,
    toplevel,
    cwd,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    onProgress: opts.onProgress,
  });
  const settings = {
    base: { ref, sha },
    rounds,
    metric,
    thresholdPct,
    geomeanThresholdPct,
    memThresholdPct,
  };
  if (!extracted) {
    const doc = createDocument([], []);
    doc.unmatched = { baseOnly: [], candOnly: [] };
    doc.ab = summarizePaired([], settings);
    return doc;
  }

  const { environment, noiseWarning } = captureRunEnvironment(
    opts.noiseCheck,
    opts.noiseBudgetMs,
  );

  // "" when the file doesn't exist at the base ref: all its tasks are new.
  const baseSuites = candSuites.map((suite, i) => {
    const inRepo = relative(toplevel, realpathSync(suite));
    if (inRepo === ".." || inRepo.startsWith(`..${sep}`)) {
      throw new OstiaUsageError(`${opts.suites[i]} is outside ${toplevel}.`);
    }
    return existsSync(`${checkout}/${inRepo}`) ? `${checkout}/${inRepo}` : "";
  });
  // A suite whose text changed may time something else on each side (a
  // fixed fixture, a new input), so its tasks are marked. The base copy
  // carries the salt; nothing else differs in an unchanged file.
  const suiteChanged = await mapLimit(
    candSuites,
    READS_IN_FLIGHT,
    async (suite, s) => {
      if (!baseSuites[s]) return false;
      const base = await Bun.file(baseSuites[s]).text();
      const cand = await Bun.file(suite).text();
      return (
        (base.endsWith(BASE_SALT) ? base.slice(0, -BASE_SALT.length) : base) !==
        cand
      );
    },
  );
  const launches = resolveSuiteLaunches(opts.suites, cwd, opts, opts.projects);

  const onProgress = opts.onProgress;
  let spawned = 0;
  // Resolves undefined only when cancelled.
  const runRunner = async (
    s: number,
    extra: Partial<AbRunnerOpts> = {},
    env?: Record<string, string>,
  ): Promise<string | undefined> => {
    const candSuite = candSuites[s];
    const baseSuite = baseSuites[s];
    const launch = launches[s];
    const file = opts.suites[s];
    // invariant: `s` indexes every per-suite array.
    if (
      candSuite === undefined ||
      baseSuite === undefined ||
      launch === undefined ||
      file === undefined
    ) {
      throw new Error(`ab: no suite ${s}`);
    }
    touchTree(checkout);
    const outPath = `${tmpDir}/${fp("ab-run", candSuite, spawned++)}.json`;
    const runnerOpts: AbRunnerOpts = {
      ...definedFields({ filter: opts.filter }),
      rounds,
      thresholdPct,
      metric,
      preload: launch.preload,
      // Per task only on the first pass; repeats report themselves.
      progress:
        onProgress !== undefined && !extra.workloadIds && !extra.memoryFor,
      ...extra,
    };
    let ran: boolean;
    try {
      ran = await runRunnerProcess(
        [
          "bun",
          ...launch.bunFlags,
          RUNNER_PATH,
          candSuite,
          baseSuite,
          outPath,
          JSON.stringify(runnerOpts),
        ],
        {
          cwd,
          label: "A/B suite",
          name: file,
          ...definedFields({
            timeoutMs: opts.timeoutMs,
            signal: opts.signal,
            env,
          }),
          // The runner names the side that failed to load, when that's why.
          errorFile: `${outPath}.error`,
          ...(runnerOpts.progress && {
            ipc: (message: AbRunnerProgress) =>
              onProgress?.({
                phase: "measure",
                suite: s + 1,
                suites: candSuites.length,
                file,
                pass: extra.candFirst ? 2 : 1,
                passes: 2,
                ...message,
              }),
          }),
        },
      );
    } catch (err) {
      const sideFile = Bun.file(`${outPath}.side`);
      if (!(await sideFile.exists())) throw err;
      const side = await sideFile.text();
      if (!isSide(side)) throw err;
      throw new AbSuiteError(errorMessage(err), side);
    }
    return ran ? outPath : undefined;
  };
  // Each order gets half the rounds, so the pooled run costs what one order
  // alone would. Undefined only when cancelled.
  const runSuite = async (
    s: number,
    extra: Partial<AbRunnerOpts> = {},
  ): Promise<ProfileDocument | undefined> => {
    const first = await runRunner(s, {
      ...extra,
      rounds: Math.ceil(rounds / 2),
    });
    if (!first) return undefined;
    const firstDoc = await loadDocument(first);
    // `filter` matched none of this suite's tasks.
    if (firstDoc.workloads.length === 0) return firstDoc;
    // Only the first pass writes the plan, so the second drops `planPath`.
    const { planPath: _planPath, ...secondExtra } = extra;
    const second = await runRunner(s, {
      ...secondExtra,
      rounds: Math.floor(rounds / 2),
      candFirst: true,
    });
    if (!second) return undefined;
    return poolOrders(
      firstDoc,
      await loadDocument(second),
      thresholdPct,
      metric,
    );
  };

  try {
    const workloads: Workload[] = [];
    const measurements: Measurement[] = [];
    const suiteOf = new Map<string, number>();
    const baseOnly: string[] = [];
    const candOnly: string[] = [];
    const wantsMemory: (AbMemoryTask & { suite: number })[] = [];
    for (const [s, candSuite] of candSuites.entries()) {
      const planPath = `${tmpDir}/${fp("ab-plan", candSuite)}.json`;
      const doc = await runSuite(s, {
        ...definedFields({ alloc: opts.alloc, peakMem: opts.peakMem }),
        planPath,
      });
      if (!doc) break;
      const plan: unknown = await Bun.file(planPath).json();
      if (!isRunnerPlan(plan)) {
        throw new Error(`ab: ${planPath} isn't a runner plan`);
      }
      for (const m of plan.memory) wantsMemory.push({ ...m, suite: s });
      workloads.push(...doc.workloads);
      measurements.push(...doc.measurements);
      for (const m of doc.measurements) {
        suiteOf.set(m.workloadId, s);
        if (!suiteChanged[s] || !m.paired) continue;
        m.paired.suiteChanged = true;
        if (!comparable(m.paired)) m.paired.verdict = "unchanged";
        m.warnings.push({
          code: "suite-changed",
          message: comparable(m.paired)
            ? "The suite file differs from the base's copy, so each side may run a different benchmark."
            : "The suite file differs from the base's copy and so does the output: each side likely ran a different benchmark. Left out of the verdict, geomean and memory verdict.",
        });
      }
      baseOnly.push(...(doc.unmatched?.baseOnly ?? []));
      candOnly.push(...(doc.unmatched?.candOnly ?? []));
    }

    if (
      opts.filter &&
      candSuites.length > 0 &&
      !opts.signal?.aborted &&
      workloads.length === 0
    ) {
      throw new OstiaUsageError(noMatchMessage(opts.filter, opts.suites));
    }

    const toConfirm = measurements.flatMap((m) => {
      const p = m.paired;
      return p?.flagged && confirm > 0 && comparable(p)
        ? [{ m, p, flagged: p.flagged }]
        : [];
    });
    const labelOf = new Map(
      workloads.map((w) => [w.id, w.entry?.task ?? w.id]),
    );
    let started = 0;
    for (const { m, p, flagged } of toConfirm) {
      const s = suiteOf.get(m.workloadId);
      // invariant: every measurement's suite was recorded above.
      if (s === undefined) throw new Error(`ab: no suite for ${m.workloadId}`);
      p.repeats = [];
      for (let r = 0; r < confirm && !opts.signal?.aborted; r++) {
        onProgress?.({
          phase: "confirm",
          repeat: ++started,
          repeats: toConfirm.length * confirm,
          label: labelOf.get(m.workloadId) ?? m.workloadId,
        });
        const doc = await runSuite(s, {
          workloadIds: [m.workloadId],
        });
        const run = doc?.measurements[0];
        // A throw in a repeat counts like one in the first process; the
        // first process's timing stays for the record.
        if (run?.threw) {
          m.threw = { ...run.threw, repeat: r + 1 };
          break;
        }
        const repeat = run?.paired;
        if (!repeat) break;
        const i = repeat.instructions;
        p.repeats.push({
          medianRatio: repeat.medianRatio,
          ratioP25: repeat.ratioP25,
          ratioP75: repeat.ratioP75,
          ...(i && {
            instructions: {
              medianRatio: i.medianRatio,
              ratioP25: i.ratioP25,
              ratioP75: i.ratioP75,
            },
          }),
          ...(repeat.flagged && { flagged: repeat.flagged }),
        });
      }
      p.confirmed =
        !m.threw &&
        p.repeats.length === confirm &&
        p.repeats.every((r) => r.flagged === flagged);
      p.verdict = p.confirmed ? flagged : "unchanged";
      const apart = repeatsApart(p, metric);
      if (apart !== undefined) {
        m.warnings.push({
          code: "repeats-disagree",
          message: `Fresh-process repeats measured ${apart.toFixed(1)}x apart from the paired run; another task in the same process may shape it. Run it alone with --filter.`,
          data: {
            factor: apart,
            pairedRatio: metricRatios(p, metric)?.medianRatio,
            repeatRatios: p.repeats.map(
              (r) => metricRatios(r, metric)?.medianRatio,
            ),
          },
        });
      }
    }

    // Memory, for tasks that timed without throwing: each side in its own
    // fresh processes, alternating sides.
    const byWorkload = new Map(measurements.map((m) => [m.workloadId, m]));
    const memoryTasks = wantsMemory.filter(({ workloadId }) => {
      const m = byWorkload.get(workloadId);
      return m?.paired && !m.threw;
    });
    const memoryRuns = memoryTasks.length * PEAK_MEM_PROCESSES * 2;
    let memoryRun = 0;
    const readMemory = async (task: (typeof memoryTasks)[number]) => {
      const { workloadId, suite, peakMem } = task;
      const readings: Record<Side, AbMemoryResult[]> = { base: [], cand: [] };
      for (let r = 0; r < PEAK_MEM_PROCESSES; r++) {
        for (const side of ["base", "cand"] as const) {
          if (opts.signal?.aborted) return readings;
          onProgress?.({
            phase: "memory",
            run: ++memoryRun,
            runs: memoryRuns,
            side,
            label: labelOf.get(workloadId) ?? workloadId,
          });
          const outPath = await runRunner(
            suite,
            { memoryFor: { ...task, side } },
            // Lets a suite skip heavy module-scope work that would peak
            // before the measured call does.
            peakMem ? { OSTIA_PEAK_MEM: "1" } : undefined,
          );
          if (!outPath) continue;
          const result: unknown = await Bun.file(outPath).json();
          if (!isMemoryResult(result)) {
            throw new Error(`ab: ${outPath} isn't a memory reading`);
          }
          readings[side].push(result);
        }
      }
      return readings;
    };
    for (const task of memoryTasks) {
      const readings = await readMemory(task);
      if (readings.base.length === 0 || readings.cand.length === 0) continue;
      const m = byWorkload.get(task.workloadId);
      // invariant: memoryTasks holds only tasks with a paired measurement.
      if (!m?.paired) continue;
      judgeMemory(m, m.paired, task, readings, memThresholdPct);
    }

    stampRunWarnings(
      measurements,
      noiseWarning,
      opts.signal?.aborted
        ? "Run was cancelled before it finished; this document holds whatever suites had already completed."
        : undefined,
    );

    const doc = createDocument(workloads, measurements, environment);
    doc.unmatched = { baseOnly, candOnly };
    doc.ab = summarizePaired(measurements, {
      ...settings,
      newSuites: opts.suites.filter((_, s) => !baseSuites[s]),
    });
    await pruneAbTrees(treesDir, keepTrees);
    await removeLegacyTrees(`${absOutDir}/ab`);
    return doc;
  } finally {
    await removeDir(tmpDir);
  }
}
