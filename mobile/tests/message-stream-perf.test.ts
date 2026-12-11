import { describe, expect, test } from 'vitest'
import {
  parseProseUnits,
  stabilizeProseUnits,
  type ProseParseCache,
  type ProseUnit,
} from '../src/core/markdown'

// Performance regression check for incremental prose unit stabilization:
// MessageBubble re-parses the accumulated text on each 150ms flush, while
// stabilizeProseUnits hands back the same unit objects for settled lines so
// memoized ProseLine renders only the tail.

const LINE = (i: number) =>
  `line ${i}: **bold** emphasis, \`code\` span and [${(i % 5) + 1}] reference streaming reply ${i}`

describe('streaming prose render guard rails (identity fences, not benchmarks)', () => {
  test('200-line stream: every flush keeps settled unit identities and only the tail is new', () => {
    const totalLines = 200
    let text = ''
    let units: ProseUnit[] = []

    for (let i = 0; i < totalLines; i++) {
      const prev = units
      text += `${LINE(i)}\n`
      units = stabilizeProseUnits(prev, parseProseUnits(text))
      const changed = units.filter((u, idx) => u !== prev[idx]).length
      expect(changed, `flush ${i}`).toBe(1)
    }
    expect(units).toHaveLength(totalLines)

    const finalText = `${text}${LINE(totalLines)}`
    const finalUnits = stabilizeProseUnits(units, parseProseUnits(finalText))
    let carried = 0
    let fresh = 0
    for (let i = 0; i < finalUnits.length; i++) {
      if (finalUnits[i] === units[i]) carried++
      else fresh++
    }
    expect(finalUnits).toHaveLength(totalLines + 1)
    expect(carried).toBe(totalLines)
    expect(fresh).toBe(1)
  })

  test('a settled (non-streaming) re-render reuses every unit object', () => {
    const text = Array.from({ length: 120 }, (_, i) => LINE(i)).join('\n')
    const first = stabilizeProseUnits([], parseProseUnits(text))
    const second = stabilizeProseUnits(first, parseProseUnits(text))
    expect(second).toHaveLength(first.length)
    expect(second.every((u, i) => u === first[i])).toBe(true)
  })

  test('mixed markdown keeps the guarantee: heading/bullet/table/code lines stabilize too', () => {
    const parts = [
      '## Heading',
      '- item **one**',
      '- item two',
      '',
      '| a | b |',
      '| --- | --- |',
      '| 1 | 2 |',
      'closing paragraph',
    ]
    let text = ''
    let units: ProseUnit[] = []
    for (const part of parts) {
      const prev = units
      text += `${part}\n`
      units = stabilizeProseUnits(prev, parseProseUnits(text))
      expect(
        units.filter((u, idx) => u !== prev[idx]).length,
        `after "${part}"`,
      ).toBeLessThanOrEqual(2)
    }
    expect(units.some((u) => u.kind === 'table')).toBe(true)
    expect(units.filter((u) => u.kind === 'line').length).toBeGreaterThan(0)

    const withCode = `${text}\`\`\`ts\nconst x = 1\n\`\`\`\n`
    const codeUnits = stabilizeProseUnits(units, parseProseUnits(withCode))
    const restructured = codeUnits.filter((u, idx) => u !== units[idx]).length
    expect(restructured).toBeLessThanOrEqual(2)
    expect(codeUnits.some((u) => u.kind === 'code')).toBe(true)
  })

  test('incremental ProseParseCache caches settled code fences and parses open fence before first newline', () => {
    const cache: ProseParseCache = {
      settledPrefix: '',
      settledUnits: [],
      settledBlockCount: 0,
    }
    const openHeaderOnly = 'Intro\n```python'
    const firstUnits = parseProseUnits(openHeaderOnly, cache)
    expect(firstUnits.at(-1)).toMatchObject({
      kind: 'code',
      lang: 'python',
      content: '',
    })

    const closedFirstBlock = 'Intro\n```python\nprint(1)\n```\nFollowing line'
    const secondUnits = parseProseUnits(closedFirstBlock, cache)
    expect(cache.settledPrefix).toBe('Intro\n```python\nprint(1)\n```')
    expect(cache.settledBlockCount).toBe(2)

    const grownTail = `${closedFirstBlock}\nExtra line`
    const thirdUnits = stabilizeProseUnits(
      secondUnits,
      parseProseUnits(grownTail, cache),
    )
    expect(thirdUnits[0]).toBe(secondUnits[0])
    expect(thirdUnits[1]).toBe(secondUnits[1])
    expect(thirdUnits[2]).toBe(secondUnits[2])
    expect(thirdUnits).toHaveLength(4)
  })

  test('incremental cache never duplicates a second closed code block or settles EOF fences early', () => {
    const cache: ProseParseCache = {
      settledPrefix: '',
      settledUnits: [],
      settledBlockCount: 0,
    }
    const flush1 = '```js\na\n```\n```py\nb'
    const u1 = parseProseUnits(flush1, cache)
    expect(u1.map((u) => `${u.kind}:${u.key}`)).toEqual(['code:code-0', 'code:code-1'])

    const flush2 = '```js\na\n```\n```py\nb\n```\ndone'
    const u2 = parseProseUnits(flush2, cache)
    expect(u2.map((u) => `${u.kind}:${u.key}`)).toEqual([
      'code:code-0',
      'code:code-1',
      'line:b2-s0-l0',
    ])

    // Closing fence at EOF without trailing newline must not settle prematurely.
    const eofCache: ProseParseCache = {
      settledPrefix: '',
      settledUnits: [],
      settledBlockCount: 0,
    }
    const partial = '```js\nlet x = 1\n```'
    parseProseUnits(partial, eofCache)
    expect(eofCache.settledPrefix).toBe('')
    const extended = '```js\nlet x = 1\n```not-a-close\n```\nafter'
    const resolved = parseProseUnits(extended, eofCache)
    expect(resolved[0]).toMatchObject({
      kind: 'code',
      content: 'let x = 1\n```not-a-close',
    })
  })

  test('4-backtick and tilde fences keep inner 3-backtick code blocks intact', () => {
    const inner = '# Hermes Connect\n\n```bash\nhermes mobile\n```\n\n```text\na -> b\n```'
    const doc = `\`\`\`\`markdown\n${inner}\n\`\`\`\``
    const units = parseProseUnits(doc)
    expect(units).toHaveLength(1)
    expect(units[0]).toMatchObject({
      kind: 'code',
      lang: 'markdown',
      content: inner,
    })

    const tildeDoc = `Before\n~~~markdown\n${inner}\n~~~\nAfter`
    const tildeUnits = parseProseUnits(tildeDoc)
    expect(tildeUnits.map((u) => u.kind)).toEqual(['line', 'code', 'line'])
    expect(tildeUnits[1]).toMatchObject({
      kind: 'code',
      lang: 'markdown',
      content: inner,
    })
  })
})
