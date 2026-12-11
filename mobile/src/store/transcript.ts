// Transcript mapping: gateway transcript rows -> chat message items, plus
// the noise filters for Hermes' bookkeeping rows (cron triggers, compaction,
// background-process notifications).

import type { TranscriptMessage } from '@/core/gateway/protocol'
import { translate } from '@/core/i18n/translate'

export interface ActiveToolCall {
  id: string
  name: string
  context?: string
  status: 'running' | 'completed' | 'error'
  summary?: string
}

export interface ChatMessageItem {
  id: string
  /** Server transcript row ID for durable messages (used by session.mutate rewind). */
  rowId?: number
  /** Stable React list key preserved when an optimistic bubble settles into a durable row. */
  renderKey?: string
  role: 'user' | 'assistant' | 'tool' | 'system'
  text: string
  reasoning?: string
  timestamp: number
  streaming?: boolean
  queued?: boolean
  tools?: ActiveToolCall[]
  /** Wall-clock duration (ms) of a completed multi-step assistant turn. */
  durationMs?: number
  /** Local echo of an attached image (data URL) the user sent with this prompt. */
  image?: string
  /** Local echo of attached images (data URLs) when multiple photos were sent. */
  images?: string[]
  /**
   * The wire form of a slash-dispatched prompt (what the server stored).
   * The bubble shows the friendly display text; dedupe against durable
   * rows must match on this, or the echo survives every rebuild and the
   * same send renders twice.
   */
  wireText?: string
}


const LEGACY_HEARTBEAT_ROW_RE = /^\[Background process \S+ heartbeat #\d+ /
const PROCESS_NOTIFICATION_RE =
  /^\[IMPORTANT: Background process (proc_\S+|\S+)\s+([^\n\]]*)/i
const BATCH_PROCESS_NOTIFICATION_RE =
  /^\[IMPORTANT:\s*(\d+)\s+background process results? arrived/i
const ASYNC_DELEGATION_RE =
  /^\[ASYNC DELEGATION(?: BATCH)? COMPLETE\s*[—-]\s*([^\n\]]+)/i
const CRON_JOB_PROMPT_RE =
  /\[IMPORTANT:\s*You are running as a scheduled cron job\./i
const STILL_IN_PROGRESS_RE =
  /^\[STILL IN PROGRESS\s*[—-]\s*this is the active request[^\]]*\]\s*/i
const OUT_OF_BAND_USER_RE =
  /^\[OUT-OF-BAND USER MESSAGE[^\]]*\]\s*([\s\S]*?)\s*\[\/OUT-OF-BAND USER MESSAGE\]$/i
const SKILL_INVOCATION_PREFIX = '[IMPORTANT: The user has invoked the '
const USER_IMAGE_BLOCK_RE = /\[The user sent an image~[\s\S]*?~\]\s*/gi
const VISION_ANALYZE_HINT_RE =
  /\[If you need a closer look,\s*use vision_analyze with image_url:[\s\S]*?~\]\s*/gi

export function cleanUserText(raw: string): string {
  let stripped = raw
    .replace(/^\[Context from the interrupted assistant response\]\s*/i, '')
    .replace(
      /^\[This response was interrupted by a user correction\.\]\s*/i,
      '',
    )
    .replace(USER_IMAGE_BLOCK_RE, '')
    .replace(VISION_ANALYZE_HINT_RE, '')
    .trim()

  const oobMatch = OUT_OF_BAND_USER_RE.exec(stripped)
  if (oobMatch && oobMatch[1]) {
    stripped = oobMatch[1].trim()
  }

  if (stripped.startsWith(SKILL_INVOCATION_PREFIX)) {
    const nameMatch = /^\[IMPORTANT: The user has invoked the "([^"]*)"/.exec(
      stripped,
    )
    const skillName = (nameMatch?.[1] ?? '').trim()
    const singleMarker =
      'The user has provided the following instruction alongside the skill invocation: '
    const runtimeNote = '\n\n[Runtime note:'
    const idx = stripped.lastIndexOf(singleMarker)
    if (idx >= 0) {
      const tail = stripped.slice(idx + singleMarker.length)
      const stop = tail.indexOf(runtimeNote)
      const instruction = (stop >= 0 ? tail.slice(0, stop) : tail).trim()
      if (instruction) return instruction
    }
    if (skillName) {
      return skillName.startsWith('/') ? skillName : `/${skillName}`
    }
  }

  return stripped
}

function fallbackRowHash(
  prefix: string,
  row: TranscriptMessage,
  text: string,
  seen: Map<string, number>,
): string {
  const firstToolId =
    Array.isArray(row.tool_calls) && typeof row.tool_calls[0]?.id === 'string'
      ? row.tool_calls[0].id
      : ''
  const basis = `${row.role ?? ''}|${row.timestamp ?? 0}|${row.tool_call_id ?? firstToolId}|${text.slice(0, 96)}`
  let h = 0x811c9dc5
  for (let k = 0; k < basis.length; k++) {
    h ^= basis.charCodeAt(k)
    h = Math.imul(h, 0x01000193)
  }
  const baseKey = `${prefix}-${(h >>> 0).toString(36)}`
  const nth = (seen.get(baseKey) ?? 0) + 1
  seen.set(baseKey, nth)
  return nth === 1 ? baseKey : `${baseKey}-${nth}`
}

export function mapTranscriptToMessages(
  rows: TranscriptMessage[],
  isCronSession = false,
): ChatMessageItem[] {
  const result: ChatMessageItem[] = []
  let currentAssistant: ChatMessageItem | null = null
  let skippedCronTrigger = false
  const pairedToolCalls = new Map<string, string>()
  const fallbackSeen = new Map<string, number>()

  const flushAssistant = () => {
    if (!currentAssistant) return
    if (
      currentAssistant.text.trim() ||
      (currentAssistant.tools && currentAssistant.tools.length > 0) ||
      currentAssistant.reasoning
    ) {
      result.push(currentAssistant)
    }
    currentAssistant = null
  }

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (
      !row ||
      row.role === 'system' ||
      row.display_kind === 'hidden' ||
      row.display_kind === 'compaction'
    ) {
      continue
    }

    if (row.role === 'assistant' && Array.isArray(row.tool_calls)) {
      for (const tc of row.tool_calls) {
        const callId = typeof tc?.id === 'string' ? tc.id : ''
        const fnName =
          typeof tc?.function?.name === 'string' ? tc.function.name : ''
        if (callId && fnName) pairedToolCalls.set(callId, fnName)
      }
    }

    let rawText = ''
    const rowImages: string[] = []
    if (typeof row.text === 'string') {
      rawText = row.text
    } else if (typeof row.content === 'string') {
      rawText = row.content
    } else if (Array.isArray(row.content)) {
      const parts: string[] = []
      for (const block of row.content as Array<Record<string, unknown>>) {
        if (!block || typeof block !== 'object') continue
        if (typeof block.text === 'string' && block.text) {
          parts.push(block.text)
        } else if (block.type === 'image_url') {
          const url =
            typeof block.image_url === 'string'
              ? block.image_url
              : typeof (block.image_url as { url?: unknown } | undefined)?.url ===
                  'string'
                ? ((block.image_url as { url: string }).url)
                : ''
          if (url) rowImages.push(url)
        }
      }
      rawText = parts.join('\n')
    }
    const extraImages = (row as { images?: unknown }).images
    if (Array.isArray(extraImages)) {
      for (const img of extraImages) {
        if (typeof img === 'string' && img && !rowImages.includes(img)) {
          rowImages.push(img)
        }
      }
    }

    if (rawText.trim() === '[interrupt: no assistant output for this turn]') {
      continue
    }

    if (row.role === 'user') {
      if (
        CRON_JOB_PROMPT_RE.test(rawText) ||
        (isCronSession && !skippedCronTrigger && result.length === 0)
      ) {
        skippedCronTrigger = true
        continue
      }

      let cleaned = cleanUserText(rawText)
      if (!cleaned && rowImages.length === 0) continue

      if (
        LEGACY_HEARTBEAT_ROW_RE.test(cleaned) ||
        cleaned.startsWith('[CONTEXT COMPACTION — REFERENCE ONLY]') ||
        cleaned.startsWith('[PRIOR CONTEXT — for reference only')
      ) {
        continue
      }

      if (STILL_IN_PROGRESS_RE.test(cleaned)) {
        const restated = cleaned.replace(STILL_IN_PROGRESS_RE, '').trim()
        const prevUser = [...result].reverse().find((m) => m.role === 'user')
        if (!restated || (prevUser && prevUser.text === restated)) {
          continue
        }
        cleaned = restated
      }

      const procMatch = PROCESS_NOTIFICATION_RE.exec(cleaned)
      const batchProcMatch = BATCH_PROCESS_NOTIFICATION_RE.exec(cleaned)
      const delegMatch = ASYNC_DELEGATION_RE.exec(cleaned)
      if (procMatch || batchProcMatch || delegMatch) {
        if (!currentAssistant) {
          currentAssistant = {
            id: row.row_id
              ? `turn-${row.row_id}`
              : fallbackRowHash('turn', row, cleaned, fallbackSeen),
            role: 'assistant',
            text: '',
            timestamp: row.timestamp ? row.timestamp * 1000 : Date.now(),
            tools: [],
          }
        }
        const tools = currentAssistant.tools ?? []
        if (procMatch) {
          const procId = procMatch[1] ?? 'process'
          const statusLine = (procMatch[2] ?? '').trim()
          const isError =
            /exited \(exit code [1-9]\d*|failed|error/i.test(statusLine) &&
            !/exit code 0\b/i.test(statusLine)
          tools.push({
            id: row.row_id ? `proc-${row.row_id}` : `proc-${i}`,
            name: 'background',
            context: `${procId} (${isError ? translate('chat.toolProcExited') : translate('chat.toolProcCompleted')})`,
            status: isError ? 'error' : 'completed',
          })
        } else if (batchProcMatch) {
          const count = batchProcMatch[1] ?? '2'
          tools.push({
            id: row.row_id ? `proc-batch-${row.row_id}` : `proc-batch-${i}`,
            name: 'background',
            context: translate('chat.toolProcsDone', { count }),
            status: 'completed',
          })
        } else if (delegMatch) {
          const delegId = (delegMatch[1] ?? 'subagent').trim()
          tools.push({
            id: row.row_id ? `deleg-${row.row_id}` : `deleg-${i}`,
            name: 'delegate_task',
            context: `${delegId} ${translate('chat.toolDelegDone')}`,
            status: 'completed',
          })
        }
        currentAssistant.tools = tools
        continue
      }

      flushAssistant()
      result.push({
        id: row.row_id
          ? `row-${row.row_id}`
          : fallbackRowHash('user', row, cleaned, fallbackSeen),
        ...(typeof row.row_id === 'number' && row.row_id > 0
          ? { rowId: row.row_id }
          : {}),
        role: 'user',
        text: cleaned,
        ...(rowImages[0] ? { image: rowImages[0] } : {}),
        ...(rowImages.length > 1 ? { images: rowImages } : {}),
        timestamp: row.timestamp ? row.timestamp * 1000 : Date.now(),
      })
      continue
    }

    if (row.role === 'tool') {
      if (!currentAssistant) {
        currentAssistant = {
          id: row.row_id
            ? `turn-${row.row_id}`
            : fallbackRowHash('turn', row, rawText, fallbackSeen),
          role: 'assistant',
          text: '',
          timestamp: row.timestamp ? row.timestamp * 1000 : Date.now(),
          tools: [],
        }
      }
      const tools = currentAssistant.tools ?? []
      const pairedName = row.tool_call_id
        ? pairedToolCalls.get(row.tool_call_id)
        : undefined
      tools.push({
        id: row.tool_call_id ?? `tool-${i}`,
        name: row.name ?? pairedName ?? 'tool',
        context: row.context ?? undefined,
        status: 'completed',
      })
      currentAssistant.tools = tools
      continue
    }

    if (row.role === 'assistant') {
      if (!currentAssistant) {
        currentAssistant = {
          id: row.row_id
            ? `row-${row.row_id}`
            : fallbackRowHash('asst', row, rawText, fallbackSeen),
          role: 'assistant',
          text: '',
          timestamp: row.timestamp ? row.timestamp * 1000 : Date.now(),
          tools: [],
        }
      }
      if (row.reasoning && row.reasoning.trim()) {
        const trimmedReasoning = row.reasoning.trim()
        currentAssistant.reasoning = currentAssistant.reasoning
          ? `${currentAssistant.reasoning}\n\n${trimmedReasoning}`
          : trimmedReasoning
      }
      if (rawText.trim()) {
        currentAssistant.text = currentAssistant.text
          ? `${currentAssistant.text}\n\n${rawText.trim()}`
          : rawText.trim()
      }
    }
  }

  flushAssistant()
  return result
}

/** Visible text volume of a history payload (text/content + reasoning +
 * tool context), used as a cheap lower-bound proxy for wire size. */
export function transcriptCharCount(rows: TranscriptMessage[]): number {
  let chars = 0
  for (const r of rows) {
    if (typeof r.text === 'string') chars += r.text.length
    else if (typeof r.content === 'string') chars += r.content.length
    if (typeof r.reasoning === 'string') chars += r.reasoning.length
    if (typeof r.context === 'string') chars += r.context.length
    if (typeof r.display_metadata?.inline_diff === 'string') {
      chars += r.display_metadata.inline_diff.length
    }
  }
  return chars
}

export function estimateTranscriptTokens(rows: TranscriptMessage[]): number {
  const chars = transcriptCharCount(rows)
  const baseOverhead = rows.length > 0 ? 6500 : 0
  return baseOverhead + Math.round(chars / 3.8)
}

export function settleMessages(
  messages: readonly ChatMessageItem[],
): ChatMessageItem[] {
  let listChanged = false
  const out: ChatMessageItem[] = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!
    const isEmptyStreamPlaceholder =
      Boolean(m.streaming) &&
      !m.text.trim() &&
      !(m.reasoning ?? '').trim() &&
      (!m.tools || m.tools.length === 0)
    if (isEmptyStreamPlaceholder) {
      listChanged = true
      continue
    }
    const hasRunningTools = Boolean(
      m.tools?.some((t) => t.status === 'running'),
    )
    if (!m.streaming && !hasRunningTools) {
      out.push(m)
      continue
    }
    listChanged = true
    out.push({
      ...m,
      streaming: false,
      ...(hasRunningTools && m.tools
        ? {
            tools: m.tools.map((t) =>
              t.status === 'running' ? { ...t, status: 'completed' as const } : t,
            ),
          }
        : {}),
    })
  }
  return listChanged ? out : (messages as ChatMessageItem[])
}

function sameStringList(a?: readonly string[], b?: readonly string[]): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Preserves object references across transcript sync rebuilds so React.memo on
 * MessageBubble only re-renders bubbles whose id or visible content changed.
 */
export function stabilizeReferences(
  mapped: ChatMessageItem[],
  previous: ChatMessageItem[],
): ChatMessageItem[] {
  if (previous.length === 0) return mapped
  const prevById = new Map(previous.map(p => [p.id, p]))
  const matchedPrevIds = new Set<string>()
  for (const m of mapped) {
    if (prevById.has(m.id)) matchedPrevIds.add(m.id)
  }
  const unmatchedOptimistic = previous.filter(
    p =>
      !matchedPrevIds.has(p.id) &&
      !p.id.startsWith('row-') &&
      !p.id.startsWith('turn-'),
  )
  let optimisticCursor = 0

  const sameTools = (
    a: ActiveToolCall[] | undefined,
    b: ActiveToolCall[] | undefined,
  ): boolean => {
    if ((a?.length ?? 0) !== (b?.length ?? 0)) return false
    if (!a || !b) return true
    return a.every(
      (t, i) =>
        t.id === b[i]?.id &&
        t.name === b[i]?.name &&
        t.status === b[i]?.status &&
        t.context === b[i]?.context &&
        t.summary === b[i]?.summary,
    )
  }
  let changed = mapped.length !== previous.length
  const next = mapped.map(m => {
    let prev = prevById.get(m.id)
    let inheritedRenderKey = prev?.renderKey
    if (!prev && optimisticCursor < unmatchedOptimistic.length) {
      for (let j = optimisticCursor; j < unmatchedOptimistic.length; j++) {
        const cand = unmatchedOptimistic[j]!
        if (
          cand.role === m.role &&
          (m.role === 'assistant' || cleanUserText(cand.wireText ?? cand.text) === m.text)
        ) {
          inheritedRenderKey = cand.renderKey ?? cand.id
          optimisticCursor = j + 1
          break
        }
      }
    }
    const withKey =
      inheritedRenderKey && m.renderKey !== inheritedRenderKey
        ? { ...m, renderKey: inheritedRenderKey }
        : m
    const withMeta =
      prev?.durationMs && !withKey.durationMs
        ? { ...withKey, durationMs: prev.durationMs }
        : withKey
    if (
      !prev ||
      prev.role !== withMeta.role ||
      prev.text !== withMeta.text ||
      prev.rowId !== withMeta.rowId ||
      (prev.reasoning ?? '') !== (withMeta.reasoning ?? '') ||
      !sameTools(prev.tools, withMeta.tools) ||
      (prev.image ?? '') !== (withMeta.image ?? '') ||
      !sameStringList(prev.images, withMeta.images) ||
      Boolean(prev.streaming) !== Boolean(withMeta.streaming) ||
      (prev.durationMs ?? 0) !== (withMeta.durationMs ?? 0) ||
      (prev.renderKey ?? prev.id) !== (withMeta.renderKey ?? withMeta.id)
    ) {
      changed = true
      return withMeta
    }
    return prev
  })
  return changed ? next : previous
}
