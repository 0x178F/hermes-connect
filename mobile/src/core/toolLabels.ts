import type Feather from '@expo/vector-icons/Feather'

import type { TranslationKey } from '@/core/i18n/translations'

type FeatherIconName = React.ComponentProps<typeof Feather>['name']

type TranslateFn = (key: TranslationKey, params?: Record<string, string | number>) => string

interface ToolDescriptor {
  icon: FeatherIconName
  runKey: TranslationKey
  doneKey: TranslationKey
}

const TOOL_DESCRIPTORS: Record<string, ToolDescriptor> = {
  terminal: {
    icon: 'terminal',
    runKey: 'chat.toolTerminalRun',
    doneKey: 'chat.toolTerminalDone',
  },
  read_file: {
    icon: 'file-text',
    runKey: 'chat.toolReadRun',
    doneKey: 'chat.toolReadDone',
  },
  write_file: {
    icon: 'edit-3',
    runKey: 'chat.toolWriteRun',
    doneKey: 'chat.toolWriteDone',
  },
  patch: {
    icon: 'edit-2',
    runKey: 'chat.toolEditRun',
    doneKey: 'chat.toolEditDone',
  },
  search_files: {
    icon: 'search',
    runKey: 'chat.toolSearchRun',
    doneKey: 'chat.toolSearchDone',
  },
  web_search: {
    icon: 'globe',
    runKey: 'chat.toolWebSearchRun',
    doneKey: 'chat.toolWebSearchDone',
  },
  web_extract: {
    icon: 'book-open',
    runKey: 'chat.toolWebReadRun',
    doneKey: 'chat.toolWebReadDone',
  },
  browser_exec: {
    icon: 'compass',
    runKey: 'chat.toolBrowserRun',
    doneKey: 'chat.toolBrowserDone',
  },
  execute_code: {
    icon: 'code',
    runKey: 'chat.toolCodeRun',
    doneKey: 'chat.toolCodeDone',
  },
  memory: {
    icon: 'database',
    runKey: 'chat.toolMemoryRun',
    doneKey: 'chat.toolMemoryDone',
  },
  session_search: {
    icon: 'database',
    runKey: 'chat.toolMemoryRun',
    doneKey: 'chat.toolMemoryDone',
  },
  delegate_task: {
    icon: 'git-branch',
    runKey: 'chat.toolDelegateRun',
    doneKey: 'chat.toolDelegateDone',
  },
  skill_view: {
    icon: 'layers',
    runKey: 'chat.toolSkillRun',
    doneKey: 'chat.toolSkillDone',
  },
  skill_manage: {
    icon: 'layers',
    runKey: 'chat.toolSkillRun',
    doneKey: 'chat.toolSkillDone',
  },
  vision_analyze: {
    icon: 'eye',
    runKey: 'chat.toolVisionRun',
    doneKey: 'chat.toolVisionDone',
  },
  background: {
    icon: 'cpu',
    runKey: 'chat.toolBackgroundDone',
    doneKey: 'chat.toolBackgroundDone',
  },
}

export function formatToolStep(
  name: string,
  status: 'running' | 'completed' | 'error',
  t: TranslateFn,
): { label: string; icon: FeatherIconName } {
  const desc = TOOL_DESCRIPTORS[name]
  if (desc) {
    return {
      label: t(status === 'running' ? desc.runKey : desc.doneKey),
      icon: status === 'running' ? 'loader' : status === 'error' ? 'alert-circle' : desc.icon,
    }
  }
  const cleanName = name
    .replace(/^mcp__[^_]+__/, '')
    .replace(/_/g, ' ')
    .trim()
  return {
    label: cleanName || name,
    icon: status === 'running' ? 'loader' : status === 'error' ? 'alert-circle' : 'check-circle',
  }
}

export function formatElapsedDuration(ms: number, t: TranslateFn): string {
  const totalSec = Math.max(1, Math.round(ms / 1000))
  if (totalSec < 60) {
    return t('chat.durationSec', { n: totalSec })
  }
  const minutes = Math.floor(totalSec / 60)
  const seconds = totalSec % 60
  return t('chat.durationMinSec', { m: minutes, s: seconds })
}
