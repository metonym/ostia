import { processEnv } from "../config/env.ts";
import type { Warning } from "../ir/types.ts";
import { killSwitch } from "../spawn/index.ts";

// BUN_OPTIONS is split on whitespace; a backslash escapes a space or quote
// (Bun doesn't honour quoting, and a literal backslash can't
// be expressed).
function escapeBunOption(flag: string): string {
  return flag.replace(/[\s"']/g, "\\$&");
}

const JOINED_WITH_SPACE = /^(--[^=\s]+)=(.*\s.*)$/;

// compat: Bun splits `--flag=a\ b` at the escaped space, though it keeps
// `a\ b` whole, so such a value goes on its own. That form still breaks
// `bun test`, which reads it as a path, but only for a path with spaces.
function bunOptionTokens(flag: string): string[] {
  const joined = JOINED_WITH_SPACE.exec(flag);
  return joined ? [joined[1] ?? "", joined[2] ?? ""] : [flag];
}

export function withBunFlags(
  argv: string[],
  flags: string[],
  env: Record<string, string> | undefined,
): { argv: string[]; env: Record<string, string> | undefined } {
  const bin = argv[0];
  if (bin && /(^|[\\/])bun(\.exe)?$/.test(bin)) {
    return { argv: [bin, ...flags, ...argv.slice(1)], env };
  }
  // A wrapper script that eventually execs bun still picks the flags up.
  // Ours go last so they win over any the caller already set.
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...processEnv(), ...env })) {
    if (value !== undefined) merged[key] = value;
  }
  const ours = flags.flatMap(bunOptionTokens).map(escapeBunOption).join(" ");
  return {
    argv,
    env: {
      ...merged,
      BUN_OPTIONS: merged.BUN_OPTIONS ? `${merged.BUN_OPTIONS} ${ours}` : ours,
    },
  };
}

export interface ProfiledRunOptions {
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
  artifactDir: string;
  fileName: string;
  /** SIGKILLs the run after this many ms; it then has no profile. */
  timeoutMs?: number;
  /** Aborting SIGKILLs the run; the caller drops its result. */
  signal?: AbortSignal;
}

interface ProfiledRun {
  diagnosticWallNs: number;
  exitCode: number;
  artifactPath?: string;
  raw?: unknown;
  warnings: Warning[];
}

export async function runProfiled(
  opts: ProfiledRunOptions,
  flags: string[],
  artifact: { what: string; kind: string },
): Promise<ProfiledRun> {
  const artifactPath = `${opts.artifactDir}/${opts.fileName}`;
  const { argv, env } = withBunFlags(opts.argv, flags, opts.env);

  const kill = killSwitch(opts.timeoutMs, opts.signal);
  const start = Bun.nanoseconds();
  const proc = Bun.spawn(argv, {
    ...(opts.cwd !== undefined && { cwd: opts.cwd }),
    ...(env !== undefined && { env }),
    stdout: "ignore",
    stderr: "ignore",
    stdin: "ignore",
    ...kill.spawn,
  });
  const exitCode = await proc.exited;
  const diagnosticWallNs = Bun.nanoseconds() - start;

  if (kill.timedOut()) {
    return {
      diagnosticWallNs,
      exitCode,
      warnings: [
        {
          code: "timeout",
          message: `The ${artifact.kind} run timed out after ${opts.timeoutMs}ms, so it has no profile.`,
          data: { timeoutMs: opts.timeoutMs },
        },
      ],
    };
  }

  const file = Bun.file(artifactPath);
  if (!(await file.exists())) {
    return {
      diagnosticWallNs,
      exitCode,
      warnings: [
        {
          code: "artifact-missing",
          message: `Expected ${artifact.what} at ${artifactPath} after exit ${exitCode}, found nothing. For ${artifact.kind} capture, the command must run bun, itself or through a script.`,
          data: { artifactPath, argv: opts.argv },
        },
      ],
    };
  }
  return {
    diagnosticWallNs,
    exitCode,
    artifactPath,
    raw: await file.json(),
    warnings: [],
  };
}
