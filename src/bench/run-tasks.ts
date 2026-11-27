import { heapSize } from "bun:jsc";

import {
  configFingerprint,
  createDocument,
  makeEntryWorkload,
  makeInstrumentedMeasurement,
  makeTimingMeasurement,
} from "../ir/document.ts";
import type { Measurement, ProfileDocument, Workload } from "../ir/types.ts";
import { measureAllocPerOp } from "../measure/alloc.ts";
import {
  captureTaskCpuProfile,
  DEFAULT_TASK_CPU_INTERVAL_US,
} from "../measure/cpu.ts";
import { stampDrift } from "../measure/environment.ts";
import {
  type InprocessTimingOptions,
  measureTask,
} from "../measure/inprocess.ts";
import {
  formerTaskIds,
  groupEdges,
  type RegisteredTask,
  runGroupHooks,
  taskAlloc,
  taskCpu,
  taskGc,
  taskId as taskIdOf,
} from "./registry.ts";
import { captureRunEnvironment } from "./support.ts";

export interface MeasureTasksOpts extends InprocessTimingOptions {
  /**
   * Suite-wide default for capturing an extra `phase: "cpu"` measurement per
   * task (task/group `cpu` still wins). */
  cpu?: boolean;
  /** `cpu`'s sampling interval, µs (default: 100). */
  cpuIntervalUs?: number;
  /**
   * Suite-wide default for capturing an extra `phase: "memstats"`
   * measurement per task (task/group `alloc` still wins). */
  alloc?: boolean;
  /** Stamped onto every workload: it ran in a subprocess dedicated to it. */
  markIsolated?: boolean;
  /**
   * Measure this machine's noise floor before the first task (default:
   * true) and stamp it on the document as `environment`. */
  noiseCheck?: boolean;
}

// Shared by every runner so a task has the same id under `bench()`
// and `ab()`.
export function taskWorkload(
  suiteFile: string,
  t: RegisteredTask,
  isolated?: boolean,
): Workload {
  const id = taskIdOf(t);
  const params = t.params !== undefined && { params: t.params };
  const formerIds = formerTaskIds(t).map(
    (former) => makeEntryWorkload(suiteFile, former, { ...params }).id,
  );
  const description = t.opts?.description;
  return makeEntryWorkload(suiteFile, id, {
    label: id,
    ...(formerIds.length > 0 && { formerIds }),
    ...(t.baseline !== undefined && { baseline: t.baseline }),
    ...(t.groupName !== undefined && { group: t.groupName }),
    ...(description !== undefined && { description }),
    ...(t.groupDescription !== undefined && {
      groupDescription: t.groupDescription,
    }),
    ...(isolated !== undefined && { isolated }),
    ...params,
    ...(t.skipped !== undefined && { skipped: t.skipped }),
  });
}

/**
 * Sent before each task is measured, for a progress line. `task` counts
 * the measured tasks from 1; skipped ones aren't counted. */
export interface TaskProgress {
  task: number;
  tasks: number;
  label: string;
}

// One file a task, from 0, since a runner killed mid-write must leave the
// tasks before it whole.
export const partPath = (outputPath: string, n: number): string =>
  `${outputPath}.${n}.part`;

/** A task that finished, measured or skipped, and what it measured. */
export interface MeasuredTask {
  workload: Workload;
  measurements: Measurement[];
}

// The caller has already selected `tasks` and handled isolation, so
// neither happens here.
export async function measureTasks(
  suiteFile: string,
  tasks: readonly RegisteredTask[],
  opts: MeasureTasksOpts,
  onTask?: (progress: TaskProgress) => void,
  onMeasured?: (task: MeasuredTask) => void,
): Promise<ProfileDocument> {
  const willMeasure = tasks.some((t) => !t.skipped);
  const { environment, noiseWarning } = captureRunEnvironment(
    willMeasure ? opts.noiseCheck : false,
  );
  const edges = groupEdges(tasks);

  const workloads: Workload[] = [];
  const measurements: Measurement[] = [];
  const measuredCount = tasks.filter((t) => !t.skipped).length;
  let started = 0;
  for (const [idx, t] of tasks.entries()) {
    const workload = taskWorkload(suiteFile, t, opts.markIsolated);
    workloads.push(workload);
    const firstOwn = measurements.length;

    if (t.skipped) {
      onMeasured?.({ workload, measurements: [] });
      continue;
    }
    started++;
    onTask?.({ task: started, tasks: measuredCount, label: taskIdOf(t) });

    const { enter, leave } = edges(idx);
    await runGroupHooks(t, "before", enter);
    if (t.opts?.before) await t.opts.before();

    // Per-task options win; the fingerprint is per task so two runs only
    // compare like-for-like when measured under the same effective settings.
    const budgetMs = t.opts?.budgetMs ?? opts.budgetMs;
    const samples = t.opts?.samples ?? opts.samples;
    const minSamples = t.opts?.minSamples ?? opts.minSamples;
    const taskOpts: InprocessTimingOptions = {
      ...(budgetMs !== undefined && { budgetMs }),
      ...(samples !== undefined && { samples }),
      ...(minSamples !== undefined && { minSamples }),
      ...(opts.warmup !== undefined && { warmup: opts.warmup }),
      gc: taskGc(t, opts.gc ?? false),
    };
    // The heap as of its last GC, never forcing one: a forced GC would
    // change the timing it brackets.
    const heapBefore = heapSize();
    const result = await measureTask(t.fn, taskOpts);
    const heapAfter = heapSize();
    measurements.push(
      makeTimingMeasurement({
        workload,
        heapUsed: { beforeBytes: heapBefore, afterBytes: heapAfter },
        configFingerprint: configFingerprint({
          budgetMs: taskOpts.budgetMs ?? null,
          samples: taskOpts.samples ?? null,
          minSamples: taskOpts.minSamples ?? null,
          gc: taskOpts.gc ?? false,
        }),
        trials: result.trials,
        timing: result.timing,
        ...(result.instructions && { instructions: result.instructions }),
        warnings:
          noiseWarning && measurements.length === 0
            ? [...result.warnings, noiseWarning]
            : result.warnings,
      }),
    );

    if (taskCpu(t, opts.cpu ?? false)) {
      const intervalUs = opts.cpuIntervalUs ?? DEFAULT_TASK_CPU_INTERVAL_US;
      const cpuResult = await captureTaskCpuProfile(t.fn, { intervalUs });
      measurements.push(
        makeInstrumentedMeasurement({
          workload,
          phase: "cpu",
          configFingerprint: configFingerprint({ cpu: true, intervalUs }),
          diagnosticWallNs: cpuResult.diagnosticWallNs,
          cpu: cpuResult.cpu,
          jit: cpuResult.jit,
          warnings: cpuResult.warnings,
          artifacts: [],
        }),
      );
    }
    if (taskAlloc(t, opts.alloc ?? false)) {
      const allocResult = await measureAllocPerOp(t.fn);
      measurements.push(
        makeInstrumentedMeasurement({
          workload,
          phase: "memstats",
          configFingerprint: configFingerprint({ alloc: true }),
          diagnosticWallNs: allocResult.diagnosticWallNs,
          memory: allocResult.memory,
          warnings: [],
          artifacts: [],
        }),
      );
    }

    if (t.opts?.after) await t.opts.after();
    await runGroupHooks(t, "after", leave);
    onMeasured?.({ workload, measurements: measurements.slice(firstOwn) });
  }

  stampDrift(environment);
  return createDocument(workloads, measurements, environment);
}
