import type { WebSocketLike } from '@/core/gateway/client'

/**
 * Scriptable WebSocket test double.
 * Modes: 'open' (auto-open), 'deferred' (manual triggerOpen), 'fail-before-open',
 * 'server-half-close' (no onclose), and 'zombie' (silent until client close).
 */
export type FakeSocketMode =
  | 'open'
  | 'deferred'
  | 'fail-before-open'
  | 'server-half-close'
  | 'zombie'

export class FakeWebSocket implements WebSocketLike {
  readyState = 0
  sent: string[] = []
  /** Every client-side close(code, reason) call, in order. */
  closeCalls: Array<{ code?: number; reason?: string }> = []
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null

  constructor(
    public readonly url: string,
    public readonly mode: FakeSocketMode = 'open',
  ) {
    if (mode === 'open' || mode === 'zombie' || mode === 'server-half-close') {
      queueMicrotask(() => {
        this.triggerOpen()
      })
    } else if (mode === 'fail-before-open') {
      queueMicrotask(() => {
        this.readyState = 3
        this.onerror?.({})
        this.onclose?.({ code: 1006, reason: 'connect failed (ECONNREFUSED)' })
      })
    }
    // 'deferred': nothing happens until the test calls triggerOpen().
  }

  /** Complete the connection handshake (used by 'deferred' and explicitly by tests). */
  triggerOpen(): void {
    if (this.readyState !== 0) return
    this.readyState = 1
    this.onopen?.({})
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason })
    if (this.readyState === 3) return
    this.readyState = 3
    // A half-closed server socket never confirms: no onclose, data stays dead.
    if (this.mode === 'server-half-close') return
    this.onclose?.({ code, reason })
  }

  /** Server-side drop: transitions and fires onclose without client involvement. */
  serverClose(code = 1006, reason = 'server dropped connection'): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.({ code, reason })
  }

  emitServerFrame(frame: Record<string, unknown>): void {
    this.onmessage?.({ data: `${JSON.stringify(frame)}\n` })
  }
}
