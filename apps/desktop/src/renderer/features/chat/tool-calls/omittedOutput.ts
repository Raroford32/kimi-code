import type { ToolCall } from '../../../core/client/types';
import type { Translator } from '../../../core/contracts';
import { formatDownloadBytes } from '../../../../shared/browser-download-status';

export function omittedOutputNote(t: Translator, tool: ToolCall): string {
  return tool.outputOmittedBytes ? t('tools.output.omitted', { size: formatDownloadBytes(tool.outputOmittedBytes) }) : '';
}
