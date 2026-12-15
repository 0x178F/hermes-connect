import { create } from 'zustand'
import { persist } from 'zustand/middleware'

import { unb64 } from '@/core/crypto/b64'
import { GatewayRpcError, isMethodUnavailable, type HermesGatewayClient } from '@/core/gateway/client'
import type {
  GatewayEvent,
  ModelOptionProvider,
  PendingApproval,
  PendingClarify,
  PromptAttachment,
  ReasoningEffort,
  SessionLiveInfo,
} from '@/core/gateway/protocol'
import { translate } from '@/core/i18n/translate'
import { dispatchSlash, isLocalSlashCommand, parseSlash } from '@/core/slash'
import { createSnapshotStorage } from '@/core/storage/snapshotStorage'
import { deleteSessionCache, putSessionCache } from '@/core/storage/transcriptCache'
import { newRequestId } from '@/core/utils'
import { reduceTranscript } from './chat/reduceTranscript'
import { createModelActions, resetOptimisticModelUpdate } from './chat/modelActions'
import { createGatewayEventActions } from './chat/gatewayEvents'
import {
  bumpSessionGeneration,
  createSessionLifecycle,
  getActiveResume,
  getSessionGeneration,
  getSessionScopeVersion,
  invalidateSessionHydrations as invalidateLifecycleHydrations,
  recordLocalImageEcho,
} from './chat/sessionLifecycle'
import {
  holdOutboxFlush,
  INACTIVE_WORKER_STATUSES,
  isOutboxFlushHeld,
  mergeSessionFences,
  resetOutboxFlushHold,
} from './chat/shared'
import { flushPendingStreamText } from './chat/streaming'
import {
  settleMessages,
  type ActiveToolCall,
  type ChatMessageItem,
} from './transcript'

let rewindingInFlight = false

export function invalidateSessionHydrations() {
  if (approvalRetryTimer) {
    clearTimeout(approvalRetryTimer)
    approvalRetryTimer = null
  }
  approvalRetryAttempts = 0
  approvalFlushScope = undefined
  pendingApprovalFlushOptions = undefined
  outboxFlushScope = undefined
  outboxFlushPromise = null
  outboxFlushSid = null
  activeWorkersSeq += 1
  resetOutboxFlushHold()
  rewindingInFlight = false
  pendingAttachSession = null
  resetOptimisticModelUpdate()
  stagedImagesBySession.clear()
  invalidateLifecycleHydrations()
}

interface ActiveWorker {
  id: string
  kind: 'worker' | 'process'
  label: string
  detail?: string
  status?: string
}

export interface ChatState {
  activeSessionId: string | null
  storedSessionId: string | null
  sessionTitle: string
  isCronSession: boolean
  sessionInfo: SessionLiveInfo | null
  modelInventory: ModelOptionProvider[]
  messages: ChatMessageItem[]
  outbox: OutboxEntry[]
  rawMessageCount: number
  /** transcriptCharCount of the last full history pull for this session;
   * null = unknown (cache paint / not pulled yet). Feeds shouldPullFullHistory. */
  transcriptBytesHint: number | null
  /** Cursor for paging older rows via session.transcript (`undefined` = warm
   * cache paint on a large session not yet paged; `null` = oldest reached). */
  olderMessagesCursor: string | null | undefined
  isLoadingOlderMessages: boolean
  isStreaming: boolean
  isSwitchingSession: boolean
  reasoningEffort: ReasoningEffort
  contextTokens: number
  contextMaxTokens: number
  pendingApproval: PendingApproval | null
  pendingClarify: PendingClarify | null
  error: string | null

  refreshModelInventory: (
    client: HermesGatewayClient,
    profile?: string,
    refresh?: boolean,
  ) => Promise<ModelOptionProvider[]>
  setReasoningEffort: (
    client: HermesGatewayClient,
    effort: ReasoningEffort,
    profile?: string,
  ) => Promise<void>
  switchModel: (
    client: HermesGatewayClient,
    model: string,
    provider?: string,
    profile?: string,
  ) => Promise<boolean>
  startNewSession: (
    client: HermesGatewayClient,
    profile?: string,
    options?: { skipMainModel?: boolean; skipOutboxFlush?: boolean },
  ) => Promise<string>
  resumeSession: (
    client: HermesGatewayClient,
    sessionId: string,
    profile?: string,
    titleHint?: string,
    isCron?: boolean,
  ) => Promise<string | null>
  hydrateSession: (
    client: HermesGatewayClient,
    sessionId: string,
    profile?: string,
    titleHint?: string,
    isCron?: boolean,
  ) => Promise<void>
  loadOlderMessages: (
    client: HermesGatewayClient,
    profile?: string,
  ) => Promise<void>
  syncActiveSessionTranscript: (
    client: HermesGatewayClient,
    profile?: string,
  ) => Promise<void>
  refreshActiveWorkers: (
    client: HermesGatewayClient,
    profile?: string,
  ) => Promise<void>
  activeWorkers: ActiveWorker[]
  sendMessage: (
    client: HermesGatewayClient,
    text: string,
    profile?: string,
    image?: string | string[],
  ) => Promise<void>
  attachImage: (
    client: HermesGatewayClient,
    base64: string,
    filename: string,
    profile?: string,
    localUri?: string,
  ) => Promise<boolean>
  attachFile: (
    client: HermesGatewayClient,
    dataUrl: string,
    filename: string,
    profile?: string,
  ) => Promise<string | null>
  interruptTurn: (
    client: HermesGatewayClient,
    profile?: string,
  ) => Promise<void>
  rewindToMessage: (
    client: HermesGatewayClient,
    targetRowId: number,
    profile?: string,
  ) => Promise<boolean>
  respondApproval: (
    client: HermesGatewayClient,
    decision: 'allow_once' | 'allow_session' | 'allow_always' | 'deny',
    expectedApprovalKey?: string,
  ) => Promise<void>
  respondClarify: (client: HermesGatewayClient, answer: string) => Promise<boolean>
  applyGatewayEvent: (event: GatewayEvent) => void
  flushOutbox: (client: HermesGatewayClient, profile?: string) => Promise<void>
  approvalIntents: ApprovalIntent[]
  queueApprovalIntent: (intent: ApprovalIntent) => void
  flushApprovalIntents: (
    client: HermesGatewayClient,
    options?: { onlyUnscoped?: boolean; sessionIds?: string[] },
  ) => Promise<void>
  pendingSessionOpen: PendingSessionOpen | null
  queueSessionOpen: (target: PendingSessionOpen) => void
  consumePendingSessionOpen: () => PendingSessionOpen | null
  resetToBlankSession: (title?: string) => void
  resetForScopeChange: () => void
  removeStagedImage: (localUri: string) => void
  clearStagedImages: () => void
  clearError: () => void
}

interface PendingSessionOpen {
  sessionId: string
  title?: string
  isCron?: boolean
}

interface OutboxEntry {
  id: string
  text: string
  profile: string
  sessionId?: string | null
  blankDraft?: boolean
  submissionId?: string
  attachments?: PromptAttachment[] | null
}

interface StagedImageRecord {
  attachment: PromptAttachment
  localUri?: string
}

const stagedImagesBySession = new Map<string, StagedImageRecord[]>()

function consumeStagedImages(
  sid: string | null | undefined,
  storedId: string | null | undefined,
): StagedImageRecord[] | undefined {
  const staged =
    (sid ? stagedImagesBySession.get(sid) : undefined) ??
    (storedId ? stagedImagesBySession.get(storedId) : undefined)
  if (sid) stagedImagesBySession.delete(sid)
  if (storedId) stagedImagesBySession.delete(storedId)
  return staged
}

function resolveWireAttachments(
  staged: StagedImageRecord[] | undefined,
  imageUrls: readonly string[],
): PromptAttachment[] | undefined {
  if (!staged || staged.length === 0 || imageUrls.length === 0) return undefined
  const remaining = [...staged]
  const out: PromptAttachment[] = []
  for (const url of imageUrls) {
    const exactIdx = remaining.findIndex((r) => r.localUri === url)
    if (exactIdx >= 0) {
      out.push(remaining.splice(exactIdx, 1)[0]!.attachment)
    } else {
      const untaggedIdx = remaining.findIndex((r) => !r.localUri)
      if (untaggedIdx >= 0) {
        out.push(remaining.splice(untaggedIdx, 1)[0]!.attachment)
      }
    }
  }
  return out.length > 0 ? out : undefined
}
const APPROVAL_RESPOND_TIMEOUT_MS = 330_000
const APPROVAL_RETRY_DELAY_MS = 5_000
const APPROVAL_FINAL_REFUSAL_CODES = new Set([-32601, -32602])
const APPROVAL_FINAL_REFUSAL_REASONS = new Set([
  'stale_generation',
  'not_found',
  'session not found', // legacy serve-leg phrasing
  'invalid_params',
  'approval_not_pending',
  'approval_not_active',
])

function isFinalApprovalRefusal(err: unknown): boolean {
  if (!(err instanceof GatewayRpcError)) return false
  return (
    (err.code != null && APPROVAL_FINAL_REFUSAL_CODES.has(err.code)) ||
    APPROVAL_FINAL_REFUSAL_REASONS.has(err.message)
  )
}
const MAX_INLINE_TEXT_FILE_BYTES = 256 * 1024
const TEXT_FILE_EXT_RE =
  /\.(txt|md|markdown|json|jsonl|csv|tsv|xml|html|htm|css|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|sh|bash|zsh|yaml|yml|toml|ini|cfg|conf|env|sql|log|diff|patch)$/i

function decodeInlineTextFileRef(dataUrl: string, filename: string): string | null {
  const match = /^data:([^;,]*);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl)
  if (!match) return null
  const mime = (match[1] ?? '').trim().toLowerCase()
  const isTextLike =
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/ld+json' ||
    mime === 'application/xml' ||
    mime === 'application/javascript' ||
    mime === 'application/typescript' ||
    mime === 'application/x-yaml' ||
    mime === 'application/sql' ||
    TEXT_FILE_EXT_RE.test(filename)
  if (!isTextLike) return null
  try {
    const bytes = unb64(match[2]!)
    if (bytes.length === 0 || bytes.length > MAX_INLINE_TEXT_FILE_BYTES) return null
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (text.includes('\0')) return null
    const safeName = filename.replace(/["<>\r\n]/g, '_').trim() || 'attachment.txt'
    return `<file name="${safeName}">\n${text}\n</file>`
  } catch {
    return null
  }
}

interface ApprovalIntent {
  promptId?: string | null
  sessionId?: string | null
  requestId?: string | null
  choice: 'once' | 'deny'
}



function isPermanentPromptError(err: unknown): boolean {
  if (!(err instanceof GatewayRpcError)) return false
  if (err.code === -32601 || err.code === -32602 || err.code === 4000) return true
  return err.code === 4001 && /^invalid[ _]params\b/i.test(err.message)
}

let outboxFlushScope: number | undefined
let outboxFlushPromise: Promise<void> | null = null
let outboxFlushSid: string | null = null
let activeWorkersSeq = 0
let pendingAttachSession: Promise<string> | null = null

async function ensureAttachSession(
  get: () => ChatState,
  client: HermesGatewayClient,
  profile: string,
  scopeVersion: number,
): Promise<string | null> {
  const pendingResume =
    get().activeSessionId || get().storedSessionId ? getActiveResume() : null
  if (pendingResume) {
    let resumeFailed = false
    await pendingResume.promise.catch(() => {
      resumeFailed = true
    })
    if (
      resumeFailed ||
      scopeVersion !== getSessionScopeVersion() ||
      getSessionGeneration() !== pendingResume.generation ||
      get().isSwitchingSession
    ) {
      return null
    }
  }
  let sid = get().activeSessionId
  if (!sid) {
    const storedId = get().storedSessionId
    if (!pendingAttachSession) {
      const p = (storedId
        ? get()
            .resumeSession(
              client,
              storedId,
              profile,
              get().sessionTitle,
              get().isCronSession,
            )
            .then((resumed) => resumed ?? '')
        : get().startNewSession(client, profile)
      ).finally(() => {
        if (pendingAttachSession === p) pendingAttachSession = null
      })
      pendingAttachSession = p
    }
    sid = await pendingAttachSession
  }
  if (
    !sid ||
    scopeVersion !== getSessionScopeVersion() ||
    get().activeSessionId !== sid ||
    get().isSwitchingSession
  ) {
    return null
  }
  return sid
}
type ApprovalFlushOptions = { onlyUnscoped?: boolean; sessionIds?: string[] }

let approvalFlushScope: number | undefined
let pendingApprovalFlushOptions: ApprovalFlushOptions | undefined

function mergeApprovalFlushOptions(
  current: ApprovalFlushOptions | undefined,
  incoming: ApprovalFlushOptions | undefined,
): ApprovalFlushOptions | undefined {
  if (!incoming) return {}
  if (!current) return incoming
  if (!current.onlyUnscoped && !current.sessionIds) return {}
  if (!incoming.onlyUnscoped && !incoming.sessionIds) return {}
  if (current.onlyUnscoped && incoming.onlyUnscoped) return { onlyUnscoped: true }
  // Session-scoped sets belong to one hydrated session; keep the latest set
  // intact so alias IDs from two different sessions never mix.
  if (incoming.sessionIds && incoming.sessionIds.length > 0) {
    return { sessionIds: [...incoming.sessionIds] }
  }
  if (current.sessionIds && current.sessionIds.length > 0) {
    return { sessionIds: [...current.sessionIds] }
  }
  return { onlyUnscoped: true }
}
let approvalRetryAttempts = 0
let approvalRetryTimer: ReturnType<typeof setTimeout> | null = null

const CHAT_SNAPSHOT_LIMIT = 80
const strippedImageCache = new WeakMap<ChatMessageItem, ChatMessageItem>()

function stripMessageImage(message: ChatMessageItem): ChatMessageItem {
  if (!message.image && !message.images?.length) return message
  let stripped = strippedImageCache.get(message)
  if (!stripped) {
    stripped = { ...message, image: undefined, images: undefined }
    strippedImageCache.set(message, stripped)
  }
  return stripped
}

let lastSnapshotInputRef: ChatMessageItem[] | null = null
let lastSettledSourceRefs: ChatMessageItem[] = []
let lastSettledSnapshot: ChatMessageItem[] = []

function settledSnapshot(messages: ChatMessageItem[]): ChatMessageItem[] {
  if (messages === lastSnapshotInputRef) return lastSettledSnapshot
  lastSnapshotInputRef = messages

  const collected: ChatMessageItem[] = []
  for (let i = messages.length - 1; i >= 0 && collected.length < CHAT_SNAPSHOT_LIMIT; i--) {
    const message = messages[i]!
    if (message.streaming) continue
    collected.push(message)
  }
  collected.reverse()

  if (
    collected.length === lastSettledSourceRefs.length &&
    collected.every((msg, idx) => msg === lastSettledSourceRefs[idx])
  ) {
    return lastSettledSnapshot
  }

  lastSettledSourceRefs = collected
  lastSettledSnapshot = settleMessages(collected).map(stripMessageImage)
  return lastSettledSnapshot
}

function sameActiveWorkers(
  a: readonly ActiveWorker[],
  b: readonly ActiveWorker[],
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!
    const y = b[i]!
    if (
      x.id !== y.id ||
      x.kind !== y.kind ||
      x.label !== y.label ||
      x.detail !== y.detail ||
      x.status !== y.status
    ) {
      return false
    }
  }
  return true
}

type ChatSnapshot = Pick<
  ChatState,
  'activeSessionId' | 'storedSessionId' | 'sessionTitle' | 'messages' | 'outbox' | 'approvalIntents'
>

const SNAPSHOT_ROLES = new Set(['user', 'assistant', 'tool', 'system'])

/** v1 -> v2: drop unrenderable rows, fill id/timestamp, strip transient fields. */
function normalizeSnapshotMessages(raw: unknown): ChatMessageItem[] {
  if (!Array.isArray(raw)) return []
  const now = Date.now()
  const out: ChatMessageItem[] = []
  raw.forEach((row, i) => {
    if (!row || typeof row !== 'object') return
    const m = row as {
      id?: unknown
      role?: unknown
      text?: unknown
      rowId?: unknown
      reasoning?: unknown
      timestamp?: unknown
      queued?: unknown
      tools?: unknown
    }
    if (typeof m.text !== 'string' || !SNAPSHOT_ROLES.has(m.role as string)) return
    out.push({
      id: typeof m.id === 'string' && m.id ? m.id : `migrated-${i}`,
      role: m.role as ChatMessageItem['role'],
      text: m.text,
      ...(typeof m.rowId === 'number' && Number.isInteger(m.rowId) && m.rowId > 0
        ? { rowId: m.rowId }
        : {}),
      reasoning: typeof m.reasoning === 'string' ? m.reasoning : undefined,
      timestamp: typeof m.timestamp === 'number' && m.timestamp > 0 ? m.timestamp : now,
      streaming: undefined,
      queued: typeof m.queued === 'boolean' ? m.queued : undefined,
      tools: Array.isArray(m.tools)
        ? (m.tools as ActiveToolCall[]).map((t) =>
            t.status === 'running' ? { ...t, status: 'completed' as const } : t,
          )
        : undefined,
      image: undefined,
      wireText: undefined,
    })
  })
  return out
}

export const useChatStore = create<ChatState>()(
  persist(
    (set, get) => ({
  activeSessionId: null,
  storedSessionId: null,
  sessionTitle: translate('chat.newChat'),
  isCronSession: false,
  sessionInfo: null,
  modelInventory: [],
  messages: [],
  outbox: [],
  approvalIntents: [],
  activeWorkers: [],
  rawMessageCount: 0,
  transcriptBytesHint: null,
  olderMessagesCursor: null,
  isLoadingOlderMessages: false,
  isStreaming: false,
  isSwitchingSession: false,
  reasoningEffort: 'high',
  contextTokens: 0,
  contextMaxTokens: 200000,
  pendingApproval: null,
  pendingClarify: null,
  pendingSessionOpen: null,
  error: null,

  ...createModelActions({ get, set }),
  ...createSessionLifecycle({ get, set }),

  refreshActiveWorkers: async (client, profile = 'default') => {
    const sid = get().activeSessionId
    if (!sid || client.connectionState !== 'open') {
      if (get().activeWorkers.length > 0) set({ activeWorkers: [] })
      return
    }
    const reqSeq = ++activeWorkersSeq
    const scopeVersion = getSessionScopeVersion()
    let subsUnsupported = false
    let procsUnsupported = false
    const [subs, procs] = await Promise.all([
      client.call('subagent.list', { session_id: sid, profile }).catch((err: unknown) => {
        subsUnsupported = isMethodUnavailable(err)
        return null
      }),
      client.call('process.list', { session_id: sid, profile }).catch((err: unknown) => {
        procsUnsupported = isMethodUnavailable(err)
        return null
      }),
    ])
    // Session switched or a newer refresh settled while the RPCs were in flight.
    if (
      reqSeq !== activeWorkersSeq ||
      scopeVersion !== getSessionScopeVersion() ||
      get().activeSessionId !== sid
    ) {
      return
    }
    if (subs === null && procs === null && !subsUnsupported && !procsUnsupported) return
    const isInactive = (st?: string) =>
      st != null && INACTIVE_WORKER_STATUSES.has(st.toLowerCase())
    const previous = get().activeWorkers
    const workers: ActiveWorker[] = []
    if (subs !== null) {
      for (const s of subs.subagents ?? []) {
        if (isInactive(s.status)) continue
        workers.push({
          id: s.subagent_id ?? s.child_session_id ?? `${s.goal ?? 'w'}-${s.started_at ?? 0}`,
          kind: 'worker',
          label:
            (s.goal ?? '').trim().slice(0, 70) ||
            translate('chat.workerFallback'),
          detail: s.last_tool
            ? `${s.tool_count ?? 0} · ${s.last_tool}`
            : `${s.tool_count ?? 0}`,
          status: s.status,
        })
      }
    } else if (!subsUnsupported) {
      workers.push(...previous.filter((w) => w.kind === 'worker'))
    }
    if (procs !== null) {
      for (const p of procs.processes ?? []) {
        if (isInactive(p.status)) continue
        workers.push({
          id: p.session_id ?? p.label ?? `${p.command ?? 'p'}-${p.started_at ?? 0}`,
          kind: 'process',
          label:
            (p.command ?? p.label ?? '').trim().slice(0, 70) ||
            translate('chat.processFallback'),
          status: p.status,
        })
      }
    } else if (!procsUnsupported) {
      workers.push(...previous.filter((w) => w.kind === 'process'))
    }
    if (sameActiveWorkers(previous, workers)) return
    set({ activeWorkers: workers })
  },

  sendMessage: async (client, text, profile = 'default', image) => {
    if (get().isSwitchingSession) throw new Error('Session switch in progress')
    const scopeVersion = getSessionScopeVersion()
    const trimmed = text.trim()
    if (!trimmed) return
    const imageUrls = Array.isArray(image)
      ? image.filter((u): u is string => Boolean(u))
      : image
        ? [image]
        : []

    const slash = parseSlash(trimmed)
    if (slash && isLocalSlashCommand(slash.name)) {
      if (client.connectionState !== 'open') {
        get().resetToBlankSession()
        return
      }
      await get().startNewSession(client, profile)
      return
    }

    if (client.connectionState !== 'open') {
      const now = Date.now()
      const id = newRequestId('user')
      const offlineSid = get().activeSessionId
      const offlineStored = get().storedSessionId
      const offlineTargetSid = offlineStored ?? offlineSid
      const offlineStaged = consumeStagedImages(offlineSid, offlineStored)
      const offlineAttachments = resolveWireAttachments(offlineStaged, imageUrls)
      recordLocalImageEcho(
        offlineTargetSid,
        trimmed,
        imageUrls,
      )
      set((state) => ({
        messages: [
          ...state.messages,
          {
            id,
            role: 'user' as const,
            text: trimmed,
            timestamp: now,
            queued: true,
            ...(imageUrls[0] ? { image: imageUrls[0] } : {}),
            ...(imageUrls.length > 1 ? { images: imageUrls } : {}),
          },
        ],
        outbox: [
          ...state.outbox,
          {
            id,
            text: trimmed,
            profile,
            sessionId: offlineTargetSid,
            ...(!offlineTargetSid ? { blankDraft: true } : {}),
            submissionId: newRequestId('sub'),
            ...(offlineAttachments
              ? { attachments: offlineAttachments }
              : imageUrls.length === 0
                ? { attachments: null }
                : {}),
          },
        ],
      }))
      return
    }

    const pendingResume =
      get().activeSessionId || get().storedSessionId ? getActiveResume() : null
    if (pendingResume) {
      let resumeErr: unknown = null
      await pendingResume.promise.catch((err: unknown) => {
        resumeErr = err
      })
      if (
        scopeVersion !== getSessionScopeVersion() ||
        getSessionGeneration() !== pendingResume.generation ||
        get().isSwitchingSession
      ) {
        throw new Error('Session changed before send')
      }
      if (resumeErr) throw resumeErr
      if (client.connectionState !== undefined && client.connectionState !== 'open') {
        throw new Error(translate('chat.sendFailed'))
      }
    }

    let sid = get().activeSessionId
    if (!sid) {
      const pendingStoredId = get().storedSessionId
      if (pendingStoredId) {
        sid = await get().resumeSession(client, pendingStoredId, profile)
        if (!sid) {
          throw new Error('Session changed before send')
        }
      } else {
        const releaseFlush = holdOutboxFlush()
        try {
          sid = await get().startNewSession(client, profile, { skipOutboxFlush: true })
        } finally {
          releaseFlush()
        }
      }
    }
    if (scopeVersion !== getSessionScopeVersion() || get().activeSessionId !== sid || get().isSwitchingSession) {
      throw new Error('Session changed before send')
    }
    const { storedSessionId: preFlushStored } = get()
    const hasExistingTranscript = get().messages.some((m) => !m.queued)
    const isPendingForSession = (e: OutboxEntry) =>
      (!e.blankDraft || !hasExistingTranscript) &&
      (!e.sessionId || e.sessionId === sid || e.sessionId === preFlushStored)
    if (get().outbox.some(isPendingForSession)) {
      await get().flushOutbox(client, profile)
      if (scopeVersion !== getSessionScopeVersion() || get().activeSessionId !== sid || get().isSwitchingSession) {
        throw new Error('Session changed before send')
      }
      if (get().outbox.some(isPendingForSession)) {
        if (slash) throw new Error(translate('errors.outboxFailed'))
        const now = Date.now()
        const queuedId = newRequestId('user')
        const queuedTarget = preFlushStored ?? sid
        const queuedStaged = consumeStagedImages(sid, preFlushStored)
        const queuedAttachments = resolveWireAttachments(queuedStaged, imageUrls)
        recordLocalImageEcho(queuedTarget, trimmed, imageUrls)
        set((state) => ({
          messages: [
            ...state.messages,
            {
              id: queuedId,
              role: 'user',
              text: trimmed,
              ...(imageUrls[0] ? { image: imageUrls[0] } : {}),
              ...(imageUrls.length > 1 ? { images: imageUrls } : {}),
              timestamp: now,
              queued: true,
            },
          ],
          outbox: [
            ...state.outbox,
            {
              id: queuedId,
              text: trimmed,
              profile,
              sessionId: queuedTarget,
              submissionId: newRequestId('sub'),
              ...(queuedAttachments
                ? { attachments: queuedAttachments }
                : imageUrls.length === 0
                  ? { attachments: null }
                  : {}),
            },
          ],
        }))
        return
      }
    }

    const { storedSessionId } = get()
    const queuedSessionId = storedSessionId ?? sid
    const assertCurrent = () => {
      const state = get()
      if (
        scopeVersion !== getSessionScopeVersion() || state.activeSessionId !== sid ||
        state.storedSessionId !== storedSessionId || state.isSwitchingSession
      ) {
        throw new Error('Session changed before send')
      }
    }
    let wireText = trimmed
    let displayText = trimmed

    if (slash) {
      if (slash.name === 'compress') {
        try {
          const info = get().sessionInfo
          const mutated = (await client.call(
            'session.mutate',
            {
              session_id: sid,
              request_id: newRequestId('mut'),
              expected_revision: info?.revision ?? 0,
              expected_generation: info?.execution_generation ?? 0,
              operation: 'compress',
              payload: {},
              profile,
            },
            600_000,
          )) as { revision?: number; execution_generation?: number } | undefined
          assertCurrent()
          bumpSessionGeneration()
          if (
            mutated &&
            (typeof mutated.revision === 'number' ||
              typeof mutated.execution_generation === 'number')
          ) {
            set((state) => ({
              sessionInfo: mergeSessionFences(state.sessionInfo, mutated),
            }))
          }
          const now = Date.now()
          set((state) => ({
            messages: [
              ...state.messages,
              { id: `user-${now}`, role: 'user', text: trimmed, timestamp: now },
              {
                id: `assistant-cmd-${now}`,
                role: 'assistant',
                text: translate('chat.slashCommandDone', { command: 'compress' }),
                timestamp: now + 1,
                streaming: false,
              },
            ],
            rawMessageCount: 0,
            transcriptBytesHint: null,
            olderMessagesCursor: null,
            contextTokens: 0,
            error: null,
          }))
          void get().syncActiveSessionTranscript(client, profile)
        } catch (err) {
          assertCurrent()
          set({
            error: isMethodUnavailable(err)
              ? translate('errors.unsupportedOnServer')
              : err instanceof Error && err.message.trim()
                ? err.message.trim()
                : translate('errors.slashFailed'),
          })
        }
        return
      }

      if (slash.name === 'branch') {
        let branchedId: string | undefined
        try {
          const info = get().sessionInfo
          const mutated = (await client.call('session.mutate', {
            session_id: sid,
            request_id: newRequestId('mut'),
            expected_revision: info?.revision ?? 0,
            expected_generation: info?.execution_generation ?? 0,
            operation: 'branch',
            payload: slash.arg ? { title: slash.arg } : {},
            profile,
          })) as { branched_session_id?: string } | undefined
          assertCurrent()
          branchedId = mutated?.branched_session_id
          if (!branchedId) {
            const now = Date.now()
            set((state) => ({
              messages: [
                ...state.messages,
                { id: `user-${now}`, role: 'user', text: trimmed, timestamp: now },
                {
                  id: `assistant-cmd-${now}`,
                  role: 'assistant',
                  text: translate('chat.slashCommandDone', { command: 'branch' }),
                  timestamp: now + 1,
                  streaming: false,
                },
              ],
              error: null,
            }))
          }
        } catch (err) {
          assertCurrent()
          set({
            error: isMethodUnavailable(err)
              ? translate('errors.unsupportedOnServer')
              : err instanceof Error && err.message.trim()
                ? err.message.trim()
                : translate('errors.slashFailed'),
          })
          return
        }
        if (branchedId) {
          await get().resumeSession(client, branchedId, profile).catch(() => {})
        }
        return
      }

      const dispatched = await dispatchSlash(client, sid, profile, trimmed, assertCurrent)
      assertCurrent()

      // Both verbs rejected: the command never ran. Submitting the raw text
      // as an ordinary message would silently do something else.
      if (dispatched.kind === 'failed') {
        set({ error: dispatched.reason || translate('errors.slashFailed') })
        return
      }

      if (dispatched.kind === 'output') {
        const now = Date.now()
        set(state => ({
          messages: [
            ...state.messages,
            { id: `user-${now}`, role: 'user', text: trimmed, timestamp: now },
            { id: `assistant-cmd-${now}`, role: 'assistant', text: dispatched.output, timestamp: now + 1, streaming: false },
          ],
          error: null,
        }))
        return
      }

      wireText = dispatched.wireText
      displayText = dispatched.displayText
    }

    const wasAlreadyStreaming = get().isStreaming

    const now = Date.now()
    const userMsgId = newRequestId('user')
    recordLocalImageEcho(queuedSessionId, wireText, imageUrls)

    const view = reduceTranscript(
      {
        messages: get().messages,
        isStreaming: wasAlreadyStreaming,
        rawMessageCount: get().rawMessageCount,
      },
      {
        type: 'local_send',
        text: displayText,
        wireText,
        ...(imageUrls[0] ? { image: imageUrls[0] } : {}),
        ...(imageUrls.length > 1 ? { images: imageUrls } : {}),
        id: userMsgId,
        timestamp: now,
        midStream: wasAlreadyStreaming,
      },
    )
    set({ messages: view.messages, isStreaming: view.isStreaming, error: null })

    assertCurrent()
    const stagedImages = consumeStagedImages(sid, storedSessionId)
    const wireAttachments = resolveWireAttachments(stagedImages, imageUrls)
    const submissionId = newRequestId('sub')
    void client
      .call('prompt.submit', {
        session_id: sid,
        profile,
        text: wireText,
        // Send attachments: null on text-only turns so canonical v1.0.0 clears
        // any removed staged images without tripping admit_attachments([]).
        // Omit only when a serve-leg image (no mime) relies on staged_images.
        ...(wireAttachments
          ? { attachments: wireAttachments }
          : imageUrls.length === 0
            ? { attachments: null }
            : {}),
        queued: wasAlreadyStreaming ? true : undefined,
        submission_id: submissionId,
      })
      .catch((err: unknown) => {
        if (scopeVersion !== getSessionScopeVersion()) return
        const permanent = isPermanentPromptError(err)
        const placeholderId = `assistant-stream-${userMsgId}`
        set((state) => {
          const outbox = permanent
            ? state.outbox
            : [
                ...state.outbox,
                {
                  id: userMsgId,
                  text: wireText,
                  profile,
                  sessionId: queuedSessionId,
                  submissionId,
                  ...(wireAttachments
                    ? { attachments: wireAttachments }
                    : imageUrls.length === 0
                      ? { attachments: null }
                      : {}),
                },
              ]
          if (state.activeSessionId !== sid) return { outbox }
          const nextMessages = state.messages
            .filter(
              (m) =>
                !(
                  m.id === placeholderId &&
                  m.streaming &&
                  !m.text.trim() &&
                  !m.reasoning?.trim() &&
                  !(m.tools && m.tools.length > 0)
                ),
            )
            .map((m) => (m.id === userMsgId && !permanent ? { ...m, queued: true } : m))
          const stillHasLiveBubble = nextMessages.some((m) => m.streaming)
          return {
            // Keep an already-running stream alive; only drop our empty placeholder.
            isStreaming: stillHasLiveBubble,
            error: err instanceof Error ? err.message : translate('chat.sendFailed'),
            messages: nextMessages,
            outbox,
          }
        })
      })
  },

  attachImage: async (client, base64, filename, profile = 'default', localUri) => {
    if (get().isSwitchingSession && !pendingAttachSession) return false
    const scopeVersion = getSessionScopeVersion()
    let sid: string | null = null
    try {
      sid = await ensureAttachSession(get, client, profile, scopeVersion)
      if (!sid) return false
      const res = await client.call('image.attach_bytes', {
        session_id: sid,
        profile,
        content_base64: base64,
        filename,
      })
      if (scopeVersion !== getSessionScopeVersion() || get().activeSessionId !== sid || get().isSwitchingSession) return false
      const attached = Boolean(res.attached ?? true)
      if (
        attached &&
        typeof res.path === 'string' &&
        res.path &&
        typeof res.mime === 'string' &&
        res.mime
      ) {
        const record: StagedImageRecord = {
          attachment: { path: res.path, mime: res.mime },
          ...(localUri ? { localUri } : {}),
        }
        const durable = get().storedSessionId
        const existing =
          (durable ? stagedImagesBySession.get(durable) : undefined) ??
          stagedImagesBySession.get(sid) ??
          []
        const updated = [...existing, record]
        stagedImagesBySession.set(sid, updated)
        if (durable && durable !== sid) {
          stagedImagesBySession.set(durable, updated)
        }
      }
      return attached
    } catch (err) {
      if (scopeVersion !== getSessionScopeVersion() || get().activeSessionId !== sid || get().isSwitchingSession) return false
      set({
        error: err instanceof Error ? err.message : translate('errors.imageAttachFailed'),
      })
      return false
    }
  },

  attachFile: async (client, dataUrl, filename, profile = 'default') => {
    if (get().isSwitchingSession && !pendingAttachSession) return null
    const scopeVersion = getSessionScopeVersion()
    let sid: string | null = null
    try {
      sid = await ensureAttachSession(get, client, profile, scopeVersion)
      if (!sid) return null
      const res = await client.call('file.attach', {
        session_id: sid,
        profile,
        data_url: dataUrl,
        name: filename,
      })
      if (scopeVersion !== getSessionScopeVersion() || get().activeSessionId !== sid || get().isSwitchingSession) return null
      return res.ref_text || res.name || filename
    } catch (err) {
      if (scopeVersion !== getSessionScopeVersion() || get().activeSessionId !== sid || get().isSwitchingSession) return null
      if (isMethodUnavailable(err)) {
        const inlineRef = decodeInlineTextFileRef(dataUrl, filename)
        if (inlineRef) return inlineRef
        set({ error: translate('errors.unsupportedOnServer') })
        return null
      }
      set({
        error: err instanceof Error ? err.message : translate('errors.fileAttachFailed'),
      })
      return null
    }
  },

  interruptTurn: async (client, profile = 'default') => {
    const { activeSessionId: sid, isSwitchingSession, sessionInfo } = get()
    if (isSwitchingSession || !sid) return
    const executionGeneration = sessionInfo?.execution_generation
    if (executionGeneration == null) {
      set({ error: translate('errors.interruptFailed') })
      return
    }
    const scopeVersion = getSessionScopeVersion()
    const isCurrent = () => {
      const state = get()
      return scopeVersion === getSessionScopeVersion() && state.activeSessionId === sid &&
        !state.isSwitchingSession && state.sessionInfo?.execution_generation === executionGeneration
    }
    try {
      const result = await client.call('session.interrupt', {
        session_id: sid,
        profile,
        execution_generation: executionGeneration,
      })
      if (!isCurrent()) return
      if (result?.interrupted === false) {
        set({ error: translate('errors.interruptFailed') })
        return
      }
      flushPendingStreamText({ get, set })
      set((state) => ({
        messages: settleMessages(state.messages),
        isStreaming: false,
        error: null,
      }))
    } catch (err) {
      if (isCurrent()) {
        set({ error: err instanceof Error ? err.message : translate('errors.interruptFailed') })
      }
    }
  },

  rewindToMessage: async (client, targetRowId, profile = 'default') => {
    const state = get()
    const sid = state.activeSessionId
    if (
      rewindingInFlight ||
      !sid ||
      state.isStreaming ||
      state.isSwitchingSession ||
      state.isCronSession ||
      !Number.isInteger(targetRowId) ||
      targetRowId <= 0 ||
      client.connectionState !== 'open'
    ) {
      return false
    }
    rewindingInFlight = true
    const scopeVersion = getSessionScopeVersion()
    const isCurrent = () =>
      scopeVersion === getSessionScopeVersion() &&
      !get().isSwitchingSession &&
      get().activeSessionId === sid
    try {
      const res = (await client.call('session.mutate', {
        session_id: sid,
        request_id: newRequestId('mut'),
        expected_revision: state.sessionInfo?.revision ?? 0,
        expected_generation: state.sessionInfo?.execution_generation ?? 0,
        operation: 'rewind',
        payload: { target_message_id: targetRowId },
        profile,
      })) as
        | { revision?: number; execution_generation?: number; rewound_count?: number }
        | undefined
      if (!isCurrent()) return false
      bumpSessionGeneration()
      const prevInfo = get().sessionInfo
      const nextInfo: SessionLiveInfo | null =
        res && (typeof res.revision === 'number' || typeof res.execution_generation === 'number')
          ? mergeSessionFences(prevInfo, res)
          : prevInfo
      const currentMessages = get().messages
      const cutIndex = currentMessages.findIndex(
        (m) => m.role === 'user' && m.rowId === targetRowId,
      )
      const nextMessages = cutIndex >= 0 ? currentMessages.slice(0, cutIndex) : currentMessages
      const nextRawCount =
        typeof res?.rewound_count === 'number'
          ? Math.max(0, get().rawMessageCount - res.rewound_count)
          : nextMessages.length
      set({
        ...(cutIndex >= 0 ? { messages: nextMessages } : {}),
        rawMessageCount: nextRawCount,
        transcriptBytesHint: null,
        sessionInfo: nextInfo,
        pendingApproval: null,
        pendingClarify: null,
        error: null,
      })
      const storedId = get().storedSessionId
      if (storedId) {
        if (nextMessages.length === 0) {
          deleteSessionCache(storedId)
        } else {
          putSessionCache(
            storedId,
            get().sessionTitle,
            nextMessages,
            nextRawCount,
            null,
            {
              olderMessagesCursor: get().olderMessagesCursor,
              contextTokens: get().contextTokens,
              isCronSession: get().isCronSession,
              sessionInfo: nextInfo,
            },
          )
        }
      }
      await get().syncActiveSessionTranscript(client, profile)
      return isCurrent()
    } catch (err) {
      if (isCurrent()) {
        set({
          error:
            err instanceof Error && err.message
              ? err.message
              : translate('chat.revertFailed'),
        })
      }
      return false
    } finally {
      rewindingInFlight = false
    }
  },

  respondApproval: async (client, decision, expectedApprovalKey) => {
    if (get().isSwitchingSession) return
    const approval = get().pendingApproval
    const sid = get().activeSessionId ?? get().storedSessionId
    if (!approval) return
    const currentKey = approval.prompt_id ?? approval.request_id ?? ''
    if (expectedApprovalKey !== undefined && expectedApprovalKey !== currentKey) {
      return
    }
    const scopeVersion = getSessionScopeVersion()
    const isCurrent = () =>
      scopeVersion === getSessionScopeVersion() && get().pendingApproval === approval
    const choiceMap: Record<
      'allow_once' | 'allow_session' | 'allow_always' | 'deny',
      'once' | 'session' | 'always' | 'deny'
    > = {
      allow_once: 'once',
      allow_session: 'session',
      allow_always: 'always',
      deny: 'deny',
    }
    const mappedChoice = choiceMap[decision] ?? 'deny'
    try {
      if (approval.prompt_id?.startsWith('srq-')) {
        await Promise.resolve(
          client.respondRaw(approval.prompt_id, { choice: mappedChoice }),
        )
      } else if (sid) {
        await client.call(
          'approval.respond',
          {
            session_id: sid,
            ...(approval.prompt_id ? { prompt_id: approval.prompt_id } : {}),
            execution_generation:
              get().sessionInfo?.execution_generation ?? 0,
            choice: mappedChoice,
          },
          APPROVAL_RESPOND_TIMEOUT_MS,
        )
      } else {
        throw new Error('Approval response has no valid request target')
      }
      if (isCurrent()) {
        set({ pendingApproval: null, error: null })
      }
    } catch (err) {
      if (!isCurrent()) return
      set({
        error:
          err instanceof Error ? err.message : translate('errors.approvalFailed'),
      })
    }
  },

  respondClarify: async (client, answer) => {
    if (get().isSwitchingSession) return false
    const clarify = get().pendingClarify
    if (!clarify) return false
    const scopeVersion = getSessionScopeVersion()
    const isCurrent = () =>
      scopeVersion === getSessionScopeVersion() && get().pendingClarify === clarify
    const reqId = clarify.request_id ?? clarify.prompt_id
    try {
      if (clarify.qid) {
        // Batch questions are answered by the lock alone; no follow-up call.
        const lockRes = await client.call('clarify.lock', {
          request_id: reqId,
          question_id: clarify.qid,
          answer,
        })
        // The lock may resolve after the card was replaced or the session
        // scope changed, so answering would target the wrong request.
        if (!isCurrent()) return false
        if (lockRes?.status === 'expired') {
          set({
            pendingClarify: null,
            error: translate('errors.unexpectedError'),
          })
          return false
        }
        const [nextQ, ...restQs] = clarify.remainingQuestions ?? []
        if (nextQ) {
          set({
            pendingClarify: {
              prompt_id: clarify.prompt_id,
              request_id: clarify.request_id,
              qid: nextQ.qid,
              question: nextQ.question,
              choices: nextQ.choices,
              multi_select: nextQ.multi_select,
              ...(restQs.length > 0 ? { remainingQuestions: restQs } : {}),
            },
            error: null,
          })
          return true
        }
      } else {
        // Single question: the canonical verb is clarify.respond.
        await client.call('clarify.respond', {
          session_id: get().activeSessionId ?? '',
          execution_generation: get().sessionInfo?.execution_generation ?? 0,
          prompt_id: clarify.prompt_id,
          answer,
        })
      }
      if (isCurrent()) set({ pendingClarify: null, error: null })
      return true
    } catch (err) {
      if (!isCurrent()) return false
      set({
        error: isMethodUnavailable(err)
          ? translate('errors.unsupportedOnServer')
          : err instanceof Error
            ? err.message
            : translate('errors.unexpectedError'),
      })
      return false
    }
  },

  ...createGatewayEventActions({ get, set }),

  queueApprovalIntent: intent => {
    set(state => ({ approvalIntents: [...state.approvalIntents, intent] }))
  },

  flushApprovalIntents: async (client, options) => {
    const scope = getSessionScopeVersion()
    if (client.connectionState !== 'open') return
    if (approvalFlushScope === scope) {
      pendingApprovalFlushOptions = mergeApprovalFlushOptions(
        pendingApprovalFlushOptions,
        options,
      )
      return
    }
    approvalFlushScope = scope
    let currentOptions = options
    const matchesActiveSession = (
      intentSessionId: string | null | undefined,
      opts?: ApprovalFlushOptions,
    ): boolean => {
      if (!intentSessionId) return false
      const state = get()
      if (!state.activeSessionId || state.isSwitchingSession) return false
      if (
        intentSessionId === state.activeSessionId ||
        intentSessionId === state.storedSessionId
      ) {
        return true
      }
      // Alias IDs supplied by hydrateSession (e.g. stored_session_id / resumed)
      // belong to the active session only while activeSessionId is in the same set.
      return Boolean(
        opts?.sessionIds &&
          opts.sessionIds.includes(intentSessionId) &&
          (opts.sessionIds.includes(state.activeSessionId) ||
            (state.storedSessionId != null && opts.sessionIds.includes(state.storedSessionId))),
      )
    }
    const isEligible = (
      intent: ApprovalIntent,
      opts?: ApprovalFlushOptions,
    ): boolean => {
      const isUnscoped = Boolean(intent.promptId?.startsWith('srq-')) || !intent.sessionId
      if (opts?.onlyUnscoped) return isUnscoped
      if (opts?.sessionIds && opts.sessionIds.length > 0) {
        if (isUnscoped) return true
        return Boolean(
          intent.sessionId &&
            opts.sessionIds.includes(intent.sessionId) &&
            matchesActiveSession(intent.sessionId, opts),
        )
      }
      return true
    }
    try {
      while (scope === getSessionScopeVersion() && client.connectionState === 'open') {
        const intent = get().approvalIntents.find(i => isEligible(i, currentOptions))
        if (!intent) {
          if (pendingApprovalFlushOptions !== undefined) {
            currentOptions = pendingApprovalFlushOptions
            pendingApprovalFlushOptions = undefined
            continue
          }
          return
        }
        try {
          if (intent.promptId?.startsWith('srq-')) {
            client.respondRaw(intent.promptId, { choice: intent.choice })
          } else {
            const matchesActive = matchesActiveSession(intent.sessionId, currentOptions)
            await client.call('approval.respond', {
              session_id: matchesActive
                ? (get().activeSessionId ?? intent.sessionId)
                : intent.sessionId,
              ...(intent.promptId ? { prompt_id: intent.promptId } : {}),
              execution_generation: matchesActive
                ? (get().sessionInfo?.execution_generation ?? 0)
                : 0,
              choice: intent.choice,
            }, APPROVAL_RESPOND_TIMEOUT_MS)
          }
        } catch (err) {
          // An explicit refusal can be final; transport failures leave the item for reconnect.
          if (!isFinalApprovalRefusal(err)) {
            // Transient failure while the socket is open: re-arm a bounded
            // retry so a push-tap decision cannot sit unapplied forever.
            if (client.connectionState === 'open' && scope === getSessionScopeVersion() && approvalRetryAttempts < 6) {
              approvalRetryAttempts += 1
              const retryOpts =
                pendingApprovalFlushOptions !== undefined
                  ? mergeApprovalFlushOptions(currentOptions, pendingApprovalFlushOptions)
                  : currentOptions
              if (approvalRetryTimer) {
                clearTimeout(approvalRetryTimer)
                approvalRetryTimer = null
              }
              approvalRetryTimer = setTimeout(() => {
                approvalRetryTimer = null
                if (scope !== getSessionScopeVersion()) return
                void get().flushApprovalIntents(client, retryOpts)
              }, APPROVAL_RETRY_DELAY_MS)
            }
            return
          }
        }
        if (scope !== getSessionScopeVersion()) return
        const idx = get().approvalIntents.indexOf(intent)
        if (idx === -1) return
        set(state => ({
          approvalIntents: [
            ...state.approvalIntents.slice(0, idx),
            ...state.approvalIntents.slice(idx + 1),
          ],
        }))
        approvalRetryAttempts = 0
      }
    } finally {
      if (approvalFlushScope === scope) {
        approvalFlushScope = undefined
        pendingApprovalFlushOptions = undefined
      }
    }
  },

  flushOutbox: async (client, profile = 'default') => {
    if (isOutboxFlushHeld()) return
    if (client.connectionState !== undefined && client.connectionState !== 'open') return
    if (get().isSwitchingSession) return
    const scopeVersion = getSessionScopeVersion()
    if (get().outbox.length === 0) return
    // No active session yet: starting one would wipe the queued local
    // bubbles, so leave the queue for the next real send to drain.
    const sid = get().activeSessionId
    if (!sid) return
    while (outboxFlushScope === scopeVersion && outboxFlushPromise) {
      if (outboxFlushSid === sid) return outboxFlushPromise
      await outboxFlushPromise
      if (
        isOutboxFlushHeld() ||
        (client.connectionState !== undefined && client.connectionState !== 'open') ||
        scopeVersion !== getSessionScopeVersion() ||
        get().activeSessionId !== sid ||
        get().isSwitchingSession ||
        get().outbox.length === 0
      ) {
        return
      }
    }
    const targetStoredId = get().storedSessionId ?? sid
    const run = (async () => {
      const attempted = new Set<string>()
      const hadExistingTranscript = get().messages.some((m) => !m.queued)
      while (
        !isOutboxFlushHeld() &&
        scopeVersion === getSessionScopeVersion() &&
        get().activeSessionId === sid &&
        !get().isSwitchingSession &&
        (client.connectionState === undefined || client.connectionState === 'open')
      ) {
        const entry = get().outbox.find((e) => {
          if (attempted.has(e.id)) return false
          if (e.blankDraft && hadExistingTranscript) return false
          return (
            !e.sessionId ||
            e.sessionId === sid ||
            e.sessionId === targetStoredId
          )
        })
        if (!entry) break
        attempted.add(entry.id)
        const targetProfile = entry.profile || profile
        try {
          await client.call('prompt.submit', {
            session_id: sid,
            profile: targetProfile,
            text: entry.text,
            ...(entry.attachments !== undefined
              ? {
                  attachments:
                    entry.attachments && entry.attachments.length > 0
                      ? entry.attachments
                      : null,
                }
              : {}),
            queued: get().isStreaming ? true : undefined,
            submission_id: entry.submissionId ?? newRequestId('sub'),
          })
          if (scopeVersion !== getSessionScopeVersion()) return
          set((state) => {
            const hasBubble = state.messages.some((m) => m.id === entry.id)
            const nextMessages = hasBubble
              ? state.messages.map((m) =>
                  m.id === entry.id ? { ...m, queued: false } : m,
                )
              : [
                  ...state.messages,
                  {
                    id: entry.id,
                    role: 'user' as const,
                    text: entry.text,
                    timestamp: Date.now(),
                    queued: false,
                  },
                ]
            const nextOutbox = state.outbox
              .filter((e) => e.id !== entry.id)
              .map((e) =>
                entry.blankDraft && e.blankDraft
                  ? { ...e, sessionId: targetStoredId, blankDraft: undefined }
                  : e,
              )
            return {
              outbox: nextOutbox,
              ...(state.activeSessionId === sid && !state.isSwitchingSession
                ? {
                    messages: nextMessages,
                    isStreaming: true,
                    ...(state.error === translate('errors.outboxFailed')
                      ? { error: null }
                      : {}),
                  }
                : {}),
            }
          })
        } catch (err: unknown) {
          if (scopeVersion !== getSessionScopeVersion()) return
          if (isPermanentPromptError(err)) {
            set((state) => ({
              outbox: state.outbox.filter((e) => e.id !== entry.id),
              ...(state.activeSessionId === sid && !state.isSwitchingSession
                ? {
                    messages: state.messages.map((m) =>
                      m.id === entry.id ? { ...m, queued: false } : m,
                    ),
                    error:
                      err instanceof Error
                        ? err.message
                        : translate('errors.outboxFailed'),
                  }
                : {}),
            }))
            continue
          }
          if (get().activeSessionId === sid && !get().isSwitchingSession) {
            set({ error: translate('errors.outboxFailed') })
          }
          break
        }
      }
    })()
    outboxFlushScope = scopeVersion
    outboxFlushSid = sid
    outboxFlushPromise = run
    try {
      await run
    } finally {
      if (outboxFlushPromise === run) {
        outboxFlushScope = undefined
        outboxFlushSid = null
        outboxFlushPromise = null
      }
    }
  },

  queueSessionOpen: (target) => set({ pendingSessionOpen: target }),

  consumePendingSessionOpen: () => {
    const current = get().pendingSessionOpen
    if (current) set({ pendingSessionOpen: null })
    return current
  },

  resetToBlankSession: (title) => {
    invalidateSessionHydrations()
    set({
      activeSessionId: null,
      storedSessionId: null,
      sessionTitle: title || translate('chat.newChat'),
      isCronSession: false,
      sessionInfo: null,
      messages: [],
      activeWorkers: [],
      rawMessageCount: 0,
      transcriptBytesHint: null,
      olderMessagesCursor: null,
      isLoadingOlderMessages: false,
      isStreaming: false,
      isSwitchingSession: false,
      contextTokens: 0,
      pendingApproval: null,
      pendingClarify: null,
      error: null,
    })
  },

  resetForScopeChange: () => {
    get().resetToBlankSession()
    set({
      outbox: [],
      approvalIntents: [],
      pendingSessionOpen: null,
      modelInventory: [],
    })
  },

  removeStagedImage: (localUri: string) => {
    const sid = get().activeSessionId
    const durable = get().storedSessionId
    for (const key of new Set([sid, durable])) {
      if (!key) continue
      const existing = stagedImagesBySession.get(key)
      if (!existing) continue
      const idx = existing.findIndex(r => r.localUri === localUri)
      if (idx === -1) continue
      const next = [...existing.slice(0, idx), ...existing.slice(idx + 1)]
      if (next.length === 0) stagedImagesBySession.delete(key)
      else stagedImagesBySession.set(key, next)
    }
  },

  clearStagedImages: () => {
    stagedImagesBySession.clear()
  },

  clearError: () => set({ error: null }),
    }),
    {
      name: 'hermes-mobile-chat',
      storage: createSnapshotStorage<ChatSnapshot>((a, b) =>
        a.activeSessionId === b.activeSessionId &&
        a.storedSessionId === b.storedSessionId &&
        a.sessionTitle === b.sessionTitle &&
        a.messages.length === b.messages.length &&
        a.messages.every((message, i) => message === b.messages[i]) &&
        a.outbox.length === b.outbox.length &&
        a.outbox.every((entry, i) => entry === b.outbox[i]) &&
        a.approvalIntents.length === b.approvalIntents.length &&
        a.approvalIntents.every((intent, i) => intent === b.approvalIntents[i]),
      ),
      skipHydration: true,
      version: 2,
      // A bounded transcript snapshot: the chat paints instantly on cold
      // start and the wire resume replaces it. Streaming flags never persist.
      partialize: state => ({
        activeSessionId: state.activeSessionId,
        storedSessionId: state.storedSessionId,
        sessionTitle: state.sessionTitle,
        messages: settledSnapshot(state.messages),
        // Queued user content must survive a restart: without this the dimmed
        // bubble renders forever with nothing left to send it.
        outbox: state.outbox.length > 20 ? state.outbox.slice(-20) : state.outbox,
        approvalIntents:
          state.approvalIntents.length > 10
            ? state.approvalIntents.slice(-10)
            : state.approvalIntents,
      }),
      migrate: persisted => {
        const p = (persisted ?? {}) as {
          activeSessionId?: unknown
          storedSessionId?: unknown
          sessionTitle?: unknown
          messages?: unknown
          outbox?: unknown
          approvalIntents?: unknown
        }
        return {
          activeSessionId: typeof p.activeSessionId === 'string' ? p.activeSessionId : null,
          storedSessionId: typeof p.storedSessionId === 'string' ? p.storedSessionId : null,
          sessionTitle: typeof p.sessionTitle === 'string' ? p.sessionTitle : '',
          messages: normalizeSnapshotMessages(p.messages),
          outbox: Array.isArray(p.outbox)
            ? p.outbox.filter(
                (e): e is ChatState['outbox'][number] =>
                  !!e && typeof (e as { id?: unknown }).id === 'string' &&
                  typeof (e as { text?: unknown }).text === 'string',
              )
            : [],
          approvalIntents: Array.isArray(p.approvalIntents)
            ? p.approvalIntents.filter(
                (e): e is ChatState['approvalIntents'][number] =>
                  // srq intents carry sessionId: null; promptId alone targets them.
                  !!e && (typeof (e as { sessionId?: unknown }).sessionId === 'string' ||
                    typeof (e as { promptId?: unknown }).promptId === 'string') &&
                  ((e as { choice?: unknown }).choice === 'once' ||
                    (e as { choice?: unknown }).choice === 'deny'),
              )
            : [],
        }
      },
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as { sessionTitle?: string }
        return {
          ...current,
          ...(persisted as object),
          sessionTitle: p.sessionTitle || current.sessionTitle,
        }
      },
    },
  ),
)
