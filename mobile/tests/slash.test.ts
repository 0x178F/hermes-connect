import { describe, expect, it, vi } from 'vitest'

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
  unlockSecureStorage: async () => {},
}))

import type { HermesGatewayClient } from '@/core/gateway/client'
import { translate } from '@/core/i18n/translate'
import {
  SLASH_LOCAL_COMMANDS,
  dedupeSlashCompletions,
  dispatchSlash,
  isLocalSlashCommand,
  orderSlashCompletions,
  parseSlash,
} from '@/core/slash'
import { useChatStore } from '@/store/useChatStore'

function fakeClient(
  handlers: Record<string, () => unknown> = {},
): { client: HermesGatewayClient; call: ReturnType<typeof vi.fn> } {
  const call = vi.fn(async (method: string) => {
    const handler = handlers[method]
    if (!handler) throw new Error(`Unexpected RPC: ${method}`)
    return handler()
  })
  return {
    client: { connectionState: 'open', call } as unknown as HermesGatewayClient,
    call,
  }
}

describe('parseSlash', () => {
  it.each([
    ['/review', { name: 'review', arg: '' }],
    ['/model model-a v2', { name: 'model', arg: 'model-a v2' }],
    ['/NEW   trim me  ', { name: 'new', arg: 'trim me' }],
    ['/goal line one\nline two', { name: 'goal', arg: 'line one\nline two' }],
  ])('parses %j', (input, expected) => {
    expect(parseSlash(input)).toEqual(expected)
  })

  it.each([
    'hello world',
    '',
    '/',
    '/a/b',
    'say /review first',
    '/ nested',
  ])('returns null for %j', (input) => {
    expect(parseSlash(input)).toBeNull()
  })

  it('lowercases the command name', () => {
    expect(parseSlash('/ReView x')?.name).toBe('review')
  })
})

describe('dispatchSlash', () => {
  it('returns the trimmed output of a plugin dispatch', async () => {
    const { client, call } = fakeClient({
      'command.dispatch': () => ({ type: 'plugin', output: ' done ' }),
    })
    const result = await dispatchSlash(client, 's1', 'work', '/deploy now')
    expect(result).toEqual({ kind: 'output', output: 'done' })
    expect(call).toHaveBeenCalledWith('command.dispatch', {
      session_id: 's1',
      profile: 'work',
      name: 'deploy',
      arg: 'now',
    })
  })

  it('omits the arg key when the command has no argument', async () => {
    const { client, call } = fakeClient({
      'command.dispatch': () => ({ type: 'exec', output: 'ok' }),
    })
    await dispatchSlash(client, 's1', 'default', '/build')
    expect(call).toHaveBeenCalledWith('command.dispatch', {
      session_id: 's1',
      profile: 'default',
      name: 'build',
    })
  })

  it('falls back to slash.exec (slashes stripped) and surfaces its output', async () => {
    const { client, call } = fakeClient({
      'command.dispatch': () => Promise.reject(new Error('unavailable')),
      'slash.exec': () => ({ output: ' fallback out ' }),
    })
    const result = await dispatchSlash(client, 's1', 'default', '/deploy now')
    expect(result).toEqual({ kind: 'output', output: 'fallback out' })
    expect(call.mock.calls.map(([method]) => method)).toEqual([
      'command.dispatch',
      'slash.exec',
    ])
    expect(call).toHaveBeenCalledWith('slash.exec', {
      session_id: 's1',
      profile: 'default',
      command: 'deploy now',
    })
  })

  it('reports done for an exec with empty output', async () => {
    const { client } = fakeClient({
      'command.dispatch': () => ({ type: 'exec', output: null }),
    })
    const result = await dispatchSlash(client, 's1', 'default', '/build')
    expect(result).toEqual({
      kind: 'output',
      output: translate('chat.slashCommandDone', { command: 'build' }),
    })
  })

  it('expands a send/skill dispatch into wire and display text', async () => {
    const { client } = fakeClient({
      'command.dispatch': () => ({
        type: 'skill',
        message: ' expanded prompt ',
        display: ' /skill shown ',
      }),
    })
    const result = await dispatchSlash(client, 's1', 'default', '/skill')
    expect(result).toEqual({
      kind: 'send',
      wireText: 'expanded prompt',
      displayText: '/skill shown',
    })
  })

  it('defaults the display text to the raw command when dispatch omits it', async () => {
    const { client } = fakeClient({
      'command.dispatch': () => ({ type: 'send', message: 'expanded' }),
    })
    const result = await dispatchSlash(client, 's1', 'default', '/review deep')
    expect(result).toEqual({
      kind: 'send',
      wireText: 'expanded',
      displayText: '/review deep',
    })
  })

  it.each([
    ['alias type', { type: 'alias', target: 'other' }],
    ['prefill type', { type: 'prefill' }],
    ['empty message', { type: 'send', message: '   ' }],
    ['no type', { output: null }],
  ])('passes the raw text through for a %s dispatch', async (_label, resolved) => {
    const { client } = fakeClient({ 'command.dispatch': () => resolved })
    const result = await dispatchSlash(client, 's1', 'default', '/whatever x')
    expect(result).toEqual({
      kind: 'send',
      wireText: '/whatever x',
      displayText: '/whatever x',
    })
  })

  it('expands skill and send directives returned by the slash.exec fallback', async () => {
    const { client } = fakeClient({
      'command.dispatch': () => Promise.reject(new Error('Method not found')),
      'slash.exec': () => ({
        type: 'skill',
        message: '  Sample skill prompt.  ',
        display: '/skill-a arg-1',
      }),
    })
    const result = await dispatchSlash(client, 's1', 'default', '/skill-a arg-1')
    expect(result).toEqual({
      kind: 'send',
      wireText: 'Sample skill prompt.',
      displayText: '/skill-a arg-1',
    })
  })

  it('keeps the raw-submit behavior when the fallback resolves with empty output', async () => {
    const { client, call } = fakeClient({
      'command.dispatch': () => Promise.reject(new Error('unavailable')),
      'slash.exec': () => ({ output: '' }),
    })
    const result = await dispatchSlash(client, 's1', 'default', '/deploy')
    expect(result).toEqual({
      kind: 'send',
      wireText: '/deploy',
      displayText: '/deploy',
    })
    expect(call.mock.calls.map(([method]) => method)).toEqual([
      'command.dispatch',
      'slash.exec',
    ])
  })

  it('fails only when both verbs are rejected', async () => {
    const { client, call } = fakeClient({
      'command.dispatch': () => Promise.reject(new Error('unavailable')),
      'slash.exec': () => Promise.reject(new Error('also down')),
    })
    const result = await dispatchSlash(client, 's1', 'default', '/deploy')
    expect(result).toEqual({ kind: 'failed' })
    expect(call.mock.calls.map(([method]) => method)).toEqual([
      'command.dispatch',
      'slash.exec',
    ])
  })

  it('reports an error instead of submitting the raw command when both verbs fail in sendMessage', async () => {
    const { client, call } = fakeClient({
      'command.dispatch': () => Promise.reject(new Error('no')),
      'slash.exec': () => Promise.reject(new Error('no')),
    })
    useChatStore.setState({
      ...useChatStore.getInitialState(),
      activeSessionId: 'runtime',
      storedSessionId: 'stored',
    })
    await useChatStore.getState().sendMessage(client, '/deploy now')
    expect(useChatStore.getState().error).toBe(translate('errors.slashFailed'))
    expect(call.mock.calls.some(([method]) => method === 'prompt.submit')).toBe(false)
    expect(useChatStore.getState().messages).toHaveLength(0)
  })

  it('invokes the scope fence after every RPC await', async () => {
    const { client } = fakeClient({
      'command.dispatch': () => Promise.reject(new Error('unavailable')),
      'slash.exec': () => ({ output: 'ok' }),
    })
    const assertScope = vi.fn()
    await dispatchSlash(client, 's1', 'default', '/x', assertScope)
    expect(assertScope).toHaveBeenCalledTimes(2)
  })

  it('propagates a scope failure raised between the two RPCs', async () => {
    const { client, call } = fakeClient({
      'command.dispatch': () => Promise.reject(new Error('unavailable')),
      'slash.exec': () => ({ output: 'late' }),
    })
    const assertScope = vi.fn(() => {
      throw new Error('Session changed before send')
    })
    await expect(
      dispatchSlash(client, 's1', 'default', '/x', assertScope),
    ).rejects.toThrow('Session changed before send')
    expect(call.mock.calls.map(([method]) => method)).toEqual([
      'command.dispatch',
    ])
  })

  it('routes /reload-mcp directly to reload.mcp and appends confirm hint when needed', async () => {
    const { client, call } = fakeClient({
      'reload.mcp': () => ({
        status: 'confirm_required',
        message: 'Reloading MCP refreshes every chat of this profile.',
      }),
    })
    const res = await dispatchSlash(client, 's1', 'default', '/reload-mcp')
    expect(call).toHaveBeenCalledWith('reload.mcp', { session_id: 's1', profile: 'default' }, 60_000)
    expect(res).toEqual({
      kind: 'output',
      output: `Reloading MCP refreshes every chat of this profile.\n\n${translate('chat.slashReloadMcpConfirmHint')}`,
    })
  })

  it('confirms /reload-mcp now and /reload_mcp yes via reload.mcp with confirm=true', async () => {
    const { client, call } = fakeClient({
      'reload.mcp': () => ({
        status: 'reloaded',
        message: 'MCP servers reconciled (added: server-a)',
      }),
    })
    const res1 = await dispatchSlash(client, 's1', 'default', '/reload-mcp now')
    const res2 = await dispatchSlash(client, 's1', 'work', '/reload_mcp yes')
    expect(call).toHaveBeenNthCalledWith(
      1,
      'reload.mcp',
      { session_id: 's1', profile: 'default', confirm: true },
      60_000,
    )
    expect(call).toHaveBeenNthCalledWith(
      2,
      'reload.mcp',
      { session_id: 's1', profile: 'work', confirm: true },
      60_000,
    )
    expect(res1).toEqual({
      kind: 'output',
      output: 'MCP servers reconciled (added: server-a)',
    })
    expect(res2).toEqual({
      kind: 'output',
      output: 'MCP servers reconciled (added: server-a)',
    })
  })

  it('surfaces server error message when reload.mcp fails', async () => {
    const { client } = fakeClient({
      'reload.mcp': () => Promise.reject(new Error('did not connect: server-a')),
    })
    const res = await dispatchSlash(client, 's1', 'default', '/reload-mcp now')
    expect(res).toEqual({ kind: 'failed', reason: 'did not connect: server-a' })
  })

  it('routes /reload, /reload-skills and /stop to their direct gateway RPCs', async () => {
    const { client, call } = fakeClient({
      'reload.env': () => ({ updated: 3 }),
      'skills.reload': () => ({ output: 'Reloading skills...\n42 skill(s) available' }),
      'process.stop': () => ({ killed: 2, delegations: 0 }),
    })
    expect(await dispatchSlash(client, 's1', 'work', '/reload')).toEqual({
      kind: 'output',
      output: translate('chat.slashReloadEnvDone', { count: 3 }),
    })
    expect(await dispatchSlash(client, 's1', 'work', '/reload-skills')).toEqual({
      kind: 'output',
      output: 'Reloading skills...\n42 skill(s) available',
    })
    expect(await dispatchSlash(client, 's1', 'work', '/stop')).toEqual({
      kind: 'output',
      output: translate('chat.slashProcessStopped', { count: 2 }),
    })
    expect(call).toHaveBeenNthCalledWith(1, 'reload.env', {
      session_id: 's1',
      profile: 'work',
    })
    expect(call).toHaveBeenNthCalledWith(
      2,
      'skills.reload',
      { session_id: 's1', profile: 'work' },
      30_000,
    )
    expect(call).toHaveBeenNthCalledWith(3, 'process.stop', {
      session_id: 's1',
      profile: 'work',
    })
  })
})

describe('local slash commands', () => {
  it('defines the client-side command list in one place', () => {
    expect(SLASH_LOCAL_COMMANDS).toEqual(['new', 'reset', 'clear'])
    for (const name of SLASH_LOCAL_COMMANDS) {
      expect(isLocalSlashCommand(name)).toBe(true)
    }
    expect(isLocalSlashCommand('send')).toBe(false)
  })
})

describe('slash completion list', () => {
  it('dedupes by display text and normalizes meta', () => {
    const items = dedupeSlashCompletions([
      { text: 'review', display: '/review', meta: '  (core) review the turn ' },
      { text: 'review2', display: '/review', meta: 'duplicate' },
      { text: 'goal', display: '', meta: '' },
    ])
    expect(items).toEqual([
      { text: 'review', display: '/review', meta: '(core) review the turn' },
      { text: 'goal', display: '/goal', meta: '' },
    ])
  })

  it('orders the root menu: skills, local + core commands, then the rest', () => {
    const ordered = orderSlashCompletions(
      dedupeSlashCompletions([
        { text: 'zz', display: '/zz', meta: '', kind: 'command' },
        { text: 'new', display: '/new', meta: '', kind: 'command' },
        { text: 'skill', display: '/write', meta: '', kind: 'skill' },
        { text: 'review', display: '/review', meta: '', kind: 'command' },
      ]),
    )
    expect(ordered.map((x) => x.display)).toEqual([
      '/write',
      '/new',
      '/review',
      '/zz',
    ])
  })
})
