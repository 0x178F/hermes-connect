import http from 'node:http'
import { describe, expect, it, vi } from 'vitest'

import {
  HermesGatewayClient,
  verifyGatewayConnection,
} from '../src/core/gateway/client'
import {
  buildGatewayWsUrl,
  buildPreviewUrl,
  normalizeGatewayInput,
  parseHermesPairPayload,
  upsertSavedServerList,
} from '../src/core/gateway/pairPayload'
import { redeemOneTimePairClaim } from '../src/core/gateway/pairing'
import { useChatStore } from '../src/store/useChatStore'
import { getSessionTimeBucket } from '../src/core/utils'
import { createE2EServer } from '../../gatekeeper/lib/e2e-channel.mjs'
import { FakeWebSocket } from './helpers/fakeWebSocket'
import {
  exportPublicKeyRaw,
  generateDeviceKeyPair,
} from '../../gatekeeper/lib/e2e-primitives.mjs'

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
  unlockSecureStorage: async () => {},
}))

function b64url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

describe('HermesGatewayClient & ChatStore integration', () => {
  it('builds canonical /api/ws URLs', () => {
    expect(buildGatewayWsUrl('http://100.64.0.1:9119')).toBe(
      'ws://100.64.0.1:9119/api/ws',
    )
    expect(buildGatewayWsUrl('https://hermes.example.com/api/ws')).toBe(
      'wss://hermes.example.com/api/ws',
    )
    expect(() => buildGatewayWsUrl('http://localhost:9119')).toThrow(
      /Localhost points at the phone/,
    )
  })

  it('dispatches JSON-RPC calls and streams deltas + tool progress into useChatStore', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })

    client.onAny((event) => {
      useChatStore.getState().applyGatewayEvent(event)
    })

    await client.connect('http://100.64.0.1:9119', 'my-token')
    expect(client.connectionState).toBe('open')

    const createPromise = useChatStore
      .getState()
      .startNewSession(client, 'default')
    const sentFrame = JSON.parse(activeSocket!.sent[0]!) as {
      id: string
      method: string
    }
    expect(sentFrame.method).toBe('session.create')

    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: sentFrame.id,
      result: {
        session_id: 'sid-live-1',
        stored_session_id: 'stored-live-1',
        message_count: 0,
        messages: [],
        info: { model: 'model-a', provider: 'provider-a' },
      },
    })

    const sid = await createPromise
    expect(sid).toBe('sid-live-1')

    activeSocket!.emitServerFrame({
      method: 'event',
      params: {
        type: 'message.start',
        session_id: 'sid-live-1',
        seq: 1,
        payload: {},
      },
    })
    activeSocket!.emitServerFrame({
      method: 'event',
      params: {
        type: 'reasoning.delta',
        session_id: 'sid-live-1',
        seq: 2,
        payload: { text: 'Inspecting files...' },
      },
    })
    activeSocket!.emitServerFrame({
      method: 'event',
      params: {
        type: 'tool.start',
        session_id: 'sid-live-1',
        seq: 3,
        payload: { tool_call_id: 'tc-1', name: 'terminal' },
      },
    })
    activeSocket!.emitServerFrame({
      method: 'event',
      params: {
        type: 'tool.complete',
        session_id: 'sid-live-1',
        seq: 4,
        payload: { tool_call_id: 'tc-1', summary: 'exit 0' },
      },
    })
    activeSocket!.emitServerFrame({
      method: 'event',
      params: {
        type: 'message.delta',
        session_id: 'sid-live-1',
        seq: 5,
        payload: { text: 'Task completed.' },
      },
    })
    activeSocket!.emitServerFrame({
      method: 'event',
      params: {
        type: 'message.complete',
        session_id: 'sid-live-1',
        seq: 6,
        payload: { text: 'Task completed.' },
      },
    })

    const state = useChatStore.getState()
    expect(state.isStreaming).toBe(false)
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]?.text).toBe('Task completed.')
    expect(state.messages[0]?.reasoning).toBe('Inspecting files...')
    expect(state.messages[0]?.tools?.[0]?.status).toBe('completed')

    client.disconnect()
  })

  it('preserves in-flight streaming indicator when syncActiveSessionTranscript polls mid-turn', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })

    await client.connect('http://100.64.0.1:9119', 'my-token')
    useChatStore.setState({
      activeSessionId: 'sid-shared',
      storedSessionId: 'stored-shared',
      isCronSession: false,
      messages: [
        { id: 'u-1', role: 'user', text: 'Hello', timestamp: 1 },
        {
          id: 'a-stream',
          role: 'assistant',
          text: '',
          reasoning: 'Initial thought...',
          timestamp: 2,
          streaming: true,
        },
      ],
      rawMessageCount: 0,
      isStreaming: true,
    })

    const sync1 = useChatStore
      .getState()
      .syncActiveSessionTranscript(client, 'default')
    const req1 = JSON.parse(activeSocket!.sent[0]!) as {
      id: string
      method: string
    }
    expect(req1.method).toBe('session.history')
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: req1.id,
      result: {
        count: 1,
        messages: [{ role: 'user', text: 'Hello', row_id: 10 }],
      },
    })
    await sync1

    const afterSync1 = useChatStore.getState()
    expect(afterSync1.isStreaming).toBe(true)
    expect(afterSync1.messages).toHaveLength(2)
    expect(afterSync1.messages[1]?.streaming).toBe(true)
    expect(afterSync1.messages[1]?.reasoning).toBe('Initial thought...')

    const sync2 = useChatStore
      .getState()
      .syncActiveSessionTranscript(client, 'default')
    const req2 = JSON.parse(activeSocket!.sent[1]!) as { id: string }
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: req2.id,
      result: {
        count: 3,
        messages: [
          { role: 'user', text: 'Hello', row_id: 10 },
          {
            role: 'assistant',
            text: '',
            reasoning: 'Reading source files...',
            row_id: 11,
          },
          { role: 'tool', name: 'read_file', context: 'file.tsx', row_id: 12 },
        ],
      },
    })
    await sync2

    const afterSync2 = useChatStore.getState()
    expect(afterSync2.isStreaming).toBe(true)
    expect(afterSync2.messages).toHaveLength(2)
    expect(afterSync2.messages[1]?.reasoning).toBe('Reading source files...')
    expect(afterSync2.messages[1]?.tools?.[0]?.name).toBe('read_file')

    const sync3 = useChatStore
      .getState()
      .syncActiveSessionTranscript(client, 'default')
    const req3 = JSON.parse(activeSocket!.sent[2]!) as { id: string }
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: req3.id,
      result: {
        count: 4,
        messages: [
          { role: 'user', text: 'Hello', row_id: 10 },
          {
            role: 'assistant',
            text: '',
            reasoning: 'Reading source files...',
            row_id: 11,
          },
          { role: 'tool', name: 'read_file', context: 'file.tsx', row_id: 12 },
          { role: 'assistant', text: 'Finished!', row_id: 13 },
        ],
      },
    })
    await sync3

    const afterSync3 = useChatStore.getState()
    expect(afterSync3.isStreaming).toBe(true)
    expect(afterSync3.messages[1]?.text).toBe('Finished!')

    client.disconnect()
  })

  it('keeps the live stream bubble below the user prompt that started the turn', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })

    await client.connect('http://100.64.0.1:9119', 'my-token')
    useChatStore.setState({
      activeSessionId: 'sid-pin',
      storedSessionId: 'stored-pin',
      isCronSession: false,
      messages: [
        { id: 'u-1', role: 'user', text: 'new question', timestamp: 200 },
        {
          id: 'a-stream',
          role: 'assistant',
          text: '',
          reasoning: 'live thought',
          timestamp: 201,
          streaming: true,
        },
      ],
      rawMessageCount: 0,
      isStreaming: true,
    })

    const sync = useChatStore.getState().syncActiveSessionTranscript(client, 'default')
    const req = JSON.parse(activeSocket!.sent[0]!) as { id: string; method: string }
    expect(req.method).toBe('session.history')
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        count: 2,
        messages: [
          {
            role: 'assistant',
            text: 'previous reply',
            row_id: 10,
            timestamp: 100,
          },
          { role: 'user', text: 'new question', row_id: 11, timestamp: 200 },
        ],
      },
    })
    await sync

    const after = useChatStore.getState()
    expect(after.isStreaming).toBe(true)
    expect(after.messages.map((m) => m.role)).toEqual([
      'assistant',
      'user',
      'assistant',
    ])
    expect(after.messages[0]?.text).toBe('previous reply')
    expect(after.messages[1]?.text).toBe('new question')
    expect(after.messages[2]?.streaming).toBe(true)
    expect(after.messages[2]?.reasoning).toBe('live thought')

    client.disconnect()
  })

  it('keeps a submitted prompt visible while its history row lags', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })

    await client.connect('http://100.64.0.1:9119', 'my-token')
    useChatStore.setState({
      activeSessionId: 'sid-lag',
      storedSessionId: 'stored-lag',
      isCronSession: false,
      messages: [
        { id: 'u-new', role: 'user', text: 'my new prompt', timestamp: 100 },
        {
          id: 'a-stream',
          role: 'assistant',
          text: '',
          reasoning: 'preparing reply',
          timestamp: 101,
          streaming: true,
        },
      ],
      rawMessageCount: 0,
      isStreaming: true,
    })

    const sync = useChatStore.getState().syncActiveSessionTranscript(client, 'default')
    const req = JSON.parse(activeSocket!.sent[0]!) as { id: string; method: string }
    expect(req.method).toBe('session.history')
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        count: 1,
        messages: [{ role: 'assistant', text: 'previous reply', row_id: 1 }],
      },
    })
    await sync

    const after = useChatStore.getState()
    expect(after.messages.map((m) => `${m.role}:${m.text}`)).toEqual([
      'assistant:previous reply',
      'user:my new prompt',
      'assistant:',
    ])
    expect(after.messages[2]?.streaming).toBe(true)

    client.disconnect()
  })

  it('keeps the turn-end flush below every prompt', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })

    await client.connect('http://100.64.0.1:9119', 'my-token')
    useChatStore.setState({
      activeSessionId: 'sid-flush',
      storedSessionId: 'stored-flush',
      isCronSession: false,
      messages: [
        { id: 'u-a', role: 'user', text: 'first question', timestamp: 100 },
        {
          id: 'a-stream',
          role: 'assistant',
          text: '',
          reasoning: 'analyzing context',
          timestamp: 101,
          streaming: true,
        },
        { id: 'u-q', role: 'user', text: 'queued follow-up', timestamp: 110 },
      ],
      rawMessageCount: 0,
      isStreaming: true,
    })

    const sync = useChatStore.getState().syncActiveSessionTranscript(client, 'default')
    const req = JSON.parse(activeSocket!.sent[0]!) as { id: string; method: string }
    expect(req.method).toBe('session.history')
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        count: 5,
        messages: [
          { role: 'user', text: 'first question', row_id: 1 },
          { role: 'user', text: 'queued follow-up', row_id: 2 },
          { role: 'assistant', text: '', reasoning: 'analyzing context', row_id: 3 },
          { role: 'tool', name: 'web_search', context: 'search query', row_id: 4 },
          { role: 'assistant', text: 'Analysis complete', row_id: 5 },
        ],
      },
    })
    await sync

    const after = useChatStore.getState()
    const summary = after.messages.map((m) => `${m.role}:${m.text || '(thinking)'}`)
    expect(summary).toEqual([
      'user:first question',
      'user:queued follow-up',
      'assistant:Analysis complete',
    ])
    expect(after.messages[2]?.tools?.[0]?.name).toBe('web_search')
    expect(after.messages[2]?.reasoning).toBe('analyzing context')

    client.disconnect()
  })

  it('keeps the longer streamed text when a mid-turn flush lands a partial row', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })

    await client.connect('http://100.64.0.1:9119', 'my-token')
    const streamed =
      'Prefix text followed by a longer streamed continuation segment for flush preservation.'
    useChatStore.setState({
      activeSessionId: 'sid-midflush',
      storedSessionId: 'stored-midflush',
      isCronSession: false,
      messages: [
        { id: 'u-1', role: 'user', text: 'sample prompt', timestamp: 100 },
        {
          id: 'a-stream',
          role: 'assistant',
          text: streamed,
          timestamp: 101,
          streaming: true,
        },
      ],
      rawMessageCount: 0,
      isStreaming: true,
    })

    const sync = useChatStore.getState().syncActiveSessionTranscript(client, 'default')
    const req = JSON.parse(activeSocket!.sent[0]!) as { id: string; method: string }
    expect(req.method).toBe('session.history')
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        count: 2,
        messages: [
          { role: 'user', text: 'sample prompt', row_id: 1 },
          { role: 'assistant', text: 'Prefix text', row_id: 2 },
        ],
      },
    })
    await sync

    const after = useChatStore.getState()
    expect(after.messages).toHaveLength(2)
    expect(after.messages[1]?.text).toBe(streamed)
    expect(after.messages[1]?.streaming).toBe(true)

    client.disconnect()
  })

  it('categorizes session timestamps into Today / Yesterday / Prev 7 Days / Older buckets', () => {
    const now = new Date()
    const startOfTodaySec = Math.floor(
      new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000,
    )
    expect(getSessionTimeBucket(startOfTodaySec + 60)).toBe('today')
    expect(getSessionTimeBucket(startOfTodaySec - 12 * 3600)).toBe('yesterday')
    expect(getSessionTimeBucket(startOfTodaySec - 4 * 86400)).toBe('prev7Days')
    expect(getSessionTimeBucket(startOfTodaySec - 20 * 86400)).toBe('older')
  })

  it('normalizes bare LAN/CGNAT IPs, custom proxy domains, and parses hermes://connect pairing links', () => {
    expect(normalizeGatewayInput('192.168.1.10')).toBe('http://192.168.1.10:19119')
    expect(normalizeGatewayInput('192.168.1.10:9119')).toBe('http://192.168.1.10:9119')
    expect(normalizeGatewayInput('100.64.0.12:9120')).toBe('http://100.64.0.12:9120')
    expect(normalizeGatewayInput('gateway.example.com')).toBe('https://gateway.example.com')

    expect(
      parseHermesPairPayload(
        'hermes://connect?url=http%3A%2F%2F192.168.1.10%3A9119&token=hm_abc123&profile=default',
      ),
    ).toEqual({
      url: 'http://192.168.1.10:9119',
      token: 'hm_abc123',
      profile: 'default',
    })

    expect(
      parseHermesPairPayload('https://tunnel.trycloudflare.com/?token=hm_xyz'),
    ).toEqual({
      url: 'https://tunnel.trycloudflare.com',
      token: 'hm_xyz',
      profile: undefined,
    })

    expect(
      parseHermesPairPayload('{"url":"192.168.1.10","token":"hm_json"}'),
    ).toEqual({
      url: 'http://192.168.1.10:19119',
      token: 'hm_json',
      profile: undefined,
    })
  })

  it('upserts and deduplicates multiple saved Hermes gateways by URL', () => {
    const first = upsertSavedServerList([], {
      url: 'http://192.168.1.10:9119/',
      profile: 'default',
      name: 'Server A',
    })
    expect(first).toHaveLength(1)
    expect(first[0]?.name).toBe('Server A')

    const second = upsertSavedServerList(first, {
      url: 'http://100.64.0.10:9119',
      profile: 'default',
      name: 'Server B',
    })
    expect(second).toHaveLength(2)
    expect(second[0]?.name).toBe('Server B')

    const updated = upsertSavedServerList(second, {
      url: 'http://192.168.1.10:9119',
      profile: 'work',
    })
    expect(updated).toHaveLength(2)
    expect(updated[0]?.name).toBe('Server A')
    expect(updated[0]?.profile).toBe('work')
  })

  it('verifies gateway connection over WebSocket and refuses unpinned HTTP probes', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    try {
      const unpinned = await verifyGatewayConnection(
        'https://example.trycloudflare.com',
        'hm_valid_token_999',
        800,
      )
      expect(unpinned).toEqual({ ok: false, reason: 'auth' })
      expect(fetchSpy).not.toHaveBeenCalled()

      const expired = await verifyGatewayConnection(
        'http://192.168.1.10:9119',
        'hm_expired_old_token',
        800,
        {
          socketFactory: (url) => {
            const sock = new FakeWebSocket(url, 'deferred')
            queueMicrotask(() => {
              sock.readyState = 3
              sock.onclose?.({ code: 4401, reason: 'unauthorized' })
            })
            return sock
          },
        },
      )
      expect(expired).toEqual({ ok: false, reason: 'auth' })

      const valid = await verifyGatewayConnection(
        'http://192.168.1.10:9119',
        'hm_valid_token_999',
        1500,
        {
          socketFactory: (url) => {
            const sock = new FakeWebSocket(url)
            const origSend = sock.send.bind(sock)
            sock.send = (raw: string) => {
              origSend(raw)
              const parsed = JSON.parse(raw) as { id?: string; method?: string }
              if (parsed.method === 'profiles.list' && parsed.id) {
                queueMicrotask(() => {
                  sock.emitServerFrame({
                    jsonrpc: '2.0',
                    id: parsed.id,
                    result: { profiles: [{ name: 'default' }, { name: 'work' }] },
                  })
                })
              }
            }
            return sock
          },
        },
      )
      expect(valid).toEqual({
        ok: true,
        profiles: ['default', 'work'],
      })

      const dead = await verifyGatewayConnection(
        'http://192.168.1.99:9119',
        'hm_valid_token_999',
        300,
        {
          socketFactory: (url) => new FakeWebSocket(url, 'fail-before-open'),
        },
      )
      expect(dead).toEqual({ ok: false, reason: 'unreachable' })
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('handles server->client approval and clarify frames and answers via response frame', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })

    await client.connect('http://192.168.1.10:9119', 'tok')

    useChatStore.setState({
      activeSessionId: 'sess-99',
      storedSessionId: 'sess-99',
      pendingApproval: null,
      pendingClarify: null,
    })

    client.onAny((ev) => {
      useChatStore.getState().applyGatewayEvent(ev)
    })

    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: 'srq-abc123456789',
      method: 'approval',
      params: {
        session_id: 'sess-99',
        request_id: 'req-42',
        command: 'rm -rf /tmp/test',
        description: 'Dangerous command',
      },
    })

    expect(useChatStore.getState().pendingApproval).toEqual({
      prompt_id: 'srq-abc123456789',
      request_id: 'req-42',
      command: 'rm -rf /tmp/test',
      description: 'Dangerous command',
    })

    const approvePromise = useChatStore
      .getState()
      .respondApproval(client, 'allow_once')
    const sentFrames = activeSocket!.sent.map(
      (raw) =>
        JSON.parse(raw) as {
          id: string
          method: string
          params: Record<string, unknown>
        },
    )
    const sentAck = sentFrames.find((f) => f.method === 'approval.received')
    expect(sentAck?.params.request_id).toBe('req-42')
    const sentApproval = sentFrames.find((f) => f.method === 'approval.respond')
    expect(sentApproval).toBeUndefined()
    const sentAnswer = sentFrames.find(
      (f) => f.id === 'srq-abc123456789' && !('method' in f),
    )! as unknown as { id: string; result: Record<string, unknown> }
    expect(sentAnswer.result).toEqual({ choice: 'once' })
    await approvePromise
    expect(useChatStore.getState().pendingApproval).toBeNull()

    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: 'srq-clarify999',
      method: 'clarify',
      params: {
        session_id: 'sess-99',
        questions: [
          {
            qid: 'q1',
            question: 'Which option?',
            choices: ['Option A', 'Option B'],
            multi_select: false,
          },
        ],
      },
    })

    expect(useChatStore.getState().pendingClarify?.question).toBe(
      'Which option?',
    )
    expect(useChatStore.getState().pendingClarify?.qid).toBe('q1')

    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      method: 'request.cancel',
      params: {
        id: 'srq-clarify999',
        method: 'clarify',
        session_id: 'sess-99',
      },
    })
    expect(useChatStore.getState().pendingClarify).toBeNull()
  })

  it('redeems a one-time QR claim once and maps replay to an auth failure', async () => {
    const { openSealedClaimRequest } = await import(
      '../../gatekeeper/lib/e2e-primitives.mjs'
    )
    const serverKeyPair = generateDeviceKeyPair()
    const serverPkB64 = b64url(exportPublicKeyRaw(serverKeyPair.publicKey))

    let claimUses = 0
    const server = http.createServer((req, res) => {
      const url = (req.url || '/').split('?')[0]
      if (req.method === 'POST' && url === '/claim') {
        let body = ''
        req.on('data', (chunk) => {
          body += chunk
        })
        req.on('end', () => {
          expect(body).not.toContain('otc_unit_test_claim')
          expect(body).not.toContain('dev_1')
          const opened = openSealedClaimRequest(
            serverKeyPair.privateKey,
            JSON.parse(body),
          )
          claimUses += 1
          if (claimUses > 1) {
            res.writeHead(410, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'claim_expired_or_used' }))
            return
          }
          expect(opened.payload.claim).toBe('otc_unit_test_claim')
          const sealedReply = opened.sealResponse({
            ok: true,
            token: 'hmd_derived_unit_test',
          })
          expect(JSON.stringify(sealedReply)).not.toContain('hmd_derived_unit_test')
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(sealedReply))
        })
        return
      }
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'not_found' }))
    })
    const port = await new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        resolve((server.address() as { port: number }).port)
      })
    })

    try {
      const deepLink = `hermes://connect?url=${encodeURIComponent(`http://127.0.0.1:${port}`)}&claim=${encodeURIComponent('otc_unit_test_claim')}&claimPort=${port}&pk=${encodeURIComponent(serverPkB64)}`
      const parsed = parseHermesPairPayload(deepLink)
      expect(parsed?.claim).toBe('otc_unit_test_claim')
      expect(parsed?.claimPort).toBe(port)
      expect(parsed?.token).toBeUndefined()

      const first = await redeemOneTimePairClaim(
        `http://127.0.0.1:${port}`,
        'otc_unit_test_claim',
        port,
        { deviceId: 'dev_1', devicePublicKey: 'pk_ed25519_abc' },
        serverPkB64,
      )
      expect(first.ok).toBe(true)
      expect(first.token).toBe('hmd_derived_unit_test')

      const secondReplay = await redeemOneTimePairClaim(
        `http://127.0.0.1:${port}`,
        'otc_unit_test_claim',
        port,
        { deviceId: 'dev_attacker', devicePublicKey: 'pk_attacker' },
        serverPkB64,
      )
      expect(secondReplay.ok).toBe(false)
      expect(secondReplay.reason).toBe('auth')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('keeps the live bubble last when a prompt is queued mid-stream', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })

    client.onAny((event) => {
      useChatStore.getState().applyGatewayEvent(event)
    })

    await client.connect('http://100.64.0.1:9119', 'my-token')

    useChatStore.setState({
      activeSessionId: 'sid-mid-1',
      storedSessionId: 'stored-mid-1',
      messages: [],
      isStreaming: false,
    })

    const p1 = useChatStore.getState().sendMessage(client, 'First prompt', 'default')
    const f1 = JSON.parse(activeSocket!.sent[0]!) as { id: string }
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: f1.id,
      result: { status: 'streaming' },
    })
    await p1

    activeSocket!.emitServerFrame({
      method: 'event',
      params: {
        type: 'message.delta',
        session_id: 'sid-mid-1',
        seq: 1,
        payload: { text: 'First reply streaming...' },
      },
    })

    const p2 = useChatStore.getState().sendMessage(client, 'Second prompt', 'default')
    const f2 = JSON.parse(activeSocket!.sent[1]!) as { id: string }
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: f2.id,
      result: { status: 'queued' },
    })
    await p2
    await new Promise<void>((resolve) => setTimeout(resolve, 200))

    let msgs = useChatStore.getState().messages
    expect(msgs.map((m) => `${m.role}:${m.text}`)).toEqual([
      'user:First prompt',
      'user:Second prompt',
      'assistant:First reply streaming...',
    ])

    const syncMid = useChatStore
      .getState()
      .syncActiveSessionTranscript(client, 'default')
    const histReq = JSON.parse(activeSocket!.sent[2]!) as {
      id: string
      method: string
    }
    expect(histReq.method).toBe('session.history')
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: histReq.id,
      result: {
        count: 2,
        messages: [
          { role: 'user', text: 'First prompt', row_id: 1 },
          { role: 'user', text: 'Second prompt', row_id: 2 },
        ],
      },
    })
    await syncMid

    msgs = useChatStore.getState().messages
    expect(msgs.map((m) => `${m.role}:${m.text}`)).toEqual([
      'user:First prompt',
      'user:Second prompt',
      'assistant:First reply streaming...',
    ])

    activeSocket!.emitServerFrame({
      method: 'event',
      params: {
        type: 'message.delta',
        session_id: 'sid-mid-1',
        seq: 2,
        payload: { text: ' done.' },
      },
    })

    activeSocket!.emitServerFrame({
      method: 'event',
      params: {
        type: 'message.complete',
        session_id: 'sid-mid-1',
        seq: 3,
        payload: {},
      },
    })

    msgs = useChatStore.getState().messages
    expect(
      msgs.map((m) => `${m.role}:${m.text}:${Boolean(m.streaming)}`),
    ).toEqual([
      'user:First prompt:false',
      'user:Second prompt:false',
      'assistant:First reply streaming... done.:false',
    ])

    activeSocket!.emitServerFrame({
      method: 'event',
      params: {
        type: 'message.delta',
        session_id: 'sid-mid-1',
        seq: 4,
        payload: { text: 'Second reply.' },
      },
    })
    activeSocket!.emitServerFrame({
      method: 'event',
      params: {
        type: 'message.complete',
        session_id: 'sid-mid-1',
        seq: 5,
        payload: {},
      },
    })

    msgs = useChatStore.getState().messages
    expect(
      msgs.map((m) => `${m.role}:${m.text}:${Boolean(m.streaming)}`),
    ).toEqual([
      'user:First prompt:false',
      'user:Second prompt:false',
      'assistant:First reply streaming... done.:false',
      'assistant:Second reply.:false',
    ])
    expect(useChatStore.getState().isStreaming).toBe(false)
  })

  it('sends strictly contract-valid approval.respond and response frames without extra keys', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })

    await client.connect('http://192.168.1.10:19119')

    const unsub = client.onAny((ev) => {
      useChatStore.getState().applyGatewayEvent(ev)
    })

    useChatStore.setState({
      activeSessionId: 'sid-approval-1',
      storedSessionId: 'stored-approval-1',
      pendingApproval: null,
    })

    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: 'srq-abc123456789',
      method: 'approval',
      params: {
        session_id: 'sid-approval-1',
        request_id: 'req-999',
        command: 'echo hello',
        description: 'script execution',
        choices: ['once', 'session', 'always', 'deny'],
      },
    })

    expect(useChatStore.getState().pendingApproval).toEqual({
      prompt_id: 'srq-abc123456789',
      request_id: 'req-999',
      command: 'echo hello',
      description: 'script execution',
      choices: ['once', 'session', 'always', 'deny'],
    })

    const sentBefore = activeSocket!.sent.length
    const respondP = useChatStore.getState().respondApproval(client, 'allow_once')

    expect(useChatStore.getState().pendingApproval).toEqual({
      prompt_id: 'srq-abc123456789',
      request_id: 'req-999',
      command: 'echo hello',
      description: 'script execution',
      choices: ['once', 'session', 'always', 'deny'],
    })

    const newFrames = activeSocket!.sent.slice(sentBefore).map(
      (raw: string) =>
        JSON.parse(raw) as {
          id: string
          method: string
          params: Record<string, unknown>
        },
    )

    const answerFrame = newFrames.find(
      (f) => f.id === 'srq-abc123456789' && !('method' in f),
    ) as { jsonrpc: string; id: string; result: Record<string, unknown> } | undefined
    const approvalRespondFrame = newFrames.find((f) => f.method === 'approval.respond')

    expect(answerFrame).toBeDefined()
    expect(answerFrame?.result).toEqual({ choice: 'once' })
    expect(approvalRespondFrame).toBeUndefined()
    await respondP

    useChatStore.setState({
      pendingApproval: {
        prompt_id: 'req-canonical-1',
        request_id: 'req-999',
        command: 'echo hello',
        description: 'script execution',
        choices: ['once', 'session', 'always', 'deny'],
      },
    })
    const respondCanonical = useChatStore
      .getState()
      .respondApproval(client, 'allow_once')
    const canonicalFrames = activeSocket!.sent
      .slice(newFrames.length > 0 ? activeSocket!.sent.length - 3 : 0)
      .map(
        (raw: string) =>
          JSON.parse(raw) as {
            id: string
            method: string
            params: Record<string, unknown>
          },
      )
    const canonicalRespond = canonicalFrames.find((f) => f.method === 'approval.respond')
    expect(canonicalRespond?.params).toEqual({
      session_id: 'sid-approval-1',
      prompt_id: 'req-canonical-1',
      execution_generation: 0,
      choice: 'once',
    })
    expect('request_id' in (canonicalRespond?.params ?? {})).toBe(false)
    expect('decision' in (canonicalRespond?.params ?? {})).toBe(false)
    if (canonicalRespond) {
      activeSocket!.emitServerFrame({
        jsonrpc: '2.0',
        id: canonicalRespond.id,
        result: { resolved: 1 },
      })
    }
    await respondCanonical
    unsub()
  })
})

describe('buildPreviewUrl and E2E transport', () => {
  it('resolves relative preview paths against the gateway url', () => {
    expect(
      buildPreviewUrl('/preview/board.png', 'http://192.168.1.10:19119'),
    ).toBe('http://192.168.1.10:19119/preview/board.png')
    expect(
      buildPreviewUrl('preview://board.png', 'http://10.0.0.4:19119/'),
    ).toBe('http://10.0.0.4:19119/preview/board.png')
  })

  it('leaves absolute urls untouched and falls back when gateway is empty', () => {
    expect(
      buildPreviewUrl('http://example.com/a.png', 'http://192.168.1.10:19119'),
    ).toBe('http://example.com/a.png')
    expect(buildPreviewUrl('/preview/a.png', '')).toBe('/preview/a.png')
  })

  it('upgrades the transport to the E2E envelope when a server key is pinned', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })

    const server = generateDeviceKeyPair()
    const channel = createE2EServer(server.privateKey) as {
      handleHello: (frame: unknown) => { sessionId: string; reply: unknown } | null
      open: (sid: string, frame: unknown) => unknown
      seal: (sid: string, payload: unknown) => unknown
    }

    const pendingConnect = client.connect(
      'http://100.64.0.1:9119',
      'my-token',
      b64url(exportPublicKeyRaw(server.publicKey) as Uint8Array),
    )
    await new Promise<void>((resolve) => setTimeout(resolve, 10))

    const helloFrame = JSON.parse(activeSocket!.sent[0]!) as Record<string, unknown>
    expect(helloFrame.type).toBe('e2e.hello')
    const handled = channel.handleHello(helloFrame)
    expect(handled).not.toBeNull()

    activeSocket!.emitServerFrame(handled!.reply as Record<string, unknown>)
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
    const authFrame = JSON.parse(activeSocket!.sent[1]!) as Record<string, unknown>
    expect(authFrame.type).toBe('e2e.data')
    const authPlain = channel.open(handled!.sessionId, authFrame) as { type: string }
    expect(authPlain.type).toBe('auth.token')
    expect(client.connectionState).toBe('connecting')
    activeSocket!.emitServerFrame(
      channel.seal(handled!.sessionId, { type: 'auth.ok' }) as Record<string, unknown>,
    )
    await pendingConnect

    expect(client.e2eActive).toBe(true)

    const pending = client.call('session.list', {})
    const sealedFrame = JSON.parse(activeSocket!.sent[2]!) as Record<string, unknown>
    expect(sealedFrame.type).toBe('e2e.data')
    expect(JSON.stringify(sealedFrame)).not.toContain('session.list')

    const plaintext = channel.open(handled!.sessionId, sealedFrame) as {
      id: string
      method: string
    }
    expect(plaintext.method).toBe('session.list')

    activeSocket!.emitServerFrame(
      channel.seal(handled!.sessionId, {
        jsonrpc: '2.0',
        id: plaintext.id,
        result: { sessions: [] },
      }) as Record<string, unknown>,
    )
    await expect(pending).resolves.toEqual({ sessions: [] })
  })

  it('holds RPC frames until the handshake resolves instead of sending plaintext', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })

    const server = generateDeviceKeyPair()
    const channel = createE2EServer(server.privateKey) as {
      handleHello: (frame: unknown) => { sessionId: string; reply: unknown } | null
      open: (sid: string, frame: unknown) => unknown
      seal: (sid: string, payload: unknown) => unknown
    }

    const pendingConnect = client.connect(
      'http://100.64.0.1:9119',
      'my-token',
      b64url(exportPublicKeyRaw(server.publicKey) as Uint8Array),
    )
    await new Promise<void>((resolve) => setTimeout(resolve, 10))

    const helloFrame = JSON.parse(activeSocket!.sent[0]!) as Record<string, unknown>
    const handled = channel.handleHello(helloFrame)
    expect(handled).not.toBeNull()

    const sentBefore = activeSocket!.sent.length
    const pending = client.call('session.list', {})
    expect(activeSocket!.sent.length).toBe(sentBefore)

    activeSocket!.emitServerFrame(handled!.reply as Record<string, unknown>)
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
    const authFrame = JSON.parse(activeSocket!.sent[1]!) as Record<string, unknown>
    expect(authFrame.type).toBe('e2e.data')
    const authPlain = channel.open(handled!.sessionId, authFrame) as { type: string }
    expect(authPlain.type).toBe('auth.token')
    // Queued RPC remains held until auth.ok arrives.
    expect(activeSocket!.sent).toHaveLength(2)
    activeSocket!.emitServerFrame(
      channel.seal(handled!.sessionId, { type: 'auth.ok' }) as Record<string, unknown>,
    )
    await pendingConnect

    const sealedFrame = JSON.parse(activeSocket!.sent[2]!) as Record<string, unknown>
    expect(sealedFrame.type).toBe('e2e.data')
    expect(JSON.stringify(sealedFrame)).not.toContain('session.list')

    const plaintext = channel.open(handled!.sessionId, sealedFrame) as {
      id: string
      method: string
    }
    expect(plaintext.method).toBe('session.list')

    activeSocket!.emitServerFrame(
      channel.seal(handled!.sessionId, {
        jsonrpc: '2.0',
        id: plaintext.id,
        result: { sessions: [] },
      }) as Record<string, unknown>,
    )
    await expect(pending).resolves.toEqual({ sessions: [] })
  })

  it('fails closed on a plaintext frame injected after the handshake', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })

    const server = generateDeviceKeyPair()
    const channel = createE2EServer(server.privateKey) as {
      handleHello: (frame: unknown) => { sessionId: string; reply: unknown } | null
      open: (sid: string, frame: unknown) => unknown
      seal: (sid: string, payload: unknown) => unknown
    }

    const seen: unknown[] = []
    client.onAny((event) => seen.push(event))

    const pendingConnect = client.connect(
      'http://100.64.0.1:9119',
      'my-token',
      b64url(exportPublicKeyRaw(server.publicKey) as Uint8Array),
    )
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
    const helloFrame = JSON.parse(activeSocket!.sent[0]!) as Record<string, unknown>
    const handled = channel.handleHello(helloFrame)
    activeSocket!.emitServerFrame(handled!.reply as Record<string, unknown>)
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
    const authFrame = JSON.parse(activeSocket!.sent[1]!) as Record<string, unknown>
    expect(authFrame.type).toBe('e2e.data')
    const authPlain = channel.open(handled!.sessionId, authFrame) as { type: string }
    expect(authPlain.type).toBe('auth.token')
    activeSocket!.emitServerFrame(
      channel.seal(handled!.sessionId, { type: 'auth.ok' }) as Record<string, unknown>,
    )
    await pendingConnect

    expect(client.e2eActive).toBe(true)

    activeSocket!.emitServerFrame({
      method: 'event',
      params: { type: 'session.title', session_id: 'sid-x', title: 'injected' },
    })

    expect(client.encryptionFailure).toBe('frame-rejected')
    expect(client.connectionState).toBe('error')
    expect(activeSocket!.readyState).toBe(3)
    expect(seen).toHaveLength(0)
    client.disconnect()
  })

  it('fails closed instead of falling back to plaintext when the handshake stalls', async () => {
    vi.useFakeTimers()
    try {
      let activeSocket: FakeWebSocket | null = null
      const client = new HermesGatewayClient({
        autoReconnect: false,
        socketFactory: (url) => {
          activeSocket = new FakeWebSocket(url)
          return activeSocket
        },
      })

      const server = generateDeviceKeyPair()
      const connecting = client.connect(
        'http://100.64.0.1:9119',
        'my-token',
        b64url(exportPublicKeyRaw(server.publicKey) as Uint8Array),
      )
      await vi.advanceTimersByTimeAsync(0)
      const rejection = expect(connecting).rejects.toThrow(
        /Encryption handshake failed: timeout/,
      )
      await vi.advanceTimersByTimeAsync(3000)
      await rejection

      expect(client.encryptionFailure).toBeNull()
      expect(client.connectionState).toBe('error')
      expect(client.e2eActive).toBe(false)

      const frames = activeSocket!.sent.map(
        (raw) => JSON.parse(raw) as { type?: string },
      )
      expect(frames).toHaveLength(1)
      expect(frames[0]!.type).toBe('e2e.hello')
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails closed without throwing from onmessage when e2e.ready fails verification', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })

    const server = generateDeviceKeyPair()
    const channel = createE2EServer(server.privateKey) as {
      handleHello: (frame: unknown) => {
        sessionId: string
        reply: {
          type: 'e2e.ready'
          v: number
          sid: string
          eph: string
          npx: string
          npx2: string
        }
      }
    }

    const connecting = client.connect(
      'http://100.64.0.1:9119',
      'my-token',
      b64url(exportPublicKeyRaw(server.publicKey) as Uint8Array),
    )
    const rejection = expect(connecting).rejects.toThrow(
      /Encryption handshake failed: handshake-rejected/,
    )

    await new Promise((r) => setTimeout(r, 10))
    const hello = JSON.parse(activeSocket!.sent[0]!)
    const { reply } = channel.handleHello(hello)

    expect(() =>
      activeSocket!.emitServerFrame({ ...reply, sid: '0'.repeat(32) }),
    ).not.toThrow()
    await rejection

    expect(client.encryptionFailure).toBe('handshake-rejected')
    expect(client.connectionState).toBe('error')
    expect(client.e2eActive).toBe(false)
    expect(activeSocket!.readyState).toBe(3)
    client.disconnect()
  })

  it('keeps the live stream bubble last, below every queued prompt', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })
    client.onAny((event) => {
      useChatStore.getState().applyGatewayEvent(event)
    })
    await client.connect('http://100.64.0.1:9119', 'my-token')

    useChatStore.setState({
      activeSessionId: 'sid-pin-1',
      storedSessionId: 'stored-pin-1',
      messages: [],
      isStreaming: false,
      outbox: [],
    })

    const p1 = useChatStore.getState().sendMessage(client, 'First prompt', 'default')
    const f1 = JSON.parse(activeSocket!.sent[0]!) as { id: string }
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: f1.id,
      result: { status: 'streaming' },
    })
    await p1

    activeSocket!.emitServerFrame({
      method: 'event',
      params: {
        type: 'message.delta',
        session_id: 'sid-pin-1',
        seq: 1,
        payload: { text: 'streaming reply' },
      },
    })

    const p2 = useChatStore.getState().sendMessage(client, 'Second prompt', 'default')
    const f2 = JSON.parse(activeSocket!.sent[1]!) as { id: string }
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: f2.id,
      result: { status: 'queued' },
    })
    await p2
    await new Promise<void>((resolve) => setTimeout(resolve, 200))

    const syncMid = useChatStore
      .getState()
      .syncActiveSessionTranscript(client, 'default')
    const histReq = JSON.parse(activeSocket!.sent[2]!) as { id: string }
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: histReq.id,
      result: {
        count: 3,
        messages: [
          { role: 'user', text: 'First prompt', row_id: 1 },
          { role: 'assistant', text: 'partial commentary', row_id: 2 },
          { role: 'user', text: 'Second prompt', row_id: 3 },
        ],
      },
    })
    await syncMid

    const roles = useChatStore
      .getState()
      .messages.map((m) => `${m.role}:${m.text}`)
    expect(roles).toEqual([
      'user:First prompt',
      'assistant:partial commentary',
      'user:Second prompt',
      'assistant:streaming reply',
    ])
  })

  it('clears queued E2E work and prevents a disconnected handshake timer from failing later', async () => {
    vi.useFakeTimers()
    try {
      let activeSocket: FakeWebSocket | null = null
      const client = new HermesGatewayClient({
        autoReconnect: false,
        socketFactory: (url) => {
          activeSocket = new FakeWebSocket(url)
          return activeSocket
        },
      })
      const server = generateDeviceKeyPair()
      const connecting = client.connect(
        'https://gateway.example',
        'token',
        b64url(exportPublicKeyRaw(server.publicKey) as Uint8Array),
      )
      await vi.advanceTimersByTimeAsync(0)

      const pending = client.call('session.list', {})
      const pendingResult = pending.then(
        () => null,
        (error: unknown) => error,
      )
      expect((client as unknown as { e2eQueue: string[] }).e2eQueue).toHaveLength(1)

      client.disconnect()
      await expect(connecting).rejects.toBeInstanceOf(Error)
      expect(await pendingResult).toBeInstanceOf(Error)
      expect((client as unknown as { e2eQueue: string[] }).e2eQueue).toEqual([])
      await vi.advanceTimersByTimeAsync(3000)

      expect(client.connectionState).toBe('closed')
      expect(client.encryptionFailure).toBeNull()
      expect(activeSocket!.readyState).toBe(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores a late transcript response after switching to another session', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })
    await client.connect('https://gateway.example')
    useChatStore.setState({
      activeSessionId: 'session-old',
      storedSessionId: 'stored-old',
      messages: [],
      rawMessageCount: 0,
      isStreaming: false,
    })

    const sync = useChatStore.getState().syncActiveSessionTranscript(client)
    const request = JSON.parse(activeSocket!.sent[0]!) as { id: string }
    useChatStore.setState({
      activeSessionId: 'session-new',
      storedSessionId: 'stored-new',
      messages: [
        { id: 'new-message', role: 'user', text: 'Keep me', timestamp: 1 },
      ],
      rawMessageCount: 0,
    })
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: request.id,
      result: {
        count: 1,
        messages: [{ role: 'assistant', text: 'Old response', row_id: 1 }],
      },
    })
    await sync

    expect(
      useChatStore.getState().messages.map((message) => message.text),
    ).toEqual(['Keep me'])
    client.disconnect()
  })

  it('does not let an older concurrent session creation replace the newest one', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })
    await client.connect('https://gateway.example')

    const first = useChatStore.getState().startNewSession(client)
    const second = useChatStore.getState().startNewSession(client)
    const requests = activeSocket!.sent.map(
      (raw) => JSON.parse(raw) as { id: string; method: string },
    )
    const creates = requests.filter((request) => request.method === 'session.create')
    expect(creates).toHaveLength(2)

    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: creates[1]!.id,
      result: {
        session_id: 'session-newest',
        stored_session_id: 'stored-newest',
        messages: [],
      },
    })
    await second
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: creates[0]!.id,
      result: {
        session_id: 'session-oldest',
        stored_session_id: 'stored-oldest',
        messages: [],
      },
    })
    await first

    expect(useChatStore.getState()).toMatchObject({
      activeSessionId: 'session-newest',
      storedSessionId: 'stored-newest',
    })
    client.disconnect()
  })

  it('ignores session events when neither an active nor stored session exists', () => {
    useChatStore.setState({
      activeSessionId: null,
      storedSessionId: null,
      messages: [],
      isStreaming: false,
    })

    useChatStore.getState().applyGatewayEvent({
      type: 'message.start',
      session_id: 'unrelated-session',
      payload: {},
    })

    expect(useChatStore.getState().messages).toEqual([])
    expect(useChatStore.getState().isStreaming).toBe(false)
  })

  it('fails closed without opening a WebSocket when no server key is pinned', async () => {
    const webSocketConstructor = vi.fn()
    vi.stubGlobal(
      'WebSocket',
      class {
        constructor(url: string) {
          webSocketConstructor(url)
        }
      },
    )
    try {
      const client = new HermesGatewayClient({ autoReconnect: false })
      await expect(
        client.connect('https://gateway.example', 'long-lived-token'),
      ).rejects.toThrow(/pinned server key/i)
      expect(webSocketConstructor).not.toHaveBeenCalled()
      expect(client.connectionState).toBe('error')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('proof-of-possession in-channel auth', () => {
  it('signs the canonical message and seals the signature into the auth frame', async () => {
    let activeSocket: FakeWebSocket | null = null
    const signedMessages: string[] = []
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
      signPop: async (message) => {
        signedMessages.push(message)
        return 'TESTSIG'
      },
    })
    const server = generateDeviceKeyPair()
    const channel = createE2EServer(server.privateKey) as {
      handleHello: (frame: unknown) => { sessionId: string; reply: unknown } | null
      open: (sid: string, frame: unknown) => unknown
      seal: (sid: string, payload: unknown) => unknown
    }
    const pendingConnect = client.connect(
      'http://100.64.0.1:9119',
      'my-token',
      b64url(exportPublicKeyRaw(server.publicKey) as Uint8Array),
    )
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
    const helloFrame = JSON.parse(activeSocket!.sent[0]!) as Record<string, unknown>
    const handled = channel.handleHello(helloFrame)
    activeSocket!.emitServerFrame(handled!.reply as Record<string, unknown>)
    await new Promise<void>((resolve) => setTimeout(resolve, 10))

    const authFrame = JSON.parse(activeSocket!.sent[1]!) as Record<string, unknown>
    const authPlain = channel.open(handled!.sessionId, authFrame) as {
      type: string
      token: string
      sig?: string
    }
    expect(authPlain.type).toBe('auth.token')
    expect(authPlain.token).toBe('my-token')
    expect(authPlain.sig).toBe('TESTSIG')
    expect(signedMessages[0]).toBe(`hermes-pop-v1:${handled!.sessionId}:my-token`)
    activeSocket!.emitServerFrame(
      channel.seal(handled!.sessionId, { type: 'auth.ok' }) as Record<string, unknown>,
    )
    await pendingConnect
    client.disconnect()
  })
})

describe('replay watermark pruning (forgetSession)', () => {
  it('reconnect replays only the runtime sessions still tracked', async () => {
    vi.useFakeTimers()
    try {
      const sockets: FakeWebSocket[] = []
      const client = new HermesGatewayClient({
        autoReconnect: true,
        socketFactory: (url: string) => {
          const socket = new FakeWebSocket(url)
          sockets.push(socket)
          return socket
        },
      })
      await client.connect('http://100.64.0.1:9119', 'my-token')
      for (const [sid, seq] of [
        ['rt-a', 3],
        ['rt-b', 5],
        ['rt-c', 7],
      ] as const) {
        sockets[0]!.emitServerFrame({
          method: 'event',
          params: {
            type: 'message.delta',
            session_id: sid,
            seq,
            payload: { text: 'x' },
          },
        })
      }
      client.forgetSession('rt-b')

      sockets[0]!.serverClose()
      const replayed: string[] = []
      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(1100)
        const socket = sockets[1]
        if (!socket) continue
        for (const raw of socket.sent) {
          const frame = JSON.parse(raw) as {
            id: string
            method: string
            params: { session_id: string }
          }
          if (
            frame.method !== 'session.events.since' ||
            replayed.includes(frame.params.session_id)
          ) {
            continue
          }
          replayed.push(frame.params.session_id)
          socket.emitServerFrame({
            jsonrpc: '2.0',
            id: frame.id,
            result: { events: [], truncated: false },
          })
        }
      }
      expect(replayed).toEqual(['rt-a', 'rt-c'])
      client.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('stall catch-up (catchUp) and canonical event edge cases', () => {
  it('replays one session from its watermark; a truncated ring reports a gap', async () => {
    const gaps: string[] = []
    let socket!: FakeWebSocket
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url: string) => (socket = new FakeWebSocket(url)),
      onReplayGap: (sid) => {
        gaps.push(sid)
      },
    })
    await client.connect('http://100.64.0.1:9119', 'my-token')
    for (const [sid, seq] of [
      ['rt-a', 3],
      ['rt-b', 9],
    ] as const) {
      socket.emitServerFrame({
        method: 'event',
        params: {
          type: 'message.delta',
          session_id: sid,
          seq,
          payload: { text: 'x' },
        },
      })
    }
    const seen: string[] = []
    client.onAny((e) => {
      if (e.type === 'message.delta') {
        seen.push(String((e.payload as { text?: string }).text))
      }
    })

    const sinceFrames = () =>
      socket.sent
        .map(
          (raw) =>
            JSON.parse(raw) as {
              id: string
              method: string
              params: Record<string, unknown>
            },
        )
        .filter((f) => f.method === 'session.events.since')

    const first = client.catchUp('rt-a')
    await Promise.resolve()
    expect(sinceFrames().map((f) => f.params)).toEqual([
      { session_id: 'rt-a', last_seen: 3 },
    ])
    socket.emitServerFrame({
      jsonrpc: '2.0',
      id: sinceFrames()[0]!.id,
      result: {
        events: [
          {
            type: 'message.delta',
            session_id: 'rt-a',
            seq: 4,
            payload: { text: 'missed' },
          },
        ],
        truncated: false,
      },
    })
    await first
    expect(seen).toEqual(['missed'])

    const second = client.catchUp('rt-a')
    await Promise.resolve()
    expect(sinceFrames()[1]!.params).toEqual({ session_id: 'rt-a', last_seen: 4 })
    socket.emitServerFrame({
      jsonrpc: '2.0',
      id: sinceFrames()[1]!.id,
      result: { events: [], truncated: true },
    })
    await second
    expect(gaps).toEqual(['rt-a'])

    await client.catchUp('rt-unknown')
    expect(sinceFrames()).toHaveLength(2)

    socket.emitServerFrame({
      method: 'event',
      params: {
        type: 'message.delta',
        session_id: 'rt-epoch',
        seq: 11,
        replay_epoch: 'ep-42',
        payload: { text: 'ok' },
      },
    })
    const third = client.catchUp('rt-epoch')
    await Promise.resolve()
    expect(sinceFrames()[2]!.params).toEqual({
      session_id: 'rt-epoch',
      last_seen: 11,
      replay_epoch: 'ep-42',
    })
    socket.emitServerFrame({
      jsonrpc: '2.0',
      id: sinceFrames()[2]!.id,
      result: { events: [], truncated: false, replay_epoch: 'ep-42' },
    })
    await third
    client.disconnect()
  })

  it('server session.replay_gap event triggers onReplayGap with updated epoch', async () => {
    const gaps: string[] = []
    let socket!: FakeWebSocket
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url: string) => (socket = new FakeWebSocket(url)),
      onReplayGap: (sid) => {
        gaps.push(sid)
      },
    })
    await client.connect('http://100.64.0.1:9119', 'my-token')
    socket.emitServerFrame({
      method: 'event',
      params: {
        type: 'session.replay_gap',
        session_id: 'rt-overflow',
        payload: { replay_epoch: 'ep-99', latest_seq: 50 },
      },
    })
    expect(gaps).toEqual(['rt-overflow'])
    client.disconnect()
  })

  it('session.usage reads context_used/context_max and deltas dedupe by (turn_id, segment, offset) with null breaks', async () => {
    vi.useFakeTimers()
    try {
      useChatStore.setState({
        activeSessionId: 'rt-k',
        storedSessionId: 'st-k',
        messages: [],
        contextTokens: 0,
        contextMaxTokens: 200_000,
      })
      const apply = useChatStore.getState().applyGatewayEvent
      apply({
        type: 'session.usage',
        session_id: 'rt-k',
        payload: {
          total_tokens: 950_000,
          context_tokens: 42_000,
          context_length: 1_000_000,
          usage: { total: 950_000, context_used: 42_000, context_max: 1_000_000 },
        },
      })
      expect(useChatStore.getState().contextTokens).toBe(42_000)

      useChatStore.getState().applyGatewayEvent({
        type: 'session.usage',
        session_id: 'rt-k',
        payload: {
          total_tokens: 2_640_000,
          usage: { total: 2_640_000, context_used: 0 },
        },
      })
      expect(useChatStore.getState().contextTokens).toBe(42_000)

      useChatStore.getState().applyGatewayEvent({
        type: 'message.complete',
        session_id: 'rt-k',
        payload: {
          usage: { total: 2_640_000 },
        },
      })
      expect(useChatStore.getState().contextTokens).toBe(42_000)
      expect(useChatStore.getState().contextMaxTokens).toBe(1_000_000)

      apply({ type: 'message.start', session_id: 'rt-k', payload: { turn_id: 't1' } })
      apply({
        type: 'message.delta',
        session_id: 'rt-k',
        payload: { text: 'First.', turn_id: 't1', segment: 0, offset: 0 },
      })
      apply({
        type: 'message.delta',
        session_id: 'rt-k',
        payload: { text: 'First.', turn_id: 't1', segment: 0, offset: 0 },
      })
      apply({ type: 'message.delta', session_id: 'rt-k', payload: { text: null } })
      apply({
        type: 'message.delta',
        session_id: 'rt-k',
        payload: { text: 'Second.', turn_id: 't1', segment: 1, offset: 0 },
      })
      await vi.advanceTimersByTimeAsync(200)
      expect(useChatStore.getState().messages.at(-1)?.text).toBe('First.\n\nSecond.')
    } finally {
      vi.useRealTimers()
    }
  })

  it('marks canonical tool.complete errors from result/result_text and pairs id-less tools without collision', () => {
    useChatStore.setState({
      activeSessionId: 'rt-tools',
      storedSessionId: 'st-tools',
      messages: [
        {
          id: 'a-tools',
          role: 'assistant',
          text: '',
          timestamp: 1,
          streaming: true,
          tools: [],
        },
      ],
      isStreaming: true,
    })
    const apply = useChatStore.getState().applyGatewayEvent

    apply({
      type: 'tool.start',
      session_id: 'rt-tools',
      payload: { name: 'terminal', context: 'first' },
    })
    apply({
      type: 'tool.start',
      session_id: 'rt-tools',
      payload: { name: 'terminal', context: 'second' },
    })
    apply({
      type: 'tool.complete',
      session_id: 'rt-tools',
      payload: {
        name: 'terminal',
        result: JSON.stringify({ output: 'boom', exit_code: 1 }),
        summary: 'exit 1',
      },
    })
    apply({
      type: 'tool.complete',
      session_id: 'rt-tools',
      payload: {
        name: 'terminal',
        result: JSON.stringify({ output: 'ok', exit_code: 0 }),
        summary: 'exit 0',
      },
    })

    apply({
      type: 'tool.start',
      session_id: 'rt-tools',
      payload: { tool_id: 'call-err', name: 'read_file' },
    })
    apply({
      type: 'tool.complete',
      session_id: 'rt-tools',
      payload: {
        tool_id: 'call-err',
        name: 'read_file',
        result_text: 'Error: file not found',
      },
    })

    const tools = useChatStore.getState().messages[0]?.tools ?? []
    expect(tools).toHaveLength(3)
    expect(tools[0]?.status).toBe('error')
    expect(tools[1]?.status).toBe('completed')
    expect(tools[2]?.status).toBe('error')
  })

  it('settles canonical event request.cancel by matching prompt_id, skips locked clarify answers, and preserves server contextTokens on transcript sync', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })
    client.onAny((ev) => useChatStore.getState().applyGatewayEvent(ev))
    await client.connect('http://100.64.0.1:9119', 'my-token')

    useChatStore.setState({
      activeSessionId: 'rt-edge',
      storedSessionId: 'st-edge',
      messages: [{ id: 'u1', role: 'user', text: 'hi', timestamp: 1 }],
      rawMessageCount: 1,
      contextTokens: 48_200,
      pendingApproval: { prompt_id: 'srq-new', command: 'ls' },
      pendingClarify: null,
    })

    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        type: 'request.cancel',
        session_id: 'rt-edge',
        payload: { id: 'srq-old', method: 'approval', reason: 'resolved' },
      },
    })
    expect(useChatStore.getState().pendingApproval?.prompt_id).toBe('srq-new')

    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        type: 'request.cancel',
        session_id: 'rt-edge',
        payload: { id: 'srq-new', method: 'approval', reason: 'resolved' },
      },
    })
    expect(useChatStore.getState().pendingApproval).toBeNull()

    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: 'srq-c1',
      method: 'clarify',
      params: {
        session_id: 'rt-edge',
        answers: { q0: 'already answered' },
        questions: [
          { qid: 'q0', question: 'First?' },
          { qid: 'q1', question: 'Second?', choices: ['Yes', 'No'] },
        ],
      },
    })
    expect(useChatStore.getState().pendingClarify).toMatchObject({
      prompt_id: 'srq-c1',
      qid: 'q1',
      question: 'Second?',
    })

    const sync = useChatStore.getState().syncActiveSessionTranscript(client, 'default')
    const req = JSON.parse(activeSocket!.sent.at(-1)!) as { id: string }
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        count: 2,
        messages: [
          { role: 'user', text: 'hi', row_id: 1 },
          { role: 'assistant', text: 'hello', row_id: 2 },
        ],
      },
    })
    await sync
    expect(useChatStore.getState().contextTokens).toBe(48_200)

    client.disconnect()
  })

  it('/branch sends expected_generation and isolates resumeSession failures, /compress resets transcript hints', async () => {
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => new FakeWebSocket(url),
    })
    await client.connect('http://100.64.0.1:9119', 'my-token')
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const origCall = client.call.bind(client)
    vi.spyOn(client, 'call').mockImplementation(async (method, params) => {
      const p = (params ?? {}) as Record<string, unknown>
      calls.push({ method, params: p })
      if (method === 'session.mutate' && p.operation === 'compress') {
        return { revision: 3, execution_generation: 5 }
      }
      if (method === 'session.history') {
        return {
          count: 1,
          messages: [{ role: 'assistant', text: 'Compressed summary', row_id: 1 }],
        }
      }
      if (method === 'session.mutate' && p.operation === 'branch') {
        return { branched_session_id: 'sid-branched' }
      }
      if (method === 'session.resume') {
        throw new Error('resume network hiccup')
      }
      return origCall(method, params)
    })

    useChatStore.setState({
      activeSessionId: 'sid-big',
      storedSessionId: 'sid-big',
      sessionInfo: { revision: 2, execution_generation: 4 },
      messages: [],
      rawMessageCount: 250,
      transcriptBytesHint: 900_000,
      olderMessagesCursor: '100',
      contextTokens: 90_000,
      error: null,
    })
    await useChatStore.getState().sendMessage(client, '/compress', 'default')
    await new Promise((r) => setTimeout(r, 10))
    expect(calls.some((c) => c.method === 'session.history')).toBe(true)
    expect(useChatStore.getState().contextTokens).toBeLessThan(90_000)

    await useChatStore.getState().sendMessage(client, '/branch Feature X', 'default')
    const branchCall = calls.find(
      (c) => c.method === 'session.mutate' && c.params.operation === 'branch',
    )
    expect(branchCall?.params).toMatchObject({
      session_id: 'sid-big',
      expected_revision: 3,
      expected_generation: 5,
      payload: { title: 'Feature X' },
    })
    expect(useChatStore.getState().error).not.toBe('Session changed before send')

    client.disconnect()
  })

  it('message.complete surfaces usage_limit/error safely even with non-string payload fields', () => {
    useChatStore.setState({
      activeSessionId: 'sid-err',
      storedSessionId: 'sid-err',
      isStreaming: true,
      messages: [{ id: 'a1', role: 'assistant', text: '', timestamp: 1, streaming: true }],
      error: null,
    })

    useChatStore.getState().applyGatewayEvent({
      type: 'message.complete',
      session_id: 'sid-err',
      payload: {
        status: 'error',
        warning: { nested: true },
        error_surface: {
          code: 'usage_limit',
          usage_limit: { message: 'Quota reached' },
        },
      },
    })
    expect(useChatStore.getState().isStreaming).toBe(false)
    expect(useChatStore.getState().error).toBe('Quota reached')
  })

  it('text-only offline queue preserves attachments: null and clarify.lock expired clears card', async () => {
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => new FakeWebSocket(url),
    })
    useChatStore.setState({
      activeSessionId: 'sid-off',
      storedSessionId: 'sid-off',
      messages: [],
      outbox: [],
      pendingClarify: { prompt_id: 'cl-1', qid: 'q1', question: 'Pick one?' },
    })
    await useChatStore.getState().sendMessage(client, 'plain text while offline', 'default')
    expect(useChatStore.getState().outbox[0]?.attachments).toBeNull()

    await client.connect('http://100.64.0.1:9119', 'my-token')
    vi.spyOn(client, 'call').mockResolvedValueOnce({ status: 'expired' })
    const locked = await useChatStore.getState().respondClarify(client, 'Option A')
    expect(locked).toBe(false)
    expect(useChatStore.getState().pendingClarify).toBeNull()
    client.disconnect()
  })
})
