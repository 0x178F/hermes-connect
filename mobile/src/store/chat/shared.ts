import type { SessionLiveInfo } from '@/core/gateway/protocol'
import type { ChatMessageItem } from '@/store/transcript'
import type { ChatState } from '../useChatStore'

export const INACTIVE_WORKER_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'done',
  'exited',
  'failed',
  'stopped',
  'cancelled',
  'canceled',
  'killed',
  'interrupted',
])

export function mergeSessionFences(
  prev: SessionLiveInfo | null,
  fences: { revision?: number; execution_generation?: number },
  overrides?: Partial<SessionLiveInfo>,
): SessionLiveInfo {
  return {
    ...(prev ?? {}),
    ...(overrides ?? {}),
    ...(typeof fences.revision === 'number'
      ? { revision: fences.revision }
      : {}),
    ...(typeof fences.execution_generation === 'number'
      ? { execution_generation: fences.execution_generation }
      : {}),
  }
}

type ChatGet = () => ChatState
type ChatSet = (
  partial:
    | Partial<ChatState>
    | ((state: ChatState) => Partial<ChatState>),
) => void

export interface ChatApi {
  get: ChatGet
  set: ChatSet
}

export function findStreamingAssistantIndex(msgs: readonly ChatMessageItem[]): number {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === 'assistant' && msgs[i]?.streaming) {
      return i
    }
  }
  return -1
}

interface ClarifyQuestionEntry {
  qid?: string
  question: string
  choices?: string[]
  multi_select?: boolean
}

export function filterUnansweredQuestions(
  rawQuestions: unknown,
  lockedAnswers: Record<string, unknown> | null,
): ClarifyQuestionEntry[] {
  if (!Array.isArray(rawQuestions)) return []
  return (
    rawQuestions as Array<{
      qid?: string
      question?: string
      choices?: string[]
      multi_select?: boolean
    }>
  ).filter(
    (q): q is ClarifyQuestionEntry =>
      typeof q?.question === 'string' &&
      q.question.trim().length > 0 &&
      !(
        q.qid &&
        lockedAnswers &&
        Object.prototype.hasOwnProperty.call(lockedAnswers, q.qid)
      ),
  )
}

export function newStreamBubble(
  idSuffix: string | number = Date.now(),
  timestamp = Date.now(),
): ChatMessageItem {
  return {
    id: `assistant-stream-${idSuffix}`,
    role: 'assistant',
    text: '',
    timestamp,
    streaming: true,
    tools: [],
  }
}

let outboxFlushHoldDepth = 0
let outboxFlushHoldEpoch = 0

export function holdOutboxFlush(): () => void {
  const epoch = outboxFlushHoldEpoch
  outboxFlushHoldDepth += 1
  let released = false
  return () => {
    if (released || epoch !== outboxFlushHoldEpoch) return
    released = true
    outboxFlushHoldDepth = Math.max(0, outboxFlushHoldDepth - 1)
  }
}

export function isOutboxFlushHeld(): boolean {
  return outboxFlushHoldDepth > 0
}

export function resetOutboxFlushHold(): void {
  outboxFlushHoldEpoch += 1
  outboxFlushHoldDepth = 0
}
