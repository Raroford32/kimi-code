import { type BashSyntaxNode, type IBashParserService, normalizeBashCommandName } from '#/app/bashParser/bashParser';

const PARSE_OPTIONS = { timeoutMs: 500, maxNodes: 10_000 } as const;
const LONGEST_KIND = 80;
const DEEPEST_SCRIPT = 3;

const SMALL_PROGRAMS = new Set([
  '.', ':', '[', 'awk', 'basename', 'cat', 'cd', 'chmod', 'chown', 'cmp', 'cp', 'cut', 'date', 'df', 'diff', 'dirname', 'du', 'echo', 'egrep', 'exit', 'export', 'expr',
  'false', 'fgrep', 'file', 'find', 'grep', 'head', 'hostname', 'id', 'jq', 'kill', 'ln', 'ls', 'mkdir', 'mktemp', 'mv', 'nl', 'pgrep', 'pkill', 'popd', 'printf', 'ps',
  'pushd', 'pwd', 'read', 'readlink', 'realpath', 'rg', 'rm', 'rmdir', 'sed', 'seq', 'set', 'sleep', 'source', 'stat', 'tail', 'tee', 'test', 'touch', 'tr', 'tree', 'true',
  'type', 'ulimit', 'umask', 'uname', 'uniq', 'unset', 'wait', 'wc', 'which', 'whoami',
]);

const SHELL = /^(?:ba|da|z)?sh$/;
const SCRIPT_FLAG = /^-[a-z]*c$/;
const INTERPRETER = /^(?:bash|bun|deno|java|lua|node|nodejs|perl|php|python|ruby|sh|ts-node|tsx|zsh)[\d.]*$/;
const RUNNER = /^(?:dlx|exec|run|x)$/;
const WORD = /^[a-z][\w:-]*$/i;

// They start the program that their arguments name, after options, durations and variables.
const LAUNCHER = /^(?:command|env|exec|ionice|nice|nohup|setsid|stdbuf|sudo|time|timeout|xargs)$/;
const LAUNCHER_ARGUMENT = /^(?:-.*|\d+(?:\.\d+)?[smhd]?|\w+=.*)$/s;

export interface CommandKinds {
  readonly kinds: readonly string[];
  /** The command runs only programs that need little memory and CPU time. */
  readonly small: boolean;
}

/**
 * The programs that a command runs, each with the word that decides what it does, such as `cargo build`, `npm run test`
 * or `python3 train.py`. Commands of the same kind take similar amounts of memory. Small programs, such as the `cd` before
 * a build, count only when there is nothing else.
 */
export function commandKinds(parser: IBashParserService, command: string): CommandKinds {
  const kinds = kindsIn(parser, command, DEEPEST_SCRIPT);
  if (kinds === undefined || kinds.length === 0) return { kinds: [command.slice(0, LONGEST_KIND)], small: false };
  const others = kinds.filter((kind) => !SMALL_PROGRAMS.has(kind));
  return others.length === 0 ? { kinds, small: true } : { kinds: others, small: false };
}

function kindsIn(parser: IBashParserService, command: string, depth: number): readonly string[] | undefined {
  const parsed = parser.parse(command, PARSE_OPTIONS);
  if (!parsed.ok) return undefined;
  const kinds = new Set<string>();
  const visit = (node: BashSyntaxNode): void => {
    if (node.type === 'command') for (const kind of kindsOf(parser, node, depth)) kinds.add(kind.slice(0, LONGEST_KIND));
    for (const child of node.children) visit(child);
  };
  visit(parsed.root);
  return [...kinds];
}

function kindsOf(parser: IBashParserService, command: BashSyntaxNode, depth: number): readonly string[] {
  const start = command.children.findIndex(({ type }) => type === 'command_name');
  let [name = '', ...args] = command.children.slice(Math.max(0, start)).filter(({ isNamed }) => isNamed).map(({ text }) => text);
  while (LAUNCHER.test(normalizeBashCommandName(name))) {
    const next = args.findIndex((arg) => !LAUNCHER_ARGUMENT.test(arg));
    if (next < 0) break;
    [name = '', ...args] = args.slice(next);
  }
  const program = normalizeBashCommandName(name);
  if (SMALL_PROGRAMS.has(program)) return [program];
  const script = SHELL.test(program) ? args[args.findIndex((arg) => SCRIPT_FLAG.test(arg)) + 1] : undefined;
  if (script !== undefined && depth > 0 && /^(["']).*\1$/s.test(script)) return kindsIn(parser, script.slice(1, -1), depth - 1) ?? [program];
  const words = INTERPRETER.test(program)
    ? args.filter((arg) => !arg.startsWith('-')).slice(0, 1)
    : args.filter((arg) => WORD.test(arg)).slice(0, 2);
  return [[program, ...(RUNNER.test(words[0] ?? '') ? words : words.slice(0, 1))].join(' ')];
}
