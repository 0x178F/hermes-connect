import {
  isReasoningEffort,
  type ReasoningEffort,
} from '@/core/gateway/protocol'
import { settleMessages, type ActiveToolCall } from '@/store/transcript'
import { translate } from '@/core/i18n/translate'
import {
  filterUnansweredQuestions,
  findStreamingAssistantIndex,
  newStreamBubble,
  type ChatApi,
} from './shared'
import {
  inferEffortFromModelName,
  lastOptimisticModelUpdateAt,
} from './modelActions'
import { reduceTranscript } from './reduceTranscript'
import {
  acceptStreamDelta,
  beginStreamTurn,
  consumePendingSegmentBreak,
  flushPendingStreamText,
  markStreamSegmentBreak,
  queueStreamDelta,
  queueStreamReasoning,
  resetStreamBuffers,
  scheduleStreamFlush,
} from './streaming'
import type { ChatState } from '../useChatStore'

type GatewayEventActions = Pick<ChatState, 'applyGatewayEvent'>

let sessionSettledSeq = 0
const settledSeqBySession = new Map<string, number>()
let lastUnscopedSettledSeq = 0

let promptSettledSeq = 0
const settledApprovalByPromptId = new Map<string, number>()
const settledApprovalBySession = new Map<string, number>()
let lastUnscopedApprovalSettledSeq = 0
const settledClarifyByPromptId = new Map<string, number>()
const settledClarifyBySession = new Map<string, number>()
let lastUnscopedClarifySettledSeq = 0

export function getSessionSettledSeq(): number {
  return sessionSettledSeq
}

export function getPromptSettledSeq(): number {
  return promptSettledSeq
}

function notePromptSettledEvent(
  kind: 'approval' | 'clarify',
  sessionId?: string | null,
  promptId?: string | null,
): void {
  promptSettledSeq += 1
  const byPrompt = kind === 'approval' ? settledApprovalByPromptId : settledClarifyByPromptId
  const bySession = kind === 'approval' ? settledApprovalBySession : settledClarifyBySession
  if (promptId) {
    byPrompt.set(promptId, promptSettledSeq)
    if (byPrompt.size > 128) {
      const oldest = byPrompt.keys().next().value
      if (oldest !== undefined) byPrompt.delete(oldest)
    }
  } else if (sessionId) {
    bySession.set(sessionId, promptSettledSeq)
    if (bySession.size > 64) {
      const oldest = bySession.keys().next().value
      if (oldest !== undefined) bySession.delete(oldest)
    }
  } else if (kind === 'approval') {
    lastUnscopedApprovalSettledSeq = promptSettledSeq
  } else {
    lastUnscopedClarifySettledSeq = promptSettledSeq
  }
}

export function didPromptSettleSince(
  kind: 'approval' | 'clarify',
  seqAtResume: number,
  runtimeId: string,
  durableId: string,
  promptId?: string | null,
): boolean {
  if (promptSettledSeq === seqAtResume) return false
  const unscoped = kind === 'approval' ? lastUnscopedApprovalSettledSeq : lastUnscopedClarifySettledSeq
  if (unscoped > seqAtResume) return true
  const byPrompt = kind === 'approval' ? settledApprovalByPromptId : settledClarifyByPromptId
  if (promptId && (byPrompt.get(promptId) ?? 0) > seqAtResume) return true
  const bySession = kind === 'approval' ? settledApprovalBySession : settledClarifyBySession
  return (bySession.get(runtimeId) ?? 0) > seqAtResume || (bySession.get(durableId) ?? 0) > seqAtResume
}

export function didSessionSettleSince(
  seqAtResume: number,
  runtimeId: string,
  durableId: string,
): boolean {
  if (sessionSettledSeq === seqAtResume) return false
  if (lastUnscopedSettledSeq > seqAtResume) return true
  const runtimeSeq = settledSeqBySession.get(runtimeId) ?? 0
  const durableSeq = settledSeqBySession.get(durableId) ?? 0
  return runtimeSeq > seqAtResume || durableSeq > seqAtResume
}

function noteSessionSettledEvent(sessionId?: string | null): void {
  sessionSettledSeq += 1
  if (!sessionId) {
    lastUnscopedSettledSeq = sessionSettledSeq
    return
  }
  settledSeqBySession.set(sessionId, sessionSettledSeq)
  if (settledSeqBySession.size > 64) {
    const oldest = settledSeqBySession.keys().next().value
    if (oldest !== undefined) settledSeqBySession.delete(oldest)
  }
}

function isToolCompletionError(payload: {
  error?: string | null
  result?: unknown
  result_text?: string | null
}): boolean {
  if (Boolean(payload.error)) return true
  const checkObject = (val: Record<string, unknown>): boolean => {
    if (val.is_error === true || val.ok === false || val.success === false) {
      return true
    }
    if (typeof val.error === 'string' && val.error.trim().length > 0) {
      return true
    }
    if (typeof val.exit_code === 'number' && val.exit_code !== 0) {
      return true
    }
    return false
  }
  const inspectRaw = (raw: unknown): boolean => {
    if (!raw) return false
    if (typeof raw === 'object' && !Array.isArray(raw)) {
      return checkObject(raw as Record<string, unknown>)
    }
    if (typeof raw !== 'string') return false
    const trimmed = raw.trim()
    if (!trimmed) return false
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return checkObject(parsed as Record<string, unknown>)
        }
      } catch {}
    }
    return /^error:/i.test(trimmed)
  }
  return inspectRaw(payload.result) || inspectRaw(payload.result_text)
}

export function createGatewayEventActions({
  get,
  set,
}: ChatApi): GatewayEventActions {
  return {
  applyGatewayEvent: (event) => {
    const currentSid = get().activeSessionId
    const currentStored = get().storedSessionId

    if (
      event.session_id &&
      event.session_id !== currentSid &&
      event.session_id !== currentStored
    ) {
      return
    }

    // Clear any stale transient error banner (e.g. a previous session.resume
    // timeout) as soon as live turn activity arrives for the active session.
    if (
      get().error &&
      (event.type === 'message.start' ||
        event.type === 'message.delta' ||
        event.type === 'reasoning.delta' ||
        event.type === 'thinking.delta' ||
        event.type === 'tool.start' ||
        event.type === 'tool.complete' ||
        event.type === 'message.complete')
    ) {
      set({ error: null })
    }

    // Pure delta events only append to the pending buffers; the 150ms
    // STREAM_FLUSH_MS timer flushes them in batches. Every other event flushes
    // pending text first so ordering (text before tool chips, before completion)
    // stays consistent.
    if (
      event.type !== 'message.delta' &&
      event.type !== 'reasoning.delta' &&
      event.type !== 'thinking.delta'
    ) {
      flushPendingStreamText({ get, set })
    }

    switch (event.type) {
      case 'message.start': {
        const payload = event.payload as { turn_id?: string } | undefined
        beginStreamTurn(payload?.turn_id)
        set(state => ({
          isStreaming: true,
          ...(event.execution_generation != null && {
            sessionInfo: { ...state.sessionInfo, execution_generation: event.execution_generation },
          }),
          ...(findStreamingAssistantIndex(state.messages) < 0 && {
            messages: [...state.messages, newStreamBubble()],
          }),
        }))
        break
      }

      case 'message.delta': {
        const payload = event.payload as
          | { text?: string | null; turn_id?: string; segment?: number; offset?: number }
          | undefined
        if (payload?.text === null) {
          markStreamSegmentBreak()
          break
        }
        const rawDelta = payload?.text ?? ''
        if (!rawDelta) break
        const delta = acceptStreamDelta(rawDelta, payload)
        if (!delta) break
        const msgs = get().messages
        const idx = findStreamingAssistantIndex(msgs)
        const prefix = consumePendingSegmentBreak(idx >= 0 ? (msgs[idx]?.text ?? '') : '')
        queueStreamDelta(prefix + delta)
        scheduleStreamFlush({ get, set })
        break
      }

      case 'message.interim': {
        const payload = event.payload as
          | { text?: string; already_streamed?: boolean }
          | undefined
        if (payload?.text && !payload.already_streamed) {
          const msgs = get().messages
          const idx = findStreamingAssistantIndex(msgs)
          const prefix = consumePendingSegmentBreak(idx >= 0 ? (msgs[idx]?.text ?? '') : '')
          queueStreamDelta(prefix + payload.text)
          flushPendingStreamText({ get, set })
        }
        markStreamSegmentBreak()
        break
      }

      case 'reasoning.delta':
      case 'thinking.delta': {
        const delta = (event.payload as { text: string } | undefined)?.text
        if (!delta) break
        queueStreamReasoning(delta)
        scheduleStreamFlush({ get, set })
        break
      }

      case 'tool.start': {
        const payload = event.payload as
          | {
              tool_call_id?: string
              tool_id?: string
              name: string
              context?: string
            }
          | undefined
        if (!payload) break
        const rawRef = payload.tool_call_id ?? payload.tool_id ?? ''
        set((state) => {
          const msgs = [...state.messages]
          const targetIdx = findStreamingAssistantIndex(msgs)
          if (targetIdx >= 0) {
            const target = msgs[targetIdx]!
            const tools = [...(target.tools ?? [])]
            const toolRef = rawRef || `anon-${tools.length}-${payload.name}`
            tools.push({
              id: toolRef,
              name: payload.name,
              context: payload.context,
              status: 'running',
            })
            msgs[targetIdx] = { ...target, tools }
          } else {
            const last = msgs[msgs.length - 1]
            if (last && last.role === 'assistant') {
              const tools = [...(last.tools ?? [])]
              const toolRef = rawRef || `anon-${tools.length}-${payload.name}`
              tools.push({
                id: toolRef,
                name: payload.name,
                context: payload.context,
                status: 'running',
              })
              msgs[msgs.length - 1] = { ...last, streaming: true, tools }
            } else {
              const fresh = newStreamBubble()
              const toolRef = rawRef || `anon-0-${payload.name}`
              fresh.tools = [
                {
                  id: toolRef,
                  name: payload.name,
                  context: payload.context,
                  status: 'running',
                },
              ]
              msgs.push(fresh)
            }
          }
          return { isStreaming: true, messages: msgs }
        })
        break
      }

      case 'tool.complete': {
        const payload = event.payload as
          | {
              tool_call_id?: string
              tool_id?: string
              name?: string
              summary?: string
              result?: unknown
              result_text?: string | null
              error?: string | null
              args?: Record<string, unknown>
              inline_diff?: string
            }
          | undefined
        if (!payload) break
        const toolRef = payload.tool_call_id ?? payload.tool_id ?? ''
        const nextStatus: ActiveToolCall['status'] = isToolCompletionError(
          payload,
        )
          ? 'error'
          : 'completed'
        set((state) => {
          const msgs = [...state.messages]
          const targetIdx = findStreamingAssistantIndex(msgs)
          const idx = targetIdx >= 0 ? targetIdx : msgs.length - 1
          const target = msgs[idx]
          if (target && target.role === 'assistant' && target.tools) {
            let matchedAnon = false
            const tools = target.tools.map((t) => {
              if (toolRef) {
                return t.id === toolRef
                  ? { ...t, status: nextStatus, summary: payload.summary }
                  : t
              }
              if (
                !matchedAnon &&
                t.status === 'running' &&
                (!payload.name || t.name === payload.name)
              ) {
                matchedAnon = true
                return { ...t, status: nextStatus, summary: payload.summary }
              }
              return t
            })
            msgs[idx] = { ...target, tools }
          }
          return { messages: msgs }
        })
        break
      }

      case 'message.complete': {
        noteSessionSettledEvent(event.session_id)
        resetStreamBuffers()
        const payload = event.payload as
          | {
              text?: string
              status?: string | null
              error?: unknown
              failure_reason?: unknown
              warning?: unknown
              billing?: { message?: unknown } | null
              error_surface?: {
                code?: unknown
                message?: unknown
                provider?: unknown
                usage_limit?: { message?: unknown } | null
              } | null
              usage?: {
                total?: number
                context_used?: number
                context_max?: number
              }
            }
          | undefined
        const nextContextTokens =
          typeof payload?.usage?.context_used === 'number' &&
          payload.usage.context_used > 0
            ? payload.usage.context_used
            : undefined
        const nextContextMax =
          typeof payload?.usage?.context_max === 'number' &&
          payload.usage.context_max > 0
            ? payload.usage.context_max
            : undefined
        const nonEmpty = (v: unknown): string | null =>
          typeof v === 'string' && v.trim() ? v.trim() : null
        const topLevelError = nonEmpty(payload?.error)
        const surfacedError =
          payload?.status === 'error' ||
          Boolean(payload?.error_surface) ||
          Boolean(topLevelError)
            ? nonEmpty(payload?.error_surface?.message) ||
              nonEmpty(payload?.error_surface?.usage_limit?.message) ||
              topLevelError ||
              nonEmpty(payload?.billing?.message) ||
              nonEmpty(payload?.warning) ||
              nonEmpty(payload?.failure_reason) ||
              nonEmpty(payload?.error_surface?.code) ||
              translate('errors.unexpectedError')
            : null
        const view = reduceTranscript(
          {
            messages: get().messages,
            isStreaming: get().isStreaming,
            rawMessageCount: get().rawMessageCount,
          },
          {
            type: 'turn_end',
            ...(payload?.text ? { text: payload.text } : {}),
          },
        )
        set((state) => ({
          messages: view.messages,
          isStreaming: view.isStreaming,
          pendingApproval: null,
          pendingClarify: null,
          ...(surfacedError ? { error: surfacedError } : {}),
          contextTokens: nextContextTokens ?? state.contextTokens,
          contextMaxTokens: nextContextMax ?? state.contextMaxTokens,
        }))
        break
      }

      case 'session.usage': {
        const payload = event.payload as
          | {
              total_tokens?: number
              context_tokens?: number
              last_prompt_tokens?: number
              context_length?: number | null
              usage?: {
                total?: number
                context_used?: number
                context_max?: number
              }
            }
          | undefined
        // Only true context-window measurements belong in `contextTokens`.
        // Cumulative session totals (`usage.total`, `total_tokens`) sum every
        // API call across the session and easily exceed the model context limit.
        const nextTokens =
          typeof payload?.usage?.context_used === 'number' &&
          payload.usage.context_used > 0
            ? payload.usage.context_used
            : typeof payload?.context_tokens === 'number' && payload.context_tokens > 0
              ? payload.context_tokens
              : typeof payload?.last_prompt_tokens === 'number' && payload.last_prompt_tokens > 0
                ? payload.last_prompt_tokens
                : undefined
        const nextMax =
          typeof payload?.usage?.context_max === 'number' && payload.usage.context_max > 0
            ? payload.usage.context_max
            : typeof payload?.context_length === 'number' && payload.context_length > 0
              ? payload.context_length
              : undefined
        if (nextTokens !== undefined || nextMax !== undefined) {
          set({
            ...(nextTokens !== undefined ? { contextTokens: nextTokens } : {}),
            ...(nextMax !== undefined ? { contextMaxTokens: nextMax } : {}),
          })
        }
        break
      }

      case 'approval.request': {
        const payload = event.payload as
          | {
              prompt_id: string
              request_id?: string
              command?: string
              description?: string
              choices?: string[]
              execution_generation?: number
            }
          | undefined
        if (!payload) break
        const gen =
          typeof payload.execution_generation === 'number'
            ? payload.execution_generation
            : typeof event.execution_generation === 'number'
              ? event.execution_generation
              : undefined
        set((state) => ({
          pendingApproval: {
            prompt_id: payload.prompt_id,
            request_id: payload.request_id,
            command: payload.command ?? '',
            description: payload.description,
            choices: payload.choices,
          },
          ...(gen !== undefined
            ? {
                sessionInfo: {
                  ...(state.sessionInfo ?? {}),
                  execution_generation: gen,
                },
              }
            : {}),
        }))
        break
      }

      case 'approval.settled': {
        const settledId = (event.payload as { prompt_id?: string } | undefined)
          ?.prompt_id
        notePromptSettledEvent('approval', event.session_id, settledId)
        set((state) => {
          const currentId = state.pendingApproval?.prompt_id
          if (settledId && currentId && settledId !== currentId) return state
          return { pendingApproval: null }
        })
        break
      }

      case 'clarify.request': {
        const payload = event.payload as
          | {
              prompt_id: string
              request_id?: string
              qid?: string
              question?: string
              choices?: string[]
              multi_select?: boolean
              execution_generation?: number
              answers?: Record<string, unknown>
              questions?: Array<{
                qid?: string
                question?: string
                choices?: string[]
                multi_select?: boolean
              }>
            }
          | undefined
        if (!payload) break
        const gen =
          typeof payload.execution_generation === 'number'
            ? payload.execution_generation
            : typeof event.execution_generation === 'number'
              ? event.execution_generation
              : undefined
        const locked =
          payload.answers && typeof payload.answers === 'object'
            ? payload.answers
            : null
        const validQuestions = filterUnansweredQuestions(payload.questions, locked)
        const headQ = validQuestions[0]
        const activeQuestion = headQ ? headQ.question : payload.question
        if (!activeQuestion) break
        const extraQuestions = headQ ? validQuestions.slice(1) : []
        set((state) => ({
          pendingClarify: {
            prompt_id: payload.prompt_id,
            request_id: payload.request_id,
            qid: headQ ? headQ.qid : payload.qid,
            question: activeQuestion,
            choices: headQ ? headQ.choices : payload.choices,
            multi_select: headQ ? headQ.multi_select : payload.multi_select,
            ...(extraQuestions.length > 0
              ? { remainingQuestions: extraQuestions }
              : {}),
          },
          ...(gen !== undefined
            ? {
                sessionInfo: {
                  ...(state.sessionInfo ?? {}),
                  execution_generation: gen,
                },
              }
            : {}),
        }))
        break
      }

      case 'clarify.settled': {
        const settledId = (event.payload as { prompt_id?: string } | undefined)
          ?.prompt_id
        notePromptSettledEvent('clarify', event.session_id, settledId)
        set((state) => {
          const currentId = state.pendingClarify?.prompt_id
          if (settledId && currentId && settledId !== currentId) return state
          return { pendingClarify: null }
        })
        break
      }

      case 'session.title': {
        const payload = event.payload as { title?: string } | undefined
        if (payload?.title) {
          set({ sessionTitle: payload.title })
        }
        break
      }

      case 'session.info': {
        const payload = event.payload as
          | {
              stored_session_id?: string | null
              model?: string | null
              provider?: string | null
              reasoning_effort?: string | null
              reasoning_effort_wire?: string | null
              fast?: boolean | null
              execution_generation?: number | null
              revision?: number | null
              running?: boolean | null
              pending?: Array<{ status?: string }> | null
            }
          | undefined
        if (!payload) break
        const hasQueuedPending =
          Array.isArray(payload.pending) &&
          payload.pending.some(
            (p) => p?.status === 'queued' || p?.status === 'started',
          )
        const settledIdle = payload.running === false && !hasQueuedPending
        if (settledIdle) {
          noteSessionSettledEvent(payload.stored_session_id ?? event.session_id)
          resetStreamBuffers()
        }
        const isOptimisticWindow =
          Date.now() - lastOptimisticModelUpdateAt < 1800
        set((state) => {
          const nextModel = isOptimisticWindow
            ? (state.sessionInfo?.model ?? payload.model)
            : (payload.model ?? state.sessionInfo?.model)
          const nextProvider = isOptimisticWindow
            ? (state.sessionInfo?.provider ?? payload.provider)
            : (payload.provider ?? state.sessionInfo?.provider)
          const modelSuffixEffort = inferEffortFromModelName(nextModel)
          const rawEffort = (payload.reasoning_effort || '').toLowerCase()
          const payloadEffort: ReasoningEffort | null = isReasoningEffort(
            rawEffort,
          )
            ? rawEffort
            : null
          const resolvedEffort = isOptimisticWindow
            ? state.reasoningEffort
            : (modelSuffixEffort ?? payloadEffort ?? state.reasoningEffort)
          const needsMessageSettle =
            settledIdle &&
            (state.isStreaming ||
              state.messages.some(
                (m) =>
                  Boolean(m.streaming) ||
                  Boolean(m.tools?.some((t) => t.status === 'running')),
              ))
          return {
            sessionInfo: {
              ...(state.sessionInfo ?? {}),
              execution_generation:
                payload.execution_generation ??
                (typeof event.execution_generation === 'number'
                  ? event.execution_generation
                  : undefined) ??
                state.sessionInfo?.execution_generation ??
                null,
              revision: payload.revision ?? state.sessionInfo?.revision ?? null,
              model: nextModel,
              provider: nextProvider,
              reasoning_effort: resolvedEffort,
              reasoning_effort_wire:
                payload.reasoning_effort_wire ??
                state.sessionInfo?.reasoning_effort_wire,
              fast: payload.fast ?? state.sessionInfo?.fast,
            },
            reasoningEffort: resolvedEffort,
            ...(settledIdle
              ? {
                  isStreaming: false,
                  pendingApproval: null,
                  pendingClarify: null,
                  ...(needsMessageSettle
                    ? { messages: settleMessages(state.messages) }
                    : {}),
                }
              : {}),
          }
        })
        break
      }

      case 'error': {
        noteSessionSettledEvent(event.session_id)
        resetStreamBuffers()
        const payload = event.payload as { message?: string } | undefined
        set((state) => ({
          messages: settleMessages(state.messages),
          isStreaming: false,
          error: payload?.message ?? translate('errors.unexpectedError'),
        }))
        break
      }
    }
  },

  }
}
