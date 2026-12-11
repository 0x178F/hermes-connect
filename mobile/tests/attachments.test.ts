import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/core/storage/mmkvStorage', () => {
  const mem = new Map<string, string>()
  return {
    zustandMMKVStorage: {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => {
        mem.set(k, v)
      },
      removeItem: (k: string) => {
        mem.delete(k)
      },
    },
    unlockSecureStorage: async () => {},
  }
})

import { GatewayRpcError, type HermesGatewayClient } from '@/core/gateway/client'
import { invalidateSessionHydrations, useChatStore } from '@/store/useChatStore'

function makeClient(
  handler: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>,
): HermesGatewayClient {
  return {
    connectionState: 'open',
    call: vi.fn((method: string, params: Record<string, unknown> = {}) =>
      Promise.resolve(handler(method, params)),
    ),
    forgetSession: vi.fn(),
  } as unknown as HermesGatewayClient
}

describe('image and file attachments', () => {
  beforeEach(() => {
    invalidateSessionHydrations()
    useChatStore.setState(useChatStore.getInitialState())
  })

  it('forwards canonical staged image attachments on prompt.submit only when image chip is sent', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const client = makeClient((method, params) => {
      calls.push({ method, params })
      if (method === 'image.attach_bytes') {
        return {
          attached: true,
          path: '/tmp/hermes-test/cache/images/upload-42.jpg',
          mime: 'image/jpeg',
        }
      }
      if (method === 'prompt.submit') return { status: 'streaming' }
      return {}
    })

    useChatStore.setState({
      activeSessionId: 'sid-photo',
      storedSessionId: 'sid-photo',
    })

    const attached = await useChatStore
      .getState()
      .attachImage(client, '/9j/4AAQSkZJRg==', 'IMG_0042.jpg')
    expect(attached).toBe(true)

    await useChatStore
      .getState()
      .sendMessage(
        client,
        'Inspect this image',
        'default',
        'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
      )

    const firstSubmit = calls.find((c) => c.method === 'prompt.submit')
    expect(firstSubmit?.params.attachments).toEqual([
      { path: '/tmp/hermes-test/cache/images/upload-42.jpg', mime: 'image/jpeg' },
    ])

    calls.length = 0
    await useChatStore.getState().attachImage(client, '/9j/4AAQSkZJRg==', 'removed.jpg')
    await useChatStore.getState().sendMessage(client, 'Text only', 'default', undefined)
    const secondSubmit = calls.find((c) => c.method === 'prompt.submit')
    expect(secondSubmit?.params.attachments).toBeNull()
  })

  it('falls back to inline UTF-8 file block when file.attach is unavailable (-32601) and omits serve-leg image attachments', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const client = makeClient((method, params) => {
      calls.push({ method, params })
      if (method === 'file.attach') {
        throw new GatewayRpcError('Method not found', -32601)
      }
      if (method === 'image.attach_bytes') {
        // Serve leg returns attached + path + count without a canonical mime field.
        return { attached: true, path: '/tmp/serve-queued.jpg', count: 1 }
      }
      if (method === 'prompt.submit') return { status: 'streaming' }
      return {}
    })

    useChatStore.setState({
      activeSessionId: 'sid-files',
      storedSessionId: 'sid-files',
    })

    const utf8B64 = btoa('line 1\nline 2')
    const textRef = await useChatStore
      .getState()
      .attachFile(client, `data:text/plain;base64,${utf8B64}`, 'notes.txt')
    expect(textRef).toBe('<file name="notes.txt">\nline 1\nline 2\n</file>')

    const binRef = await useChatStore
      .getState()
      .attachFile(client, 'data:application/pdf;base64,JVBERi0xLjQK', 'doc.pdf')
    expect(binRef).toBeNull()
    expect(useChatStore.getState().error).toBeTruthy()

    // Serve-leg image.attach_bytes (no mime) omits canonical attachments on prompt.submit.
    await useChatStore.getState().attachImage(client, '/9j/4AAQSkZJRg==', 'photo.jpg')
    await useChatStore
      .getState()
      .sendMessage(
        client,
        'Look',
        'default',
        'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
      )
    const submitCall = calls.find((c) => c.method === 'prompt.submit')
    expect(submitCall?.params.attachments).toBeUndefined()
  })

  it('forwards multiple staged photos in order and drops any removed before send', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    let uploadIdx = 0
    const client = makeClient((method, params) => {
      calls.push({ method, params })
      if (method === 'image.attach_bytes') {
        uploadIdx += 1
        return {
          attached: true,
          path: `/tmp/hermes-test/cache/images/upload-${uploadIdx}.jpg`,
          mime: 'image/jpeg',
        }
      }
      if (method === 'prompt.submit') return { status: 'streaming' }
      return {}
    })

    useChatStore.setState({
      activeSessionId: 'sid-multi-photo',
      storedSessionId: 'sid-multi-photo',
    })

    const uri1 = 'data:image/jpeg;base64,AAA='
    const uri2 = 'data:image/jpeg;base64,BBB='
    const uri3 = 'data:image/jpeg;base64,CCC='

    expect(
      await useChatStore.getState().attachImage(client, 'AAA=', 'p1.jpg', 'default', uri1),
    ).toBe(true)
    expect(
      await useChatStore.getState().attachImage(client, 'BBB=', 'p2.jpg', 'default', uri2),
    ).toBe(true)
    expect(
      await useChatStore.getState().attachImage(client, 'CCC=', 'p3.jpg', 'default', uri3),
    ).toBe(true)

    await useChatStore
      .getState()
      .sendMessage(client, 'Compare these two', 'default', [uri1, uri3])

    const submitCall = calls.find((c) => c.method === 'prompt.submit')
    expect(submitCall?.params.attachments).toEqual([
      { path: '/tmp/hermes-test/cache/images/upload-1.jpg', mime: 'image/jpeg' },
      { path: '/tmp/hermes-test/cache/images/upload-3.jpg', mime: 'image/jpeg' },
    ])
    const userMsg = useChatStore.getState().messages.find((m) => m.role === 'user')
    expect(userMsg?.images).toEqual([uri1, uri3])
    expect(userMsg?.image).toBe(uri1)
  })
})
