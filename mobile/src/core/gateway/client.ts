import type {
  ConnectionState,
  GatewayEvent,
  GatewayEventName,
  RpcMethodMap,
} from './protocol'
import {
  createE2EClient,
  decodeE2EPublicKey,
  type E2EClient,
  type E2EData,
  type E2EReady,
} from './e2e'
import { buildGatewayWsUrl, normalizeGatewayInput } from './pairPayload'

export interface WebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: ((event: unknown) => void) | null
  onclose: ((event: { code?: number; reason?: string }) => void) | null
}

interface HermesGatewayClientOptions {
  heartbeatIntervalMs?: number
  requestTimeoutMs?: number
  autoReconnect?: boolean
  maxReconnectDelayMs?: number
  socketFactory?: (url: string, protocols?: string[]) => WebSocketLike
  onReplayGap?: (sessionId: string) => void
  /** Signs the in-channel auth message with the device's ed25519 key. */
  signPop?: (message: string) => Promise<string | null>
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const WS_OPEN = 1
const DEFAULT_VERIFY_TIMEOUT_MS = 4_500
const E2E_HANDSHAKE_TIMEOUT_MS = 3_000
const IN_CHANNEL_AUTH_TIMEOUT_MS = 6_000
const HEARTBEAT_PING_TIMEOUT_MS = 10_000

export async function verifyGatewayConnection(
  baseUrl: string,
  token?: string,
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  options?: Pick<HermesGatewayClientOptions, 'socketFactory' | 'signPop'> & {
    serverPublicKey?: string
  },
): Promise<{
  ok: boolean
  reason?: 'auth' | 'unreachable'
  profiles?: string[]
}> {
  const cleanBase = normalizeGatewayInput(baseUrl)
  if (!cleanBase) {
    return { ok: false, reason: 'unreachable' }
  }
  const cleanToken = (token ?? '').trim()
  const cleanPk = options?.serverPublicKey?.trim()
  if (!cleanPk && !options?.socketFactory) {
    return { ok: false, reason: 'auth' }
  }

  const probe = new HermesGatewayClient({
    autoReconnect: false,
    requestTimeoutMs: timeoutMs,
    socketFactory: options?.socketFactory,
    signPop: options?.signPop,
  })
  let probeTimeout: ReturnType<typeof setTimeout> | null = null
  try {
    await Promise.race([
      probe.connect(cleanBase, cleanToken, cleanPk),
      new Promise<never>((_, reject) => {
        probeTimeout = setTimeout(
          () => reject(new Error('CONNECT_TIMEOUT')),
          timeoutMs,
        )
      }),
    ])
    const res = await probe.call('profiles.list', { include_sessions: false })
    const profiles = (res.profiles ?? []).map((p) => p.name).filter(Boolean)
    return { ok: true, profiles }
  } catch (err) {
    const authFailure =
      probe.encryptionFailure === 'auth-rejected' ||
      probe.encryptionFailure === 'missing-key' ||
      probe.encryptionFailure === 'bad-key' ||
      (err instanceof GatewayClientError &&
        (err.code === 'AUTH_REJECTED' ||
          err.code === 'NO_PINNED_KEY' ||
          err.code === 'NO_DEVICE_CREDENTIAL')) ||
      (err instanceof GatewayRpcError &&
        (err.code === 4401 || err.code === 4403))
    if (authFailure) {
      return { ok: false, reason: 'auth' }
    }
    return { ok: false, reason: 'unreachable' }
  } finally {
    if (probeTimeout) clearTimeout(probeTimeout)
    probe.disconnect()
  }
}

export type GatewayClientErrorCode =
  | 'GATEWAY_DISCONNECTED'
  | 'NO_PINNED_KEY'
  | 'NO_DEVICE_CREDENTIAL'
  | 'CONNECT_FAILED'
  | 'WS_CLOSED'
  | 'NOT_CONNECTED'
  | 'AUTH_REJECTED'
  | 'ENCRYPTION_HANDSHAKE_FAILED'

export class GatewayClientError extends Error {
  constructor(
    readonly code: GatewayClientErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'GatewayClientError'
  }
}

/** -32601: the method exists only on the canonical leg; the serve fallback
 * (dashboard WS) supports a smaller verb set (e.g. no session.mutate or
 * clarify.respond). Callers map this to a degraded-mode message. */
export function isMethodUnavailable(err: unknown): boolean {
  return err instanceof GatewayRpcError && err.code === -32601
}

export class GatewayRpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'GatewayRpcError'
  }
}

export class HermesGatewayClient {
  private socket: WebSocketLike | null = null
  private pendingConnectReject: ((error: Error) => void) | null = null
  private state: ConnectionState = 'idle'
  private connectGeneration = 0
  private serverPublicKey: string | null = null
  private e2e: E2EClient | null = null
  private e2eTimer: ReturnType<typeof setTimeout> | null = null
  private e2eSettle: {
    resolve: () => void
    reject: (error: Error) => void
  } | null = null
  private inChannelAuth = false
  private authorizedInChannel = false
  private pendingReconnectReplay = false
  private authTimer: ReturnType<typeof setTimeout> | null = null
  private e2eSid: string | null = null
  private e2eQueue: string[] = []
  private encryptionError: string | null = null
  private nextRequestId = 1
  private currentBaseUrl: string | null = null
  private currentToken: string | undefined = undefined
  private currentWsUrl: string | null = null
  private manualClose = false
  private reconnectAttempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null
  private lastInboundAt = 0
  private replayEpoch: string | null = null
  private readonly lastSeenSeq = new Map<string, number>()
  private readonly sessionReplayEpoch = new Map<string, string>()
  private readonly catchUpInFlight = new Set<string>()
  private readonly pending = new Map<string, PendingRpc>()
  private readonly stateListeners = new Set<(state: ConnectionState) => void>()
  private readonly eventListeners = new Map<
    string,
    Set<(event: GatewayEvent) => void>
  >()
  private readonly options: Required<
    Omit<HermesGatewayClientOptions, 'socketFactory' | 'onReplayGap' | 'signPop'>
  > &
    Pick<HermesGatewayClientOptions, 'socketFactory' | 'onReplayGap' | 'signPop'>

  constructor(options: HermesGatewayClientOptions = {}) {
    this.options = {
      // 40s keeps Cloudflare tunnels (100s idle) alive while letting 4G/5G
      // modems drop to RRC_IDLE (~10-15s inactivity) between heartbeats.
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 40_000,
      requestTimeoutMs: options.requestTimeoutMs ?? 45_000,
      autoReconnect: options.autoReconnect ?? true,
      maxReconnectDelayMs: options.maxReconnectDelayMs ?? 15_000,
      socketFactory: options.socketFactory,
      onReplayGap: options.onReplayGap,
      signPop: options.signPop,
    }
  }

  get connectionState(): ConnectionState {
    return this.state
  }

  onStateChange(listener: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(listener)
    listener(this.state)
    return () => {
      this.stateListeners.delete(listener)
    }
  }

  on<K extends GatewayEventName>(
    type: K,
    listener: (event: GatewayEvent<K>) => void,
  ): () => void {
    let set = this.eventListeners.get(type)
    if (!set) {
      set = new Set()
      this.eventListeners.set(type, set)
    }
    set.add(listener as (event: GatewayEvent) => void)
    return () => {
      set?.delete(listener as (event: GatewayEvent) => void)
    }
  }

  onAny(listener: (event: GatewayEvent) => void): () => void {
    return this.on('*' as GatewayEventName, listener)
  }

  clearReplayState(): void {
    this.lastSeenSeq.clear()
    this.sessionReplayEpoch.clear()
    this.replayEpoch = null
  }

  async connect(baseUrl: string, token?: string, serverPublicKey?: string): Promise<void> {
    const serverChanged =
      (this.currentBaseUrl && this.currentBaseUrl !== baseUrl) ||
      (this.serverPublicKey ?? '') !== (serverPublicKey ?? '') ||
      (this.currentToken !== undefined && this.currentToken !== token)
    if (serverChanged) {
      this.clearReplayState()
    }
    this.inChannelAuth = Boolean(serverPublicKey?.trim())
    this.authorizedInChannel = false
    this.e2eSid = null
    this.serverPublicKey = serverPublicKey ?? null
    this.encryptionError = null
    const wsUrl = buildGatewayWsUrl(baseUrl)
    this.currentBaseUrl = baseUrl
    this.currentToken = token
    this.currentWsUrl = wsUrl
    this.manualClose = false
    this.reconnectAttempt = 0
    this.connectGeneration += 1
    this.clearReconnectTimer()
    this.stopHeartbeat()

    const supersededError = new Error('Connection superseded')
    const previousSocket = this.socket
    this.socket = null
    if (previousSocket) {
      try {
        previousSocket.close(1000, 'reconnecting')
      } catch {}
    }
    const rejectPreviousConnect = this.pendingConnectReject
    this.pendingConnectReject = null
    rejectPreviousConnect?.(supersededError)
    this.rejectAllPending(supersededError)
    if (this.e2eTimer) {
      clearTimeout(this.e2eTimer)
      this.e2eTimer = null
    }
    // A stale authTimer from a previous attempt would failClosed() this new
    // connection ~6s in even if auth is progressing; reconnect paths that
    // don't pass through disconnect() must clear it too.
    if (this.authTimer) {
      clearTimeout(this.authTimer)
      this.authTimer = null
    }
    this.e2e = null
    this.e2eQueue = []

    await this.openSocket(wsUrl, false)
  }

  disconnect(): void {
    this.connectGeneration += 1
    this.manualClose = true
    this.clearReconnectTimer()
    this.stopHeartbeat()
    if (this.e2eTimer) {
      clearTimeout(this.e2eTimer)
      this.e2eTimer = null
    }
    this.e2eSettle = null
    if (this.authTimer) {
      clearTimeout(this.authTimer)
      this.authTimer = null
    }
    this.e2eQueue = []
    this.e2e = null
    this.authorizedInChannel = false
    this.e2eSid = null
    const rejectPendingConnect = this.pendingConnectReject
    this.pendingConnectReject = null
    rejectPendingConnect?.(
      new GatewayClientError('GATEWAY_DISCONNECTED', 'Gateway disconnected'),
    )
    if (this.socket) {
      const active = this.socket
      this.socket = null
      active.close(1000, 'client disconnect')
    }
    this.rejectAllPending(
      new GatewayClientError('GATEWAY_DISCONNECTED', 'Gateway disconnected'),
    )
    this.setState('closed')
  }

  private shouldQueueForChannel(): boolean {
    return Boolean(
      (this.e2e && !this.e2e.ready) ||
        (this.inChannelAuth && !this.authorizedInChannel),
    )
  }

  async call<M extends keyof RpcMethodMap>(
    method: M,
    params: RpcMethodMap[M]['params'],
    timeoutMs = this.options.requestTimeoutMs,
  ): Promise<RpcMethodMap[M]['result']> {
    if (!this.socket || this.socket.readyState !== WS_OPEN) {
      throw new GatewayClientError(
        'NOT_CONNECTED',
        'Hermes Gateway is not connected',
      )
    }

    const id = `m${this.nextRequestId++}`
    const frame = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params,
    })

    return new Promise<RpcMethodMap[M]['result']>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(
          new Error(`RPC timeout (${String(method)}) after ${timeoutMs}ms`),
        )
      }, timeoutMs)

      this.pending.set(id, {
        resolve: (value) => resolve(value as RpcMethodMap[M]['result']),
        reject,
        timer,
      })

      try {
        if (this.shouldQueueForChannel()) {
          // Hold the frame until E2E handshake and in-channel auth resolve so
          // no RPC races ahead of auth.token or travels in plaintext.
          this.e2eQueue.push(frame)
          return
        }
        this.socket!.send(`${this.sealOutbound(frame)}\n`)
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  /**
   * Answer a server-initiated request (id like 'srq-...') with a raw JSON-RPC
   * RESPONSE frame ({jsonrpc, id, result}, no method). The canonical transport
   * has no 'request.answer' method; a method-call answer returns -32601 and
   * the turn stalls until its 120s timeout.
   */
  respondRaw(id: string, result: Record<string, unknown>): void {
    if (!this.socket || this.socket.readyState !== WS_OPEN) {
      throw new GatewayClientError(
        'NOT_CONNECTED',
        'Hermes Gateway is not connected',
      )
    }
    const frame = JSON.stringify({ jsonrpc: '2.0', id, result })
    if (this.shouldQueueForChannel()) {
      this.e2eQueue.push(frame)
      return
    }
    this.socket.send(`${this.sealOutbound(frame)}\n`)
  }

  private async openSocket(wsUrl: string, isReconnect: boolean): Promise<void> {
    this.authorizedInChannel = false
    this.e2eSid = null
    this.setState(isReconnect ? 'reconnecting' : 'connecting')

    let dialUrl = wsUrl
    let subprotocols: string[] | undefined
    if (
      !this.options.socketFactory &&
      this.currentBaseUrl &&
      this.currentToken?.trim()
    ) {
      if (!this.serverPublicKey?.trim()) {
        // Fail closed: without a pinned server key there is no sealed channel
        // for the device token, and credentials are not sent at upgrade time.
        this.encryptionError = 'missing-key'
        this.setState('error')
        throw new GatewayClientError(
          'NO_PINNED_KEY',
          'No pinned server key: re-pair this device to connect',
        )
      }
      // Sealed-envelope auth: no credential at upgrade time. The device
      // token is sent inside the E2E channel right after the handshake.
      dialUrl = buildGatewayWsUrl(this.currentBaseUrl)
      subprotocols = ['hermes-gateway-v1']
      this.inChannelAuth = true
    } else if (
      (!this.options.socketFactory && this.currentBaseUrl && !this.currentToken?.trim()) ||
      (this.inChannelAuth && !this.currentToken?.trim())
    ) {
      // Refuse unauthenticated dials to avoid triggering gatekeeper IP lockout.
      this.encryptionError = 'auth-rejected'
      this.setState('error')
      throw new GatewayClientError(
        'NO_DEVICE_CREDENTIAL',
        'No device credential: re-pair this device to connect',
      )
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false
      const settleResolve = () => {
        if (settled) return
        settled = true
        if (this.pendingConnectReject === settleReject) {
          this.pendingConnectReject = null
        }
        resolve()
      }
      const settleReject = (error: Error) => {
        if (settled) return
        settled = true
        if (this.pendingConnectReject === settleReject) {
          this.pendingConnectReject = null
        }
        reject(error)
      }
      this.pendingConnectReject = settleReject

      let socket: WebSocketLike
      try {
        socket = this.options.socketFactory
          ? this.options.socketFactory(dialUrl, subprotocols)
          : ((subprotocols
              ? new WebSocket(dialUrl, subprotocols)
              : new WebSocket(dialUrl)) as unknown as WebSocketLike)
      } catch (err) {
        this.setState('error')
        settleReject(err instanceof Error ? err : new Error(String(err)))
        return
      }

      this.socket = socket

      socket.onopen = () => {
        if (this.socket !== socket) return
        this.lastInboundAt = Date.now()
        if (!this.beginE2E(socket)) {
          settleReject(
            new GatewayClientError(
              'ENCRYPTION_HANDSHAKE_FAILED',
              'Encryption unavailable',
            ),
          )
          return
        }
        this.startHeartbeat()
        if (this.e2e && !this.e2e.ready) {
          // The transport is only usable once the E2E handshake (and in-channel
          // auth when required) completes; state stays connecting until then.
          this.e2eSettle = { resolve: settleResolve, reject: settleReject }
          this.pendingReconnectReplay = isReconnect
          return
        }
        this.reconnectAttempt = 0
        this.setState('open')
        settleResolve()
        if (isReconnect) {
          void this.replayMissedEvents()
        }
      }

      socket.onmessage = (event) => {
        if (this.socket !== socket) return
        this.lastInboundAt = Date.now()
        if (typeof event.data === 'string') {
          this.handleRawPayload(event.data)
        }
      }

      socket.onerror = () => {
        if (this.socket !== socket) return
        // Defer rejection by a microtask so an immediately following onclose(4401/4403)
        // can classify the rejection as AUTH_REJECTED instead of CONNECT_FAILED.
        queueMicrotask(() => {
          if (settled || (this.socket !== null && this.socket !== socket)) return
          if (!isReconnect) this.setState('error')
          settleReject(
            new GatewayClientError(
              'CONNECT_FAILED',
              'Failed to connect to Hermes Gateway WebSocket',
            ),
          )
        })
      }

      socket.onclose = (event) => {
        if (this.socket !== socket) return
        this.socket = null
        this.authorizedInChannel = false
        this.pendingReconnectReplay = false
        this.e2eSid = null
        this.stopHeartbeat()
        this.e2eQueue = []
        this.e2eSettle = null
        if (this.authTimer) {
          clearTimeout(this.authTimer)
          this.authTimer = null
        }
        if (this.e2eTimer) {
          clearTimeout(this.e2eTimer)
          this.e2eTimer = null
        }
        this.rejectAllPending(
          new GatewayClientError('WS_CLOSED', 'WebSocket connection closed'),
        )

        const isAuthRejected = event?.code === 4401 || event?.code === 4403

        if (!settled) {
          if (isAuthRejected || !isReconnect) {
            this.setState('error')
          }
          settleReject(
            isAuthRejected
              ? new GatewayClientError(
                  'AUTH_REJECTED',
                  'Gateway authentication rejected (4403). Check the token setting.',
                )
              : new GatewayClientError(
                  'WS_CLOSED',
                  'WebSocket closed before ready',
                ),
          )
        }

        if (isAuthRejected) {
          this.setState('error')
          return
        }

        if (
          !this.manualClose &&
          this.options.autoReconnect &&
          this.currentWsUrl
        ) {
          this.scheduleReconnect()
        } else if (this.state !== 'error') {
          this.setState('closed')
        }
      }
    })
  }

  private beginE2E(socket: WebSocketLike): boolean {
    this.e2e = null
    this.e2eQueue = []
    if (this.e2eTimer) {
      clearTimeout(this.e2eTimer)
      this.e2eTimer = null
    }
    if (!this.serverPublicKey) return true
    try {
      this.e2e = createE2EClient(decodeE2EPublicKey(this.serverPublicKey))
    } catch {
      this.e2e = null
      this.failClosed('bad-key')
      return false
    }
    try {
      socket.send(JSON.stringify(this.e2e.hello()) + '\n')
    } catch {
      this.e2e = null
      this.failClosed('send-failed', { retryable: true })
      return false
    }
    const generation = this.connectGeneration
    this.e2eTimer = setTimeout(() => {
      if (generation !== this.connectGeneration || this.socket !== socket) return
      this.e2e = null
      this.e2eTimer = null
      this.failClosed('timeout', { retryable: true })
    }, E2E_HANDSHAKE_TIMEOUT_MS)
    return true
  }

  private async sendInChannelAuth(): Promise<void> {
    if (!this.inChannelAuth || !this.e2e?.ready) return
    const token = this.currentToken?.trim()
    if (!token) return
    const socket = this.socket
    const e2e = this.e2e
    const generation = this.connectGeneration
    if (!socket) return
    const ownsConnection = () =>
      this.socket === socket && this.e2e === e2e && this.connectGeneration === generation
    if (this.authTimer) clearTimeout(this.authTimer)
    this.authTimer = setTimeout(() => {
      if (ownsConnection() && !this.authorizedInChannel) {
        this.failClosed('auth-timeout', { retryable: true })
      }
    }, IN_CHANNEL_AUTH_TIMEOUT_MS)
    try {
      // Proof-of-possession: devices with an ed25519 key sign the canonical
      // message (mirrors gatekeeper/lib/pop.mjs popMessage).
      let sig: string | null = null
      if (this.options.signPop) {
        try {
          sig = await this.options.signPop(`hermes-pop-v1:${this.e2eSid ?? ''}:${token}`)
        } catch {
          sig = null
        }
        if (!ownsConnection()) return
        if (!sig) {
          this.failClosed('pop-unavailable', { retryable: true })
          return
        }
      }
      if (!ownsConnection()) return
      const payload = sig
        ? { type: 'auth.token', token, sig }
        : { type: 'auth.token', token }
      socket.send(JSON.stringify(e2e.seal(payload)) + '\n')
    } catch {
      if (ownsConnection()) this.failClosed('send-failed', { retryable: true })
    }
  }

  /**
   * Encryption is mandatory: close the connection on handshake failure rather
   * than sending unsealed frames or downgrading to plaintext.
   */
  private failClosed(
    reason: string,
    options?: { retryable?: boolean },
  ): void {
    const retryable = Boolean(options?.retryable)
    this.encryptionError = retryable ? null : reason
    if (this.e2eTimer) {
      clearTimeout(this.e2eTimer)
      this.e2eTimer = null
    }
    if (this.authTimer) {
      clearTimeout(this.authTimer)
      this.authTimer = null
    }
    const settle = this.e2eSettle
    this.e2eSettle = null
    settle?.reject(
      new GatewayClientError(
        'ENCRYPTION_HANDSHAKE_FAILED',
        `Encryption handshake failed: ${reason}`,
      ),
    )
    this.e2eQueue = []
    this.e2e = null
    if (!retryable) {
      this.manualClose = true
      this.clearReconnectTimer()
    }
    this.stopHeartbeat()
    const socket = this.socket
    this.socket = null
    try {
      socket?.close()
    } catch {}
    const shouldRetry =
      retryable && !this.manualClose && this.options.autoReconnect
    this.setState(shouldRetry ? 'reconnecting' : 'error')
    this.rejectAllPending(
      new GatewayClientError(
        'ENCRYPTION_HANDSHAKE_FAILED',
        'Encryption required',
      ),
    )
    if (shouldRetry) {
      this.scheduleReconnect()
    }
  }

  private sealOutbound(frame: string): string {
    return this.e2e?.ready
      ? JSON.stringify(this.e2e.sealString(frame))
      : frame
  }

  private flushE2EQueue(): void {
    const queued = this.e2eQueue
    this.e2eQueue = []
    for (const frame of queued) {
      try {
        this.socket?.send(`${this.sealOutbound(frame)}\n`)
      } catch {
        this.failClosed('send-failed', { retryable: true })
        return
      }
    }
  }

  get e2eActive(): boolean {
    return Boolean(this.e2e?.ready)
  }

  get encryptionFailure(): string | null {
    return this.encryptionError
  }

  private handleRawPayload(raw: string): void {
    if (this.e2e) {
      // E2E pinned: only the handshake reply and sealed frames are accepted.
      // Anything else is a protocol violation (e.g. a plaintext frame injected
      // by an untrusted relay) and fails the connection closed.
      const trimmed = raw.trim()
      if (!trimmed.startsWith('{')) {
        this.failClosed('frame-rejected')
        return
      }
      let frame: Record<string, unknown> | null = null
      try {
        frame = JSON.parse(trimmed) as Record<string, unknown>
      } catch {
        frame = null
      }
      if (frame && frame.type === 'e2e.ready' && !this.e2e.ready) {
        let completed: { sid: string; fingerprint: string }
        try {
          completed = this.e2e.complete(frame as unknown as E2EReady)
        } catch {
          this.failClosed('handshake-rejected')
          return
        }
        this.e2eSid = String(completed.sid ?? '')
        if (this.e2eTimer) {
          clearTimeout(this.e2eTimer)
          this.e2eTimer = null
        }
        if (this.inChannelAuth) {
          void this.sendInChannelAuth()
        } else {
          this.markChannelOpen()
        }
        return
      }
      if (frame && frame.type === 'e2e.data' && this.e2e.ready) {
        let opened: Record<string, unknown>
        try {
          opened = this.e2e.open<Record<string, unknown>>(
            frame as unknown as E2EData,
          )
        } catch {
          this.failClosed('frame-rejected')
          return
        }
        try {
          this.handleParsedFrame(opened)
        } catch (err) {
          if (typeof __DEV__ !== 'undefined' && __DEV__) {
            console.warn(
              '[gateway] frame handler error',
              err instanceof Error ? err.message : String(err),
            )
          }
        }
        return
      }
      this.failClosed('frame-rejected')
      return
    }
    const lines = raw.split('\n')
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>
        this.handleParsedFrame(parsed)
      } catch {}
    }
  }

  private markChannelOpen(): void {
    this.reconnectAttempt = 0
    this.setState('open')
    const settle = this.e2eSettle
    this.e2eSettle = null
    settle?.resolve()
    this.flushE2EQueue()
    if (this.pendingReconnectReplay) {
      this.pendingReconnectReplay = false
      void this.replayMissedEvents()
    }
  }

  private handleParsedFrame(frame: Record<string, unknown>): void {
    if (frame.type === 'auth.ok') {
      this.authorizedInChannel = true
      if (this.authTimer) {
        clearTimeout(this.authTimer)
        this.authTimer = null
      }
      this.markChannelOpen()
      return
    }
    if (frame.type === 'auth.fail') {
      if (frame.reason === 'upstream') {
        // Transient upstream restart/unavailable: drop this socket so
        // auto-reconnect retries instead of locking the client in auth-rejected.
        if (this.authTimer) {
          clearTimeout(this.authTimer)
          this.authTimer = null
        }
        this.pendingReconnectReplay = false
        const settle = this.e2eSettle
        this.e2eSettle = null
        settle?.reject(
          new GatewayClientError(
            'CONNECT_FAILED',
            'Gateway upstream temporarily unavailable',
          ),
        )
        this.socket?.close()
        return
      }
      this.failClosed('auth-rejected')
      return
    }
    if ('id' in frame && ('result' in frame || 'error' in frame)) {
      const id = String(frame.id)
      const entry = this.pending.get(id)
      if (!entry) return
      clearTimeout(entry.timer)
      this.pending.delete(id)

      if (frame.error && typeof frame.error === 'object') {
        const errObj = frame.error as {
          message?: string
          code?: number
          data?: Record<string, unknown>
        }
        entry.reject(
          new GatewayRpcError(
            errObj.message ?? 'Gateway RPC error',
            errObj.code,
            errObj.data && typeof errObj.data === 'object' ? errObj.data : undefined,
          ),
        )
      } else {
        if (frame.result && typeof frame.result === 'object') {
          const r = frame.result as {
            session_id?: unknown
            replay_epoch?: unknown
            last_sequence?: unknown
          }
          if (typeof r.session_id === 'string' && r.session_id) {
            if (typeof r.replay_epoch === 'string' && r.replay_epoch) {
              this.rememberSessionReplayEpoch(r.session_id, r.replay_epoch)
            }
            if (typeof r.last_sequence === 'number') {
              this.rememberLastSeenSeq(r.session_id, r.last_sequence)
            }
          }
        }
        entry.resolve(frame.result)
      }
      return
    }

    if ('id' in frame && typeof frame.method === 'string') {
      const method = frame.method
      const params = (frame.params ?? {}) as Record<string, unknown>
      const sessionId =
        typeof params.session_id === 'string' ? params.session_id : undefined

      if (method === 'approval' || method === 'approval.request') {
        const reqId = String(params.request_id ?? frame.id)
        if (sessionId && reqId) {
          void this.call('approval.received', {
            session_id: sessionId,
            request_id: reqId,
          }).catch(() => {})
        }
        this.emitEvent({
          type: 'approval.request',
          session_id: sessionId,
          payload: {
            ...params,
            prompt_id: String(params.prompt_id ?? frame.id),
            request_id: reqId,
          } as GatewayEvent['payload'],
        })
      } else if (method === 'clarify' || method === 'clarify.request') {
        const questions = Array.isArray(params.questions)
          ? (params.questions as Array<{
              qid?: string
              question?: string
              choices?: string[]
              multi_select?: boolean
            }>)
          : []
        const firstQ = questions[0]
        const questionText =
          typeof params.question === 'string'
            ? params.question
            : (firstQ?.question ?? '')
        this.emitEvent({
          type: 'clarify.request',
          session_id: sessionId,
          payload: {
            ...params,
            prompt_id: String(params.prompt_id ?? frame.id),
            request_id: String(frame.id),
            qid: firstQ?.qid,
            question: questionText,
            choices: Array.isArray(params.choices)
              ? (params.choices as string[])
              : firstQ?.choices,
            multi_select:
              typeof params.multi_select === 'boolean'
                ? params.multi_select
                : firstQ?.multi_select,
          } as GatewayEvent['payload'],
        })
      }
      return
    }

    if (
      frame.method === 'request.cancel' &&
      frame.params &&
      typeof frame.params === 'object'
    ) {
      const cancelParams = frame.params as {
        id?: string
        method?: string
        session_id?: string
      }
      this.emitRequestCancel(
        cancelParams.method,
        cancelParams.session_id,
        String(cancelParams.id ?? ''),
      )
      return
    }

    if (
      frame.method === 'event' &&
      frame.params &&
      typeof frame.params === 'object'
    ) {
      const event = frame.params as GatewayEvent
      this.processGatewayEvent(event)
    }
  }

  private emitRequestCancel(
    method: string | undefined,
    sessionId: string | undefined,
    promptId: string,
  ): void {
    if (method === 'approval') {
      this.emitEvent({
        type: 'approval.settled',
        session_id: sessionId,
        payload: { prompt_id: promptId },
      })
    } else if (method === 'clarify') {
      this.emitEvent({
        type: 'clarify.settled',
        session_id: sessionId,
        payload: { prompt_id: promptId },
      })
    }
  }

  private processGatewayEvent(event: GatewayEvent): void {
    if (event.type === 'gateway.ready') {
      const readyPayload = event.payload as
        | { replay_epoch?: string }
        | undefined
      const nextEpoch = readyPayload?.replay_epoch ?? event.replay_epoch ?? null
      if (this.replayEpoch && nextEpoch && this.replayEpoch !== nextEpoch) {
        for (const sessionId of this.lastSeenSeq.keys()) {
          this.options.onReplayGap?.(sessionId)
        }
        this.lastSeenSeq.clear()
      }
      if (nextEpoch) {
        this.replayEpoch = nextEpoch
      }
    }

    if ((event.type as string) === 'request.cancel') {
      const cancelPayload = event.payload as
        | { id?: string; method?: string; session_id?: string }
        | undefined
      this.emitRequestCancel(
        cancelPayload?.method,
        cancelPayload?.session_id ?? event.session_id,
        String(cancelPayload?.id ?? ''),
      )
      return
    }

    if ((event.type as string) === 'session.replay_gap' && event.session_id) {
      const gapPayload = event.payload as { replay_epoch?: string } | undefined
      if (typeof gapPayload?.replay_epoch === 'string' && gapPayload.replay_epoch) {
        this.rememberSessionReplayEpoch(event.session_id, gapPayload.replay_epoch)
      }
      this.options.onReplayGap?.(event.session_id)
      return
    }

    if (event.session_id && typeof event.replay_epoch === 'string' && event.replay_epoch) {
      this.rememberSessionReplayEpoch(event.session_id, event.replay_epoch)
    }

    if (event.session_id && typeof event.seq === 'number') {
      const prev = this.lastSeenSeq.get(event.session_id) ?? 0
      if (event.seq <= prev && event.replayed) {
        return
      }
      this.rememberLastSeenSeq(event.session_id, event.seq)
    }

    this.emitEvent(event)
  }

  /** Stop tracking a runtime session's replay watermark: once the app has
   * moved to a new runtime id, reconnect must not replay the dead one. */
  forgetSession(sessionId: string): void {
    this.lastSeenSeq.delete(sessionId)
    this.sessionReplayEpoch.delete(sessionId)
  }

  /**
   * Stall recovery for a single session: replays events missed since its
   * watermark (same path as reconnect replay), invoking onReplayGap on a gap
   * or failure. No-op when no watermark exists.
   */
  async catchUp(sessionId: string): Promise<void> {
    const sinceSeq = this.lastSeenSeq.get(sessionId)
    if (sinceSeq == null || this.catchUpInFlight.has(sessionId)) return
    this.catchUpInFlight.add(sessionId)
    try {
      await this.replaySession(sessionId, sinceSeq)
    } finally {
      this.catchUpInFlight.delete(sessionId)
    }
  }

  private rememberSessionReplayEpoch(sessionId: string, epoch: string): void {
    if (!this.sessionReplayEpoch.has(sessionId) && this.sessionReplayEpoch.size >= 64) {
      const oldest = this.sessionReplayEpoch.keys().next().value
      if (oldest !== undefined) this.sessionReplayEpoch.delete(oldest)
    }
    this.sessionReplayEpoch.set(sessionId, epoch)
  }

  private rememberLastSeenSeq(sessionId: string, seq: number): void {
    const prev = this.lastSeenSeq.get(sessionId) ?? 0
    if (seq <= prev) return
    if (!this.lastSeenSeq.has(sessionId) && this.lastSeenSeq.size >= 64) {
      const oldest = this.lastSeenSeq.keys().next().value
      if (oldest !== undefined) this.lastSeenSeq.delete(oldest)
    }
    this.lastSeenSeq.set(sessionId, seq)
  }

  private async replayMissedEvents(): Promise<void> {
    const entries = Array.from(this.lastSeenSeq.entries())
    const generation = this.connectGeneration
    for (const [sessionId, sinceSeq] of entries) {
      if (this.connectGeneration !== generation) return
      await this.replaySession(sessionId, sinceSeq, generation)
    }
  }

  private async replaySession(
    sessionId: string,
    sinceSeq: number,
    generation = this.connectGeneration,
  ): Promise<void> {
    const socket = this.socket
    try {
      const replayEpoch =
        this.sessionReplayEpoch.get(sessionId) ?? this.replayEpoch
      const res = await this.call('session.events.since', {
        session_id: sessionId,
        last_seen: sinceSeq,
        ...(replayEpoch ? { replay_epoch: replayEpoch } : {}),
      })
      if (this.connectGeneration !== generation || this.socket !== socket) return
      if (typeof res.replay_epoch === 'string' && res.replay_epoch) {
        this.rememberSessionReplayEpoch(sessionId, res.replay_epoch)
      }
      if (res.truncated) {
        this.forgetSession(sessionId)
        this.options.onReplayGap?.(sessionId)
        return
      }
      for (const ev of res.events ?? []) {
        this.processGatewayEvent({ ...ev, replayed: true })
      }
      for (const req of res.open_requests ?? []) {
        this.handleParsedFrame(req as unknown as Record<string, unknown>)
      }
    } catch {
      if (
        this.connectGeneration !== generation ||
        this.socket !== socket ||
        this.manualClose
      ) {
        return
      }
      this.forgetSession(sessionId)
      this.options.onReplayGap?.(sessionId)
    }
  }

  private emitEvent(event: GatewayEvent): void {
    for (const listener of this.eventListeners.get(event.type) ?? []) {
      listener(event)
    }
    for (const listener of this.eventListeners.get('*') ?? []) {
      listener(event)
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    const generation = this.connectGeneration
    const schedule = (delayMs: number) => {
      this.heartbeatTimer = setTimeout(() => {
        if (this.connectGeneration !== generation) return
        if (!this.socket || this.socket.readyState !== WS_OPEN) {
          schedule(this.options.heartbeatIntervalMs)
          return
        }
        const idleMs = Date.now() - this.lastInboundAt
        const remaining = this.options.heartbeatIntervalMs - idleMs
        if (remaining > 50) {
          schedule(remaining)
          return
        }
        const socket = this.socket
        void this.call('ping', {}, HEARTBEAT_PING_TIMEOUT_MS).catch(() => {
          if (this.socket === socket && this.connectGeneration === generation) {
            socket?.close(4000, 'heartbeat timeout')
          }
        })
        if (this.connectGeneration === generation) {
          schedule(this.options.heartbeatIntervalMs)
        }
      }, delayMs)
    }
    schedule(this.options.heartbeatIntervalMs)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer()
    const attempt = this.reconnectAttempt++
    const delay = Math.min(
      1000 * Math.pow(1.8, attempt),
      this.options.maxReconnectDelayMs,
    )
    this.setState('reconnecting')
    this.reconnectTimer = setTimeout(() => {
      if (!this.manualClose && this.currentWsUrl) {
        void this.openSocket(this.currentWsUrl, true).catch(() => {})
      }
    }, delay)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  private setState(next: ConnectionState): void {
    if (this.state === next) return
    this.state = next
    for (const listener of this.stateListeners) {
      listener(next)
    }
  }
}
