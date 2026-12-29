import { afterEach, expect, it } from 'vitest';

import { DEFAULT_LOCALE, setLocale } from '#/tui/i18n';
import { toolStatusText } from '#/tui/utils/tool-status-text';

afterEach(() => setLocale(DEFAULT_LOCALE));

it.each([
  { waitedMs: 0, en: 'Waiting for memory. The command starts when others have ended.', zh: '正在等待内存，其他命令结束后自动启动。' },
  { waitedMs: 90_000, en: 'Waited 90 s for memory.', zh: '已等待内存 1m 30s。' },
])('says in the language of the user that a command waits or waited for memory ($waitedMs ms)', ({ waitedMs, en, zh }) => {
  const fields = { status: en, 'bash.memory_wait_ms': waitedMs };
  expect(toolStatusText(fields)).toBe(en);
  setLocale('zh');
  expect(toolStatusText(fields)).toBe(zh);
});
