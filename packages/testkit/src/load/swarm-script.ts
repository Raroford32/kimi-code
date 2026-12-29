export interface SwarmMemberProfile {
  readonly toolSteps: number;
  readonly firstTokenMs: number;
  readonly deltasPerStep: number;
  readonly deltaChars: number;
  readonly deltaIntervalMs: number;
  readonly reportChars: number;
  readonly command: { readonly lines: number; readonly lineBytes: number; readonly intervalMs: number };
  readonly log: { readonly every: number; readonly bytes: number; readonly lineBytes: number; readonly intervalMs: number };
}

export const STANDARD_MEMBER: SwarmMemberProfile = {
  toolSteps: 9,
  firstTokenMs: 1_000,
  deltasPerStep: 150,
  deltaChars: 10,
  deltaIntervalMs: 40,
  reportChars: 2_048,
  command: { lines: 160, lineBytes: 200, intervalMs: 25 },
  log: { every: 32, bytes: 8 * 1024 * 1024, lineBytes: 256, intervalMs: 0.2 },
};

export interface SwarmPlan {
  readonly round: number;
  readonly pass: number;
  readonly members: number;
  readonly resume?: readonly string[];
}

export interface MemberTag {
  readonly round: number;
  readonly index: number;
  readonly pass: number;
}

export interface ModelMessage {
  readonly role?: unknown;
  readonly content?: unknown;
}

export interface ReplyFrames {
  readonly frames: readonly string[];
  readonly firstFrameMs: number;
  readonly intervalMs: number;
  readonly report: boolean;
}

interface CallSpec {
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export const LOAD_COMMAND_SCRIPT = 'tools/verbose.pl';
export const LOAD_SOURCE_FILES = 32;

const PLAN_MARKER = 'SWARM-LOAD-PLAN ';
const TAG = /\bunit r(\d+)-m(\d+) pass (\d+)\b/;
const ARGUMENT_PIECE = 96;
const ARGUMENT_INTERVAL_MS = 5;
const WORDS = 'the module keeps one queue per agent and drains it before the next turn so a late event cannot reach a closed scope while the parent waits for every member to report what it found in the files it was given'.split(' ');

export const LOAD_COMMAND_SOURCE = [
  'use strict;',
  'use warnings;',
  'use Time::HiRes qw(usleep);',
  'my ($tag, $lines, $bytes, $interval) = @ARGV;',
  '$| = 1;',
  'for my $line (1 .. $lines) {',
  '  my $text = sprintf("[%s] line %06d ", $tag, $line);',
  '  print $text . ("." x ($bytes - length($text) - 1)) . "\\n";',
  '  usleep($interval * 1000) if $interval > 0;',
  '}',
  '',
].join('\n');

export function loadSourceFile(index: number): string {
  const lines = Array.from({ length: 180 }, (_, line) => `export const unit${index}_${line} = '${WORDS.slice(line % 8, (line % 8) + 8).join(' ')}';`);
  return `${lines.join('\n')}\n`;
}

export function memberItem(round: number, index: number): string {
  return `r${round}-m${index}`;
}

export function planPrompt(plan: SwarmPlan): string {
  return `Run the whole swarm and summarize it.\n${PLAN_MARKER}${JSON.stringify(plan)}`;
}

export function planOf(text: string): SwarmPlan | undefined {
  const start = text.lastIndexOf(PLAN_MARKER);
  if (start < 0) return undefined;
  const from = start + PLAN_MARKER.length;
  const end = text.indexOf('\n', from);
  return JSON.parse(text.slice(from, end < 0 ? undefined : end)) as SwarmPlan;
}

export function swarmArguments(plan: SwarmPlan): Readonly<Record<string, unknown>> {
  if (plan.resume !== undefined) {
    return {
      description: `Load round ${plan.round} pass ${plan.pass}`,
      resume_agent_ids: Object.fromEntries(
        plan.resume.map((agentId, index) => [agentId, `Continue unit ${memberItem(plan.round, index + 1)} pass ${plan.pass}: check it again and report.`]),
      ),
    };
  }
  return {
    description: `Load round ${plan.round}`,
    prompt_template: `Work on unit {{item}} pass ${plan.pass}: inspect it, run its checks and report what you found.`,
    items: Array.from({ length: plan.members }, (_, index) => memberItem(plan.round, index + 1)),
  };
}

export function messageText(message: ModelMessage): string {
  const { content } = message;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part: { readonly text?: unknown }) => (typeof part.text === 'string' ? part.text : '')).join('');
}

export function memberAt(messages: readonly ModelMessage[]): { readonly tag: MemberTag; readonly step: number } | undefined {
  let step = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === 'assistant') step += 1;
    if (message.role !== 'user') continue;
    const match = TAG.exec(messageText(message));
    if (match !== null) return { tag: { round: Number(match[1]), index: Number(match[2]), pass: Number(match[3]) }, step };
  }
  return undefined;
}

export function mainAt(messages: readonly ModelMessage[]): { readonly plan: SwarmPlan; readonly result?: string } | undefined {
  let result: string | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === 'tool') result ??= messageText(message);
    if (message.role !== 'user') continue;
    const plan = planOf(messageText(message));
    if (plan !== undefined) return { plan, result };
  }
  return undefined;
}

export function reportOf(tag: MemberTag, characters: number): string {
  const name = `${memberItem(tag.round, tag.index)} pass ${tag.pass}`;
  const head = `Report for unit ${name}: `;
  const tail = ` End of report for unit ${name}.`;
  return `${head}${filler(characters - head.length - tail.length, tag.index)}${tail}`;
}

export function printsLog(tag: MemberTag, profile: SwarmMemberProfile): boolean {
  return profile.log.every > 0 && (tag.index - 1) % profile.log.every === 0;
}

export function memberReply(tag: MemberTag, step: number, profile: SwarmMemberProfile): ReplyFrames {
  const shared = { firstFrameMs: jittered(profile.firstTokenMs, tag.index * 31 + step), intervalMs: profile.deltaIntervalMs };
  if (step >= profile.toolSteps) {
    return { ...shared, report: true, frames: textReply(pieces(reportOf(tag, profile.reportChars), profile.deltaChars)) };
  }
  const text = pieces(filler(profile.deltasPerStep * profile.deltaChars, tag.index + step), profile.deltaChars);
  const id = `${memberItem(tag.round, tag.index)}_p${tag.pass}_s${step}`;
  return { ...shared, report: false, frames: callReply(text, callsAt(tag, step, profile), id) };
}

export function mainReply(plan: SwarmPlan, result: string | undefined, id: string): ReplyFrames {
  if (result !== undefined) {
    return { frames: textReply(pieces(`Round ${plan.round} pass ${plan.pass} is done. ${filler(400, plan.round)}`, 12)), firstFrameMs: 200, intervalMs: 20, report: false };
  }
  return { frames: callReply(['Starting ', 'the swarm.'], [{ name: 'AgentSwarm', args: swarmArguments(plan) }], id), firstFrameMs: 200, intervalMs: ARGUMENT_INTERVAL_MS, report: false };
}

export function answerReply(text: string): ReplyFrames {
  return { frames: textReply([text]), firstFrameMs: 0, intervalMs: 0, report: false };
}

function callsAt(tag: MemberTag, step: number, profile: SwarmMemberProfile): readonly CallSpec[] {
  const name = memberItem(tag.round, tag.index);
  if (step % 2 === 0) {
    const log = printsLog(tag, profile) && step === 2;
    const { lineBytes, intervalMs } = log ? profile.log : profile.command;
    const lines = log ? Math.ceil(profile.log.bytes / profile.log.lineBytes) : profile.command.lines;
    return [{ name: 'Bash', args: { command: `perl ${LOAD_COMMAND_SCRIPT} ${name}-s${step} ${lines} ${lineBytes} ${intervalMs}`, description: `Run the checks of unit ${name}` } }];
  }
  const source = `src/unit-${(tag.index + step) % LOAD_SOURCE_FILES}.ts`;
  if (step % 4 === 1) {
    return [
      { name: 'Read', args: { path: source } },
      { name: 'Grep', args: { pattern: `unit${tag.index % LOAD_SOURCE_FILES}_1\\d\\b`, path: 'src', output_mode: 'content' } },
    ];
  }
  return [{ name: 'Write', args: { path: `notes/${name}-p${tag.pass}-s${step}.md`, content: `# ${name}\n\n${filler(600, tag.index)}\n` } }];
}

function textReply(text: readonly string[]): readonly string[] {
  return [...text.map((content, index) => chunk(index === 0 ? { role: 'assistant', content } : { content }, null)), ...ending('stop', text.length)];
}

function callReply(text: readonly string[], calls: readonly CallSpec[], id: string): readonly string[] {
  const thinking = Math.floor((text.length * 2) / 3);
  const frames = text.map((piece, index) => chunk({ ...(index === 0 ? { role: 'assistant' } : {}), ...(index < thinking ? { reasoning_content: piece } : { content: piece }) }, null));
  for (const [index, { name, args }] of calls.entries()) {
    frames.push(chunk({ tool_calls: [{ index, id: `call_${id}_${index}`, type: 'function', function: { name, arguments: '' } }] }, null));
    for (const piece of pieces(JSON.stringify(args), ARGUMENT_PIECE)) frames.push(chunk({ tool_calls: [{ index, function: { arguments: piece } }] }, null));
  }
  return [...frames, ...ending('tool_calls', frames.length)];
}

function ending(finish: string, completionTokens: number): readonly string[] {
  return [chunk({}, finish, { prompt_tokens: 20_000, completion_tokens: completionTokens * 3, total_tokens: 20_000 + completionTokens * 3 }), 'data: [DONE]\n\n'];
}

function chunk(delta: Readonly<Record<string, unknown>>, finish: string | null, usage?: Readonly<Record<string, number>>): string {
  return `data: ${JSON.stringify({ id: 'swarm-load', object: 'chat.completion.chunk', created: 0, model: 'testkit-model', choices: [{ index: 0, delta, finish_reason: finish }], usage })}\n\n`;
}

function pieces(text: string, size: number): string[] {
  return Array.from({ length: Math.ceil(text.length / size) }, (_, index) => text.slice(index * size, (index + 1) * size));
}

function filler(characters: number, seed: number): string {
  let text = '';
  for (let index = seed; text.length < characters; index += 1) text += `${WORDS[index % WORDS.length]!} `;
  return text.slice(0, Math.max(0, characters));
}

function jittered(ms: number, seed: number): number {
  return Math.round(ms * (0.5 + ((seed * 2_654_435_761) % 1_000) / 1_000));
}
