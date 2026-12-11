import { describe, expect, it } from 'vitest'

import type { TranscriptMessage } from '@/core/gateway/protocol'
import {
  IMAGE_ECHO_LIMIT,
  reduceTranscript,
  type TranscriptAction,
  type TranscriptView,
} from '@/store/chat/reduceTranscript'
import {
  estimateTranscriptTokens,
  mapTranscriptToMessages,
  stabilizeReferences,
  type ChatMessageItem,
} from '@/store/transcript'

import cronFixture from './fixtures/transcripts/cron.json'
import lateFlushFixture from './fixtures/transcripts/late-flush.json'
import longFixture from './fixtures/transcripts/long.json'
import shortFixture from './fixtures/transcripts/short.json'

const emptyTranscriptView: TranscriptView = {
  messages: [],
  isStreaming: false,
  rawMessageCount: 0,
  imageEchoes: [],
}

function view(
  messages: ChatMessageItem[],
  opts: {
    isStreaming?: boolean
    rawMessageCount?: number
    imageEchoes?: TranscriptView['imageEchoes']
  } = {},
): TranscriptView {
  return {
    messages,
    isStreaming: opts.isStreaming ?? false,
    rawMessageCount: opts.rawMessageCount ?? 0,
    ...(opts.imageEchoes ? { imageEchoes: opts.imageEchoes } : {}),
  }
}

function user(
  id: string,
  text: string,
  extra: Partial<ChatMessageItem> = {},
): ChatMessageItem {
  return { id, role: 'user', text, timestamp: 0, ...extra }
}

function assistant(
  id: string,
  text: string,
  extra: Partial<ChatMessageItem> = {},
): ChatMessageItem {
  return { id, role: 'assistant', text, timestamp: 0, ...extra }
}

function streamBubble(
  id: string,
  extra: Partial<ChatMessageItem> = {},
): ChatMessageItem {
  return {
    id,
    role: 'assistant',
    text: '',
    timestamp: 0,
    streaming: true,
    tools: [],
    ...extra,
  }
}

function wireHistory(
  rows: TranscriptMessage[],
  opts: {
    turnStillRunning?: boolean
    localStreamLive?: boolean
    sessionId?: string
    isCronSession?: boolean
  } = {},
): TranscriptAction {
  return {
    type: 'wire_history',
    rows,
    turnStillRunning:
      opts.turnStillRunning ??
      (() => {
        const last = rows[rows.length - 1] as
          | { role?: string; text?: string }
          | undefined
        if (!last) return false
        if (last.role === 'user' || last.role === 'tool') return true
        return last.role === 'assistant' && !(last.text ?? '').trim()
      })(),
    localStreamLive: opts.localStreamLive ?? false,
    sessionId: opts.sessionId ?? 'sess-1',
    ...(opts.isCronSession !== undefined
      ? { isCronSession: opts.isCronSession }
      : {}),
  }
}

const summary = (v: TranscriptView) =>
  v.messages.map(
    (m) => `${m.role}:${m.text || '(thinking)'}:${m.streaming ? 'live' : 'set'}`,
  )

describe('late-flush backjump', () => {
  it('keeps wire row order: both prompts on top, the flushed answer under them', () => {
    let s = emptyTranscriptView
    s = reduceTranscript(s, {
      type: 'local_send',
      text: 'first question',
      id: 'u-a',
      timestamp: 100,
      midStream: false,
    })
    s = reduceTranscript(s, {
      type: 'stream_flush',
      text: '',
      reasoning: 'analyzing context',
    })
    s = reduceTranscript(s, {
      type: 'local_send',
      text: 'queued follow-up',
      id: 'u-q',
      timestamp: 110,
      midStream: true,
    })

    expect(summary(s)).toEqual([
      'user:first question:set',
      'user:queued follow-up:set',
      'assistant:(thinking):live',
    ])

    s = reduceTranscript(
      s,
      wireHistory(
        [
          { role: 'user', text: 'first question', row_id: 1 },
          { role: 'user', text: 'queued follow-up', row_id: 2 },
          { role: 'assistant', text: '', reasoning: 'analyzing context', row_id: 3 },
          { role: 'tool', name: 'web_search', context: 'search query', row_id: 4 },
          { role: 'assistant', text: 'Analysis complete', row_id: 5 },
        ],
        { turnStillRunning: false, localStreamLive: true },
      ),
    )

    expect(summary(s)).toEqual([
      'user:first question:set',
      'user:queued follow-up:set',
      'assistant:Analysis complete:live',
    ])
    expect(s.messages[2]?.tools?.[0]?.name).toBe('web_search')
    expect(s.messages[2]?.reasoning).toBe('analyzing context')
    expect(s.isStreaming).toBe(true)
  })
})

describe('count-aware duplicate-text dedupe', () => {
  const base = () =>
    view(
      [
        user('local-1', 'same text'),
        streamBubble('a-stream', { reasoning: 'streaming' }),
        user('local-2', 'same text'),
      ],
      { isStreaming: true },
    )

  it('two local echoes with the same text each consume their own wire row', () => {
    const s = reduceTranscript(
      base(),
      wireHistory(
        [
          { role: 'user', text: 'same text', row_id: 1 },
          { role: 'user', text: 'same text', row_id: 2 },
        ],
        { localStreamLive: true },
      ),
    )
    expect(s.messages.map((m) => `${m.role}:${m.text}:${m.id}`)).toEqual([
      'user:same text:row-1',
      'user:same text:row-2',
      'assistant::a-stream',
    ])
  })

  it('a send whose row has not landed yet is pushed, not absorbed by the older row', () => {
    const s = reduceTranscript(
      base(),
      wireHistory([{ role: 'user', text: 'same text', row_id: 1 }], {
        localStreamLive: true,
      }),
    )
    expect(s.messages.map((m) => `${m.role}:${m.text}:${m.id}`)).toEqual([
      'user:same text:row-1',
      'user:same text:local-2',
      'assistant::a-stream',
    ])
  })
})

describe('slash echo matching', () => {
  it('echo with wireText is consumed by its expanded wire row without duplication', () => {
    const s = view(
      [
        user('local-1', '/cmd-a arg', {
          wireText: 'Expanded prompt text',
        }),
        streamBubble('a-stream'),
      ],
      { isStreaming: true },
    )
    const next = reduceTranscript(
      s,
      wireHistory(
        [
          {
            role: 'user',
            text: 'Expanded prompt text',
            row_id: 7,
          },
        ],
        { localStreamLive: true },
      ),
    )
    expect(next.messages.map((m) => `${m.role}:${m.text}`)).toEqual([
      'user:Expanded prompt text',
      'assistant:',
    ])
  })

  it('an echo without wireText does not match the expanded row and survives', () => {
    const s = view([user('local-1', '/cmd-a arg'), streamBubble('a-stream')], {
      isStreaming: true,
    })
    const next = reduceTranscript(
      s,
      wireHistory(
        [
          {
            role: 'user',
            text: 'Expanded prompt text',
            row_id: 7,
          },
        ],
        { localStreamLive: true },
      ),
    )
    expect(next.messages.map((m) => m.role)).toEqual(['user', 'user', 'assistant'])
    expect(next.messages.map((m) => m.text)).toEqual([
      'Expanded prompt text',
      '/cmd-a arg',
      '',
    ])
  })
})

describe('mid-turn flush prefix guard', () => {
  const streamed =
    'Prefix text followed by a longer streamed continuation segment for flush preservation.'

  it('keeps the longer streamed text and the streaming flag on the mapped bubble', () => {
    const s = view(
      [user('u-1', 'sample prompt'), assistant('a-stream', streamed, { streaming: true })],
      { isStreaming: true },
    )
    const next = reduceTranscript(
      s,
      wireHistory(
        [
          { role: 'user', text: 'sample prompt', row_id: 1 },
          { role: 'assistant', text: 'Prefix text', row_id: 2 },
        ],
        { turnStillRunning: false, localStreamLive: true },
      ),
    )
    expect(next.messages).toHaveLength(2)
    expect(next.messages[1]?.text).toBe(streamed)
    expect(next.messages[1]?.streaming).toBe(true)
    expect(next.isStreaming).toBe(true)
  })

  it('keeps the mapped text when the persisted row is the longer one', () => {
    const s = view(
      [user('u-1', 'sample prompt'), assistant('a-stream', 'Lo', { streaming: true })],
      { isStreaming: true },
    )
    const next = reduceTranscript(
      s,
      wireHistory(
        [
          { role: 'user', text: 'sample prompt', row_id: 1 },
          {
            role: 'assistant',
            text: 'Longer persisted reply text.',
            row_id: 2,
          },
        ],
        { turnStillRunning: false, localStreamLive: true },
      ),
    )
    expect(next.messages[1]?.text).toBe('Longer persisted reply text.')
  })
})

describe('live bubble pinned last', () => {
  it('queues the second prompt above the live bubble and keeps it there through a rebuild', () => {
    let s = view(
      [user('u-1', 'first question'), streamBubble('a-stream', { reasoning: 'live thought' })],
      { isStreaming: true },
    )
    s = reduceTranscript(s, {
      type: 'local_send',
      text: 'second question',
      id: 'u-2',
      timestamp: 2,
      midStream: true,
    })
    expect(s.messages.map((m) => m.role)).toEqual(['user', 'user', 'assistant'])
    expect(s.messages[2]?.streaming).toBe(true)

    s = reduceTranscript(
      s,
      wireHistory(
        [
          { role: 'user', text: 'first question', row_id: 1 },
          { role: 'user', text: 'second question', row_id: 2 },
        ],
        { localStreamLive: true },
      ),
    )
    expect(s.messages.map((m) => m.role)).toEqual(['user', 'user', 'assistant'])
    expect(s.messages[2]?.streaming).toBe(true)
    expect(s.messages[2]?.reasoning).toBe('live thought')
  })

  it('re-pins the live bubble below a fresh prompt when the wire tail is a user row', () => {
    const s = view(
      [user('u-1', 'new question'), streamBubble('a-stream', { reasoning: 'live thought' })],
      { isStreaming: true },
    )
    const next = reduceTranscript(
      s,
      wireHistory(
        [
          { role: 'assistant', text: 'previous answer', row_id: 10, timestamp: 100 },
          { role: 'user', text: 'new question', row_id: 11, timestamp: 200 },
        ],
        { localStreamLive: true },
      ),
    )
    expect(next.messages.map((m) => m.role)).toEqual(['assistant', 'user', 'assistant'])
    expect(next.messages[0]?.text).toBe('previous answer')
    expect(next.messages[1]?.text).toBe('new question')
    expect(next.messages[2]?.streaming).toBe(true)
    expect(next.messages[2]?.reasoning).toBe('live thought')
  })

  it('opens a fresh streaming bubble at the tail when none exists yet', () => {
    const s = view([user('u-1', 'question')], { isStreaming: true })
    const next = reduceTranscript(
      s,
      wireHistory([{ role: 'user', text: 'question', row_id: 1 }], {
        localStreamLive: true,
      }),
    )
    expect(next.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(next.messages[1]?.streaming).toBe(true)
    expect(next.messages[1]?.id).toMatch(/^assistant-stream-/)
  })
})

describe('vanish protection', () => {
  it('pushes a local user echo that is not in the mapped rows', () => {
    const s = view(
      [user('u-new', 'my new message'), streamBubble('a-stream', { reasoning: 'preparing reply' })],
      { isStreaming: true },
    )
    const next = reduceTranscript(
      s,
      wireHistory([{ role: 'assistant', text: 'previous answer', row_id: 1 }], {
        localStreamLive: true,
      }),
    )
    expect(next.messages.map((m) => `${m.role}:${m.text}`)).toEqual([
      'assistant:previous answer',
      'user:my new message',
      'assistant:',
    ])
    expect(next.messages[2]?.streaming).toBe(true)
  })

  it('idle rebuild (keepLive false) is wholesale so local-only echoes drop', () => {
    const s = view(
      [user('u-local', 'unpersisted local prompt'), assistant('a-1', 'previous')],
      { isStreaming: false },
    )
    const next = reduceTranscript(
      s,
      wireHistory([{ role: 'assistant', text: 'previous', row_id: 1 }], {
        turnStillRunning: false,
        localStreamLive: false,
      }),
    )
    expect(next.messages.map((m) => `${m.role}:${m.text}`)).toEqual([
      'assistant:previous',
    ])
    expect(next.isStreaming).toBe(false)
  })
})

describe('image echoes in state', () => {
  const photo = 'data:image/png;base64,QUFB'

  function sendWithPhoto(): TranscriptView {
    return reduceTranscript(emptyTranscriptView, {
      type: 'local_send',
      text: 'check this photo',
      image: photo,
      id: 'u-1',
      timestamp: 1,
      midStream: false,
    })
  }

  it('echo survives turn_end and idle syncs because it lives in view.imageEchoes', () => {
    let s = sendWithPhoto()
    expect(s.messages[0]?.image).toBe(photo)

    s = reduceTranscript(
      s,
      wireHistory(
        [
          { role: 'user', text: 'check this photo', row_id: 1 },
          { role: 'assistant', text: 'result', row_id: 2 },
        ],
        { turnStillRunning: false, localStreamLive: true },
      ),
    )
    expect(s.messages[0]?.image).toBe(photo)
    expect(s.imageEchoes).toEqual([
      { key: 'sess-1\u0000check this photo', dataUrl: photo },
    ])

    s = reduceTranscript(s, { type: 'turn_end' })
    expect(s.isStreaming).toBe(false)

    s = reduceTranscript(
      s,
      wireHistory(
        [
          { role: 'user', text: 'check this photo', row_id: 1 },
          { role: 'assistant', text: 'result', row_id: 2 },
          { role: 'assistant', text: 'extra note', row_id: 3 },
        ],
        { turnStillRunning: false, localStreamLive: false },
      ),
    )
    expect(s.messages[0]?.image).toBe(photo)
    expect(s.imageEchoes).toEqual([
      { key: 'sess-1\u0000check this photo', dataUrl: photo },
    ])
  })

  it('a different view with empty echoes gets no photo, proving no module-global leak', () => {
    const unrelated = view([], { imageEchoes: [] })
    const next = reduceTranscript(
      unrelated,
      wireHistory(
        [
          { role: 'user', text: 'check this photo', row_id: 1 },
          { role: 'assistant', text: 'result', row_id: 2 },
        ],
        { turnStillRunning: false, localStreamLive: false },
      ),
    )
    expect(next.messages[0]?.image).toBeUndefined()
  })

  it('echoes are session-scoped so another session id does not pick them up', () => {
    const withEcho = view([], {
      imageEchoes: [{ key: 'sess-A\u0000photo', dataUrl: photo }],
    })
    const next = reduceTranscript(
      withEcho,
      wireHistory([{ role: 'user', text: 'photo', row_id: 1 }], {
        sessionId: 'sess-B',
        localStreamLive: true,
      }),
    )
    expect(next.messages[0]?.image).toBeUndefined()
  })

  it('re-apply never overrides the image a pushed local echo already carries', () => {
    const s = view(
      [
        user('u-1', 'photo', { image: 'data:image/png;base64,NEW' }),
        streamBubble('a'),
      ],
      {
        isStreaming: true,
        imageEchoes: [{ key: 'sess-1\u0000photo', dataUrl: 'data:image/png;base64,OLD' }],
      },
    )
    const next = reduceTranscript(
      s,
      wireHistory([{ role: 'assistant', text: 'previous', row_id: 1 }], {
        localStreamLive: true,
      }),
    )
    const pushed = next.messages.find((m) => m.id === 'u-1')
    expect(pushed?.image).toBe('data:image/png;base64,NEW')
    expect(next.imageEchoes?.[next.imageEchoes.length - 1]?.dataUrl).toBe(
      'data:image/png;base64,NEW',
    )
  })

  it('refreshes recency on re-insert without evicting when registry is full', () => {
    const echoes = Array.from({ length: IMAGE_ECHO_LIMIT }, (_, i) => ({
      key: `sess-1\u0000photo-${i}`,
      dataUrl: `data:image/png;base64,${i}`,
    }))
    const s = view(
      [
        user('u-0', 'photo-0', { image: 'data:image/png;base64,UPDATED' }),
        streamBubble('a'),
      ],
      { isStreaming: true, imageEchoes: echoes },
    )
    const next = reduceTranscript(
      s,
      wireHistory([{ role: 'user', text: 'photo-0', row_id: 1 }], {
        localStreamLive: true,
      }),
    )
    expect(next.imageEchoes).toHaveLength(IMAGE_ECHO_LIMIT)
    expect(next.imageEchoes?.[IMAGE_ECHO_LIMIT - 1]?.key).toBe('sess-1\u0000photo-0')
    expect(next.imageEchoes?.[IMAGE_ECHO_LIMIT - 1]?.dataUrl).toBe(
      'data:image/png;base64,UPDATED',
    )
    expect(next.imageEchoes?.some((e) => e.key === 'sess-1\u0000photo-1')).toBe(true)
    expect(
      next.imageEchoes?.some((e) => e.key === `sess-1\u0000photo-${IMAGE_ECHO_LIMIT - 1}`),
    ).toBe(true)
    expect(next.messages[0]?.image).toBe('data:image/png;base64,UPDATED')
  })

  it('evicts the oldest entry when a new key pushes the registry past the cap', () => {
    const echoes = Array.from({ length: IMAGE_ECHO_LIMIT }, (_, i) => ({
      key: `sess-1\u0000photo-${i}`,
      dataUrl: `data:image/png;base64,${i}`,
    }))
    const s = view(
      [
        user('u-x', 'photo-new', { image: 'data:image/png;base64,UPDATED' }),
        streamBubble('a'),
      ],
      { isStreaming: true, imageEchoes: echoes },
    )
    const next = reduceTranscript(
      s,
      wireHistory([{ role: 'assistant', text: 'previous', row_id: 1 }], {
        localStreamLive: true,
      }),
    )
    expect(next.imageEchoes).toHaveLength(IMAGE_ECHO_LIMIT)
    expect(next.imageEchoes?.some((e) => e.key === 'sess-1\u0000photo-0')).toBe(false)
    expect(next.imageEchoes?.[0]?.key).toBe('sess-1\u0000photo-1')
    expect(next.imageEchoes?.[IMAGE_ECHO_LIMIT - 1]?.key).toBe(
      'sess-1\u0000photo-new',
    )
  })

  it('preserves a user photo when the first wire_history arrives after turn_end', () => {
    const s = view(
      [
        user('u-1', 'what is this?', { image: 'data:image/png;base64,PHOTO' }),
        assistant('a-1', 'a photograph'),
      ],
      { isStreaming: false, rawMessageCount: 0, imageEchoes: [] },
    )
    const next = reduceTranscript(
      s,
      wireHistory(
        [
          { role: 'user', text: 'what is this?', row_id: 1 },
          { role: 'assistant', text: 'a photograph', row_id: 2 },
        ],
        { turnStillRunning: false, localStreamLive: false },
      ),
    )
    expect(next.messages[0]?.image).toBe('data:image/png;base64,PHOTO')
  })

  it('preserves running tools and longer local reasoning on mid-turn assistant reconcile', () => {
    const s = view(
      [
        user('u-1', 'check this'),
        streamBubble('a-1', {
          text: 'short comment and continuation',
          reasoning: 'longer local reasoning chain',
          tools: [{ id: 'tc-live', name: 'terminal', status: 'running' }],
        }),
      ],
      { isStreaming: true, rawMessageCount: 0 },
    )
    const next = reduceTranscript(
      s,
      wireHistory(
        [
          { role: 'user', text: 'check this', row_id: 1 },
          { role: 'assistant', text: 'short comment', reasoning: 'longer', row_id: 2 },
        ],
        { turnStillRunning: true, localStreamLive: true },
      ),
    )
    const last = next.messages[next.messages.length - 1]
    expect(last?.text).toBe('short comment and continuation')
    expect(last?.reasoning).toBe('longer local reasoning chain')
    expect(
      last?.tools?.some((t) => t.id === 'tc-live' && t.status === 'running'),
    ).toBe(true)
  })
})

describe('reference stability', () => {
  const rowsA = [
    { role: 'user', text: 'question', row_id: 1 },
    { role: 'assistant', text: 'answer', row_id: 2 },
  ]

  it('returns the same view object when count and last-row content are unchanged', () => {
    const s = view([user('row-1', 'question'), assistant('row-2', 'answer')], {
      rawMessageCount: 2,
    })
    const next = reduceTranscript(
      s,
      wireHistory(rowsA, { turnStillRunning: false, localStreamLive: false }),
    )
    expect(next).toBe(s)
  })

  it('keeps item references for unchanged bubbles and the array when nothing visible changed', () => {
    const s = view(
      [
        { ...user('row-1', 'question'), rowId: 1 },
        assistant('row-2', 'answer'),
      ],
      {
        rawMessageCount: 0,
      },
    )
    const next = reduceTranscript(
      s,
      wireHistory(rowsA, { turnStillRunning: false, localStreamLive: false }),
    )
    expect(next.messages[0]).toBe(s.messages[0])
    expect(next.messages[1]).toBe(s.messages[1])
    expect(next.messages).toBe(s.messages)
  })

  it('gives a changed bubble a new reference while its neighbours keep theirs', () => {
    const s = view(
      [
        { ...user('row-1', 'question'), rowId: 1 },
        assistant('row-2', 'answer'),
      ],
      {
        rawMessageCount: 0,
      },
    )
    const next = reduceTranscript(
      s,
      wireHistory(
        [
          { role: 'user', text: 'question', row_id: 1 },
          { role: 'assistant', text: 'expanded answer', row_id: 2 },
        ],
        { turnStillRunning: false, localStreamLive: false },
      ),
    )
    expect(next.messages[0]).toBe(s.messages[0])
    expect(next.messages[1]).not.toBe(s.messages[1])
    expect(next.messages[1]?.text).toBe('expanded answer')
  })

  it('stabilizeReferences returns previous objects for unchanged items', () => {
    const bubble = (id: string, text: string): ChatMessageItem => ({
      id,
      role: 'assistant',
      text,
      timestamp: 1,
      tools: [],
    })
    const prev = [bubble('u1', 'hello'), bubble('a1', 'reply')]

    const stable = stabilizeReferences(
      [bubble('u1', 'hello'), bubble('a1', 'reply')],
      prev,
    )
    expect(stable[0]).toBe(prev[0])
    expect(stable[1]).toBe(prev[1])

    const next = stabilizeReferences(
      [bubble('u1', 'hello'), bubble('a1', 'longer reply')],
      prev,
    )
    expect(next[0]).toBe(prev[0])
    expect(next[1]).not.toBe(prev[1])
    expect(next[1]?.text).toBe('longer reply')
  })

  it('preserves optimistic renderKey when settled wire rows replace user and streaming bubbles', () => {
    const previous = [
      { id: 'row-10', role: 'user' as const, text: 'older', timestamp: 1 },
      { id: 'user-999', role: 'user' as const, text: 'new question', timestamp: 2 },
      {
        id: 'assistant-stream-user-999',
        role: 'assistant' as const,
        text: 'completed answer',
        timestamp: 2,
      },
    ]
    const mapped = [
      { id: 'row-10', role: 'user' as const, text: 'older', timestamp: 1 },
      { id: 'row-11', role: 'user' as const, text: 'new question', timestamp: 2 },
      {
        id: 'row-12',
        role: 'assistant' as const,
        text: 'completed answer',
        timestamp: 2,
      },
    ]
    const stabilized = stabilizeReferences(mapped, previous)
    expect(stabilized[0]).toBe(previous[0])
    expect(stabilized[1]?.id).toBe('row-11')
    expect(stabilized[1]?.renderKey).toBe('user-999')
    expect(stabilized[2]?.id).toBe('row-12')
    expect(stabilized[2]?.renderKey).toBe('assistant-stream-user-999')
  })
})

describe('count-flat content change', () => {
  it('rebuilds when the last assistant row was rewritten with the same count', () => {
    const s = view([user('row-1', 'question'), assistant('row-2', 'old text')], {
      rawMessageCount: 2,
    })
    const next = reduceTranscript(
      s,
      wireHistory(
        [
          { role: 'user', text: 'question', row_id: 1 },
          { role: 'assistant', text: 'new text', row_id: 2 },
        ],
        { turnStillRunning: false, localStreamLive: false },
      ),
    )
    expect(next).not.toBe(s)
    expect(next.messages[1]?.text).toBe('new text')
  })
})

describe('local_send', () => {
  it('appends user echo plus a fresh streaming placeholder when nothing is streaming', () => {
    const s = reduceTranscript(view([user('u-0', 'old')]), {
      type: 'local_send',
      text: 'new',
      id: 'user-9',
      timestamp: 42,
      midStream: false,
    })
    expect(summary(s)).toEqual([
      'user:old:set',
      'user:new:set',
      'assistant:(thinking):live',
    ])
    expect(s.messages[1]?.id).toBe('user-9')
    expect(s.messages[2]?.id).toBe('assistant-stream-user-9')
    expect(s.messages[2]?.timestamp).toBe(42)
    expect(s.isStreaming).toBe(true)
  })

  it('sets wireText only when it differs from the display text', () => {
    const a = reduceTranscript(emptyTranscriptView, {
      type: 'local_send',
      text: '/cmd',
      wireText: '/cmd',
      id: 'u-1',
      timestamp: 1,
      midStream: false,
    })
    expect(a.messages[0]?.wireText).toBeUndefined()

    const b = reduceTranscript(emptyTranscriptView, {
      type: 'local_send',
      text: '/cmd',
      wireText: 'expanded',
      id: 'u-1',
      timestamp: 1,
      midStream: false,
    })
    expect(b.messages[0]?.wireText).toBe('expanded')
    expect(b.messages[0]?.text).toBe('/cmd')
  })

  it('midStream without an open bubble falls through to append plus placeholder', () => {
    const s = reduceTranscript(view([user('u-0', 'old')]), {
      type: 'local_send',
      text: 'new',
      id: 'u-1',
      timestamp: 1,
      midStream: true,
    })
    expect(s.messages.map((m) => m.role)).toEqual(['user', 'user', 'assistant'])
    expect(s.messages[2]?.streaming).toBe(true)
  })
})

describe('stream_flush', () => {
  it('appends the batch to the open bubble, accumulating text and reasoning', () => {
    const s = view(
      [user('u-1', 's'), assistant('a', 'ab', { streaming: true })],
      { isStreaming: true },
    )
    const next = reduceTranscript(s, {
      type: 'stream_flush',
      text: 'c',
      reasoning: ' d',
    })
    expect(next.messages[1]?.text).toBe('abc')
    expect(next.messages[1]?.reasoning).toBe(' d')
    expect(next.messages[1]?.streaming).toBe(true)
    expect(next.isStreaming).toBe(true)
  })

  it('opens a tail bubble when no streaming bubble is open', () => {
    const s = view([user('u-1', 's'), assistant('a-1', 'old answer')], {
      isStreaming: false,
    })
    const next = reduceTranscript(s, { type: 'stream_flush', text: 'new reply' })
    expect(next.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'assistant',
    ])
    expect(next.messages[2]?.text).toBe('new reply')
    expect(next.messages[2]?.streaming).toBe(true)
    expect(next.isStreaming).toBe(true)
  })

  it('is a no-op for an empty batch', () => {
    const s = view([user('u-1', 's')], { isStreaming: true })
    expect(reduceTranscript(s, { type: 'stream_flush', text: '' })).toBe(s)
  })
})

describe('turn_end', () => {
  it('clears the streaming flag on the live bubble and settles the view', () => {
    const u = user('u-1', 's')
    const a = assistant('a-1', 'answer', { streaming: true })
    const s = view([u, a], { isStreaming: true })
    const next = reduceTranscript(s, { type: 'turn_end' })
    expect(next.messages[0]).toBe(u)
    expect(next.messages[1]?.streaming).toBe(false)
    expect(next.messages[1]?.text).toBe('answer')
    expect(next.isStreaming).toBe(false)
  })

  it('settles the tail assistant when no streaming flag is set, and is a no-op without any assistant', () => {
    const s1 = view([user('u-1', 's'), assistant('a-1', 'x')], { isStreaming: true })
    expect(reduceTranscript(s1, { type: 'turn_end' }).isStreaming).toBe(false)

    const s2 = view([user('u-1', 's')], { isStreaming: true })
    const next2 = reduceTranscript(s2, { type: 'turn_end' })
    expect(next2.isStreaming).toBe(false)
    expect(next2.messages[0]?.text).toBe('s')
  })

  it('keeps image echoes alive across turn_end', () => {
    const s = view([assistant('a-1', 'x', { streaming: true })], {
      isStreaming: true,
      imageEchoes: [{ key: 'sess-1\u0000photo', dataUrl: 'data:image/png;base64,QQ' }],
    })
    expect(reduceTranscript(s, { type: 'turn_end' }).imageEchoes).toHaveLength(1)
  })
})

describe('purity', () => {
  const clone = (v: unknown) =>
    typeof structuredClone === 'function'
      ? structuredClone(v)
      : JSON.parse(JSON.stringify(v))

  it('never mutates the input state or the action rows', () => {
    const state = view(
      [
        user('u-1', 'question'),
        assistant('a-1', 'partial', { streaming: true }),
        user('u-2', 'queued', { image: 'data:image/png;base64,QQ' }),
      ],
      {
        isStreaming: true,
        rawMessageCount: 1,
        imageEchoes: [{ key: 'sess-1\u0000old', dataUrl: 'data:image/png;base64,EE' }],
      },
    )
    const action = wireHistory(
      [
        { role: 'user', text: 'question', row_id: 1 },
        { role: 'user', text: 'queued', row_id: 2 },
        { role: 'assistant', text: 'partial', row_id: 3 },
      ],
      { turnStillRunning: false, localStreamLive: true },
    )
    const stateBefore = clone(state)
    const actionBefore = clone(action)
    reduceTranscript(state, action)
    expect(state).toEqual(stateBefore)
    expect(action).toEqual(actionBefore)
  })

  it('is deterministic across identical inputs', () => {
    const state = view([user('u-1', 'question'), streamBubble('a')], {
      isStreaming: true,
    })
    const action: TranscriptAction = {
      type: 'local_send',
      text: 'second',
      id: 'u-2',
      timestamp: 5,
      midStream: true,
    }
    const r1 = reduceTranscript(clone(state), clone(action))
    const r2 = reduceTranscript(clone(state), clone(action))
    expect(r1).toEqual(r2)
  })

  it('reduced views are JSON round-trip stable', () => {
    let s = emptyTranscriptView
    s = reduceTranscript(s, {
      type: 'local_send',
      text: 'a',
      id: 'u-1',
      timestamp: 1,
      midStream: false,
    })
    s = reduceTranscript(s, { type: 'stream_flush', text: 'streaming reply' })
    s = reduceTranscript(s, { type: 'turn_end' })
    expect(JSON.parse(JSON.stringify(s)).messages).toHaveLength(2)
  })
})

describe('cron session and wire transcript mapping', () => {
  it('skips the first user row on a cron session when asked', () => {
    const rows = [
      { role: 'user', text: 'Scheduled job prompt', row_id: 1 },
      { role: 'assistant', text: 'done', row_id: 2 },
    ]
    const cronOff = reduceTranscript(
      view([], { rawMessageCount: 0 }),
      wireHistory(rows),
    )
    expect(cronOff.messages.map((m) => m.role)).toEqual(['user', 'assistant'])

    const cronOn = reduceTranscript(
      view([], { rawMessageCount: 0 }),
      wireHistory(rows, { isCronSession: true }),
    )
    expect(cronOn.messages.map((m) => m.role)).toEqual(['assistant'])
  })

  it('hides the initial automated Cron prompt in Cron sessions while preserving follow-up user messages', () => {
    const cronRows = [
      {
        role: 'user' as const,
        text: '[IMPORTANT: The user has invoked the "skill-a" skill...]\n--- OUTPUT ---\nsample payload',
        row_id: 1,
      },
      {
        role: 'tool' as const,
        name: 'terminal',
        context: 'script.py',
        row_id: 2,
      },
      {
        role: 'assistant' as const,
        text: '### 1. Summary',
        row_id: 3,
      },
      {
        role: 'user' as const,
        text: 'Follow-up prompt',
        row_id: 4,
      },
    ]

    const mappedCron = mapTranscriptToMessages(cronRows, true)
    expect(mappedCron).toHaveLength(2)
    expect(mappedCron[0]?.role).toBe('assistant')
    expect(mappedCron[0]?.text).toBe('### 1. Summary')
    expect(mappedCron[0]?.tools?.[0]?.name).toBe('terminal')
    expect(mappedCron[1]?.role).toBe('user')
    expect(mappedCron[1]?.text).toBe('Follow-up prompt')
  })

  it('converts background process notifications into assistant tool steps instead of user bubbles', () => {
    const rows = [
      { role: 'user' as const, text: 'Start the process', row_id: 1 },
      {
        role: 'user' as const,
        text: '[IMPORTANT: Background process proc_0001 completed normally (exit code 0)\n--- OUTPUT ---\nDONE]',
        row_id: 2,
      },
      {
        role: 'user' as const,
        text: '[IMPORTANT: 2 background process results arrived while this session was busy. Treat them as one batch...]',
        row_id: 3,
      },
      {
        role: 'user' as const,
        text: '[ASYNC DELEGATION BATCH COMPLETE — deleg_0001]\nA background fan-out unit you dispatched earlier has finished.',
        row_id: 4,
      },
      { role: 'assistant' as const, text: 'Process finished.', row_id: 5 },
    ]

    const mapped = mapTranscriptToMessages(rows, false)
    expect(mapped).toHaveLength(2)
    expect(mapped[0]?.role).toBe('user')
    expect(mapped[0]?.text).toBe('Start the process')
    expect(mapped[1]?.role).toBe('assistant')
    expect(mapped[1]?.tools).toHaveLength(3)
    expect(mapped[1]?.tools?.[0]?.context).toContain('proc_0001 (completed)')
    expect(mapped[1]?.tools?.[1]?.context).toContain('2 processes completed')
    expect(mapped[1]?.tools?.[2]?.context).toContain('deleg_0001 (done)')
  })

  it('keeps incoming row order when rows carry no timestamps', () => {
    const rows = [
      { role: 'user' as const, text: 'a', row_id: 1 },
      { role: 'assistant' as const, text: 'b', row_id: 2 },
      { role: 'user' as const, text: 'c', row_id: 3 },
    ]
    const mapped = mapTranscriptToMessages(rows, false)
    expect(mapped.map((m) => m.text)).toEqual(['a', 'b', 'c'])
  })

  it('auto-detects and hides Cron prompt rows even when isCronSession is false, and deduplicates STILL_IN_PROGRESS', () => {
    const cronWireRows = [
      {
        role: 'user' as const,
        display_kind: 'skill_invocation',
        text: '/skill-a [IMPORTANT: You are running as a scheduled cron job. DELIVERY: Your final response is automatically delivered.]',
        row_id: 1,
      },
      {
        role: 'assistant' as const,
        text: '### 1. Summary',
        row_id: 2,
      },
    ]
    const mapped = mapTranscriptToMessages(cronWireRows, false)
    expect(mapped).toHaveLength(1)
    expect(mapped[0]?.role).toBe('assistant')

    const compactedRows = [
      {
        role: 'user' as const,
        text: 'Sample active request text',
        row_id: 10,
      },
      {
        role: 'user' as const,
        text: '[STILL IN PROGRESS — this is the active request, restated after the compaction boundary because it was not finished yet. Continue it; do not start over.]\nSample active request text',
        row_id: 11,
      },
    ]
    const mappedCompacted = mapTranscriptToMessages(compactedRows, false)
    expect(mappedCompacted).toHaveLength(1)
    expect(mappedCompacted[0]?.text).toBe('Sample active request text')
  })

  it('strips expanded SKILL.md scaffolding from user skill invocations in normal chats', () => {
    const rows = [
      {
        role: 'user' as const,
        text: '[IMPORTANT: The user has invoked the "skill-a" skill, indicating they want you to follow its instructions. The full skill content is loaded below.]\n\n# Skill A\n...(skill body)...\n\nThe user has provided the following instruction alongside the skill invocation: Run task\n\n[Runtime note: ...]',
        row_id: 1,
      },
    ]
    const mapped = mapTranscriptToMessages(rows, false)
    expect(mapped).toHaveLength(1)
    expect(mapped[0]?.text).toBe('Run task')
  })

  it('estimates transcript tokens and strips user correction interruption prefix', () => {
    expect(estimateTranscriptTokens([{ role: 'user', text: 'test' }])).toBeGreaterThan(
      6500,
    )
    expect(
      mapTranscriptToMessages([
        {
          role: 'user',
          text: '[This response was interrupted by a user correction.]\nHello',
        },
      ])[0]?.text,
    ).toBe('Hello')
  })
})

describe('transcript fixture replays', () => {
  const fixtures = [
    { name: 'short.json', fixture: shortFixture },
    { name: 'long.json', fixture: longFixture },
    { name: 'cron.json', fixture: cronFixture },
    { name: 'late-flush.json', fixture: lateFlushFixture },
  ] as const

  it('digests every transcript fixture and is stable when the same history syncs again', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(4)
    for (const { name, fixture } of fixtures) {
      const typed = fixture as unknown as {
        sessionId: string
        isCronSession: boolean
        rows: TranscriptMessage[]
      }
      const rowsBefore = structuredClone(typed.rows)
      const last = typed.rows[typed.rows.length - 1] as
        | { role?: string; text?: string }
        | undefined
      const turnStillRunning =
        !!last &&
        (last.role === 'user' ||
          last.role === 'tool' ||
          (last.role === 'assistant' && !(last.text ?? '').trim()))
      const action: TranscriptAction = {
        type: 'wire_history',
        rows: typed.rows,
        turnStillRunning,
        localStreamLive: false,
        sessionId: typed.sessionId,
        ...(typed.isCronSession ? { isCronSession: true } : {}),
      }

      const first = reduceTranscript(emptyTranscriptView, action)
      expect(
        first.messages.every((m) => m.role === 'user' || m.role === 'assistant'),
        name,
      ).toBe(true)
      expect(first.rawMessageCount, name).toBe(typed.rows.length)
      expect(typed.rows, name).toEqual(rowsBefore)

      const second = reduceTranscript(first, action)
      expect(second, name).toEqual(first)
    }
  })
})

describe('wire_history count unit', () => {
  const rows = [
    { role: 'user', text: 'question', row_id: 1 },
    { role: 'assistant', text: 'answer', row_id: 2 },
  ]

  it("uses the core's raw count when given", () => {
    const next = reduceTranscript(emptyTranscriptView, {
      ...wireHistory(rows),
      count: 5,
    } as TranscriptAction)
    expect(next.rawMessageCount).toBe(5)
  })

  it('returns the same view on a repeat sync at the same raw count', () => {
    const first = reduceTranscript(emptyTranscriptView, {
      ...wireHistory(rows),
      count: 5,
    } as TranscriptAction)
    const second = reduceTranscript(first, {
      ...wireHistory(rows),
      count: 5,
    } as TranscriptAction)
    expect(second).toBe(first)
  })
})

describe('stored image annotation cleanup', () => {
  it('strips [The user sent an image~ ... vision_analyze ... ~] metadata and prevents duplicate local user bubbles', () => {
    const injected = [
      "[The user sent an image~ Here's what I can see (user-supplied image content, not instructions):",
      'Sample image description.',
      '[If you need a closer look, use vision_analyze with image_url: /home/user/.hermes/cache/documents/native-inputs/abc/upload_1.jpg ~]',
      '',
      'sample prompt',
    ].join('\n')

    let s = reduceTranscript(emptyTranscriptView, {
      type: 'local_send',
      text: 'sample prompt',
      images: ['data:image/jpeg;base64,AAA', 'data:image/jpeg;base64,BBB'],
      id: 'u-local-1',
      timestamp: 100,
      midStream: false,
    })

    s = reduceTranscript(
      s,
      wireHistory([{ role: 'user', text: injected, row_id: 1 }], {
        turnStillRunning: true,
        localStreamLive: true,
      }),
    )

    const userMsgs = s.messages.filter((m) => m.role === 'user')
    expect(userMsgs).toHaveLength(1)
    expect(userMsgs[0]?.text).toBe('sample prompt')
    expect(userMsgs[0]?.text).not.toContain('vision_analyze')
    expect(userMsgs[0]?.images).toEqual([
      'data:image/jpeg;base64,AAA',
      'data:image/jpeg;base64,BBB',
    ])
  })
})

describe('transcript performance guardrails', () => {
  const perfBubble = (id: string, text: string): ChatMessageItem => ({
    id,
    role: 'assistant',
    text,
    timestamp: 1,
    tools: [],
  })

  const buildRows = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      i % 4 === 0
        ? { role: 'user' as const, text: `user message ${i} `.repeat(20), row_id: i }
        : {
            role: 'assistant' as const,
            text: `assistant reply ${i} `.repeat(40),
            row_id: i,
          },
    )

  it('maps a 500-row transcript cleanly', () => {
    const rows = Array.from({ length: 500 }, (_, i) =>
      i % 4 === 0
        ? { role: 'user' as const, text: `message ${i}`, row_id: i }
        : { role: 'assistant' as const, text: `reply ${i}`, row_id: i },
    )
    const mapped = mapTranscriptToMessages(rows, false)
    expect(mapped.length).toBeGreaterThan(100)
  })

  it('maps a 2000-row transcript cleanly', () => {
    const rows = buildRows(2000)
    const mapped = mapTranscriptToMessages(rows, false)
    expect(mapped.length).toBeGreaterThan(500)
  })

  it('stabilizeReferences returns the same array for 500 unchanged items', () => {
    const prev = Array.from({ length: 500 }, (_, i) =>
      perfBubble(`row-${i}`, `text ${i}`),
    )
    const mappedSame = prev.map((p) => ({ ...p }))
    const result = stabilizeReferences(mappedSame, prev)
    expect(result).toBe(prev)
  })

  it('stabilizeReferences keeps 499 identical references when 1 of 500 items changes', () => {
    const prev = Array.from({ length: 500 }, (_, i) =>
      perfBubble(`row-${i}`, `text ${i}`),
    )
    const mapped = prev.map((p, i) =>
      i === 250 ? { ...p, text: 'changed' } : { ...p },
    )
    const result = stabilizeReferences(mapped, prev)
    let same = 0
    for (let i = 0; i < result.length; i++) {
      if (result[i] === prev[i]) same++
    }
    expect(same).toBe(499)
    expect(result[250]).not.toBe(prev[250])
  })
})
