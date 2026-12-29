import { type BashSyntaxNode, type IBashParserService, normalizeBashCommandName } from '#/app/bashParser/bashParser';

const PARSE_OPTIONS = { timeoutMs: 500, maxNodes: 10_000 } as const;
const LONGEST_KIND = 80;

const BUILTINS = new Set([
  ':', '[', 'alias', 'cd', 'declare', 'echo', 'exit', 'export', 'false', 'local', 'popd', 'printf', 'pushd', 'pwd',
  'read', 'return', 'set', 'shift', 'test', 'trap', 'true', 'type', 'ulimit', 'umask', 'unset', 'wait',
]);
const WRAPPERS = new Set(['command', 'env', 'exec', 'nice', 'nohup', 'setsid', 'stdbuf', 'sudo', 'time', 'timeout', 'xargs']);
const WRAPPER_ARGUMENT = /^[-\d]|=/;
const INTERPRETER = /^(?:bash|bun|deno|java|lua|node|nodejs|perl|php|python|ruby|sh|ts-node|tsx|zsh)[\d.]*$/;
const INLINE_CODE = /^(?:-|-[a-z]*[cep]|--eval|--print)$/;
const WORD = /^[a-z][\w:-]*$/i;
const RUNNER = /^(?:dlx|exec|run|x)$/;

/**
 * The programs that a command runs, each with the word that decides what it does, such as `pnpm test`, `npm run build`
 * or `python3 train.py`. Commands of the same kind take similar amounts of memory.
 */
export function commandKinds(parser: IBashParserService, command: string): readonly string[] {
  const parsed = parser.parse(command, PARSE_OPTIONS);
  if (!parsed.ok) return [command.slice(0, LONGEST_KIND)];
  const kinds = new Set<string>();
  const visit = (node: BashSyntaxNode): void => {
    const kind = node.type === 'command' ? kindOf(node) : undefined;
    if (kind !== undefined) kinds.add(kind.slice(0, LONGEST_KIND));
    for (const child of node.children) visit(child);
  };
  visit(parsed.root);
  return [...kinds];
}

function kindOf(command: BashSyntaxNode): string | undefined {
  const [first, ...args] = unwrapped(wordsOf(command));
  if (first === undefined) return undefined;
  const program = normalizeBashCommandName(first);
  if (BUILTINS.has(program)) return undefined;
  if (INTERPRETER.test(program)) {
    const script = args.find((arg) => !arg.startsWith('-') || INLINE_CODE.test(arg));
    return script === undefined ? program : `${program} ${script}`;
  }
  const [word, next] = args.filter((arg) => WORD.test(arg));
  if (word === undefined) return program;
  return RUNNER.test(word) && next !== undefined ? `${program} ${word} ${next}` : `${program} ${word}`;
}

function wordsOf(command: BashSyntaxNode): readonly string[] {
  const start = command.children.findIndex(({ type }) => type === 'command_name');
  return start < 0 ? [] : command.children.slice(start).filter(({ isNamed }) => isNamed).map(({ text }) => text);
}

function unwrapped(words: readonly string[]): readonly string[] {
  if (words[0] === undefined || !WRAPPERS.has(normalizeBashCommandName(words[0]))) return words;
  const wrapped = words.findIndex((word, index) => index > 0 && !WRAPPER_ARGUMENT.test(word));
  return wrapped < 0 ? words : unwrapped(words.slice(wrapped));
}
