export type ConnectionState =
  | 'idle'
  | 'connecting'
  | 'open'
  | 'reconnecting'
  | 'closed'
  | 'error'
export const REASONING_EFFORTS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const
export type ReasoningEffort = 'none' | (typeof REASONING_EFFORTS)[number]

const ALL_REASONING_EFFORT_SET: ReadonlySet<string> = new Set<string>([
  'none',
  ...REASONING_EFFORTS,
])

export function isReasoningEffort(value: string): value is ReasoningEffort {
  return ALL_REASONING_EFFORT_SET.has(value)
}

interface TranscriptToolCall {
  id?: string | null
  function?: { name?: string | null; arguments?: string | null } | null
}

export interface TranscriptMessage {
  role: 'user' | 'assistant' | 'tool' | 'system' | (string & {})
  text?: string | null
  content?: unknown | null
  tool_call_id?: string | null
  tool_calls?: TranscriptToolCall[] | null
  timestamp?: number | null
  row_id?: number | null
  display_kind?: string | null
  name?: string | null
  context?: string | null
  args?: Record<string, unknown> | null
  display_metadata?: { inline_diff?: string } | null
  reasoning?: string | null
}

export interface SessionLiveInfo {
  // Required by canonical control verbs (interrupt, approval.respond,
  // clarify.respond) as execution_generation, and by session.mutate as
  // expected_revision; both refresh from session.info events.
  execution_generation?: number | null
  revision?: number | null
  title?: string | null
  model?: string | null
  provider?: string | null
  reasoning_effort?: string | null
  reasoning_effort_wire?: string | null
  fast?: boolean | null
  cwd?: string | null
  branch?: string | null
  context_length?: number | null
  usage?: {
    total?: number | null
    context_used?: number | null
    context_max?: number | null
  } | null
}

export interface SessionListRow {
  id: string
  resolved_id?: string | null
  title?: string
  preview?: string
  started_at?: number
  last_active?: number
  // Canonical `session.list` picker rows report activity under `last_active_at`;
  // legacy responses use `last_active`.
  last_active_at?: number
  message_count?: number
  live_message_count?: number | null
  source?: string
  lineage_root_id?: string | null
}

export interface PendingApproval {
  prompt_id?: string
  request_id?: string
  command: string
  description?: string
  choices?: string[]
}

interface ClarifyQuestionItem {
  qid?: string
  question: string
  choices?: string[]
  multi_select?: boolean
}

export interface PendingClarify {
  prompt_id: string
  request_id?: string
  qid?: string
  question: string
  choices?: string[]
  multi_select?: boolean
  remainingQuestions?: ClarifyQuestionItem[]
}

interface OpenServerRequest {
  id: string
  method: string
  params?: Record<string, unknown>
}

interface InflightTurn {
  assistant?: string
  streaming?: boolean
  user?: string
  error?: string | null
  status?: string | null
  error_surface?: {
    code?: string | null
    layer?: string | null
    provider?: string | null
    retryable?: boolean | null
    free_model?: boolean | null
    message?: string | null
  } | null
}

interface SessionCreateParams {
  profile?: string | null
  source?: string | null
  cwd?: string | null
  title?: string | null
  model?: string | null
  provider?: string | null
}

export interface SessionCreateResult {
  session_id: string
  stored_session_id: string
  message_count: number
  messages: TranscriptMessage[]
  info: SessionLiveInfo
  // CAS tuple for immediate session.mutate calls (model pick on create).
  revision?: number
  execution_generation?: number
}

interface SessionResumeParams {
  session_id: string
  profile?: string | null
  source?: string | null
  // Deferred hydration and omitted-message flags; older servers that reject
  // unknown keys fall back to a bare resume.
  defer_history?: boolean
  omit_messages?: boolean
}

interface CanonicalPendingPrompt {
  kind: string
  prompt_id: string
  execution_generation?: number
  choices?: string[] | null
  command?: string | null
  description?: string | null
  question?: string | null
  multi_select?: boolean | null
}

interface PendingAdmissionItem {
  status?: string | null
}

export interface SessionResumeResult {
  session_id: string
  stored_session_id?: string | null
  // CAS tuple + subscription handle for session.mutate / session.detach.
  revision?: number
  execution_generation?: number
  subscription_id?: string
  session_key?: string | null
  resumed?: string | null
  title?: string | null
  message_count: number
  messages: TranscriptMessage[]
  info: SessionLiveInfo
  running?: boolean | null
  inflight?: InflightTurn | null
  pending?: PendingAdmissionItem[] | null
  pending_approval?: PendingApproval | null
  prompts?: CanonicalPendingPrompt[] | null
  open_requests?: OpenServerRequest[] | null
  status?: string | null
  hydrating?: boolean | null
  messages_omitted?: boolean | null
  replay_epoch?: string | null
  last_sequence?: number | null
}

interface SessionTranscriptParams {
  session_id: string
  profile?: string | null
  cursor?: string | null
  limit?: number | null
  order?: 'oldest' | 'latest' | null
  inline_images?: boolean
}

interface SessionTranscriptResult {
  session_id: string
  rows: TranscriptMessage[]
  next_cursor?: string | null
  reset?: boolean
}

interface SessionActiveItem {
  id: string
  session_key?: string | null
  title?: string | null
  status?: string | null
  last_active?: number | null
}

export interface SessionListParams {
  profile?: string | null
  title?: string | null
  // Stored scope supports substring search and cursor pagination.
  query?: string
  cursor?: string
  scope?: 'stored'
  // Live rows gain preview/last_active_at (needed by the session list UI).
  picker?: boolean
  limit?: number | null
  include_hidden?: boolean
}

export interface SessionListResult {
  sessions: SessionListRow[]
  scope?: 'live' | 'stored'
  next_cursor?: string | null
}

export interface PromptAttachment {
  path: string
  mime: string
}

interface PromptSubmitParams {
  session_id: string
  profile?: string | null
  text: string
  queued?: boolean
  attachments?: PromptAttachment[] | null
  // Required by the canonical transport: every submission carries a
  // client-generated id for idempotency across retries.
  submission_id: string
}

interface PromptSubmitResult {
  status?: 'streaming' | 'queued' | 'steered' | 'redirected' | null
  user_row_id?: number | null
  admission_id?: string | null
}

interface ApprovalRespondParams {
  session_id?: string | null
  profile?: string | null
  prompt_id?: string | null
  // Canonical control verbs require the session's execution_generation.
  execution_generation?: number
  choice?: 'once' | 'session' | 'always' | 'deny'
}

interface ClarifyLockParams {
  request_id: string
  question_id: string
  answer: string | null
  profile?: string | null
}

interface ConfigSetParams {
  key: string
  value: unknown
  session_id?: string | null
  profile?: string | null
  confirm_expensive_model?: boolean
}

interface ModelCapabilities {
  fast?: boolean
  ultrafast?: boolean
  daybreak?: boolean
  reasoning?: boolean
  can_disable_reasoning?: boolean | null
}

export interface ModelOptionProvider {
  slug: string
  name: string
  is_current?: boolean
  authenticated?: boolean
  free_tier?: boolean
  models: string[]
  capabilities?: Record<string, ModelCapabilities> | null
}

interface ModelOptionsResult {
  model?: string | null
  provider?: string | null
  providers?: ModelOptionProvider[]
}

interface SessionEventsSinceParams {
  session_id: string
  profile?: string | null
  last_seen?: number
  replay_epoch?: string | null
}

interface SessionEventsSinceResult {
  events: GatewayEvent[]
  truncated?: boolean
  replay_epoch?: string | null
  open_requests?: OpenServerRequest[] | null
}

export interface SlashCompletionItem {
  text: string
  display: string
  meta: string
  kind?: string | null
}

interface CompleteSlashParams {
  text?: string | null
  session_id?: string | null
  profile?: string | null
}

interface CompleteSlashResult {
  items: SlashCompletionItem[]
  replace_from?: number | null
}

interface CommandDispatchParams {
  name: string
  arg?: string | null
  session_id?: string | null
  profile?: string | null
}

interface CommandDispatchResult {
  type?: 'exec' | 'alias' | 'plugin' | 'send' | 'skill' | 'prefill' | null
  output?: string | null
  target?: string | null
  message?: string | null
  notice?: string | null
  display?: string | null
  name?: string | null
  status?: string | null
}

interface SlashExecParams {
  session_id: string
  command: string
  profile?: string | null
}

export interface SlashExecResult extends CommandDispatchResult {
  warning?: string | null
}

export interface GatewayEventPayloadMap {
  'gateway.ready': {
    replay_epoch?: string
    skin?: Record<string, unknown>
  }
  'message.start': {
    session_id?: string
    turn_id?: string
  }
  'message.delta': {
    text: string | null
  }
  'message.interim': {
    text: string
  }
  'message.complete': {
    text?: string
    status?: string | null
    error?: string | null
    failure_reason?: string | null
    warning?: string | null
    billing?: {
      message?: string | null
      [key: string]: unknown
    } | null
    error_surface?: {
      code?: string | null
      layer?: string | null
      provider?: string | null
      retryable?: boolean | null
      free_model?: boolean | null
      message?: string | null
      usage_limit?: {
        message?: string | null
        [key: string]: unknown
      } | null
    } | null
    usage?: {
      input?: number
      output?: number
      total?: number
    }
  }
  'reasoning.delta': {
    text: string
  }
  'thinking.delta': {
    text: string
  }
  'tool.start': {
    tool_call_id?: string
    tool_id?: string
    name: string
    context?: string
    args?: Record<string, unknown>
  }
  'tool.progress': {
    tool_call_id?: string
    tool_id?: string
    name?: string
    message?: string
    percent?: number
  }
  'tool.complete': {
    tool_call_id?: string
    tool_id?: string
    name?: string
    summary?: string
    result?: string | null
    result_text?: string | null
    error?: string | null
    args?: Record<string, unknown>
    inline_diff?: string
  }
  'approval.request': {
    prompt_id: string
    request_id?: string
    command?: string
    description?: string
    choices?: string[]
  }
  'approval.settled': {
    prompt_id: string
  }
  'clarify.request': {
    prompt_id: string
    request_id?: string
    qid?: string
    question: string
    choices?: string[]
    multi_select?: boolean
  }
  'clarify.settled': {
    prompt_id: string
  }
  'session.title': {
    session_id: string
    title: string
  }
  'session.info': {
    stored_session_id?: string | null
    running?: boolean | null
    pending?: PendingAdmissionItem[] | null
    execution_generation?: number | null
    revision?: number | null
    fast?: boolean | null
    model?: string | null
    provider?: string | null
    reasoning_effort?: string | null
    reasoning_effort_wire?: string | null
    cwd?: string | null
    branch?: string | null
  }
  'session.usage': {
    total_tokens?: number
    input_tokens?: number
    output_tokens?: number
  }
  'sessions.changed': Record<string, unknown>
  'cron.changed': Record<string, unknown>
  'notification.show': {
    key?: string
    level?: 'info' | 'warning' | 'error' | 'success'
    text?: string
    detail?: string
    id?: string
    kind?: string
    ttl_ms?: number
  }
  error: {
    message: string
  }
}

export type GatewayEventName = keyof GatewayEventPayloadMap

export interface GatewayEvent<K extends GatewayEventName = GatewayEventName> {
  type: K
  session_id?: string
  execution_generation?: number
  seq?: number
  replay_epoch?: string
  replayed?: boolean
  payload?: GatewayEventPayloadMap[K]
}

export const STREAM_ACTIVITY_EVENT_TYPES: ReadonlySet<GatewayEventName> =
  new Set<GatewayEventName>([
    'message.start',
    'message.delta',
    'message.interim',
    'reasoning.delta',
    'thinking.delta',
    'tool.start',
    'tool.progress',
    'tool.complete',
  ])

export const SESSION_LIVE_EVENT_TYPES: ReadonlySet<GatewayEventName> =
  new Set<GatewayEventName>([
    'message.start',
    'tool.start',
    'approval.request',
    'approval.settled',
    'clarify.request',
    'clarify.settled',
    'message.complete',
    'session.info',
    'error',
  ])

export interface RpcMethodMap {
  ping: {
    params: Record<string, never>
    result: { pong?: boolean }
  }
  'push.register': {
    params: {
      pushToken: string
      profile?: string
      locale?: string
      pushKey?: string
    }
    result: { ok?: boolean }
  }
  'push.unregister': {
    params: {
      pushToken?: string
    }
    result: { ok?: boolean; removed?: number }
  }
  'rendezvous.info': {
    params: Record<string, never>
    result: { kind: string; base: string; topic: string; key: string }
  }
  'preview.fetch': {
    params: { fileName: string }
    result: { ok: boolean; mime?: string; dataB64?: string; error?: string }
  }
  'session.list': { params: SessionListParams; result: SessionListResult }
  'session.create': { params: SessionCreateParams; result: SessionCreateResult }
  'session.resume': { params: SessionResumeParams; result: SessionResumeResult }
  'session.history': {
    params: { session_id: string; profile?: string | null }
    result: { count: number; messages: TranscriptMessage[] }
  }
  'session.transcript': {
    params: SessionTranscriptParams
    result: SessionTranscriptResult
  }
  'session.active_list': {
    params: { profile?: string | null }
    result: { sessions: SessionActiveItem[] }
  }
  'subagent.list': {
    params: { session_id: string; profile?: string | null }
    result: {
      subagents: {
        subagent_id?: string
        child_session_id?: string
        goal?: string
        model?: string
        status?: string
        started_at?: number
        tool_count?: number
        last_tool?: string
      }[]
      delegations?: { delegation_id?: string }[]
    }
  }
  'subagent.roster': {
    params: { profile?: string | null }
    result: {
      sessions: {
        session_id: string
        subagents: number
        background: number
      }[]
    }
  }
  'process.list': {
    params: { session_id: string; profile?: string | null }
    result: {
      processes: {
        session_id?: string
        command?: string
        started_at?: number
        status?: string
        label?: string
      }[]
    }
  }
  'session.mutate': {
    params: {
      session_id: string
      request_id: string
      expected_revision: number
      // Required for delete/rewind/reset/branch/model/compress/reasoning/workspace.
      expected_generation?: number
      operation: string
      payload: Record<string, unknown>
      profile?: string | null
    }
    result: Record<string, unknown> & { branched_session_id?: string }
  }
  'session.detach': {
    params: {
      session_id: string
      subscription_id: string
      end_reason?: string | null
      profile?: string | null
    }
    result: { detached: boolean }
  }
  'session.interrupt': {
    params: { session_id: string; profile?: string | null; execution_generation: number }
    result: { interrupted: boolean }
  }
  'image.attach_bytes': {
    params: {
      session_id: string
      profile?: string | null
      content_base64: string
      filename?: string | null
    }
    result: {
      attached?: boolean
      count?: number
      path?: string
      mime?: string
      name?: string
    }
  }
  'file.attach': {
    params: {
      session_id: string
      profile?: string | null
      path?: string | null
      data_url?: string | null
      name?: string | null
    }
    result: {
      attached?: boolean
      name?: string
      path?: string
      ref_path?: string
      ref_text?: string
      uploaded?: boolean
    }
  }
  'session.events.since': {
    params: SessionEventsSinceParams
    result: SessionEventsSinceResult
  }
  'prompt.submit': { params: PromptSubmitParams; result: PromptSubmitResult }
  'approval.pending': {
    params: { session_id: string; profile?: string | null }
    result: { approvals: PendingApproval[] }
  }
  'approval.received': {
    params: { session_id: string; request_id: string; profile?: string | null }
    result: { acknowledged?: boolean }
  }
  'approval.respond': {
    params: ApprovalRespondParams
    result: { resolved?: number }
  }
  'clarify.respond': {
    params: {
      session_id: string
      profile?: string | null
      execution_generation: number
      prompt_id: string
      answer: string
    }
    result: { status?: string }
  }
  'clarify.lock': {
    params: ClarifyLockParams
    result: { status?: string; remaining?: number }
  }
  'config.set': {
    params: ConfigSetParams
    result: { value?: unknown }
  }
  'model.options': {
    params: { session_id?: string | null; profile?: string | null; refresh?: boolean }
    result: ModelOptionsResult
  }
  'profiles.list': {
    params: { include_sessions?: boolean }
    result: {
      profiles?: {
        name: string
        display_name?: string
        description?: string
        is_default?: boolean
      }[]
    }
  }
  'complete.slash': {
    params: CompleteSlashParams
    result: CompleteSlashResult
  }
  'command.dispatch': {
    params: CommandDispatchParams
    result: CommandDispatchResult
  }
  'slash.exec': {
    params: SlashExecParams
    result: SlashExecResult
  }
  'reload.mcp': {
    params: {
      session_id?: string | null
      profile?: string | null
      confirm?: boolean
      rev?: string | null
    }
    result: {
      status: 'confirm_required' | 'reloaded'
      message?: string | null
      loaded_rev?: string | null
      coalesced?: boolean | null
      turn_isolation?: boolean | null
      session?: 'applied' | 'unchanged' | 'busy' | null
      unavailable?: string[] | null
      session_servers?: string[] | null
    }
  }
  'reload.env': {
    params: {
      session_id?: string | null
      profile?: string | null
    }
    result: {
      updated: number
    }
  }
  'skills.reload': {
    params: {
      session_id?: string | null
      profile?: string | null
    }
    result: {
      output?: string | null
      result?: Record<string, unknown> | null
    }
  }
  'process.stop': {
    params: {
      session_id?: string | null
      profile?: string | null
    }
    result: {
      killed: number
      delegations?: number | null
    }
  }
}
