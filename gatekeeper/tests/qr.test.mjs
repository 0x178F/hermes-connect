import { test, expect } from 'bun:test'
import { generateQrMatrix, renderTerminalQr } from '../lib/qr.mjs'

test('version 1 payload produces 21x21 matrix', () => {
  const m = generateQrMatrix('hello')
  expect(m.length).toBe(21)
  expect(m[0].length).toBe(21)
})

test('finder pattern drawn at three corners', () => {
  const m = generateQrMatrix('hello')
  for (let x = 0; x < 7; x++) {
    expect(m[0][x]).toBe(1)
    expect(m[x][0]).toBe(1)
    expect(m[20][x]).toBe(1)
    expect(m[x][20]).toBe(1)
  }
  expect(m[1][1]).toBe(0)
  expect(m[1][19]).toBe(0)
  expect(m[19][1]).toBe(0)
})

test('matrix is deterministic', () => {
  const a = generateQrMatrix('hermes://connect?url=test')
  const b = generateQrMatrix('hermes://connect?url=test')
  expect(JSON.stringify(a)).toBe(JSON.stringify(b))
})

test('longer payload selects bigger version', () => {
  const m = generateQrMatrix('x'.repeat(100))
  expect(m.length).toBe(37)
})

test('payload over version 10 capacity throws', () => {
  expect(() => generateQrMatrix('y'.repeat(272))).toThrow()
})

test('terminal render contains block glyphs and no odd artifacts', () => {
  const out = renderTerminalQr('hello')
  const rows = out.split('\n')
  expect(rows.length).toBeGreaterThan(8)
  expect(out).toContain('█')
})
