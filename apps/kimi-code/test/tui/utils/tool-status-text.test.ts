import { afterEach, expect, it } from 'vitest';

import { DEFAULT_LOCALE, setLocale } from '#/tui/i18n';
import { toolStatusText } from '#/tui/utils/tool-status-text';

afterEach(() => setLocale(DEFAULT_LOCALE));

it.each([
  { waitedMs: 0, en: 'Waiting for other commands. This one starts once there is enough memory and CPU time.', zh: '正在等待其他命令，内存和 CPU 有余量后自动启动。' },
  { waitedMs: 90_000, en: 'Waited 90 s for other commands.', zh: '已等待其他命令 1m 30s。' },
])('says in the language of the user that a command waits or waited for others ($waitedMs ms)', ({ waitedMs, en, zh }) => {
  const fields = { status: en, 'bash.start_wait_ms': waitedMs };
  expect(toolStatusText(fields)).toBe(en);
  setLocale('zh');
  expect(toolStatusText(fields)).toBe(zh);
});
