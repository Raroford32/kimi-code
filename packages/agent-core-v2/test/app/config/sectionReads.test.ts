import * as fc from 'fast-check';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';

import '#/index';
import { SyncDescriptor } from '#/_base/di/descriptors';
import { TestInstantiationService } from '#/_base/di/test';
import { ILogService } from '#/_base/log/log';
import {
  LOOP_COMPACTION_TRIGGER_RATIO_ENV,
  LOOP_CONTROL_SECTION,
  LOOP_MAX_ATTEMPTS_PER_STEP_ENV,
  LOOP_MAX_RETRIES_PER_STEP_ENV,
  LOOP_MAX_STEPS_PER_TURN_ENV,
} from '#/agent/loop/configSection';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { type AnyEnvBindings, IConfigRegistry, IConfigService } from '#/app/config/config';
import { getConfigSectionContributions } from '#/app/config/configSectionContributions';
import { ConfigRegistry, ConfigService } from '#/app/config/configService';
import { IManagedPolicyService } from '#/app/managedPolicy/managedPolicy';
import { MODELS_SECTION } from '#/features/providerCatalog/config/configSection';
import { SERVICES_SECTION } from '#/features/web/config/configSection';
import { TomlAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import { IAtomicTomlDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { stubLog } from '../../_base/log/stubs';
import { stubBootstrap } from '../bootstrap/stubs';
import { stubManagedPolicyService } from '../managedPolicy/stubs';

const MODEL_ENV = [
  'KIMI_MODEL_NAME',
  'KIMI_MODEL_TEMPERATURE',
  'KIMI_MODEL_THINKING_KEEP',
  'KIMI_MODEL_MAX_TOKENS',
  'KIMI_MODEL_MAX_CONTEXT_SIZE',
  'KIMI_CODE_MODEL_STREAM',
];
const UNREGISTERED = ['defaultModel', 'modelOverrides', 'defaultProvider', 'unknown'];

function envNames(bindings: AnyEnvBindings | undefined): string[] {
  if (bindings === undefined) return [];
  if (typeof bindings === 'string') return [bindings];
  if (typeof bindings.env === 'string') return [bindings.env];
  return Object.values(bindings).flatMap((child) => envNames(child as AnyEnvBindings));
}

async function writeConfig(storage: InMemoryStorageService, text: string): Promise<void> {
  await storage.write('', 'config.toml', new TextEncoder().encode(text));
}

function createConfig(storage: InMemoryStorageService, env: NodeJS.ProcessEnv): IConfigService {
  const ix = new TestInstantiationService();
  onTestFinished(() => { ix.dispose(); });
  ix.set(IManagedPolicyService, stubManagedPolicyService());
  ix.stub(ILogService, stubLog());
  ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
  ix.stub(IFileSystemStorageService, storage);
  ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
  ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
  ix.set(IConfigService, new SyncDescriptor(ConfigService));
  return ix.get(IConfigService);
}

describe('reading one config section', () => {
  let storage: InMemoryStorageService;

  beforeEach(() => {
    storage = new InMemoryStorageService();
  });

  it('asks only for the variables that can change that section', async () => {
    let asked: string[] = [];
    const env = new Proxy<NodeJS.ProcessEnv>({}, {
      get: (_, name) => {
        asked.push(String(name));
        return undefined;
      },
    });
    const config = createConfig(storage, env);
    await config.ready;
    const askedFor = (domain: string) => {
      asked = [];
      config.get(domain);
      return asked.toSorted();
    };

    expect(askedFor(LOOP_CONTROL_SECTION)).toEqual(
      [LOOP_COMPACTION_TRIGGER_RATIO_ENV, LOOP_MAX_ATTEMPTS_PER_STEP_ENV, LOOP_MAX_RETRIES_PER_STEP_ENV, LOOP_MAX_STEPS_PER_TURN_ENV].toSorted(),
    );
    expect(askedFor(MODELS_SECTION).filter((name) => !/^KIMI_(?:CODE_)?MODEL_/.test(name))).toEqual([]);
    expect(askedFor(SERVICES_SECTION).filter((name) => !name.startsWith('KIMI_WEB_'))).toEqual([]);
  });

  it('returns what the whole configuration shows, also right after a variable or the file changed', async () => {
    const sections = getConfigSectionContributions();
    const names = [...new Set([...MODEL_ENV, ...sections.flatMap(({ options }) => envNames(options.env as AnyEnvBindings | undefined))])];
    const variable = fc.record({
      name: fc.oneof(fc.constantFrom(...names), fc.constantFrom(...MODEL_ENV)),
      value: fc.constantFrom('1', '0', 'true', 'off', '0.5', '42', '-1', '', ' ', 'kimi', 'text', 'https://example.com', undefined),
    });
    const table = fc.constantFrom(
      '[loop_control]\nmax_steps_per_turn = 5\n',
      '[models.a]\nprovider = "p"\nmodel = "m"\nmax_context_size = 1000\n',
      '[providers.p]\ntype = "kimi"\nbase_url = "https://example.com"\napi_key = "YOUR_API_KEY"\n',
      '[model_overrides]\ntemperature = 0.3\nstream = true\n',
      '[services.moonshot_search]\nbase_url = "https://example.com/search"\napi_key = "YOUR_API_KEY"\n',
      '[thinking]\nenabled = false\n',
      '[mcp]\nstartup_wait_ms = 5\n',
      '[image]\nmax_edge_px = "wrong"\n',
    );
    const file = fc.uniqueArray(table, { maxLength: 6 }).map((tables) => `default_model = "a"\n${tables.join('')}`);

    await fc.assert(
      fc.asyncProperty(file, fc.array(fc.oneof({ weight: 5, arbitrary: variable }, { weight: 1, arbitrary: file }), { minLength: 4, maxLength: 16 }), async (initial, changes) => {
        const env: NodeJS.ProcessEnv = {};
        await writeConfig(storage, initial);
        const config = createConfig(storage, env);
        await config.ready;
        for (const change of changes) {
          if (typeof change === 'string') {
            await writeConfig(storage, change);
            await config.reload();
          } else if (change.value === undefined) {
            delete env[change.name];
          } else {
            env[change.name] = change.value;
          }
          const whole = config.getAll();
          for (const domain of [...sections.map((section) => section.domain), ...UNREGISTERED]) {
            expect(config.get(domain), domain).toEqual(whole[domain]);
          }
        }
      }),
      { seed: 6887, numRuns: 150 },
    );
  }, 60_000);
});
