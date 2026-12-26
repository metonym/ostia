# Machine-readable output

`--format events` is a line protocol for scripts
and LLM agents (`minimal`, its name until 0.5.0, still works):
one JSON object per line on stdout, nothing else.
Without `--format`, an agent gets `concise` text instead,
so a script that parses the output asks for `events` by name.
It drops the raw sample arrays and prose that make a full
`ProfileDocument` large.
It works on `time`, `bench`, `ab`, `compare`, `ci`,
`report` and `baseline show`.

```sh
ostia time --samples 10 "bun a.ts" --format events
ostia bench bench/*.ts --format events
ostia ab bench/*.ts --base origin/main --format events
ostia compare before.json after.json --format events
ostia ci --format events; echo $?
```

`ostia ab` can run for many minutes.
Add `--progress` to see where it is:
it writes
`[ab] suite 4/13 bench/search.bench.ts · task 3/7 search/regex` lines to
stderr, never stdout, so the protocol stays clean.
Without the flag, progress only shows when stderr is a terminal.

The TypeScript type for a parsed line is exported as `MinimalEvent`;
narrow on `event`.

```ts
import type { MinimalEvent } from "ostia"

const events = stdout.trim().split("\n").map((l) => JSON.parse(l) as MinimalEvent)
const regressed = events.some((e) => e.event === "run" && e.delta?.verdict === "regressed")
```

## Versioning

Every line carries `protocolVersion: 2` (`MINIMAL_PROTOCOL_VERSION`).
Within version 2, keys are only added, never renamed or removed,
so a consumer that reads the fields it knows keeps working.
Version 2 renamed `paired.p25`/`paired.p75` (`ab` runs) to
`ratioP25`/`ratioP75`, so they can't be mistaken for the ns percentiles
`p75`/`p99`, and added `"error"` to the `summary` `verdict` values
(it was `"fail"` for every non-zero exit code).
`run` lines also carry the document's `schemaVersion` (currently 2).

## Events

### `run`

One per timing measurement, for every command;
for `ab`, one per paired task, with the candidate's stats.
Times are in nanoseconds (`unit: "ns"`),
rounded to 6 significant digits.

| Field | Present | Meaning |
|---|---|---|
| `workloadId` | always | Join key to `Workload.id`; stable across runs of the same workload. |
| `task` | always | Display name: the workload's label (the `group/name` task id for `bench` tasks), else its command line, else its task id. |
| `group`, `description`, `groupDescription`, `params` | when set | From `group()`/`task()`/`sweep()`. |
| `skipped` | skipped tasks | `true` for `task.skip()`; no stats fields follow. |
| `threw` | `ab`, a task that threw | `{ side, message, repeat? }`: `side` is `"base"`, `"cand"` or `"both"`, `message` the error's first lines, and `repeat` (from 1) is set when it threw in a confirmation repeat. No stats or `paired` follow. |
| `unit` | measured | `"ns"`. |
| `samples` | measured, or `0` | Number of timing samples. `0`, with no other stats fields, when every trial timed out or missed the `--time-source` pattern; `warnings` says which. |
| `batch` | always | Calls per timed trial for batched in-process tasks; 1 otherwise. |
| `mean`, `median`, `stddev`, `min`, `max` | measured | Per-call statistics. |
| `stddevPct` | measured | `stddev / mean` in percent. |
| `p75`, `p99`, `mad` | measured | 75th and 99th percentile; median absolute deviation. |
| `userNs`, `systemNs` | subprocess commands | Median user / system CPU time per trial. |
| `retainedBytesPerOp` | `--alloc` | Heap each call keeps alive after a full GC, whole bytes. |
| `peakBytes` | `--peak-mem` | How far the task's first call raised RSS, bytes (median of 3 fresh processes). A `peak-hidden` warning says when it may read low. |
| `instructions` | in-process tasks, where the machine counts them | Median instructions retired per call, on the thread that ran the task; for `ab`, the candidate's. |
| `relative` | 2+ runs | Median over the group's reference (its `baseline: true` task, else its fastest). Absent when that median is 0. |
| `baseline` | when set | `true` for the group's reference task. |
| `noiseFloorPct` | noise check ran | The machine's noise floor for this document. |
| `warnings` | always | `[{ code, data? }]`: the measurement's warnings, plus CPU-capture, memory and comparison warnings for the same workload. Codes are listed in [document-schema.md](document-schema.md#warnings). |
| `delta` | `compare`/`ci` | See below. |
| `paired` | `ab` | See below. |

`delta`:

| Field | Meaning |
|---|---|
| `baseMedian` | The base's median, ns; the line's own `median` is the candidate's. |
| `medianPct`, `meanPct` | Change of the candidate against the baseline, percent. |
| `verdict` | `"regressed"`, `"improved"` or `"unchanged"` (timing only). |
| `pass` | `false` when the comparison failed, including on CPU frame or heap type thresholds. |
| `ci95` | 95% bootstrap CI on the median change, percent. Absent for thin comparisons (<5 samples per side). |
| `pValue` | Mann-Whitney p-value. Same absence rule. |
| `effectiveTimingPct` | The threshold actually applied, after noise-floor and drift widening. |
| `matched` | Always `true`. |
| `renamedFrom` | The base task's name, when it was matched through the task's `aliases`. |

`paired` (`ab` only; ratios are candidate/base, so above 1 is slower):

| Field | Meaning |
|---|---|
| `baseMedian` | The base side's median per-call time, ns. |
| `medianRatio`, `ratioP25`, `ratioP75` | Median and quartiles of the per-round time ratios. |
| `rounds` | Rounds measured. |
| `verdict` | `"regressed"`, `"improved"` or `"unchanged"`, after confirmation. |
| `flagged` | What the first process saw, when it crossed the threshold. |
| `confirmed` | With `flagged`: whether every fresh-process repeat flagged the same way. |
| `repeats` | With `flagged`: each repeat's median ratio, by the summary's `metric`. |
| `instructions` | Where the machine counts them: `{ baseMedian, medianRatio, ratioP25, ratioP75 }`, the base's median instructions per call and the per-round instruction ratios. The `run` line's `instructions` is the candidate's. |
| `sameOutput` | Whether the first call returned deep-equal values on both sides. |
| `suiteChanged` | `true` when the suite file differs from the base's copy. With `sameOutput: false`, the task is not comparable: `verdict` is `"unchanged"` and it's left out of `geomeanPct`. |
| `retained` | `--alloc`: `{ base, cand, verdict, floor }`, retained heap per call on each side, bytes, each the median of 3 fresh processes. `verdict` is `"regressed"`, `"improved"` or `"unchanged"`; `floor` is the smallest change that counts. The `run` line's `retainedBytesPerOp` is `cand`. |
| `peak` | `--peak-mem`: the same shape, for each side's first-call RSS rise. The `run` line's `peakBytes` is `cand`. |

### `unmatched`

`compare`/`ci`/`ab` only.
One per workload present in only one of the two documents.

```json
{"event":"unmatched","protocolVersion":2,"workloadId":"wl_…","task":"old-task","side":"base"}
```

### `summary`

`compare`/`ci`/`ab` only; always the last line.
Never emitted for `time`, `bench` or `report`.

| Field | Meaning |
|---|---|
| `command` | `"compare"`, `"ci"` or `"ab"`. |
| `matched`, `regressed`, `improved`, `unchanged` | Counts over matched workloads (timing verdicts; for `ab`, confirmed verdicts). |
| `unmatched` | Count of `unmatched` events. |
| `cached`, `executed`, `failed`, `missingBaseline` | `ci` only. `failed` counts harness failures. |
| `geomeanPct` | Geometric mean of candidate/base median ratios, as a signed percent; `null` when there were no timing comparisons. |
| `effectiveTimingPct` | Threshold after noise-floor and drift widening; for `ab`, `--threshold` as given. |
| `driftPct` | `compare`/`ci`, when both runs measured their noise floor: the machine drift added to the threshold. |
| `base` | `ab` only: `{ ref, sha }` the working tree was paired against. |
| `metric` | `ab` only: `"time"` or `"instructions"`, the ratios that verdicts and `geomeanPct` judge. |
| `geomeanThresholdPct` | `ab` only: the run fails when `geomeanPct` exceeds it. |
| `unconfirmed` | `ab` only: flagged in the first process, not reproduced by the repeats; counted in `unchanged`. |
| `outputDiffers` | `ab` only: tasks whose first call returned different values on each side. |
| `notComparable` | `ab` only: tasks whose suite file and output both changed; counted in `unchanged`, left out of `geomeanPct`. |
| `threw` | `ab` only: tasks that threw on either side, so weren't timed; not in `matched`. |
| `newSuites` | `ab` only, when any: suite files that don't exist at the base ref. Their tasks are `unmatched` with `side: "cand"`. |
| `memory` | `ab` only, with `--alloc` or `--peak-mem`: `{ thresholdPct, regressed, improved }`, tasks whose memory regressed (on either reading) or improved. A memory regression makes `verdict` `"fail"`. |
| `noiseFloorPct` | When the candidate document has one. |
| `baseline` | `ci` only: `{ name, path }`. |
| `git` | `{ base?, cand? }`, each `{ sha, branch, dirty }`, when available. |
| `exportedTo` | The `--export-json` path, when given. |
| `verdict` | `"pass"` when `exitCode` is 0, `"fail"` when it is 1 (a regression), `"error"` otherwise: exit 2 (harness error), 130 or 143 (cancelled), where no verdict was reached. |
| `exitCode` | The process's exit code. |

Example (`ostia ci --format events` after a regression):

```
{"event":"run","protocolVersion":2,"schemaVersion":2,"workloadId":"wl_11e8562f3622d528","task":"work","unit":"ns","samples":10,"batch":1,"mean":21012800,"median":20999900,"stddev":231456,"stddevPct":1.1015,"min":20664000,"max":21552300,"warnings":[{"code":"outliers-detected","data":{"mild":1,"severe":0}}],"p75":21086100,"p99":21517600,"mad":126625,"userNs":15519000,"systemNs":6015500,"noiseFloorPct":2.09286,"delta":{"medianPct":44.0989,"meanPct":43.9626,"verdict":"regressed","pass":false,"effectiveTimingPct":10,"matched":true,"ci95":[41.4394,45.5841],"pValue":0.000157103}}
{"event":"summary","protocolVersion":2,"command":"ci","matched":1,"regressed":1,"improved":0,"unchanged":0,"unmatched":0,"geomeanPct":44.098920968212305,"effectiveTimingPct":10,"verdict":"fail","exitCode":1,"cached":1,"executed":0,"failed":0,"missingBaseline":0,"baseline":{"name":"main","path":".ostia/baselines/main.json"},"noiseFloorPct":2.09286}
```

## Exit codes

The same across commands:

| Code | Meaning |
|---|---|
| `0` | Pass. |
| `1` | At least one workload failed its comparison (`compare`, `ci`), or a confirmed regression, a task that threw on the candidate side only, or the geomean over its threshold (`ab`). `time` and `bench` never return 1. |
| `2` | Harness error: the numbers couldn't be produced or compared. |
| `130` | Cancelled with Ctrl-C (`time`, `bench`, `ab`, `ci`). |
| `143` | Stopped by `SIGTERM`, as Ctrl-C stops it. |

`--help` exits 0; a missing required argument is a usage error
(`invalid-flag`), exit 2.

## Errors

On exit 2, stderr gets a prose message.
When stderr is not a TTY, or `--format` is `events`,
`json` or `jsonl` (or `--json`), one more line follows it as the last
line of stderr:

```json
{"event":"error","protocolVersion":2,"code":"command-failed","message":"One or more commands failed to produce a clean measurement; see the report above for details."}
```

`message` is the first line of the prose message;
`data` is included when there is structured detail.
stdout stays pure JSON for the machine formats.

With `--format json` (or `--json`), stdout gets the error too,
as its one document, so `JSON.parse(stdout)` succeeds
unless `--quiet` left it empty:

```json
{"schemaVersion":2,"ok":false,"error":{"kind":"invalid-flag","message":"ostia time needs a command to time. Run \"ostia time --help\"."}}
```

`error.kind` is the `code` below, and `message`
and `data` are the error line's.
A run that printed its document before it failed
(`time` with a failing command) adds no second one;
the line on stderr still says why.

| `code` | Cause |
|---|---|
| `invalid-flag` | Unknown flag or subcommand, bad flag value, bad `--time-source` regex, wrong number of `--prepare` hooks, invalid baseline name, a surplus positional or a flag with nothing to act on (`--time-unit` without `--time-source`, `report --out-dir` with a non-visualization format), a `suites` glob in `ci` that matches no files, `ab` outside a git repository or with a `--base` that isn't a commit. |
| `config-missing` | No `ostia.config.ts`/`ostia.config.json` (or the file named by `--config`), or no `workloads` (`ci`, `baseline`). |
| `config-invalid` | The config file can't be loaded: invalid JSON, an `ostia.config.ts` that throws on import or has no default export, a renamed field (e.g. `runs`, now `samples`), or a value of the wrong type (the message names the key). |
| `baseline-missing` | No baseline file (`ci`, `baseline show`), or the baseline doesn't cover the configured workloads (`onMissingBaseline`). |
| `no-matches` | `compare` found no workload id in both documents; `ab` found no task on both sides. |
| `spawn-failed` | A run threw: a command couldn't start, a `prepare` hook failed or timed out, a suite failed or timed out. |
| `suite-failed` | `ab`: one side's suite failed outside any task: it threw on import, registered no tasks, or a task threw while its memory was measured. `data.side` is `"base"` or `"cand"`. |
| `command-failed` | A command had a non-ignored non-zero exit (`time`, `ci`), or produced no samples for another reason; an `ab` setup command (`--base-setup`) failed. |
| `timeout` | `time`: a command produced no samples because its trials timed out. |
| `time-source-no-match` | `time`: a command produced no samples because no trial's output matched `--time-source`. |
| `document-load-failed` | `compare`, `report` or `baseline list` couldn't read a document (missing file, invalid JSON, unsupported schema version). |
| `no-cpu-evidence` | A visualization format was requested for a document with no CPU measurement. |
| `internal` | An unexpected error (a bug in ostia); the message carries the stack. |

## `--format jsonl`

For the full document rather than the condensed protocol:
a `kind: "document"` header line (the document minus `measurements`),
then one `kind: "measurement"` line per measurement,
including raw samples and trials.

## `--format json`

The whole document, byte-identical to what `--export-json` writes.
Schema: [document-schema.md](document-schema.md).
