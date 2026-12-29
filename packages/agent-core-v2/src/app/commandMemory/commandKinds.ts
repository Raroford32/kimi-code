import { type BashSyntaxNode, type IBashParserService, normalizeBashCommandName } from '#/app/bashParser/bashParser';

const PARSE_OPTIONS = { timeoutMs: 500, maxNodes: 10_000 } as const;
const LONGEST_KIND = 80;

const INTERPRETER = /^(?:bash|bun|deno|java|lua|node|nodejs|perl|php|python|ruby|sh|ts-node|tsx|zsh)[\d.]*$/;
const RUNNER = /^(?:dlx|exec|run|x)$/;
const WORD = /^[a-z][\w:-]*$/i;

/**
 * The programs that a command runs, each with the word that decides what it does, such as `cargo build`, `npm run test`
 * or `python3 train.py`. Commands of the same kind take similar amounts of memory.
 */
export function commandKinds(parser: IBashParserService, command: string): readonly string[] {
  const parsed = parser.parse(command, PARSE_OPTIONS);
  if (!parsed.ok) return [command.slice(0, LONGEST_KIND)];
  const kinds = new Set<string>();
  const visit = (node: BashSyntaxNode): void => {
    if (node.type === 'command') kinds.add(kindOf(node).slice(0, LONGEST_KIND));
    for (const child of node.children) visit(child);
  };
  visit(parsed.root);
  return [...kinds];
}

function kindOf(command: BashSyntaxNode): string {
  const start = command.children.findIndex(({ type }) => type === 'command_name');
  const [name = '', ...args] = command.children.slice(Math.max(0, start)).filter(({ isNamed }) => isNamed).map(({ text }) => text);
  const program = normalizeBashCommandName(name);
  const words = INTERPRETER.test(program)
    ? args.filter((arg) => !arg.startsWith('-')).slice(0, 1)
    : args.filter((arg) => WORD.test(arg)).slice(0, 2);
  return [program, ...(RUNNER.test(words[0] ?? '') ? words : words.slice(0, 1))].join(' ');
}
