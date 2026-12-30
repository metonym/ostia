# CLI reference

```
ostia time <command...>        time commands as subprocesses; optional --cpu / --heap capture
ostia bench <suite.ts...>      run in-process group()/task() suites
ostia ab <suite.ts...>         pair suites against a git ref in one process, gate on regressions
ostia compare <a> <b>          compare two ProfileDocuments
ostia report <document.json>   render a saved document
ostia ci                       run configured workloads against a baseline, gate on regressions
ostia baseline save|list|show  manage baseline documents
```

Every command takes `--help`; `ostia --version` (or `-v`) prints
the version.
A flag's value can follow it (`--format events`)
or be attached (`--format=events`); `--ignore-failure[=CODES]` only
takes the attached form.
A flag that needs a value and is given none is a usage error (exit 2),
as is a missing argument: one line naming it, and where the help is.
An unknown flag or command names the nearest real
one: `Unknown flag "--jsno" for "ostia time" (did you mean --json?).`
Exit codes and the machine-readable error line are described
in [agent-protocol.md](agent-protocol.md).

`bench`, `ab`, `compare`, `ci` and `baseline` read the config file
([config.md](config.md)): `ostia.config.ts`, else `ostia.config.json`,
in the current directory.
`--config PATH` loads that file instead
(a missing file is `config-missing`);
relative paths inside it still resolve against the current directory.

Surplus input is an error, never ignored:
an extra positional
(a third `compare` path, an argument to `baseline list`)
or a flag with nothing to act on
(`time --time-unit` without `--time-source`, `--cpu-interval` without
`--cpu`, `report --measurement` or `--out-dir` with a non-visualization
format) exits 2 with `invalid-flag`.

Output formats shared by `time`, `bench`, `ab`, `compare` and `ci`:
`table` (default), `concise`, `events`, `json`, `jsonl`, `markdown`.
`--json` is short for `--format json`.
`minimal` still names `events`, and `agent` names `concise`.
`report` additionally accepts the CPU visualization formats.

With no `--format`, a command run by a coding agent prints `concise`:
one of `AGENT`, `AI_AGENT`, `CLAUDECODE`,
`CODEX_CI` or `CODEX_THREAD_ID` is set, and not to `0`,
the variables svelte-typecheck and svelte-lint read.
A line on stderr says so.
`OSTIA_FORMAT` sets the default for any caller,
and `--format` always wins.

## `ostia time`

```
ostia time [flags] <command...>
ostia time [flags] -- <argv...>
```

| Flag | Meaning |
|---|---|
| `--samples N` | Exact trial count per command. The budget is ignored. |
| `--budget MS` | Sampling time budget per command (default: 3000). |
| `--min-samples N` | Floor on trials when `--samples` isn't given (default: 10). |
| `--warmup N` | Discarded warmup trials per command (default: 3). |
| `--no-interleave` | Run each command's trials to completion before the next command starts. |
| `--prepare CMD` | Run `CMD` before every trial, unmeasured. Once (all commands) or once per command. |
| `--shell SH` | Run each command, and `--prepare`, as `SH -c CMD` (`sh`, `bash`), so env prefixes, pipes, `&&` and `$(...)` work; without it, a command is split on whitespace and run with no shell. The shell's startup is measured, printed and stored as `shell`, and not subtracted: two commands under one shell pay it alike. |
| `--save-output DIR` | Save each trial's stdout and stderr under `DIR`, a folder per command, as `trial-N.log` and `warmup-N.log`, written after the trial's clock stops. Each trial's `outputPath` names its file. |
| `--show-output` | Pass each trial's output to stderr, for debugging; stdout keeps ostia's own output. |
| `--time-source REGEX` | Take each trial's time from capture group 1 of the command's output. |
| `--time-unit UNIT` | Unit of the `--time-source` number: `ns`, `us`, `ms` (default), `s`. Needs `--time-source`. |
| `--cpu` | Capture one extra CPU-profile trial per command. |
| `--heap` | Capture one extra heap-snapshot trial per command. |
| `--cpu-interval US` | CPU sampling interval (default: 1000). Needs `--cpu`. |
| `--timeout MS` | SIGKILL a trial, a `--cpu` or `--heap` run, or a `--prepare` hook that runs longer than `MS`. No default. |
| `--ignore-failure[=CODE,...]` | Treat these exit codes (bare: every code) as success. |
| `--out-dir PATH` | Artifact directory (default: `node_modules/.cache/ostia`). |
| `--no-noise-check` | Skip the noise-floor checks: 25 to 50 ms at the start, until the reference loop's median holds, and 25 ms at the end, for drift. |
| `--noise-budget MS` | Sample the noise floor for exactly `MS` at the start and at the end, with no early stop. |
| `--export-json PATH` | Write the document to `PATH`. |
| `--format FORMAT` | `table`, `concise`, `events`, `json`, `jsonl`, `markdown`; `--json` for `--format json`. |
| `--quiet` | Don't print the report. |
| `--color` / `--no-color` | Force color in the table on or off. Default: on when stdout is a terminal no coding agent reads, and `NO_COLOR` isn't set. |

### Commands

Each `<command>` string is whitespace-split into argv, with no shell:
no quoting, globbing, pipes or redirection.
Everything after `--` becomes one more command,
given as argv verbatim (never split or flag-parsed),
so an argument can contain a space:

```sh
ostia time "bun a.ts" -- bun -e "console.log('a b')"
```

### Sampling

Default: 3 warmup trials, then timed trials
until the budget (3s of wall time) has elapsed
and at least `--min-samples` (10) trials have run.
`--samples N` runs exactly N per command.
With several commands, each gets its own N or its own budget.

With 2+ commands, trials run round-robin
(one trial of each command, repeated) so drift over the run
(thermal throttling, a busy neighbor process) affects every
command equally.
Each such measurement carries `interleaved: true`.
`--no-interleave` runs the commands one after another.

### Failures

A command's trial loop stops at its first non-zero exit that
isn't ignored.
That trial's sample is kept, the measurement carries a `nonzero-exit`
warning, and `ostia time` exits 2.
The same rule applies in `ostia ci`: any non-ignored non-zero exit,
or no samples at all, is a harness failure (exit 2), not a regression.

```sh
ostia time --ignore-failure=1 "./may-exit-1.sh"   # exit code 1 counts as success
ostia time --ignore-failure "./flaky-exit.sh"      # every exit code counts as success
```

`--timeout MS` kills a trial with SIGKILL.
A timed-out trial contributes no sample and the measurement carries a
`timeout` warning.
If every trial of a command times out, the command has no timing stats,
prints like a skipped workload, and the run exits 2 with error
code `timeout`.
A `--cpu` or `--heap` run killed this way has no profile
and carries the same warning; the timing still stands.
`--timeout` also applies to `--prepare` hooks;
a hook that times out aborts the run.
A timed-out trial has no exit code, so it is not a failing exit:
a command with some timed-out trials and some samples still passes
(with the warning).

Ctrl-C cancels cleanly: in-flight children are killed,
the document holds whatever finished (with an `aborted` warning),
`--export-json` still writes it, and the exit code is 130.
`SIGTERM` does the same and exits 143; a second Ctrl-C,
for a run slow to stop, exits at once.

### `--prepare`

`--prepare CMD` runs before every trial
(warmup, timing, and the `--cpu`/`--heap` trials), unmeasured,
in the same cwd, hyperfine-style.
It is whitespace-split like the commands and must exit 0;
a non-zero exit aborts the run.
Given once, it applies to every command; given once per command,
the hooks pair up in order, so the same command can be timed warm
and cold side by side:

```sh
ostia time --prepare "true" --prepare "rm -rf dist" "bun build.ts" "bun build.ts"
```

Any other count is a usage error.
The hook is part of the workload id,
so a command with and without a hook are two workloads.
Its stdout is discarded; its stderr is captured (bounded to 1 MiB)
and included in the error when the hook fails.
An argument containing a space needs the array form in `ostia.config.ts`
or the library.

### `--time-source`

`--time-source REGEX` takes each trial's time from the command's own
output instead of its wall clock: the first match in stdout,
then stderr, capture group 1, in `--time-unit` units.
Use it for tools that print a more precise figure than wall time,
such as a build tool whose `built in 342ms` excludes runtime startup:

```sh
ostia time --time-source "built in (\d+)ms" "bun build.ts"
```

The parsed values become the timing samples;
each trial also keeps `wallNs`.
A trial whose output doesn't match contributes no sample
(never a fallback to wall time) and the measurement carries a
`time-source-no-match` warning with the pattern
and up to 2 KiB of output.
If every trial misses, the command has no stats and the run exits 2 with
error code `time-source-no-match`.
A match with no group 1, or a non-numeric capture, is an error.
The budget always counts wall time.

The time source is part of the workload id,
so timing the same command both ways gives two workloads with
two verdicts.

### `--cpu` / `--heap`

Each adds one instrumented trial per command after the timing trials,
labeled as a separate measurement (`phase: "cpu"` / `"heap"`)
and never mixed into timing.
The raw `.cpuprofile` / `.heapsnapshot` is written
under `<out-dir>/artifacts/`.

```
CPU profile bun fixtures/work.ts · 14 samples at 1.00 ms
  function     self  share
  hotInner  21.0 ms   100%
  /tmp/ostia-hot/artifacts/run_6dbc7f8302eedc8c-cpu.cpuprofile

Heap snapshot bun fixtures/work.ts · 1.53K objects · 109 KiB
  type          objects
  code              430
  string            344
  closure           326
  object shape      218
  hidden            129
  /tmp/ostia-hot/artifacts/run_6dbc7f8302eedc8c-heap.heapsnapshot
```

Use `ostia report --format collapsed|mermaid|speedscope|cpuprofile` on
the exported document to turn CPU evidence into files for other tools.

## `ostia bench`

```
ostia bench [flags] <suite.ts...>
```

| Flag | Meaning |
|---|---|
| `--budget MS` | Sampling budget per task (default: 500). |
| `--samples N` | Exact trials per task; the budget is ignored. |
| `--min-samples N` | Floor on trials (default: cost-aware, see below). |
| `--jobs N\|auto` | Suite files run at once (default: 1). |
| `--isolate` / `--no-isolate` | One process per task instead of per file. |
| `--gc` / `--no-gc` | `Bun.gc(true)` between trials (default: off). |
| `--cpu` / `--no-cpu` | Extra per-task CPU profile with JIT tiers, about 2,000 samples. |
| `--cpu-interval US` | CPU sampling interval (default: 100). |
| `--alloc` / `--no-alloc` | Extra per-task measurement of the heap each call retains after a full GC. |
| `--peak-mem` / `--no-peak-mem` | Extra per-task measurement of how far the task's first call raises RSS, in fresh processes. |
| `--filter REGEX` | Only tasks whose `group/name` id matches (unanchored, case-sensitive). A suite with none is skipped; no match in any suite exits 2. |
| `--preload PATH` | Import `PATH` before each suite file (repeatable, in order). |
| `--bun-flags FLAGS` | Extra flags for the `bun` process running each suite (repeatable). |
| `--timeout MS` | SIGKILL a suite (or isolated task) process after `MS`. No default. |
| `--out-dir PATH` | Scratch directory (default: `node_modules/.cache/ostia`). |
| `--config PATH` | Config file to read instead of discovery. |
| `--no-noise-check` | Skip the noise-floor checks: 25 to 50 ms at the start, until the reference loop's median holds, and 25 ms at the end, for drift. |
| `--noise-budget MS` | Sample the noise floor for exactly `MS` at the start and at the end, with no early stop. |
| `--export-json PATH` | Write the document to `PATH`. |
| `--format FORMAT` | `table`, `concise`, `events`, `json`, `jsonl`, `markdown`; `--json` for `--format json`. |
| `--quiet` | Don't print the report. |
| `--color` / `--no-color` | Force color in the table on or off. Default: on when stdout is a terminal no coding agent reads, and `NO_COLOR` isn't set. |

With no suite files, `ostia bench` uses the config's `bench` section
(`suites` globs and the rest).
Each flag overrides its config field;
`--preload`, `--bun-flags` and suite files given on the command line
replace the config's lists rather than appending.
The `--no-*` forms exist to override a config `true` for one run.

Per-task and per-group options
(`budgetMs`, `samples`, `minSamples`, `gc`, `isolate`, `cpu`, `alloc`,
`peakMem`) override the suite-wide values; see [library.md](library.md).

Exit codes: `0` ok, `2` a suite file doesn't exist (`invalid-flag`),
a suite failed to import or run, a task threw, a subprocess timed out,
or a bad flag; `130` Ctrl-C.
A failing suite stops the run: queued suites are skipped
and in-flight ones killed.
Ctrl-C stops it as it stops `time`, and keeps every task that finished,
in a suite stopped mid-run too; the report counts them against the tasks
the started suites planned: `✗ Cancelled · 2 of 6 tasks measured`.

### Sampling

Each task gets a warmup (10% of its budget, at least one call),
then samples until the budget is spent and the floor is met.
Fast calls are batched so one trial spans at least 1µs
and a full budget yields about 10,000 trials;
the budget-driven loop stops at 20,000 trials.
An explicit `--samples`/`--min-samples` can go past that.

Without `--min-samples`, the floor depends on the task's cost:
as many trials as fit in the budget (capped at 20),
but never fewer than the task's cost earns it
(3 at ≤1ms, two more per decade of cost, 10 from about 3s up).

| Per-trial cost | Fits in 500ms | Default floor |
|---|---|---|
| 30ns | thousands | 20 (time-bound; ends in the thousands) |
| 30ms | 16 | 16 |
| 140ms | 3 | 7 |
| 2.4s | 0 | 10 |

A run below its cost class's floor
(only possible with an explicit `minSamples`) carries a
`low-sample-count` warning with `{ samples, target, trialCostNs }`.

Each task is timed through its own compiled loop,
so a task's result doesn't depend on which tasks ran before it in the
same file.

### Isolation and parallelism

Every suite file runs in its own child process.
`--isolate` goes further and gives each task its own process,
isolating JIT tier state, inline caches,
builtin call-site feedback (such as what `Array.prototype.map` has seen)
and the GC heap from every other task.
Use it for the most comparable numbers;
it costs one process spawn per task.
`task(name, fn, { isolate })` / `group(name, fn, { isolate })` set it
per task or group.

`--jobs N|auto` runs that many processes at once
(suite files, and isolated tasks when `--isolate` is on).
Concurrent CPU-bound processes contend for cores,
caches and turbo headroom, so numbers taken at `--jobs > 1` are noisier
and not comparable with a baseline measured at 1.

The noise-floor check runs once per `bench()` call,
in the parent process.

### `--gc`, `--cpu`, `--alloc`, `--peak-mem`

`--gc` calls `Bun.gc(true)` between trials, outside the timed region.
Off by default, in which case collection cost lands on whichever trials
the GC happens to run in.

`--cpu` adds a `phase: "cpu"` measurement per task:
the task looped under the JSC sampling profiler, JIT tiers included.
It samples every 100µs (`--cpu-interval` changes this)
and loops the task long enough to collect about 2,000 samples:
400ms at the default interval, longer at a coarser one (up to 10s),
and never less than one whole call.
The header of each CPU section shows the sample count;
below 1,000 the measurement carries a `low-sample-count` warning
(`{ samples, target, intervalUs }`), since frame shares that thin move
by several points between runs.
When more than 20% of its samples are in the llint/baseline tiers,
it carries a `jit-cold`
warning (`{ llintPct, baselinePct, dfgPct, ftlPct }`).
With CPU evidence on both sides, `compare` reports per-frame deltas.

Self time is attributed to the frame the JIT compiled,
so a small helper that got inlined into its caller shows up as the
caller's self time, not its own, and can appear or vanish from the table
between runs as inlining decisions change.
When a helper you expect to see is missing, look at its callers.

```sh
ostia bench bench/parse.bench.ts --cpu --filter 'large input$' --export-json cpu.json
ostia report cpu.json --format collapsed | sort -t' ' -k2 -nr | head
```

`--alloc` adds a `phase: "memstats"` measurement
(`memory.kind: "retained"`) of the heap each call keeps alive:
`Bun.gc(true)`, a batch of 100 calls, `Bun.gc(true)` again,
and the heap size delta divided by 100.
The second full GC collects everything the calls allocated and dropped,
so this is a leak check, not an allocation counter:
a function that builds and discards a large tree reads near zero.
The table shows it as `Retained/op`.

`--peak-mem` adds a `phase: "memstats"` measurement
(`memory.kind: "peak"`) of how far the task's first call raises the
process's RSS, which does count garbage.
Each task runs alone in a fresh process, three times,
with `OSTIA_PEAK_MEM=1` in its environment: import the suite,
run the group's and the task's `before` hooks, `Bun.gc(true)`,
and call the task once while a worker thread samples RSS
(about once a microsecond).
The peak is the higher of the sampled maximum
and the peak-RSS high-water mark (`process.resourceUsage().maxRSS`),
measured from the RSS the call started at;
the median of the three processes is `memory.peakBytes`,
shown as `Peak mem`.
The same suite gives the same reading to within a few percent.

It measures a first call, in the lower JIT tiers,
like a build tool calling a library once per file;
lower tiers can allocate what optimized code doesn't.
To measure a warmed-up call, warm the JIT in a `before` hook on a
smaller input than the task's.

Memory that setup freed but the allocator still holds is memory the call
can reuse without RSS rising.
Linux hands freed memory back to the OS right away;
macOS holds it for seconds.
So on macOS, module-scope code that allocates as much as the task
(validating each input by running it, say) can hide the task's peak.
The reading is then low by up to that much,
and the measurement carries a `peak-hidden` warning with the amount
(`data.slackBytes`) when it's 16MiB or more.
Skip such work in these processes:

```ts
if (!process.env.OSTIA_PEAK_MEM) checkOutputs() // runs every input once
```

Ordinary setup (reading fixtures, building inputs) leaves a few MiB of
this slack, so read small differences with that in mind;
`--peak-mem` is for calls that allocate megabytes.

```
  task             median   noise  instr/call  retained/op  peak mem  vs fastest
  mem
  ├ garbage 40MB  3.10 ms  ±35.8%       18.1M        222 B  38.3 MiB      5.34M×
  ├ retains…      1.93 µs  ±20.2%       9.24K     7.73 KiB       0 B      3.33K×
  └ noop          0.58 ns   ±8.8%           7          0 B       0 B     fastest
```

The first task allocates and drops a 40MB array per call:
`retained/op` sees nothing, `peak mem` sees all of it.
A name that would push a row past 80 columns is cut at a word.
The second keeps 8KB per call alive, which both see.
Byte counts print 1024-based (`B`, `KiB`, `MiB`) everywhere,
heap snapshot summaries included.

Without any flag, every task's timing measurement records the JS heap's
size right before its warmup and right after its last trial
(`memory.heapUsedBeforeBytes` / `heapUsedAfterBytes`):
the heap as of its last collection, read without forcing one,
so it never changes the timing.
A cache that grows the heap elsewhere in the process shows in
`heapUsedBefore` of every task after it.
`ostia compare` reports either reading when it moves 10%
or more
(`+9.4% median` next
to `heap used before 12.00MiB → 16.80MiB (+40.0%)`).
Bun exposes neither a JS allocation counter nor GC counts
or pause times, so ostia can't report bytes allocated per call
or GC activity.

### `--preload` and `--bun-flags`

`--preload PATH` imports a script before each suite file,
in the same subprocess, like Bun's own `--preload`.
Use it to install globals a suite needs at import time
or to register a `Bun.plugin()` loader.
Multiple preloads run in the order given.

```ts
// bench/jsdom-setup.ts
import { JSDOM } from "jsdom"
const dom = new JSDOM("<!doctype html>")
Object.assign(globalThis, { document: dom.window.document, window: dom.window })
```

```sh
ostia bench --preload ./bench/jsdom-setup.ts bench/*.dom.bench.ts
```

Complete jsdom, happy-dom and Svelte-plugin setups are
in [preload-recipes.md](preload-recipes.md).
To give only some suite files a preload (the DOM ones, say),
set it per group with the
config's [`bench.projects`](config.md#projects).

`--bun-flags FLAGS` passes flags to the `bun` process that runs
each suite.
The common case is a package whose `exports` map branches on a condition
Bun doesn't set by default: Svelte 5 resolves to its server build
without `--conditions=browser`, and mounting a component then fails.

```sh
ostia bench --bun-flags="--conditions=browser" bench/*.dom.bench.ts
```

Space-separated flags within one value are split and all passed.

### Table layout

The first line is the verdict: how many tasks, the fastest and its time,
and how many warnings.
A dim line under it names the machine and the suite.
Grouped tasks print under their group's name, as a tree;
ungrouped tasks and subprocess commands print flat.
`noise` is ± the median absolute deviation, as a percent of the median.
`vs fastest` compares each task with its group's fastest task;
when a group has a `{ baseline: true }` task,
the column is `vs baseline` and compares with that.
A warning prints in words under its row,
with its fix where there is one; outliers print gray
unless dropping them moves the median past the noise.
The spread (p75…p99) and range stay in `--json` and `markdown`.
`instr/call` is the median number of instructions each call retired,
where the machine counts them (see `ostia ab`'s "Instructions"):
unlike time, it barely moves on a loaded machine.

There's no watch mode.
Pair `ostia bench` with a file watcher and a small budget:

```sh
watchexec -e ts -- ostia bench bench/parse.ts --budget 100
```

## `ostia ab`

```
ostia ab [flags] <suite.ts...>
```

| Flag | Meaning |
|---|---|
| `--base REF` | Git ref whose committed tree is the base side (default: `HEAD`). |
| `--base-setup CMD` | Shell command run once in a freshly extracted base tree (repeatable, in order). See "The base tree". |
| `--rounds N` | Rounds per task, each one base batch and one candidate batch (default: 15, at least 3). |
| `--metric METRIC` | Judge each round's `time` ratio or its `instructions` ratio (default: `time`). See "Instructions". |
| `--threshold PCT` | Flag a task whose median candidate/base ratio moves more than `PCT` percent (default: 10). |
| `--geomean-threshold PCT` | Fail when the geometric mean of all tasks' ratios is more than `PCT` percent slower (default: 1.5). |
| `--confirm N` | Re-measure each flagged task in `N` fresh processes (default: 2; 0 trusts the first process). |
| `--alloc` / `--no-alloc` | Also compare each side's retained heap per call. See "Memory". |
| `--peak-mem` / `--no-peak-mem` | Also compare how far each side's first call raises RSS. See "Memory". |
| `--mem-threshold PCT` | Flag a memory reading that moves more than `PCT` percent of the base's, and more than its noise floor (default: 10). |
| `--filter REGEX` | Only tasks whose `group/name` id matches, as in `ostia bench`. |
| `--preload PATH` | Import `PATH` before each suite file (repeatable, in order). |
| `--bun-flags FLAGS` | Extra flags for the `bun` process running each suite (repeatable). |
| `--timeout MS` | SIGKILL a suite (or repeat) process, or a setup command, after `MS`. No default. |
| `--out-dir PATH` | Scratch directory (default: `node_modules/.cache/ostia`). |
| `--keep-trees N` | Base trees to keep cached (default: 5). See "The base tree". |
| `--clean` | Remove every cached base tree, then exit. |
| `--config PATH` | Config file to read instead of discovery. |
| `--no-noise-check` | Skip the noise-floor checks: 25 to 50 ms at the start, until the reference loop's median holds, and 25 ms at the end, for drift. |
| `--noise-budget MS` | Sample the noise floor for exactly `MS` at the start and at the end, with no early stop. |
| `--export-json PATH` | Write the document to `PATH`. |
| `--format FORMAT` | `table`, `concise`, `events`, `json`, `jsonl`, `markdown`; `--json` for `--format json`. |
| `--progress` / `--no-progress` | Print progress to stderr. Default: on when stderr is a terminal, the format is `table`, no coding agent runs it, and `--quiet` isn't given. |
| `--quiet` | Don't print the report. |
| `--color` / `--no-color` | Force color in the table on or off. Default: on when stdout is a terminal no coding agent reads, and `NO_COLOR` isn't set. |

`ostia ab` answers "did my change make this slower?"
on a machine too noisy for two runs minutes apart to agree.
It runs each suite file's tasks twice over in one process:
once from the base ref's committed tree and once from the working tree
(uncommitted changes included), in alternating batches,
and judges each task on the ratio of the two within each round.
Anything that drifts over the run, such as another process's load
or thermal throttling, hits both halves of a round alike
and cancels in the ratio.
`ostia compare` between two documents can't do that:
on a shared machine, the same code measured minutes apart can differ by
10–25%, and the noise-floor widening that keeps `compare` from reporting
that as a regression also hides real 5–10% changes.

```sh
ostia ab bench/parse.bench.ts                 # working tree vs HEAD
ostia ab bench/*.ts --base origin/main        # a branch's changes, e.g. in CI
ostia ab bench/*.ts --filter 'source map' --rounds 21
```

```
fail · 1 regressed · geomean +76.2% · 1 unchanged
HEAD 26e7d0d vs working tree · 15 rounds · thresholds 10%, geomean 1.5%

  task                       base  candidate  change   noise  instr  verdict
  dedupe
  ├ naive (indexOf scan…   131 µs     147 µs     ~0%  ±13.3%   0.0%
  └ Set-based (O(n))      47.8 µs     141 µs   +201%  ±22.2%  +257%  regressed
      repeats +166%, +289%

✗ A/B fails: dedupe/Set-based (O(n)) regressed +201%
  profile it: ostia bench suite.ts --cpu --filter 'dedupe/Set-based \(O\(n\)\)'
```

The first line is the gate's verdict.
`change` is the median of the per-round ratios,
and `noise` their median absolute deviation;
a change inside the noise reads `~0%`.
Past 10×, a change prints as a multiple (`501×`).
Color marks only what the gate judged: green improved, red regressed.
A flagged task that a fresh process didn't confirm reads `regressed?`
and stays out of the verdict.
Repeats, a changed output, memory readings and warnings print under the
task's row.
The last line names what failed and the next step.

**The base tree.**
The ref's commit is extracted with `git archive` into `.ostia/ab/<sha>/`
at the project root (the first 12 characters of the sha) once
and reused by later runs against the same commit.
The suite file is imported from both trees, so its relative imports,
and `tsconfig` `paths` such as a package importing itself by name,
resolve within each tree; bare package imports
(dependencies, and `ostia` itself) walk up to the project's own
`node_modules` from both, by the same real paths.
The tree isn't under `node_modules`,
which code under test often skips or treats differently
(bundler plugins, resolvers, globbers).
`.ostia/ab/` holds a `.gitignore` that ignores everything in it,
so git and tools that read `.gitignore` leave the trees alone;
exclude `.ostia/ab` from test runners and linters that don't.
The consequences: a change to a dependency's version isn't what's being
compared, files that aren't committed
(generated fixtures, gitignored inputs) don't exist in the base tree
until `--base-setup` builds them, git submodules aren't extracted,
and only the project root's `node_modules`
(not a workspace package's own) is reachable from the base tree.
The base tree's paths are about 20 characters longer than the working
tree's, so code that does string work on absolute paths
(joining, relativizing, hashing them) does slightly more on the base
side and can read as a few percent faster on the candidate;
in one path-heavy task, each extra character cost 0.3–0.45%
more instructions.
A suite file that doesn't exist at the ref has nothing to pair with:
it's listed as a new suite, its tasks are candidate-only
and aren't timed, and the run goes on with the other suites.
Use `ostia bench` to time it.

**Setup.**
`--base-setup CMD` (or the config's `ab.setup`) runs `CMD` with `sh -c`
once in each freshly extracted tree, before the salt pass,
so the files it writes are salted too.
Use it when the suites import generated or gitignored files:

```sh
ostia ab bench/*.ts --base-setup "bun scripts/generate.ts"
```

Each command runs in the tree's counterpart of the current
directory, with:

- the project's `node_modules` linked into the tree,
  so build scripts that read `./node_modules/...`
  by relative path work.
  The link is removed when setup ends,
  so don't install packages in setup:
  they would land in the project's `node_modules`.
- `OSTIA_AB_SHA`, the base commit, and `OSTIA_AB_CANDIDATE_DIR`,
  the current directory in the working tree.
  When the generated files don't depend on the base's code,
  copying them is cheaper than building
  them: `--base-setup 'cp -R "$OSTIA_AB_CANDIDATE_DIR/src/gen" src/'`.

The tree is cached under `.ostia/ab/<sha>-<hash>/`,
where the hash covers the commands, so changing them builds a new tree.
Setup runs in a temporary directory that is renamed into place only
when every command succeeds, so a failed or interrupted setup never
leaves a half-built tree for a later run to reuse.
Each command runs in its own process group,
and the whole group is killed when the command ends,
times out or is cancelled, so nothing it started in the background
keeps running.
A command that exits non-zero (or runs past `--timeout`) stops the run
with exit 2 (`command-failed`) and the last 20 lines of its stderr.

Trees pile up as `HEAD` moves, so after each run `ostia ab` keeps only
the `--keep-trees` (default 5) most recently used, this run's included,
and removes the rest.
A tree used in the last hour is never removed,
since another run may still be using it,
and neither is a temporary directory whose process is still alive.
`ostia ab --clean` removes them all.

Every script in the extracted tree gets one inert line appended,
`;globalThis.__ostia_ab_base__;`, so that no file is byte-identical to
its working-tree copy.
JSC reuses compiled code between identical sources,
and identical copies didn't measure independently:
with no change at all, whichever copy was imported (and warmed up) first
ran 5–15% faster, reproducibly across processes.
The salt removes part of that gap.
The rest comes from order, not identical sources; see "Order".

**Pairing.**
Tasks pair across the two trees by their `group/name` id and `params`,
the same identity the workload id hashes,
so a paired task has the same workload id as in `ostia bench`.
A task on only one side is listed as unmatched.
`task.skip()` skips both sides; group and task `before`/`after` hooks
run for both sides.

**Measuring.**
For each task: one call of each side,
a warmup that doubles both sides' batch until each spans 1ms,
a batch size planned so the slower side's batch takes about 10ms,
three untimed warm rounds, then `--rounds` rounds of one batch per side,
alternating which side goes first.
Each side runs through its own compiled timing loop.
The candidate's per-call times become the measurement's `timing`;
the base side's and the per-round ratios go in `paired`.

**Order.**
In one process, the side that's imported, called,
warmed and timed first can run faster, the same way in every process.
On svelte-highlight's render suite, with no change at all,
one task read +4–6% in every run with the base first,
and −2–5% with the candidate first.
Alternating rounds can't cancel this,
and fresh-process repeats in the same order reproduce it,
so it read as a confirmed regression.
So each suite runs twice: once with the base first
and once with the candidate first, splitting `--rounds` between them
(8 and 7 by default).
The two runs' rounds are pooled and judged together,
and the bias pulls them both ways and cancels.
Each confirmation repeat does the same.
This costs one more process per suite and a second warmup per task,
about 25% more time.

**Verdict.**
A task is flagged `regressed` when its median ratio is above
`1 + threshold` and the 25th percentile is above 1,
so the candidate was slower in at least three quarters of rounds;
`improved` is the mirror image.
Pairing can't cancel one thing: how the JIT happened to compile each
side's copy of the code in that process,
which can skew a small task by 20% in either direction with
tight quartiles.
So each flagged task is measured again in `--confirm` fresh processes,
and only counts when every repeat flags it the same way;
otherwise it reads `unconfirmed` and counts as unchanged.

A slowdown spread thinly across many tasks,
too small to flag any one of them, shows up in the geometric mean of the
tasks' median ratios, where per-task noise averages out.
For a flagged task, the median over its first run
and its repeats goes into the geomean.
With many tasks, an A/A run (no change) lands within ±0.3% most of the
time; with few, the geomean is only as steady as those few tasks,
so raise `--geomean-threshold` accordingly.

**Output.**
Each task's first call on each side is compared with `Bun.deepEquals`
(prototypes ignored), and tasks whose results differ are listed.
This is informational, expected for a change in behavior,
and never fails the run.
Return the result from the task (`task("x", () => parse(input))`) for it
to mean anything.

**Errors.**
A task that throws, on either side, doesn't stop the suite.
It isn't timed, reads `base threw`, `candidate threw`
or `both threw` in the table, and the error's first line is listed
under "Threw".
A throw from a task's `before` or `after` hook counts for that
hook's side.
Each hook runs once: a side whose `before` threw isn't timed
or torn down, and every side that was set up is torn down once,
even when a hook throws.
When only one side has thrown, the other side's task is called once
more, before teardown, to tell whether it throws too.
A task that throws on the candidate side only fails the run,
the same as a regression; one that throws on the base side only (a fix)
or both sides doesn't.
A throw in a confirmation repeat counts the same way,
reads `(repeat N)`, and the task keeps the first process's numbers in
the document but isn't judged on them.
A suite file that fails to load on either side stops the run with exit
2, naming the side and the error.

**Changed suites.**
The base side runs the base tree's copy of each suite file.
When the suite itself changed, the two sides may time different things:
a fixed fixture, a new input size.
So when a suite file's text differs from the base's copy,
its tasks carry a `suite-changed` warning.
A task whose output differs as well is marked `not comparable`:
its verdict is `unchanged`, it isn't re-measured,
and it's left out of the geomean.
Only the suite file itself is checked, not the files it imports.

The noise floor is measured and reported as usual but doesn't widen the
threshold: pairing already cancels the drift it measures.

**Instructions.**
Pairing cancels drift that hits both halves of a round alike,
but on a loaded machine the load changes faster than that:
with a load average of 4–6 on 8 cores,
rounds of identical code spread −40%…+44%,
and a real 5% change can't be told apart.
The number of instructions a call retires barely moves with load,
since another process taking the CPU doesn't change what this
thread executes.
So where the machine can count them,
`ostia ab` reads the hardware counter of the thread running the task
around each batch, and shows the change in instructions per call next to
time (the `Instr` column).
Counts are per thread and user mode only:
the kernel's work for a system call,
and the work of other threads
(the JIT compiler, GC helpers, Bun's I/O pool), don't count.

`--metric instructions` judges by them instead.
Everything else stays the same: the per-round ratio, the quartile rule,
both import orders, fresh-process confirmation and the geomean all use
instruction ratios, and the table leads with instructions per call
and shows the time change in a `Time` column.
On the same loaded machine, identical code's quartiles stayed within
±0.8%, and a 5% change read +4.9% to +5.0% and was confirmed in each of
three runs, where time flagged nothing.
So a lower `--threshold`, such as 3, holds.
What it can't see is a change that costs time without costing
instructions: cache misses, branch mispredictions, lock contention, I/O,
work moved to another thread.
And it still depends on the JIT: a round that runs before the code
reaches its top tier retires more instructions,
which is what the median and the quartile rule are for.

Instructions are counted on macOS (through `thread_selfcounts`)
and on Linux
(through `perf_event_open`, which needs
`/proc/sys/kernel/perf_event_paranoid` at 2 or lower and a machine that
exposes a hardware counter, which many VMs and containers don't).
Elsewhere the column is left out, and `--metric instructions` stops with
exit 2 and the reason.

**Memory.**
`--alloc` and `--peak-mem` measure the same things as under
`ostia bench`, on both sides.
After timing, each task that timed without throwing runs in fresh
processes that load only one side's suite, three per side,
alternating sides; the median of each side counts.
In each process:

- `--peak-mem`: how far the first call raises RSS, garbage included.
  `OSTIA_PEAK_MEM` is set, as under `bench`.
- `--alloc`: after one warmup batch, a batch of calls between full GCs.
  The heap growth per call is what the calls keep alive,
  not what they allocate, so it catches leaks and caches that grow.

Memory isn't measured in the timing process.
There, the two sides share every package in `node_modules`
and run in a fixed order, and in A/A runs (no change) the retained heap
differed between sides by up to 12 KiB per call, the same way every run.
In separate processes, the two sides agree within a few bytes.

Pairing matters less here than for time: memory doesn't drift with load.
A reading is `regressed` when the candidate's is larger than the base's
by more than `--mem-threshold` (default 10%) of the base's
and by more than a noise floor; `improved` is the mirror.
The floor is 16 KiB over the batch for `--alloc`,
divided by the calls in the batch
(the heap grows in blocks, so a batch that keeps nothing can still read
a block or two).
For `--peak-mem` it's 1 MiB
(fresh processes differ by a few hundred KiB on small readings), or,
when a `peak-hidden` warning says memory freed before the call could
hide part of its peak, the size of that memory.
A memory regression fails the run like a time regression.
Task and group `alloc`/`peakMem` options apply under `ab` as
under `bench`.
A task that's not comparable gets no memory verdict.
Each reading prints under its task's row,
with its verdict when it moved past the threshold;
a reading that moved less than 10% and wasn't judged isn't shown.

```
  task           base  candidate  change   noise   instr  verdict
  dom
  ├ paint      574 µs    75.8 µs  -85.7%  ±39.7%  -87.2%  not comparable
      retained/op 10 B → 8 B (-23.2%)
      peak 7.73 MiB → 559 KiB (-92.9%)
      the suite and its output both changed, so it isn't judged
  └ remember  3.46 ns    1.88 µs    501×  ±38.1%    156×  regressed
      repeats 433×, 336×
      retained/op 22 B → 7.89 KiB (370×) regressed
```

**Progress.**
A run over many suites, with confirmations, can take many minutes.
On a terminal, `ostia ab` shows one progress line on stderr,
a bar of how far it is, the step and the seconds,
replaced as it goes and cleared before the report;
`time`, `bench` and `ci` do the same.
A coding agent and a format other than `table` get none.
`--progress` turns it on anywhere else too, as one line per step,
which is how a script or agent can tell a long run from a stuck one:

```
[ab] base setup: bun scripts/generate.ts
[ab] suite 4/13 bench/search.bench.ts · pass 1/2 · task 3/7 search/regex
[ab] confirming flagged tasks · repeat 1/6 search/regex
[ab] memory · process 2/6 candidate search/regex
```

Progress never goes to stdout, so `--format events` output stays clean.

Exit codes: `0` pass, `1` a confirmed regression,
a task that threw on the candidate side only,
or the geomean over its threshold, `2` nothing paired (`no-matches`),
not in a git repository, an unknown ref,
or a suite file that doesn't exist or lies outside the repository
(`invalid-flag`), `--metric instructions` where instructions can't be
counted, a setup command failed (`command-failed`),
a suite failed on one side outside any task
(`suite-failed`, with `data.side`), or a suite crashed
or timed out (`spawn-failed`); `130` Ctrl-C.

With no suite files, `ostia ab` uses the config's `bench.suites`,
and its `filter`, `preload`, `bunFlags`, `outDir` and `timeoutMs`,
and its setup commands from `ab.setup`
(and `ab.metric`, `ab.alloc` and the other `ab` keys;
see [config.md](config.md)).
The sampling settings (`budgetMs`, `samples`, `isolate` and the rest)
don't apply.

## `ostia compare`

```
ostia compare <base.json> <candidate.json>
ostia compare <candidate.json> --baseline <base.json>
```

| Flag | Meaning |
|---|---|
| `--baseline PATH` | The base document, when only the candidate is positional. |
| `--config PATH` | Config file to take `thresholds` from, instead of discovery. |
| `--export-json PATH` | Write the candidate document, with comparisons, to `PATH`. |
| `--format FORMAT` | `table`, `concise`, `events`, `json`, `jsonl`, `markdown`; `--json` for `--format json`. |
| `--quiet` | Don't print the report. |
| `--color` / `--no-color` | Force color in the table on or off. Default: on when stdout is a terminal no coding agent reads, and `NO_COLOR` isn't set. |

Exactly two document paths are taken (one with `--baseline`);
a third is a usage error.

Thresholds come from `--config PATH`,
else `ostia.config.ts`/`ostia.config.json` in the current directory
when one exists (the same `thresholds` `ostia ci` uses),
otherwise from `DEFAULT_THRESHOLDS`.
There are no threshold flags.
A config that fails to load is an error (`config-invalid`),
even for `compare`.
The table and markdown formats print the source first:

```
thresholds: ostia.config.json
base a1b2c3d (main) → cand d4e5f6a (my-opt, dirty)
```

The `base → cand` line appears when both documents carry git metadata.
When machine noise or drift widened the timing threshold
(see [statistics.md](statistics.md#threshold-widening)),
the comparisons start with a line saying by how much.

Each task shows the base and candidate medians, then the change:

```
✗ bun fixtures/work.ts
  timing: 31.2 ms -> 38.6 ms, +23.8% median, 95% CI [+18.3%, +30.1%], p<0.001 (regressed)
  memory: heap used before 12.00MiB -> 16.80MiB (+40.0%)
```

The `memory` line lists each memory reading both documents have
(`bench` records the heap used before and after every task; `--alloc`,
`--peak-mem` and subprocess max RSS add theirs) that moved by 10%
or more.
Memory is never gated.

A task present in only one document is listed instead of dropped:

```
Not compared:
  css/extractCssOrphans: candidate only (new, or renamed without `aliases`)
  css/extractCssIndexAdditions: base only (removed, or renamed without `aliases`)
```

A renamed suite task compares against its old name
when the task lists it in `aliases`
(`task("extractCssOrphans", fn, { aliases: ["extractCssIndexAdditions"] })`);
the comparison then says `renamed from css/extractCssIndexAdditions`.

`--format json` prints the candidate document with its comparisons.
Its `compared` array holds one entry per task on either side,
the same rows the table and markdown print:

```json
{
  "workloadId": "wl_386ffb97e9529162",
  "task": "css/extractCssOrphans",
  "group": "css",
  "renamedFrom": { "workloadId": "wl_10f3b15c8f4faf39", "task": "css/extractCssIndexAdditions" },
  "verdict": "improved",
  "comparisonId": "cmp_e09ab92eebdeba34",
  "pass": true,
  "timing": {
    "unit": "ns", "baseMedian": 38300000, "candMedian": 26100000,
    "baseSamples": 40, "candSamples": 41, "medianDeltaPct": -31.9,
    "ci95": [-33.0, -30.5], "pValue": 0.0001, "thresholdPct": 5
  },
  "memory": [
    { "reading": "heapUsedBefore", "baseBytes": 12582912, "candBytes": 17616077, "deltaPct": 40 }
  ]
}
```

`verdict` is `improved`, `unchanged`, `regressed`,
`missing-base` (candidate only) or `missing-cand` (base only).
`pass` is whether the comparison passed the gate,
frames and heap types included; one-sided tasks have neither `pass`
nor `timing`.
Frame and heap-type deltas and warnings stay on the `Comparison` named
by `comparisonId`.

When the documents differ in OS, architecture, Bun version,
CPU model or core count, every comparison carries an
`environment-mismatch` warning; table and markdown print it once in
the header.

Workloads are compared, and listed, in the candidate document's order.

Exit codes: `0` pass, `1` at least one workload failed
(timing regression, or a CPU frame / heap type over its threshold),
`2` zero workloads matched (`no-matches`) or a document failed to
load (`document-load-failed`).
How verdicts are decided: [statistics.md](statistics.md).

## `ostia report`

```
ostia report <document.json> [flags]
```

| Flag | Meaning |
|---|---|
| `--format FORMAT` | See below (default: `table`). |
| `--color` / `--no-color` | Force color in the table on or off. Default: on when stdout is a terminal no coding agent reads, and `NO_COLOR` isn't set. |
| `--measurement ID` | Visualization formats only: render only this measurement (default: every CPU measurement). |
| `--out-dir PATH` | Visualization formats only: write files here instead of stdout. |

Giving `--measurement` or `--out-dir` with any other format is a usage
error (exit 2).

| Format | Output |
|---|---|
| `table` | Terminal timing / CPU / heap / comparison text |
| `json` | The document, pretty-printed (same bytes as `--export-json`) |
| `jsonl` | One `kind: "document"` header line, then one `kind: "measurement"` line per measurement |
| `markdown` | Report for humans and agents |
| `concise` | One line per task, then its warnings; alias `agent` |
| `events` | One JSON object per timing measurement ([agent-protocol.md](agent-protocol.md)); alias `minimal` |
| `collapsed` | Folded stacks, `root;a;b 42`, for `flamegraph.pl` and similar tools |
| `mermaid` | Call tree: the top 15 nodes by self time, and every caller above them |
| `speedscope` | Sampled-profile JSON for speedscope.app |
| `cpuprofile` | The original `.cpuprofile` artifact, verbatim (`cpu-prof`/`inspector` origins only) |

A visualization format on a document with no CPU evidence exits 2
with `no-cpu-evidence`.

```
$ ostia report doc.json --format collapsed
(root);(module);hashLoop 195

$ ostia report doc.json --format mermaid
graph TD
  n1["(root) (self 0.00ms, total 292.61ms)"]
  n2["(module) (self 0.00ms, total 292.61ms)"]
  n3["hashLoop (self 292.61ms, total 292.61ms)"]
  n1 --> n2
  n2 --> n3
```

```
$ ostia report doc.json --format markdown
# Profile Report

Bun 1.4.2 · ostia 0.2.5 · darwin/arm64 · 2026-09-26T16:36:25.159Z

Apple M2 · 8 cores · load 5.0 · noise floor 2.8%

## Timing

| Task | Median | Spread (p75…p99) | Mean ± SD | Range | MAD | User/Sys |
|---|---|---|---|---|---|---|
| bun fixtures/work.ts | 16.4 ms | 17.1 ms…19.4 ms | 16.8 ms ± 1.06 ms | 15.9 ms…19.5 ms | 0.47 ms | 11.7 ms/5.32 ms |
```

## `ostia ci`

```
ostia ci [flags]
```

| Flag | Meaning |
|---|---|
| `--full` | Ignore the cache; rerun every workload. |
| `--baseline NAME` | Baseline to compare against (default: config `baseline`, or `main`). |
| `--save-baseline` | After a pass, write this run as the new baseline at the same path. Always measures fresh (see below). |
| `--config PATH` | Config file to read instead of discovery. |
| `--no-noise-check` | Skip the noise-floor checks: 25 to 50 ms at the start, until the reference loop's median holds, and 25 ms at the end, for drift. |
| `--export-json PATH` | Write the candidate document, with comparisons, to `PATH`. |
| `--format FORMAT` | `table`, `concise`, `events`, `json`, `jsonl`, `markdown`; `--json` for `--format json`. |
| `--quiet` | Don't print the report. |
| `--color` / `--no-color` | Force color in the table on or off. Default: on when stdout is a terminal no coding agent reads, and `NO_COLOR` isn't set. |

`ostia ci` loads the config ([config.md](config.md)),
measures every workload, compares against `<baselineDir>/<name>.json`,
and gates on the result.

```
pass · 2 unchanged · geomean -9.0%
baseline main · 0 cached, 2 executed · threshold 5.0%

  task        base  candidate  change  verdict
  startup  16.1 ms    15.4 ms   -4.5%
  version  12.3 ms    10.7 ms  -13.3%

✓ Profile CI passes · 2 workloads in 384 ms
```

### Workloads

A `command` workload is timed like `ostia time`,
using the config's top-level `samples`, `budgetMs`,
`minSamples` and `warmup`.
Its `prepare`, `timeSource`, `timeoutMs` and `ignoreExitCodes` mean the
same as the `ostia time` flags.
Every command workload gets a 10-minute timeout
unless it sets `timeoutMs`.

A `suites` workload runs its suite files through `bench()` with the
config's `bench` section applied exactly as `ostia bench` applies it
(`budgetMs`, `jobs` including `"auto"`, `isolate`, `preload`,
`bunFlags`, `timeoutMs` and the rest),
except that the workload's own `suites` list is used.
Every task is compared individually.
Suite processes get a 10-minute timeout unless the workload sets
`timeoutMs` or `bench.timeoutMs` is set (the workload's own wins).

### Caching

Command workloads are cached under `outDir`, keyed on the workload id,
the sampling settings, the Bun and ostia versions,
and the contents of the files matched by `inputs`:

- no `inputs` field: never cached, always reruns;
- `inputs: []`: depends on nothing, cached until the command
  or settings change;
- `inputs: ["src/**/*.ts", "/abs/path/data.bin"]`: reused
  while the matched files' contents are unchanged.
  Absolute paths work.
  Globs match dotfiles, but wildcards skip `node_modules`,
  `.git` and `.ostia/ab` (`ostia ab`'s base trees)
  unless the pattern names them.

A function-form `prepare` hook makes a workload uncacheable.
`suites` workloads always run.
`--full` ignores the cache.

### Failures and missing baselines

Exit codes: `0` pass, `1` a workload regressed, `2` a harness error:
no config or no workloads (`config-missing`),
an unloadable config (`config-invalid`),
no baseline file or a baseline mismatch (`baseline-missing`),
an unreadable baseline file (`document-load-failed`),
a suite failure (`spawn-failed`), a `suites` glob that matches no files
or any other bad input (`invalid-flag`, as in `bench`),
or a command workload with a non-ignored non-zero exit
or no samples (`command-failed`, listed as `N failed` in the report).
A harness failure wins over a regression.
`130` is Ctrl-C.

Ctrl-C stops the run the way it stops `bench`:
in-flight trials and suite processes are killed,
no further workload starts, and the workloads that finished are exported
(`--export-json`, and the report unless `--quiet`) with an `aborted`
warning on the last one.
Nothing is compared, no baseline is saved,
and the interrupted run is never cached.

A configured workload with no row in the baseline is handled by
`onMissingBaseline`: unset, the run fails only when *every* configured
workload is missing (a stale or wrong baseline) and otherwise lists the
missing ones as skipped; `"fail"` always fails on a mismatch;
`"warn"` never does.

`ci` measures the noise floor once per invocation
and stamps it on the candidate document,
so the threshold widening in [statistics.md](statistics.md) applies to
`ci` too.
`noiseCheck: false` in the config or `--no-noise-check` skips it.

## `ostia baseline`

```
ostia baseline save [name]
ostia baseline list
ostia baseline show <name> [report flags]
```

Every subcommand takes `--config PATH`.
`save` measures every configured workload through the same code path as
`ci` (no comparison), always fresh (it never reuses a cached `ci` run),
and writes `<baselineDir>/<name>.json`
(default name: the config's `baseline` field, or `main`).
`list` takes no arguments and prints each saved baseline's name,
workload count, creation date, ostia version and git state;
a file it can't read exits 2 with `document-load-failed`.
`show` renders one like `ostia report`
and takes the same `--format`/`--measurement`/`--out-dir` flags
(with the same restriction to the visualization formats);
a name with no file is `baseline-missing`, as in `ci`.

A name must match `/^[A-Za-z0-9._-]+$/` and can't start with `-`,
so a mistyped flag is an error rather than a filename.

### Workflow

```sh
git checkout main
ostia baseline save          # -> .ostia/baselines/main.json

git checkout -b my-opt
# ... change code ...
ostia ci
```

Baselines live outside `node_modules` so they survive reinstalls
and branch switches; they don't need to be committed.
Re-save only when you accept a new floor.
Saving on the branch you're testing compares that branch with itself.

`ostia ci --save-baseline` folds the re-save into the gate:
after a pass, the run it measured becomes the baseline.
This suits a CI job that gates every merge to a trunk branch.
A baseline is always fresh measurements,
so `--save-baseline` implies `--full`: every workload is measured again,
whatever is cached.

Any document works as a baseline, including one from `ostia time`:

```sh
ostia time --export-json .ostia/baselines/main.json "bun bench.ts"
ostia ci
```

Workload ids don't include the working directory,
so a baseline saved in one checkout matches runs from another;
see [document-schema.md](document-schema.md#workload-ids).

## Names and defaults across commands

An option that means the same thing has the same name everywhere:
the CLI flag is its kebab-case form
(`timeoutMs` is `--timeout`, `outDir` is `--out-dir`, `cpuIntervalUs` is
`--cpu-interval`), and the config key and library option are identical.
The defaults differ on purpose where the commands measure
different things:

| Setting | `time` | `bench` / `ci` suites | `ab` |
|---|---|---|---|
| Sampling budget (`--budget`) | 3000ms | 500ms | none: `--rounds` (15) of ~10ms batches |
| Minimum trials (`--min-samples`) | 10 | cost-aware, up to 20 | n/a |
| `--cpu-interval` | 1000µs | 100µs | n/a |
| `--timeout` | none (`ci`: 10 minutes) | none (`ci`: 10 minutes) | none |
| Regression threshold | `ci`/`compare`: `thresholds.timingPct` 5%, plus a CI and p-value | same | `--threshold` 10% on the median ratio, plus `--confirm` repeats |
| Noise floor | widens `compare`/`ci` thresholds | same | measured, doesn't widen (pairing cancels drift) |

`ab`'s `--threshold` (`thresholdPct`)
and the config's `thresholds.timingPct` are different gates,
not two spellings of one: the first flags a per-task median ratio within
one paired process, the second tests two separately measured documents.
