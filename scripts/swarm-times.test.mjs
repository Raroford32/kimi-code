import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const SCRIPT = fileURLToPath(new URL('./swarm-times.mjs', import.meta.url));
const NOON = Date.parse('2026-12-31T12:00:00Z');
const PRIVATE = 'private-text';

const homes = [];
after(async () => {
  for (const home of homes) await rm(home, { recursive: true });
});

async function report(sessions, { log = [], args = [] } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'swarm-times-'));
  homes.push(home);
  for (const [id, agents] of Object.entries(sessions)) {
    for (const [agent, records] of Object.entries(agents)) {
      const directory = join(home, 'sessions', `wd_${PRIVATE}`, `session_${id}-0000`, 'agents', agent);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'wire.jsonl'), typeof records === 'string' ? records : lines(records));
    }
  }
  await mkdir(join(home, 'logs'));
  await writeFile(join(home, 'logs', 'kimi-code.log'), log.map(([s, text]) => `${new Date(NOON + s * 1000).toISOString()} INFO  ${text}\n`).join(''));
  const { stdout } = await promisify(execFile)(process.execPath, [SCRIPT, '--home', home, '--min', '1', ...args], { env: { ...process.env, TZ: 'UTC' } });
  return stdout;
}

const lines = (records) => records.map((record) => `${JSON.stringify(record)}\n`).join('');
const record = (s, type, fields = {}) => ({ type, agentId: 'agent', ...fields, time: NOON + s * 1000 });
const loop = (s, event) => record(s, 'context.append_loop_event', { event });

function answer(from, to, { firstMs = 1000, streamMs = (to - from) * 1000 - firstMs, output = 100, input = 1000, cached = 0 } = {}) {
  return {
    begin: loop(from, { type: 'step.begin', step: 1 }),
    usage: record(to, 'usage.record', { usageScope: 'turn', model: PRIVATE, usage: { output } }),
    end: (at) => loop(at, { type: 'step.end', step: 1, llmFirstTokenLatencyMs: firstMs, llmStreamDurationMs: streamMs, usage: { output, inputOther: input - cached, inputCacheRead: cached } }),
  };
}

function step(from, to, { endAt = to, tools = [], ...timing } = {}) {
  const { begin, usage, end } = answer(from, to, timing);
  return [begin, usage, ...tools, end(endAt)];
}

let calls = 0;
function tool(from, to, name, { ms = (to - from) * 1000, args = {} } = {}) {
  const uuid = `call-${(calls += 1)}`;
  return [
    loop(from, { type: 'tool.call', uuid, toolCallId: uuid, name, args, display: { command: PRIVATE } }),
    loop(to, { type: 'tool.result', parentUuid: uuid, toolCallId: uuid, result: { output: PRIVATE, durationMs: ms } }),
  ];
}

const bash = (from, to, command, options) => tool(from, to, 'Bash', { ...options, args: { command: `cd /${PRIVATE} && ${command}` } });
const turn = (from, to, records, error) => [record(from, 'turn.prompt', { input: [{ type: 'text', text: PRIVATE }] }), ...records, record(to, 'turn.ended', { reason: error === undefined ? 'completed' : 'failed', error })];

function swarm(from, to, members, { call = `swarm-${from}`, ended = true, limit = 1000 } = {}) {
  const items = members.filter(({ resumed }) => resumed !== true).map(() => PRIVATE);
  const resumed = Object.fromEntries(members.filter((member) => member.resumed === true).map(({ agent }) => [agent, PRIVATE]));
  return [
    record(from - 2, 'llm.tools_snapshot', { tools: [{ name: PRIVATE }, { name: 'AgentSwarm', parameters: { properties: { items: limit === null ? { type: 'array' } : { maxItems: limit } } } }] }),
    ...step(from - 1, from, { firstMs: 100 }).slice(0, 2),
    loop(from, { type: 'tool.call', uuid: call, toolCallId: call, name: 'AgentSwarm', args: { prompt_template: PRIVATE, items, resume_agent_ids: resumed } }),
    ...members.flatMap(({ agent, index, start, end, outcome = 'completed', model = PRIVATE }) => [
      record(start, 'subagent.spawned', { subagentId: agent, parentToolCallId: call, swarmIndex: index, description: PRIVATE, model, thinkingEffort: 'high' }),
      ...(end === undefined ? [] : [record(end, `subagent.${outcome}`, { subagentId: agent, resultSummary: PRIVATE, error: PRIVATE })]),
    ]).toSorted((a, b) => a.time - b.time),
    ...(ended ? [loop(to, { type: 'tool.result', parentUuid: call, toolCallId: call, result: { output: PRIVATE, durationMs: (to - from) * 1000 } }), loop(to, { type: 'step.end', step: 1 })] : []),
  ];
}

function tableIn(output, title) {
  const [, ...rows] = output.slice(output.indexOf(`\n== ${title}`) + 1).split('\n\n')[0].split('\n');
  const head = rows.findIndex((row) => /^(?:swarm|subagent|) {2,}/.test(row));
  return rows.slice(head).map((row) => row.trim().split(/ {2,}/));
}

function swarmsIn(output) {
  const [head, ...rows] = tableIn(output, 'Swarms').filter((row) => row.length > 5);
  return rows.map((row) => Object.fromEntries(head.map((name, column) => [name, row[column]])));
}

function comparisonIn(output) {
  const rows = tableIn(output, 'Comparison');
  return { versions: rows[0], valueOf: (label) => rows.find(([name]) => name.startsWith(label))?.slice(1) };
}

const oneMember = (from, seconds) => ({ main: turn(from - 3, from + seconds, swarm(from, from + seconds, [{ agent: 'agent-0', index: 1, start: from, end: from + seconds }])), 'agent-0': turn(from, from + seconds, step(from, from + seconds)) });

void test('divides the time of each subagent between the model, its commands, their turn and other tools', async () => {
  const output = await report({
    aaaaaaaa: {
      main: turn(0, 60, [...swarm(10, 50, [{ agent: 'agent-0', index: 1, start: 10, end: 50 }, { agent: 'agent-1', index: 2, start: 14, end: 34 }]), ...step(50, 55, { input: 90_000 })]),
      'agent-0': turn(10, 50, [...step(10, 20, { tools: bash(20, 36, 'cargo test', { ms: 10_000 }), endAt: 36 }), ...step(36, 50)]),
      'agent-1': turn(14, 34, [...step(14, 24, { tools: tool(24, 28, 'Read'), endAt: 28 }), ...step(28, 34)]),
    },
  });
  const [row] = swarmsIn(output);
  assert.deepEqual(
    { ...row, date: undefined, version: undefined },
    {
      swarm: 'aaaaaaaa/1', date: undefined, version: undefined, mdl: 'A', n: '2', total: '40', started: '4', agents: '1.5/2', requests: '1/2', commands: '0.3/1',
      start: '2', model: '20', refus: '0', cmd: '5', turn: '3', tool: '2', other: '0', done: '8', req: '2', tok: '200', 's/req': '10/14', 's/cmd': '10/10', next: '-',
    },
  );
  const [head, first, second] = tableIn(output, 'The slowest').filter((cells) => cells.length > 5);
  assert.deepEqual(head, ['subagent', 'took', 'start', 'model', 'refus', 'cmd', 'turn', 'tool', 'other', 'requests', 'longest', 'commands', 'longest']);
  assert.deepEqual([first, second], [['#1', '40', '0', '24', '0', '10', '6', '0', '0', '2', '14', '1', '10'], ['#2', '20', '4', '16', '0', '0', '0', '4', '0', '2', '10', '0', '0']]);
  assert.deepEqual(comparisonIn(output).valueOf('BUILDS AND TESTS'), ['0.5']);
});

void test('tells the pauses after refused requests from the time that the model took', async () => {
  const output = await report({
    aaaaaaaa: {
      main: turn(0, 100, swarm(10, 90, [{ agent: 'agent-0', index: 1, start: 10, end: 90 }])),
      'agent-0': [
        ...turn(10, 40, [loop(10, { type: 'step.begin', step: 1 }), loop(40, { type: 'step.end', step: 1, finishReason: 'error' })], { code: 'provider.rate_limit', message: PRIVATE }),
        ...turn(50, 90, step(50, 90, { firstMs: 2000, streamMs: 8000 })),
      ],
    },
  });
  const [row] = swarmsIn(output);
  assert.deepEqual([row.refus, row.model, row['s/req']], ['70', '10', '10/10']);
});

void test('compares the swarms from before and after the updates', async () => {
  const server = (s) => `engine.memory  schema_version=1 started_ms=${NOON + s * 1000} heap_limit_bytes=1`;
  const output = await report({
    aaaaaaaa: { ...oneMember(100, 40), main: turn(0, 200, swarm(100, 140, [{ agent: 'agent-0', index: 1, start: 100, end: 140 }], { limit: 128 })) },
    bbbbbbbb: oneMember(300, 20),
    dddddddd: oneMember(1100, 10),
    eeeeeeee: { ...oneMember(1300, 8), main: turn(1290, 1320, swarm(1300, 1308, [{ agent: 'agent-0', index: 1, start: 1300, end: 1308 }], { limit: null })) },
    cccccccc: { ...oneMember(500, 60), main: [...turn(400, 570, swarm(500, 560, [{ agent: 'agent-0', index: 1, start: 500, end: 560 }])), ...turn(900, 960, swarm(930, 940, [{ agent: 'agent-0', index: 1, start: 930, end: 940 }]))] },
  }, {
    log: [
      [0, server(0)],
      [90, 'commands wait for running ones  running=9 cpuWaitPercent=1 availableMb=[4096]'],
      [200, server(200)],
      [310, 'commands wait for running ones  running=7 cpuWaitPercent=1 availableMb=[5120,6144]'],
      [400, server(400)],
      [510, 'swarm: the server is close to a limit, new subagents wait  checks=["loopDelay"] loopDelayMs=400 loopBusyPercent=90'],
      [520, 'swarm: the server has room again, new subagents start  checks=[] loopDelayMs=4 loopBusyPercent=9'],
      [530, 'commands wait for running ones  running=30 waiting=90 cpus=124 wantedCpus=200 cpuWaitPercent=3 availableMb=[2048,9000]'],
      [540, 'the server did not respond for a while  mostly=garbage_collection longest_ms=1500 freezes=2'],
      [1000, server(1000)],
      [1102, 'model requests wait because the provider takes no more at once  provider=example atOnce=30 open=30 waiting=97'],
      [1104, 'commands wait for running ones  running=40 waiting=9 cpus=124 wantedCpus=250 idleCpus=0 cpuWaitPercent=2 availableMb=[8192]'],
      [1200, server(1200)],
      [1301, 'commands of agents get what this machine has  cpus=128 cpusForCommands=124 memoryMb=[131072] memoryKeptFreeMb=[6144] waitFor=memory'],
      [1302, 'model requests wait because the provider takes no more at once  provider=example atOnce=50 open=50 waiting=7'],
      [1303, 'commands wait for running ones  running=60 waiting=5 cpus=124 idleCpus=80 availableMb=[10240] expectedGrowthMb=20480'],
    ],
  });
  assert.deepEqual(swarmsIn(output).map(({ swarm: name, version, next }) => [name, version, next]), [['aaaaaaaa/1', 'old', '-'], ['bbbbbbbb/1', 'new1', '-'], ['cccccccc/1', 'new2', '40'], ['cccccccc/2', 'new2', '-'], ['dddddddd/1', 'new3', '-'], ['eeeeeeee/1', 'new4', '-']]);
  const { versions, valueOf } = comparisonIn(output);
  assert.deepEqual(versions, ['old', 'new1', 'new2', 'new3', 'new4', 'old to new4']);
  assert.deepEqual(valueOf('TOTAL TIME'), ['40', '20', '60', '10', '8', '-80%']);
  assert.deepEqual(valueOf('WHILE REQUESTS WAITED'), ['-', '-', '-', '30', '50']);
  assert.deepEqual(valueOf('others waited'), ['-', '-', '-', '97', '7']);
  assert.deepEqual(valueOf('WHILE COMMANDS WAITED'), ['-', '7', '30', '40', '60']);
  assert.deepEqual(valueOf('CPUs for commands'), ['-', '-', '124', '124', '124']);
  assert.deepEqual(valueOf('of these idle'), ['-', '-', '-', '0', '80']);
  assert.deepEqual(valueOf('available memory'), ['-', '5', '2', '8', '10']);
  assert.deepEqual(valueOf('memory that the running ones'), ['-', '-', '-', '-', '20']);
  assert.deepEqual(valueOf('THE SERVER, PER SWARM'), ['-', '0', '5', '0', '0']);
  assert.deepEqual(valueOf('froze'), ['-', '-', '1', '0', '0']);
  assert.match(output, /held back because of: loopDelay \(1 times\)\nFreezes came mostly from: garbage_collection \(1 times\)/);
});

void test('tells the fourth update from the one before it, in new sessions and in older ones that go on', async () => {
  const server = (s) => `engine.memory  schema_version=1 started_ms=${NOON + s * 1000} heap_limit_bytes=1`;
  const withoutLimit = (from) => ({ ...oneMember(from, 10), main: turn(from - 10, from + 20, swarm(from, from + 10, [{ agent: 'agent-0', index: 1, start: from, end: from + 10 }], { limit: null })) });
  const versionsOf = async (sessions, log) => swarmsIn(await report(sessions, { log })).map(({ version }) => version);
  const got = 'commands of agents get what this machine has  cpus=128 cpusForCommands=124 memoryMb=[524288] memoryKeptFreeMb=[6144]';

  assert.deepEqual(await versionsOf({ aaaaaaaa: withoutLimit(100) }, []), ['new4']);
  assert.deepEqual(await versionsOf({ aaaaaaaa: oneMember(100, 10), bbbbbbbb: oneMember(300, 10) }, [[50, server(50)], [101, got], [200, server(200)], [301, `${got} waitFor=nothing`]]), ['new3', 'new4']);
});

void test('counts what a resumed subagent did only in the swarm in which it did it', async () => {
  const members = (start, end, resumed) => [{ agent: 'agent-0', index: 1, start, end, resumed }];
  const output = await report({
    aaaaaaaa: {
      main: turn(0, 100, [...swarm(10, 30, members(10, 30, false)), ...swarm(50, 90, members(50, 90, true))]),
      'agent-0': [...turn(10, 30, step(10, 30)), ...turn(50, 90, [...step(50, 60), ...step(60, 90)])],
    },
  });
  assert.deepEqual(swarmsIn(output).map(({ n, total, model, req, next }) => [n, total, model, req, next]), [['1', '20', '20', '1', '20'], ['1', '40', '40', '2', '-']]);
});

void test('shows a swarm that was cut off, also in the middle of a line, and keeps it out of the comparison', async () => {
  const cut = lines(turn(10, 30, [...step(10, 20), ...bash(20, 30, 'sleep 9')])).slice(0, -30);
  const output = await report({
    aaaaaaaa: {
      main: turn(0, 40, swarm(10, undefined, [{ agent: 'agent-0', index: 1, start: 10 }, { agent: 'agent-1', index: 2, start: 12 }], { ended: false })).slice(0, -1),
      'agent-0': cut,
      'agent-1': turn(12, 25, step(12, 25)),
    },
    bbbbbbbb: oneMember(300, 20),
  });
  assert.deepEqual(swarmsIn(output).map(({ total }) => total), ['20!', '20']);
  assert.deepEqual(comparisonIn(output).valueOf('swarms'), ['1']);
});

void test('prints no texts, commands, paths, tool names or models', async () => {
  const output = await report({
    aaaaaaaa: {
      main: turn(0, 60, swarm(10, 50, [{ agent: 'agent-0', index: 1, start: 10, end: 50, outcome: 'failed' }])),
      'agent-0': turn(10, 50, [...step(10, 20, { tools: [...bash(20, 30, PRIVATE), ...tool(30, 32, PRIVATE)], endAt: 32 }), ...step(32, 50)]),
    },
  }, { log: [[0, `sqlite query-store opening  file="/${PRIVATE}"`], [20, `commands wait for running ones  running=1 ${PRIVATE}=5 availableMb=[1]`]] });
  assert.doesNotMatch(output, new RegExp(PRIVATE));
  assert.equal(swarmsIn(output).length, 1);
});

void test('says so when there are no swarms', async () => {
  assert.match(await report({}), / 0 swarms\.\n$/);
});
