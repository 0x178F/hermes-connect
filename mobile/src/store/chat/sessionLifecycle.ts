import type {
  PendingApproval,
  PendingClarify,
  SessionCreateResult,
  SessionLiveInfo,
  SessionResumeResult,
  TranscriptMessage,
} from '@/core/gateway/protocol'
import { GatewayRpcError, isMethodUnavailable } from '@/core/gateway/client'
import type { HermesGatewayClient } from '@/core/gateway/client'
import { useSettingsStore } from '@/store/useSettingsStore'
import { translate } from '@/core/i18n/translate'
import {
  filterUnansweredQuestions,
  findStreamingAssistantIndex,
  holdOutboxFlush,
  mergeSessionFences,
  newStreamBubble,
  type ChatApi,
} from './shared'
import {
  didPromptSettleSince,
  didSessionSettleSince,
  getPromptSettledSeq,
  getSessionSettledSeq,
} from './gatewayEvents'
import {
  switchSessionModel,
} from './modelActions'
import { resolveSessionEffort, tieredEffortFor } from '../models'
import {
  imageEchoKey,
  reapplyImageEchoes,
  reduceTranscript,
  rememberImageEchoes,
  unabsorbedLocalUsers,
  type ImageEchoEntry,
  type TranscriptView,
} from './reduceTranscript'
import { flushPendingStreamText, resetStreamBuffers } from './streaming'
import {
  clearHotTranscriptCache,
  deleteSessionCache,
  getSessionCache,
  putSessionCache,
} from '@/core/storage/transcriptCache'
import {
  cleanUserText,
  estimateTranscriptTokens,
  mapTranscriptToMessages,
  settleMessages,
  transcriptCharCount,
} from '../transcript'
import type { ChatMessageItem } from '@/store/transcript'
import type { ChatState } from '../useChatStore'

// Image-echo registry: durable rows carry text only, so attached photos are
// re-applied from here on every rebuild (streaming or idle).
let imageEchoEntriesState: ImageEchoEntry[] = []
let activeHydration: {
  promise: Promise<void>
  generation: number
  sessionId: string
} | null = null
let activeResumeRelease: (() => void) | null = null

function clearActiveResumeHold(): void {
  activeResumeRelease?.()
  activeResumeRelease = null
  activeHydration = null
}

export function getActiveResume(): {
  promise: Promise<void>
  generation: number
  sessionId: string
} | null {
  return activeHydration
}

export function getSessionGeneration(): number {
  return sessionGeneration
}

export function recordLocalImageEcho(
  sessionId: string | null | undefined,
  text: string,
  dataUrl: string | readonly string[] | undefined,
): void {
  if (!sessionId || !dataUrl) return
  const urls = Array.isArray(dataUrl) ? dataUrl.filter(Boolean) : [dataUrl]
  if (urls.length === 0) return
  imageEchoEntriesState = rememberImageEchoes(imageEchoEntriesState, [
    [imageEchoKey(sessionId, cleanUserText(text)), urls],
  ])
}

export function invalidateSessionHydrations() {
  sessionGeneration++
  sessionScopeVersion++
  transcriptSyncingGen = null
  clearActiveResumeHold()
  clearHotTranscriptCache()
  // Cleared on connection/profile switch to bound memory.
  imageEchoEntriesState = []
  resetStreamBuffers()
}

export function getSessionScopeVersion() {
  return sessionScopeVersion
}

export function bumpSessionGeneration() {
  return ++sessionGeneration
}

function readSessionInfo(result: SessionCreateResult | SessionResumeResult): SessionLiveInfo | null {
  const { info, revision, execution_generation } = result
  if (!info && revision == null && execution_generation == null) return null
  return {
    ...info,
    revision: revision ?? info?.revision,
    execution_generation: execution_generation ?? info?.execution_generation,
  }
}

const FULL_SYNC_MAX_BYTES = 512 * 1024
export const GIANT_SESSION_ROWS = 150
// Cold-open pull ceiling sized to stay safely under the 16 MiB frame limit.
export const FRAME_SAFE_ROWS = 2000
/** Initial page size when cold-opening a large session; older rows page in on demand. */
export const TRANSCRIPT_COLD_OPEN_PAGE = 40

function shouldPullFullHistory(s: {
  rawMessageCount: number
  transcriptBytesHint: number | null
}): boolean {
  if (s.transcriptBytesHint != null) return s.transcriptBytesHint <= FULL_SYNC_MAX_BYTES
  return s.rawMessageCount <= GIANT_SESSION_ROWS
}

function isRpcTimeoutError(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith('RPC timeout (')
}

/**
 * Resumes a session with deferred history so large transcripts do not ride on
 * the resume frame. Falls back once to a plain `session.resume` if an older
 * gateway rejects the deferred flags (`-32602`, `4000`, or `4001`).
 */
export async function resumeWithDeferHistory(
  client: HermesGatewayClient,
  sessionId: string,
  profile: string,
  allowTimeoutRetry = true,
): Promise<SessionResumeResult> {
  const base = { session_id: sessionId, profile, source: 'mobile' }
  try {
    return await client.call('session.resume', {
      ...base,
      defer_history: true,
      omit_messages: true,
    })
  } catch (err) {
    if (
      err instanceof GatewayRpcError &&
      (err.code === -32602 || err.code === 4000 || err.code === 4001)
    ) {
      return client.call('session.resume', base)
    }
    if (allowTimeoutRetry && isRpcTimeoutError(err) && client.connectionState === 'open') {
      return resumeWithDeferHistory(client, sessionId, profile, false)
    }
    throw err
  }
}


let sessionGeneration = 0
let sessionScopeVersion = 0
let transcriptSyncingGen: number | null = null

type SessionLifecycleActions = Pick<
  ChatState,
  | 'startNewSession'
  | 'resumeSession'
  | 'hydrateSession'
  | 'loadOlderMessages'
  | 'syncActiveSessionTranscript'
>

export function createSessionLifecycle({
  get,
  set,
}: ChatApi): SessionLifecycleActions {
  return {
  startNewSession: async (client, profile = 'default', options) => {
    clearActiveResumeHold()
    const generation = ++sessionGeneration
    set({ error: null, isSwitchingSession: true })
    const res = await client.call('session.create', { profile, source: 'gui' }).catch((err: unknown) => {
      if (generation === sessionGeneration) {
        set({
          isSwitchingSession: false,
          error: err instanceof Error ? err.message : translate('errors.sessionLoadFailed'),
        })
      }
      throw err
    })
    if (generation !== sessionGeneration) return res.session_id
    resetStreamBuffers()
    const { mainModel, mainModelProvider } = useSettingsStore.getState()
    const shouldApplyMainModel = Boolean(
      !options?.skipMainModel &&
        mainModel &&
        mainModelProvider &&
        res.info &&
        (res.info.model !== mainModel ||
          res.info.provider !== mainModelProvider),
    )
    const info = readSessionInfo(res)
    const prevEffort = get().reasoningEffort
    const initialInfo = shouldApplyMainModel
      ? { ...info, model: mainModel, provider: mainModelProvider }
      : info
    const inventory = get().modelInventory
    const tieredEffort = tieredEffortFor(
      initialInfo?.model,
      initialInfo?.provider,
      inventory,
    )
    const resolvedEffort = resolveSessionEffort(
      initialInfo?.model,
      initialInfo?.provider,
      // When overriding to the persisted mainModel, the create-session's effort
      // belongs to a DIFFERENT model — don't trust it; keep the user's pick
      // (tiered mainModels still resolve their tier from the name).
      shouldApplyMainModel ? null : initialInfo?.reasoning_effort,
      inventory,
      prevEffort,
    )
    set(() => ({
      activeSessionId: res.session_id,
      storedSessionId: res.stored_session_id,
      sessionTitle: translate('chat.newChat'),
      isCronSession: false,
      reasoningEffort: resolvedEffort,
      messages: mapTranscriptToMessages(res.messages ?? [], false),
      rawMessageCount: res.message_count ?? 0,
      transcriptBytesHint: null,
      olderMessagesCursor: null,
      isLoadingOlderMessages: false,
      isStreaming: false,
      isSwitchingSession: false,
      sessionInfo: initialInfo,
      contextTokens: 0,
      activeWorkers: [],
      pendingApproval: null,
      pendingClarify: null,
    }))
    if (shouldApplyMainModel) {
      void switchSessionModel(client, {
        sessionId: res.session_id,
        revision: info?.revision,
        generation: info?.execution_generation,
        model: mainModel,
        provider: mainModelProvider,
        profile,
      })
        .then((mutRes) => {
          if (generation !== sessionGeneration || get().activeSessionId !== res.session_id) {
            return
          }
          if (
            mutRes &&
            (typeof mutRes.revision === 'number' ||
              typeof mutRes.execution_generation === 'number')
          ) {
            set((state) => ({
              sessionInfo: mergeSessionFences(state.sessionInfo, mutRes),
            }))
          }
        })
        .catch(() => {
          if (generation !== sessionGeneration || get().activeSessionId !== res.session_id) {
            return
          }
          set((state) => {
            if (
              state.sessionInfo?.model !== mainModel ||
              state.sessionInfo?.provider !== mainModelProvider
            ) {
              return state
            }
            return {
              sessionInfo: {
                ...state.sessionInfo,
                model: info?.model,
                provider: info?.provider,
              },
              ...(tieredEffort != null && state.reasoningEffort === tieredEffort
                ? {
                    reasoningEffort: resolveSessionEffort(
                      info?.model,
                      info?.provider,
                      info?.reasoning_effort,
                      inventory,
                      prevEffort,
                    ),
                  }
                : {}),
            }
          })
        })
    }
    if (get().modelInventory.length === 0) {
      void get().refreshModelInventory(client, profile).catch(() => {})
    }
    // A fresh session can now receive what was queued while offline.
    if (!options?.skipOutboxFlush && get().outbox.length > 0) {
      void get().flushOutbox(client, profile)
    }
    return res.session_id
  },

  resumeSession: async (
    client,
    sessionId,
    profile = 'default',
    titleHint,
    isCron,
  ) => {
    clearActiveResumeHold()
    set({ error: null })
    const previousRuntimeSid = get().activeSessionId
    const outgoing = get()
    if (
      outgoing.storedSessionId &&
      outgoing.storedSessionId !== sessionId &&
      !outgoing.isStreaming &&
      outgoing.messages.length > 0
    ) {
      putSessionCache(
        outgoing.storedSessionId,
        outgoing.sessionTitle,
        outgoing.messages,
        outgoing.rawMessageCount,
        outgoing.transcriptBytesHint,
        {
          olderMessagesCursor: outgoing.olderMessagesCursor,
          contextTokens: outgoing.contextTokens,
          isCronSession: outgoing.isCronSession,
          sessionInfo: outgoing.sessionInfo,
          persistDisk: false,
        },
      )
    }
    const cached = getSessionCache(sessionId)
    const isSameOpenSession =
      get().storedSessionId === sessionId &&
      (get().messages.length > 0 || Boolean(get().activeSessionId))
    if (!isSameOpenSession) {
      set({
        activeSessionId: null,
        storedSessionId: sessionId,
        sessionTitle: titleHint ?? cached?.title ?? translate('chat.newChat'),
        isCronSession: isCron ?? cached?.isCronSession ?? false,
        sessionInfo: cached?.sessionInfo ?? null,
        messages: cached ? settleMessages(cached.messages) : [],
        rawMessageCount: cached?.messageCount ?? cached?.messages.length ?? 0,
        transcriptBytesHint: cached?.transcriptBytesHint ?? null,
        olderMessagesCursor: cached?.olderMessagesCursor ?? null,
        isLoadingOlderMessages: false,
        contextTokens: cached?.contextTokens ?? 0,
        activeWorkers: [],
        isStreaming: false,
        pendingApproval: null,
        pendingClarify: null,
        isSwitchingSession: true,
      })
    }
    if (client.connectionState !== undefined && client.connectionState !== 'open') {
      ++sessionGeneration
      resetStreamBuffers()
      set({ isSwitchingSession: false })
      get().queueSessionOpen({ sessionId, title: titleHint, isCron })
      return null
    }
    const releaseOutboxFlush = holdOutboxFlush()
    activeResumeRelease = releaseOutboxFlush
    const hydration = get().hydrateSession(client, sessionId, profile, titleHint, isCron)
    const generation = sessionGeneration
    const entry = { promise: hydration, generation, sessionId }
    activeHydration = entry
    let flushedReady = false
    try {
      await hydration
      if (generation !== sessionGeneration) return null
      // The old runtime id is dead to this view: drop its replay watermark
      // so every reconnect stops paying a session.events.since for it.
      const nextRuntimeSid = get().activeSessionId
      if (previousRuntimeSid && nextRuntimeSid && previousRuntimeSid !== nextRuntimeSid) {
        // `?.`: many store tests drive this with partial {call} fakes.
        client.forgetSession?.(previousRuntimeSid)
      }
      flushedReady = Boolean(nextRuntimeSid)
      return nextRuntimeSid
    } catch (err) {
      if (generation === sessionGeneration) {
        const suppressLiveReattachTimeout =
          isSameOpenSession && isRpcTimeoutError(err) && get().isStreaming
        set({
          isSwitchingSession: false,
          ...(suppressLiveReattachTimeout
            ? {}
            : {
                error:
                  err instanceof Error
                    ? err.message
                    : translate('errors.sessionLoadFailed'),
              }),
        })
      }
      throw err
    } finally {
      releaseOutboxFlush()
      if (activeResumeRelease === releaseOutboxFlush) {
        activeResumeRelease = null
      }
      if (activeHydration === entry) {
        activeHydration = null
      }
      if (
        flushedReady &&
        generation === sessionGeneration &&
        (client.connectionState === undefined || client.connectionState === 'open')
      ) {
        const current = get()
        const sid = current.activeSessionId
        const durable = current.storedSessionId
        const hasPendingForSession = current.outbox.some(
          (e) => !e.sessionId || e.sessionId === sid || e.sessionId === durable,
        )
        if (hasPendingForSession) {
          void current.flushOutbox(client, profile).catch(() => {})
        }
      }
    }
  },

  hydrateSession: async (
    client,
    sessionId,
    profile = 'default',
    titleHint,
    isCron,
  ) => {
    const generation = ++sessionGeneration
    const isSameSession =
      get().storedSessionId === sessionId || get().activeSessionId === sessionId
    if (isSameSession) {
      flushPendingStreamText({ get, set })
    }
    resetStreamBuffers()
    // Cold open with no cached page: request the tail page in parallel with
    // session.resume instead of serially after it (one saved round trip per
    // open). session.transcript is a canonical stored read and resolves the
    // stored id, so it does not need resume's runtime id. The page is only
    // adopted below when resume confirms the same durable id; a rejected
    // prefetch is the transcript-unavailable answer itself (no second dial).
    let tailPageFailed = false
    const tailPageInFlight = getSessionCache(sessionId)
      ? null
      : client
          .call('session.transcript', {
            session_id: sessionId,
            profile,
            order: 'latest',
            limit: TRANSCRIPT_COLD_OPEN_PAGE,
            inline_images: true,
          })
          .catch((err: unknown) => {
            if (!isMethodUnavailable(err)) tailPageFailed = true
            return null
          })
    const res = await resumeWithDeferHistory(client, sessionId, profile)
    if (generation !== sessionGeneration) return
    const settledSeqAtResume = getSessionSettledSeq()
    const promptSettledSeqAtResume = getPromptSettledSeq()
    const durableId =
      res.session_key ?? res.stored_session_id ?? res.resumed ?? sessionId
    // Bind runtime session id immediately so terminal events arriving while
    // session.history / session.transcript is in flight are routed to this chat.
    if (
      get().storedSessionId === sessionId ||
      get().storedSessionId === durableId
    ) {
      set({ activeSessionId: res.session_id, storedSessionId: durableId })
    }
    const approvalAtResume = get().pendingApproval
    const clarifyAtResume = get().pendingClarify
    const resolvedIsCron =
      isCron ?? (sessionId.startsWith('cron_') || durableId.startsWith('cron_'))

    // Paint from unified cache first; skip full history fetch when the cached
    // row count matches resume's message_count or when the session exceeds caps.
    const cachePaint =
      getSessionCache(durableId) ??
      (sessionId !== durableId ? getSessionCache(sessionId) : null)
    const paintCount = cachePaint?.messageCount
    // The byte hint belongs to the session it was measured on.
    const knownHint =
      (get().storedSessionId === durableId ? get().transcriptBytesHint : null) ??
      cachePaint?.transcriptBytesHint ??
      null
    const small = shouldPullFullHistory({
      rawMessageCount: res.message_count ?? 0,
      transcriptBytesHint: knownHint,
    })
    const cacheStale =
      res.message_count != null && paintCount !== res.message_count
    const fitsOneFrame = (res.message_count ?? 0) <= FRAME_SAFE_ROWS
    let hist: { count?: number; messages: TranscriptMessage[] } | null = null
    let fetchAttempted = false
    let pagedOlderCursor: string | null | undefined
    let pagedDidPull = false
    const liveCanonicalTurn = Boolean(res.running && res.messages_omitted)
    if (!cachePaint || cacheStale || liveCanonicalTurn) {
      if (small) {
        fetchAttempted = true
        hist = await client
          .call('session.history', { session_id: res.session_id, profile })
          .catch(() => null)
      } else {
        // Large sessions page only the latest display-projected window on the
        // canonical leg (bounded to fit one WS frame), avoiding multi-MB
        // session.history pulls while still refreshing stale caches.
        let paged: { rows?: unknown; next_cursor?: string | null } | null
        let transcriptFailed = false
        if (tailPageInFlight && durableId === sessionId) {
          paged = await tailPageInFlight
          transcriptFailed = tailPageFailed
        } else {
          // No prefetch (cache existed but is stale) or resume resolved a
          // different durable id (discard the prefetched page): page the
          // runtime id serially.
          paged = await client
            .call('session.transcript', {
              session_id: res.session_id,
              profile,
              order: 'latest',
              limit: TRANSCRIPT_COLD_OPEN_PAGE,
              inline_images: true,
            })
            .catch((err: unknown) => {
              if (!isMethodUnavailable(err)) transcriptFailed = true
              return null
            })
        }
        if (paged && Array.isArray(paged.rows)) {
          hist = { count: res.message_count, messages: paged.rows }
          pagedOlderCursor = paged.next_cursor ?? null
          pagedDidPull = true
        } else if (!cachePaint && fitsOneFrame) {
          fetchAttempted = true
          hist = await client
            .call('session.history', { session_id: res.session_id, profile })
            .catch(() => null)
          if (hist) {
            pagedOlderCursor = null
            pagedDidPull = true
          }
        } else if (!cachePaint && !fitsOneFrame && transcriptFailed) {
          fetchAttempted = true
        }
      }
    }
    if (generation !== sessionGeneration) return
    flushPendingStreamText({ get, set })
    const wireRows =
      (Array.isArray(hist?.messages) ? hist.messages : null) ??
      (Array.isArray(res.messages) &&
      (res.messages.length > 0 || res.message_count === 0)
        ? res.messages
        : null)
    // History is the canonical transcript on resume; a silent empty fallback
    // reads as "this chat has no messages" and hides a transport failure.
    if (fetchAttempted && !hist && !wireRows && !cachePaint) {
      set({ error: translate('errors.historyUnavailable') })
    }
    let mapped: ChatMessageItem[]
    let estimatedTokens: number
    const sameSessionOpen = get().storedSessionId === durableId
    const prevMessages = sameSessionOpen ? get().messages : []
    const prevStreamIdx = sameSessionOpen
      ? findStreamingAssistantIndex(prevMessages)
      : -1
    const prevStreaming = prevStreamIdx >= 0 ? prevMessages[prevStreamIdx] : null
    const hasActivePending =
      Array.isArray(res.pending) &&
      res.pending.some((p) => p?.status === 'started' || p?.status === 'queued')
    const serverRunning =
      typeof res.running === 'boolean' || res.inflight !== undefined
        ? Boolean(res.running || res.inflight?.streaming || hasActivePending)
        : Boolean(sameSessionOpen && get().isStreaming)
    const settledMidHydrate = didSessionSettleSince(
      settledSeqAtResume,
      res.session_id,
      durableId,
    )
    const keepLiveStream = serverRunning && !settledMidHydrate
    if (wireRows) {
      mapped = mapTranscriptToMessages(wireRows, resolvedIsCron)
      estimatedTokens = estimateTranscriptTokens(wireRows)
    } else if (
      sameSessionOpen &&
      prevMessages.length > 0 &&
      prevMessages.filter((m) => !m.streaming).length >=
        (cachePaint?.messages.length ?? 0)
    ) {
      mapped = settleMessages(prevMessages).map((m) => ({ ...m }))
      estimatedTokens = get().contextTokens || cachePaint?.contextTokens || 0
    } else {
      mapped = settleMessages(cachePaint?.messages ?? []).map((m) => ({ ...m }))
      estimatedTokens = cachePaint?.contextTokens ?? 0
    }
    // Re-hydrating the same session (reconnect, replay gap) must not wipe
    // prompts that are still only local: queued/outbox user bubbles and
    // in-flight prompts during a live stream stay unless a durable row
    // absorbed them. Kept before the inflight bubble so the live bubble stays last.
    if (sameSessionOpen) {
      const remembered: Array<readonly [string, string[]]> = []
      for (const local of prevMessages) {
        if (local.role === 'user') {
          const urls = local.images?.length ? local.images : local.image ? [local.image] : []
          if (urls.length > 0) {
            remembered.push([
              imageEchoKey(durableId, cleanUserText(local.wireText ?? local.text)),
              urls,
            ])
          }
        }
      }
      if (remembered.length > 0) {
        imageEchoEntriesState = rememberImageEchoes(
          imageEchoEntriesState,
          remembered,
        )
      }
      const outboxIds = new Set(get().outbox.map((e) => e.id))
      const mappedIds = new Set(mapped.map((m) => m.id))
      mapped.push(
        ...unabsorbedLocalUsers(mapped, prevMessages).filter(
          (m) =>
            !mappedIds.has(m.id) &&
            (keepLiveStream || m.queued === true || outboxIds.has(m.id)),
        ),
      )
    }
    reapplyImageEchoes(mapped, imageEchoEntriesState, durableId)
    if (res.inflight?.assistant) {
      const inflightText = res.inflight.assistant
      const localText = prevStreaming?.text ?? ''
      const nextInflight: ChatMessageItem = {
        id: prevStreaming?.id ?? `inflight-${Date.now()}`,
        role: 'assistant',
        text: localText.length > inflightText.length ? localText : inflightText,
        ...(prevStreaming?.reasoning ? { reasoning: prevStreaming.reasoning } : {}),
        ...(prevStreaming?.tools && prevStreaming.tools.length > 0
          ? { tools: prevStreaming.tools }
          : {}),
        timestamp: prevStreaming?.timestamp ?? Date.now(),
        streaming: keepLiveStream && Boolean(res.inflight.streaming ?? res.running ?? true),
      }
      const existingIdx = prevStreaming
        ? mapped.findIndex((m) => m.id === prevStreaming.id)
        : -1
      if (existingIdx >= 0) {
        mapped[existingIdx] = nextInflight
      } else {
        mapped.push(nextInflight)
      }
      if (!keepLiveStream) {
        mapped = settleMessages(mapped)
      }
    } else if (keepLiveStream) {
      const lastMapped = mapped[mapped.length - 1]
      if (lastMapped?.role === 'assistant') {
        lastMapped.streaming = true
        if (prevStreaming) {
          if (prevStreaming.text.length > lastMapped.text.length) {
            lastMapped.text = prevStreaming.text
          }
          if (
            prevStreaming.reasoning &&
            prevStreaming.reasoning.length > (lastMapped.reasoning?.length ?? 0)
          ) {
            lastMapped.reasoning = prevStreaming.reasoning
          }
          if (prevStreaming.tools && prevStreaming.tools.length > 0) {
            const existingTools = lastMapped.tools ?? []
            const existingIds = new Set(existingTools.map((t) => t.id))
            const extra = prevStreaming.tools.filter((t) => !existingIds.has(t.id))
            if (extra.length > 0) {
              lastMapped.tools = [...existingTools, ...extra]
            }
          }
        }
      } else {
        mapped.push(prevStreaming ? { ...prevStreaming, streaming: true } : newStreamBubble())
      }
    } else {
      mapped = settleMessages(mapped)
    }
    let restoredApproval: PendingApproval | null = res.pending_approval ?? null
    let restoredClarify: PendingClarify | null = null
    let promptGeneration: number | undefined
    for (const prompt of res.prompts ?? []) {
      if (typeof prompt.execution_generation === 'number') {
        promptGeneration = prompt.execution_generation
      }
      if (prompt.kind === 'approval') {
        restoredApproval = {
          prompt_id: prompt.prompt_id,
          request_id: restoredApproval?.request_id ?? prompt.prompt_id,
          command: String(prompt.command ?? restoredApproval?.command ?? ''),
          description:
            typeof prompt.description === 'string'
              ? prompt.description
              : restoredApproval?.description,
          choices: Array.isArray(prompt.choices)
            ? prompt.choices
            : restoredApproval?.choices,
        }
      } else if (prompt.kind === 'clarify' && !restoredClarify && prompt.question) {
        restoredClarify = {
          prompt_id: prompt.prompt_id,
          request_id: prompt.prompt_id,
          question: prompt.question,
          choices: Array.isArray(prompt.choices) ? prompt.choices : undefined,
          multi_select: Boolean(prompt.multi_select),
        }
      }
    }
    for (const req of res.open_requests ?? []) {
      const p = (req.params ?? {}) as Record<string, unknown>
      if (req.method === 'approval') {
        restoredApproval = {
          prompt_id: req.id,
          request_id: String(
            p.request_id ?? restoredApproval?.request_id ?? req.id,
          ),
          command: String(p.command ?? restoredApproval?.command ?? ''),
          description:
            typeof p.description === 'string'
              ? p.description
              : restoredApproval?.description,
          choices: Array.isArray(p.choices)
            ? (p.choices as string[])
            : restoredApproval?.choices,
        }
      } else if (req.method === 'clarify' && !restoredClarify) {
        const locked =
          p.answers && typeof p.answers === 'object'
            ? (p.answers as Record<string, unknown>)
            : null
        const qs = filterUnansweredQuestions(p.questions, locked)
        const firstQ = qs[0]
        const extraQuestions = qs.slice(1)
        const qText = firstQ
          ? firstQ.question
          : typeof p.question === 'string'
            ? p.question
            : ''
        if (qText) {
          restoredClarify = {
            prompt_id: req.id,
            request_id: req.id,
            qid: firstQ?.qid,
            question: qText,
            choices: firstQ?.choices,
            multi_select: firstQ?.multi_select,
            ...(extraQuestions.length > 0
              ? { remainingQuestions: extraQuestions }
              : {}),
          }
        }
      }
    }

    const baseSessionInfo = readSessionInfo(res)
    const sessionInfo =
      promptGeneration !== undefined
        ? { ...(baseSessionInfo ?? {}), execution_generation: promptGeneration }
        : baseSessionInfo
    const resolvedEffort = resolveSessionEffort(
      sessionInfo?.model,
      sessionInfo?.provider,
      sessionInfo?.reasoning_effort,
      get().modelInventory,
      get().reasoningEffort,
    )
    const nextTitle =
      titleHint ?? res.info?.title ?? res.title ?? get().sessionTitle
    const serverContextTokens =
      typeof res.info?.usage?.context_used === 'number' &&
      res.info.usage.context_used > 0
        ? res.info.usage.context_used
        : null
    const serverContextMax =
      typeof res.info?.usage?.context_max === 'number' &&
      res.info.usage.context_max > 0
        ? res.info.usage.context_max
        : typeof res.info?.context_length === 'number' &&
            res.info.context_length > 0
          ? res.info.context_length
          : null
    const effectiveMax = serverContextMax ?? get().contextMaxTokens
    const sanitizedEstimated =
      effectiveMax > 0 && estimatedTokens > effectiveMax * 1.15
        ? estimateTranscriptTokens(wireRows ?? [])
        : estimatedTokens
    const finalContextTokens = serverContextTokens ?? sanitizedEstimated
    let nextRawCount =
      res.messages_omitted && typeof res.message_count === 'number'
        ? res.message_count
        : (hist?.count ?? res.message_count ?? mapped.length)
    if (!hist && !wireRows && nextRawCount < mapped.length) {
      // Deferred reply with no usable count: never claim fewer rows than
      // the painted cache page.
      nextRawCount = mapped.length
    }
    const nextBytesHint =
      wireRows && small ? transcriptCharCount(wireRows) : knownHint
    const nextOlderCursor: string | null | undefined = small
      ? null
      : pagedDidPull
        ? pagedOlderCursor
        : cachePaint?.olderMessagesCursor !== undefined
          ? cachePaint.olderMessagesCursor
          : nextRawCount > mapped.length
            ? undefined
            : null
    const persistSettled = Boolean(hist && wireRows && !res.running && !res.inflight)
    const cacheMeta = {
      olderMessagesCursor: nextOlderCursor,
      contextTokens: finalContextTokens,
      isCronSession: resolvedIsCron,
      sessionInfo,
      persistDisk: persistSettled,
    }
    const approvalSettledMidHydrate =
      restoredApproval != null &&
      didPromptSettleSince(
        'approval',
        promptSettledSeqAtResume,
        res.session_id,
        durableId,
        restoredApproval.prompt_id,
      )
    const clarifySettledMidHydrate =
      restoredClarify != null &&
      didPromptSettleSince(
        'clarify',
        promptSettledSeqAtResume,
        res.session_id,
        durableId,
        restoredClarify.prompt_id,
      )
    let appliedRestoredApproval = false
    set((state) => {
      const nextApproval =
        state.pendingApproval !== approvalAtResume
          ? state.pendingApproval
          : settledMidHydrate || approvalSettledMidHydrate
            ? null
            : restoredApproval
      appliedRestoredApproval =
        restoredApproval != null && nextApproval === restoredApproval
      return {
        activeSessionId: res.session_id,
        storedSessionId: durableId,
        sessionTitle: nextTitle,
        isCronSession: resolvedIsCron,
        sessionInfo,
        reasoningEffort: resolvedEffort,
        messages: mapped,
        rawMessageCount: nextRawCount,
        transcriptBytesHint: nextBytesHint,
        olderMessagesCursor: nextOlderCursor,
        isLoadingOlderMessages: false,
        contextTokens: finalContextTokens,
        ...(serverContextMax ? { contextMaxTokens: serverContextMax } : {}),
        isStreaming: keepLiveStream,
        pendingApproval: nextApproval,
        pendingClarify:
          state.pendingClarify !== clarifyAtResume
            ? state.pendingClarify
            : settledMidHydrate || clarifySettledMidHydrate
              ? null
              : restoredClarify,
        isSwitchingSession: false,
      }
    })
    if (!keepLiveStream || persistSettled) {
      putSessionCache(
        durableId,
        nextTitle,
        mapped,
        nextRawCount,
        nextBytesHint,
        cacheMeta,
      )
      if (!keepLiveStream && sessionId !== durableId) {
        putSessionCache(
          sessionId,
          nextTitle,
          mapped,
          nextRawCount,
          nextBytesHint,
          { ...cacheMeta, persistDisk: false },
        )
      }
    }
    if (appliedRestoredApproval && restoredApproval?.request_id) {
      void client
        .call('approval.received', {
          session_id: res.session_id,
          request_id: restoredApproval.request_id,
          profile,
        })
        .catch(() => {})
    }
    if (get().approvalIntents.length > 0 && client.connectionState === 'open') {
      const hydratedIds = Array.from(
        new Set(
          [
            res.session_id,
            res.stored_session_id,
            res.session_key,
            res.resumed,
            durableId,
            sessionId,
          ].filter((id): id is string => typeof id === 'string' && id.length > 0),
        ),
      )
      void get().flushApprovalIntents(client, { sessionIds: hydratedIds }).catch(() => {})
    }
    if (get().modelInventory.length === 0) {
      void get().refreshModelInventory(client, profile).catch(() => {})
    }
  },

  loadOlderMessages: async (client, profile = 'default') => {
    const startState = get()
    const runtimeSid = startState.activeSessionId
    if (
      !runtimeSid ||
      startState.isLoadingOlderMessages ||
      startState.olderMessagesCursor === null
    ) {
      return
    }
    const generation = sessionGeneration
    const requestedCursor = startState.olderMessagesCursor
    set({ isLoadingOlderMessages: true })
    try {
      let page = await client.call('session.transcript', {
        session_id: runtimeSid,
        profile,
        order: 'latest',
        ...(requestedCursor ? { cursor: requestedCursor } : {}),
        limit: 120,
        inline_images: true,
      })
      if (generation !== sessionGeneration || get().activeSessionId !== runtimeSid) {
        return
      }
      const durableId = get().storedSessionId ?? runtimeSid
      const isCron = get().isCronSession
      let olderItems = mapTranscriptToMessages(page.rows ?? [], isCron)
      let existingIds = new Set(get().messages.map((m) => m.id))
      let freshHead =
        requestedCursor && page.reset
          ? []
          : olderItems.filter((m) => !existingIds.has(m.id))

      // Warm disk-cache opens start at cursor === undefined with the latest
      // cached rows already painted; if page 1 overlapped 100% with those
      // rows, immediately step one cursor back so the first tap yields older rows.
      if (
        (!requestedCursor || page.reset) &&
        freshHead.length === 0 &&
        page.next_cursor
      ) {
        page = await client.call('session.transcript', {
          session_id: runtimeSid,
          profile,
          order: 'latest',
          cursor: page.next_cursor,
          limit: 120,
          inline_images: true,
        })
        if (generation !== sessionGeneration || get().activeSessionId !== runtimeSid) {
          return
        }
        olderItems = mapTranscriptToMessages(page.rows ?? [], isCron)
        existingIds = new Set(get().messages.map((m) => m.id))
        freshHead = page.reset
          ? []
          : olderItems.filter((m) => !existingIds.has(m.id))
      }

      reapplyImageEchoes(freshHead, imageEchoEntriesState, durableId)
      const nextCursor = page.next_cursor ?? null
      set((state) => {
        const currentIds = new Set(state.messages.map((m) => m.id))
        const dedupedHead = freshHead.filter((m) => !currentIds.has(m.id))
        const nextMessages =
          dedupedHead.length > 0
            ? [...dedupedHead, ...state.messages]
            : state.messages
        return {
          messages: nextMessages,
          olderMessagesCursor: nextCursor,
          isLoadingOlderMessages: false,
        }
      })
      const after = get()
      if (after.storedSessionId) {
        putSessionCache(
          after.storedSessionId,
          after.sessionTitle,
          after.messages,
          after.rawMessageCount,
          after.transcriptBytesHint,
          {
            olderMessagesCursor: nextCursor,
            contextTokens: after.contextTokens,
            isCronSession: after.isCronSession,
            sessionInfo: after.sessionInfo,
            persistDisk: false,
          },
        )
      }
    } catch {
      if (generation === sessionGeneration && get().activeSessionId === runtimeSid) {
        set({ isLoadingOlderMessages: false })
      }
    }
  },

  syncActiveSessionTranscript: async (client, profile = 'default') => {
    // The stall detector re-fires every 1.5s; without a per-generation guard
    // each tick stacks another session.history RPC while a slow one is in
    // flight, whereas a bumped generation (compress/rewind/switch) must not
    // be blocked by an obsolete sync.
    const generation = sessionGeneration
    if (transcriptSyncingGen === generation) return
    transcriptSyncingGen = generation
    try {
      const runtimeSid = get().activeSessionId
      if (!runtimeSid) return
      if (!shouldPullFullHistory(get())) {
        // Big session: the full pull would freeze the JS thread (and drop the
        // connection past 16 MiB). Live deltas + turn_end already built the
        // settled state, so cache that instead (put strips streaming/queued rows).
        const storedId = get().storedSessionId
        if (storedId && !get().isStreaming) {
          const state = get()
          if (state.messages.length === 0) {
            deleteSessionCache(storedId)
          } else {
            putSessionCache(
              storedId,
              state.sessionTitle,
              state.messages,
              state.rawMessageCount,
              state.transcriptBytesHint,
              {
                olderMessagesCursor: state.olderMessagesCursor,
                contextTokens: state.contextTokens,
                isCronSession: state.isCronSession,
                sessionInfo: state.sessionInfo,
              },
            )
          }
        }
        return
      }
      try {
        const hist = await client.call('session.history', {
          session_id: runtimeSid,
          profile,
        })
        if (generation !== sessionGeneration || get().activeSessionId !== runtimeSid) return
        const rawRows = hist.messages ?? []

        const lastRaw = rawRows[rawRows.length - 1]
        const lastRawText =
          typeof lastRaw?.text === 'string'
            ? lastRaw.text.trim()
            : typeof lastRaw?.content === 'string'
              ? lastRaw.content.trim()
              : ''
        const localStreamLive = get().isStreaming
        const turnStillRunning =
          localStreamLive &&
          lastRaw !== undefined &&
          (lastRaw.role === 'user' ||
            lastRaw.role === 'tool' ||
            (lastRaw.role === 'assistant' && !lastRawText))

        const before: TranscriptView = {
          messages: get().messages,
          isStreaming: localStreamLive,
          rawMessageCount: get().rawMessageCount,
          imageEchoes: imageEchoEntriesState,
        }
        const view = reduceTranscript(before, {
          type: 'wire_history',
          rows: rawRows,
          count: hist.count,
          turnStillRunning,
          localStreamLive,
          sessionId: get().storedSessionId ?? runtimeSid,
          isCronSession: get().isCronSession,
        })
        if (view !== before) {
          if (view.imageEchoes) {
            imageEchoEntriesState = [...view.imageEchoes]
          }
          const nextBytesHint = transcriptCharCount(rawRows)
          const nextTokens = estimateTranscriptTokens(rawRows)
          set((state) => ({
            messages: view.messages,
            rawMessageCount: view.rawMessageCount,
            transcriptBytesHint: nextBytesHint,
            contextTokens:
              state.contextTokens > nextTokens &&
              state.contextTokens <= state.contextMaxTokens * 1.15
                ? state.contextTokens
                : nextTokens,
            isStreaming: view.isStreaming,
          }))
          if (!view.isStreaming) {
            const storedId = get().storedSessionId
            if (storedId) {
              if (view.messages.length === 0) {
                deleteSessionCache(storedId)
              } else {
                putSessionCache(
                  storedId,
                  get().sessionTitle,
                  view.messages,
                  view.rawMessageCount,
                  nextBytesHint,
                  {
                    contextTokens: nextTokens,
                    isCronSession: get().isCronSession,
                    sessionInfo: get().sessionInfo,
                  },
                )
              }
            }
          }
        }
      } catch {
        if (generation !== sessionGeneration || get().activeSessionId !== runtimeSid) return
        const storedId = get().storedSessionId
        if (storedId) {
          await get()
            .resumeSession(
              client,
              storedId,
              profile,
              get().sessionTitle,
              get().isCronSession,
            )
            .catch(() => {})
        }
      }
    } finally {
      if (transcriptSyncingGen === generation) {
        transcriptSyncingGen = null
      }
    }
  },

  }
}
