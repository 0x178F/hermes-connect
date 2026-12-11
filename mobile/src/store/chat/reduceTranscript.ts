import type { TranscriptMessage } from '@/core/gateway/protocol'
import { findStreamingAssistantIndex, newStreamBubble } from './shared'
import {
  cleanUserText,
  mapTranscriptToMessages,
  settleMessages,
  stabilizeReferences,
} from '../transcript'
import type { ChatMessageItem } from '@/store/transcript'

export interface ImageEchoEntry {
  key: string
  dataUrl: string
  dataUrls?: string[]
}

export const IMAGE_ECHO_LIMIT = 24

export interface TranscriptView {
  messages: ChatMessageItem[]
  isStreaming: boolean
  rawMessageCount: number
  imageEchoes?: readonly ImageEchoEntry[]
}

export type TranscriptAction =
  | {
      type: 'wire_history'
      rows: TranscriptMessage[]
      turnStillRunning: boolean
      localStreamLive: boolean
      sessionId: string
      isCronSession?: boolean
      count?: number
    }
  | {
      type: 'local_send'
      text: string
      wireText?: string
      image?: string
      images?: string[]
      id: string
      timestamp: number
      midStream: boolean
    }
  | { type: 'stream_flush'; text: string; reasoning?: string }
  | { type: 'turn_end'; text?: string }

export function imageEchoKey(sessionId: string, text: string): string {
  return `${sessionId}\u0000${text}`
}

export function rememberImageEchoes(
  echoes: readonly ImageEchoEntry[],
  remembered: ReadonlyArray<readonly [key: string, data: string | readonly string[]]>,
): ImageEchoEntry[] {
  if (remembered.length === 0) return echoes as ImageEchoEntry[]
  const freshKeys = new Set(remembered.map(([k]) => k))
  const next: ImageEchoEntry[] = echoes.filter((e) => !freshKeys.has(e.key))
  for (const [key, data] of remembered) {
    const urls = Array.isArray(data) ? data.filter(Boolean) : data ? [data] : []
    if (urls.length === 0) continue
    next.push({
      key,
      dataUrl: urls[0]!,
      ...(urls.length > 1 ? { dataUrls: [...urls] } : {}),
    })
  }
  return next.length > IMAGE_ECHO_LIMIT
    ? next.slice(next.length - IMAGE_ECHO_LIMIT)
    : next
}

export function reapplyImageEchoes(
  mapped: ChatMessageItem[],
  echoes: readonly ImageEchoEntry[],
  sessionId: string,
): void {
  if (echoes.length === 0) return
  const byKey = new Map(echoes.map((e) => [e.key, e]))
  // Walk newest-first and consume each key once so identical captions on older
  // text-only turns do not inherit a later message's photo echo.
  for (let i = mapped.length - 1; i >= 0; i -= 1) {
    const m = mapped[i]!
    if (m.role !== 'user' || m.image || m.images?.length) continue
    const key = imageEchoKey(sessionId, m.text)
    const entry = byKey.get(key)
    if (!entry) continue
    byKey.delete(key)
    const urls = entry.dataUrls?.length ? entry.dataUrls : [entry.dataUrl]
    m.image = urls[0]
    if (urls.length > 1) m.images = [...urls]
  }
}

// Count-aware: duplicate user messages each consume their own durable row.
export function unabsorbedLocalUsers(
  mapped: readonly ChatMessageItem[],
  locals: readonly ChatMessageItem[],
): ChatMessageItem[] {
  const remainingByText = new Map<string, number>()
  for (const m of mapped) {
    if (m.role !== 'user') continue
    remainingByText.set(m.text, (remainingByText.get(m.text) ?? 0) + 1)
  }
  const out: ChatMessageItem[] = []
  for (const local of locals) {
    if (local.role !== 'user') continue
    if (local.id.startsWith('row-') && !local.queued) continue
    const key = cleanUserText(local.wireText ?? local.text)
    const remaining = remainingByText.get(key) ?? 0
    if (remaining > 0) remainingByText.set(key, remaining - 1)
    else out.push(local)
  }
  return out
}

function applyWireHistory(state: TranscriptView, action: Extract<TranscriptAction, { type: 'wire_history' }>): TranscriptView {
  const rawRows = action.rows
  // Use core's raw count (not projected rows.length) to avoid rebuilding on every sync.
  const incomingCount = action.count ?? rawRows.length

  const lastRow = rawRows[rawRows.length - 1]
  const lastRowText =
    typeof lastRow?.text === 'string'
      ? lastRow.text.trim()
      : typeof lastRow?.content === 'string'
        ? lastRow.content.trim()
        : ''
  const localLast = state.messages[state.messages.length - 1]
  const contentChanged =
    lastRow?.role === 'assistant' &&
    lastRowText.length > 0 &&
    localLast?.role === 'assistant' &&
    localLast.text.trim() !== lastRowText
  if (incomingCount === state.rawMessageCount && !contentChanged) return state

  const mapped = mapTranscriptToMessages(rawRows, action.isCronSession ?? false)

  const turnStillRunning = action.turnStillRunning
  const keepLive = turnStillRunning || action.localStreamLive

  // Harvest image echoes on every reconcile (including the final post-turn sync).
  const remembered: Array<[string, string[]]> = []
  for (const local of state.messages) {
    if (local.role === 'user') {
      const urls = local.images?.length ? local.images : local.image ? [local.image] : []
      if (urls.length > 0) {
        remembered.push([imageEchoKey(action.sessionId, cleanUserText(local.wireText ?? local.text)), urls])
      }
    }
  }

  if (keepLive) {
    const prevIdx = findStreamingAssistantIndex(state.messages)
    const prevStreaming = prevIdx >= 0 ? state.messages[prevIdx] : undefined
    mapped.push(...unabsorbedLocalUsers(mapped, state.messages))
    const lastMapped = mapped[mapped.length - 1]
    if (!lastMapped || lastMapped.role === 'user') {
      const lastRaw = rawRows[rawRows.length - 1]
      const streamBubble: ChatMessageItem =
        prevStreaming ??
        newStreamBubble(
          `${action.sessionId}-${incomingCount}`,
          lastRaw?.timestamp ? lastRaw.timestamp * 1000 : 0,
        )
      mapped.push(streamBubble)
    } else if (lastMapped.role === 'assistant') {
      // Mid-turn history rows can be a prefix of the live stream; keep the longer accumulation.
      const streamedText = prevStreaming?.text ?? ''
      const mappedText = lastMapped.text ?? ''
      const streamedReasoning = prevStreaming?.reasoning ?? ''
      const mappedReasoning = lastMapped.reasoning ?? ''
      const mappedTools = lastMapped.tools ?? []
      const mappedToolIds = new Set(mappedTools.map((t) => t.id))
      const runningTools = (prevStreaming?.tools ?? []).filter(
        (t) => t.status === 'running' && !mappedToolIds.has(t.id),
      )
      mapped[mapped.length - 1] = {
        ...lastMapped,
        text: streamedText.length > mappedText.length ? streamedText : mappedText,
        ...(streamedReasoning.length > mappedReasoning.length
          ? { reasoning: streamedReasoning }
          : {}),
        ...(runningTools.length > 0
          ? { tools: [...mappedTools, ...runningTools] }
          : {}),
        streaming: Boolean(turnStillRunning) || action.localStreamLive,
      }
    }
  }

  const imageEchoes = rememberImageEchoes(state.imageEchoes ?? [], remembered)
  reapplyImageEchoes(mapped, imageEchoes, action.sessionId)

  return {
    messages: stabilizeReferences(mapped, state.messages),
    isStreaming: keepLive,
    rawMessageCount: incomingCount,
    imageEchoes,
  }
}

function applyLocalSend(state: TranscriptView, action: Extract<TranscriptAction, { type: 'local_send' }>): TranscriptView {
  const urls = action.images?.length ? action.images : action.image ? [action.image] : []
  const userMsg: ChatMessageItem = {
    id: action.id,
    role: 'user',
    text: action.text,
    timestamp: action.timestamp,
    ...(urls[0] ? { image: urls[0] } : {}),
    ...(urls.length > 1 ? { images: [...urls] } : {}),
    ...(action.wireText !== undefined && action.wireText !== action.text
      ? { wireText: action.wireText }
      : {}),
  }

  if (action.midStream) {
    const streamIdx = findStreamingAssistantIndex(state.messages)
    if (streamIdx >= 0) {
      const messages = [...state.messages]
      messages.splice(streamIdx, 0, userMsg)
      return { ...state, messages, isStreaming: true }
    }
  }
  return {
    ...state,
    messages: [...state.messages, userMsg, newStreamBubble(action.id, action.timestamp)],
    isStreaming: true,
  }
}

function applyStreamFlush(state: TranscriptView, action: Extract<TranscriptAction, { type: 'stream_flush' }>): TranscriptView {
  if (!action.text && !action.reasoning) return state
  const msgs = [...state.messages]
  const targetIdx = findStreamingAssistantIndex(msgs)
  const target = targetIdx >= 0 ? msgs[targetIdx] : null
  if (target) {
    msgs[targetIdx] = {
      ...target,
      text: action.text ? target.text + action.text : target.text,
      reasoning: action.reasoning
        ? (target.reasoning ?? '') + action.reasoning
        : target.reasoning,
      streaming: true,
    }
  } else {
    msgs.push({
      ...newStreamBubble(`tail-${msgs.length}`, 0),
      text: action.text,
      reasoning: action.reasoning || undefined,
    })
  }
  return { ...state, messages: msgs, isStreaming: true }
}

function applyTurnEnd(state: TranscriptView, action: Extract<TranscriptAction, { type: 'turn_end' }>): TranscriptView {
  const msgs = [...state.messages]
  const streamIdx = findStreamingAssistantIndex(msgs)
  const idx = streamIdx >= 0 ? streamIdx : msgs.length - 1
  const target = msgs[idx]
  if (target && target.role === 'assistant') {
    const elapsed =
      target.timestamp > 0 ? Math.max(0, Date.now() - target.timestamp) : 0
    const hasWork =
      Boolean(target.tools && target.tools.length > 0) ||
      Boolean(target.reasoning && target.reasoning.trim())
    const durationMs =
      target.durationMs ?? (hasWork && elapsed >= 2000 ? elapsed : undefined)
    msgs[idx] = {
      ...target,
      text: action.text && !target.text ? action.text : target.text,
      streaming: false,
      ...(durationMs !== undefined ? { durationMs } : {}),
    }
  } else if (action.text && action.text.trim()) {
    msgs.push({
      id: `assistant-complete-${msgs.length}`,
      role: 'assistant',
      text: action.text,
      timestamp: Date.now(),
      streaming: false,
    })
  }
  return { ...state, messages: settleMessages(msgs), isStreaming: false }
}

export function reduceTranscript(state: TranscriptView, action: TranscriptAction): TranscriptView {
  switch (action.type) {
    case 'wire_history':
      return applyWireHistory(state, action)
    case 'local_send':
      return applyLocalSend(state, action)
    case 'stream_flush':
      return applyStreamFlush(state, action)
    case 'turn_end':
      return applyTurnEnd(state, action)
  }
}
