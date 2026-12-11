import type { ChatApi } from './shared'
import { reduceTranscript } from './reduceTranscript'

export const STREAM_FLUSH_MS = 150
let pendingDeltaText = ''
let pendingReasoningText = ''
let streamFlushTimer: ReturnType<typeof setTimeout> | null = null
let streamTurnId: string | null = null
let streamSegment = -1
let streamNextOffset = 0
let needsSegmentBreak = false

export function resetStreamBuffers() {
  if (streamFlushTimer) {
    clearTimeout(streamFlushTimer)
    streamFlushTimer = null
  }
  pendingDeltaText = ''
  pendingReasoningText = ''
  streamTurnId = null
  streamSegment = -1
  streamNextOffset = 0
  needsSegmentBreak = false
}

export function beginStreamTurn(turnId?: string | null) {
  streamTurnId = turnId ?? null
  streamSegment = 0
  streamNextOffset = 0
  needsSegmentBreak = false
}

export function markStreamSegmentBreak() {
  needsSegmentBreak = true
}

export function acceptStreamDelta(
  text: string,
  meta?: { turn_id?: string; segment?: number; offset?: number },
): string {
  let out = text
  if (
    typeof meta?.turn_id === 'string' &&
    meta.turn_id &&
    typeof meta.segment === 'number' &&
    typeof meta.offset === 'number'
  ) {
    if (streamTurnId === meta.turn_id) {
      if (meta.segment < streamSegment) return ''
      if (meta.segment === streamSegment) {
        if (meta.offset + out.length <= streamNextOffset) return ''
        if (meta.offset < streamNextOffset) {
          out = out.slice(streamNextOffset - meta.offset)
        }
        streamNextOffset = Math.max(streamNextOffset, meta.offset + text.length)
      } else {
        streamSegment = meta.segment
        streamNextOffset = meta.offset + text.length
        needsSegmentBreak = true
      }
    } else {
      streamTurnId = meta.turn_id
      streamSegment = meta.segment
      streamNextOffset = meta.offset + text.length
    }
  }
  return out
}

export function consumePendingSegmentBreak(existingBubbleText: string): string {
  if (!needsSegmentBreak) return ''
  needsSegmentBreak = false
  const current = pendingDeltaText || existingBubbleText
  if (!current || current.endsWith('\n\n')) return ''
  return current.endsWith('\n') ? '\n' : '\n\n'
}

export function flushPendingStreamText({ get, set }: ChatApi) {
  if (streamFlushTimer) {
    clearTimeout(streamFlushTimer)
    streamFlushTimer = null
  }
  const text = pendingDeltaText
  const reasoning = pendingReasoningText
  pendingDeltaText = ''
  pendingReasoningText = ''
  if (!text && !reasoning) return
  const view = reduceTranscript(
    {
      messages: get().messages,
      isStreaming: get().isStreaming,
      rawMessageCount: get().rawMessageCount,
    },
    { type: 'stream_flush', text, ...(reasoning ? { reasoning } : {}) },
  )
  set({ messages: view.messages, isStreaming: view.isStreaming })
}


export function queueStreamDelta(text: string) {
  pendingDeltaText += text
}

export function queueStreamReasoning(text: string) {
  pendingReasoningText += text
}

export function scheduleStreamFlush(api: ChatApi) {
  if (!streamFlushTimer) {
    streamFlushTimer = setTimeout(() => {
      streamFlushTimer = null
      flushPendingStreamText(api)
    }, STREAM_FLUSH_MS)
  }
}
