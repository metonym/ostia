import { processEnv } from "../config/env.ts";
import { agentVariableOf } from "../terminal.ts";

type Env = Readonly<Record<string, string | undefined>>;

function asksForFormat(argv: readonly string[]): boolean {
  return argv.some(
    (arg) =>
      arg === "--format" ||
      arg.startsWith("--format=") ||
      arg === "--json" ||
      arg.startsWith("--json="),
  );
}

// `argv` with the format to use when its own flags, those before a `--`,
// name none: `OSTIA_FORMAT` when
// set, else `concise` for a coding agent, with a line saying so, so a
// person reading the agent's log knows why the table is missing.
export function withDefaultFormat(
  argv: readonly string[],
  env: Env = processEnv(),
): { argv: string[]; notice?: string } {
  const end = argv.indexOf("--");
  const own = end === -1 ? argv : argv.slice(0, end);
  if (asksForFormat(own)) return { argv: [...argv] };
  const withFormat = (format: string) => [
    ...own,
    "--format",
    format,
    ...argv.slice(own.length),
  ];
  const chosen = env.OSTIA_FORMAT;
  if (chosen !== undefined && chosen !== "") {
    return { argv: withFormat(chosen) };
  }
  const agent = agentVariableOf(env);
  if (agent === undefined) return { argv: [...argv] };
  return {
    argv: withFormat("concise"),
    notice: `ostia: ${agent} is set, so --format concise; pass --format or set OSTIA_FORMAT for another.\n`,
  };
}
