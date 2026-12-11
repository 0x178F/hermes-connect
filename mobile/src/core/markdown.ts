interface ProseBlock {
  type: 'code' | 'text'
  lang?: string
  content: string
}

export type TableAlignment = 'left' | 'center' | 'right'

type SegmentBlock =
  | { type: 'lines'; lines: string[] }
  | {
      type: 'table'
      headers: string[]
      alignments: TableAlignment[]
      rows: string[][]
    }

export type ProseUnit =
  | { kind: 'code'; key: string; block: number; lang: string; content: string }
  | {
      kind: 'table'
      key: string
      block: number
      headers: string[]
      alignments: TableAlignment[]
      rows: string[][]
    }
  | { kind: 'blockquote'; key: string; block: number; lines: string[] }
  | { kind: 'line'; key: string; block: number; line: string }

const STRIP_INLINE_RE =
  /<br\s*\/?>|``((?:[^`]|`(?!`))+?)``|`([^`]+)`|\[([^\]]+)\]\(((?:[^\s()]|\([^\s()]*\))+)\)|\*\*\*([\s\S]+?)\*\*\*|\*\*([\s\S]+?)\*\*|(?<!\w)__([^_\n]+?)__(?!\w)|~~([^~\n]+?)~~|\*([^*\n]+?)\*|(?<!\w)_([^_\n]+?)_(?!\w)/gi

export function stripInlineMarkdown(text: string): string {
  return text.replace(
    STRIP_INLINE_RE,
    (
      match,
      doubleCode: string | undefined,
      code: string | undefined,
      linkLabel: string | undefined,
      _linkUrl: string | undefined,
      boldItalic: string | undefined,
      bold: string | undefined,
      boldUnder: string | undefined,
      strike: string | undefined,
      italic: string | undefined,
      italicUnder: string | undefined,
    ) => {
      if (doubleCode !== undefined) {
        return doubleCode.length >= 2 &&
          doubleCode.startsWith(' ') &&
          doubleCode.endsWith(' ') &&
          doubleCode.trim().length > 0
          ? doubleCode.slice(1, -1)
          : doubleCode
      }
      if (code !== undefined) return code
      if (linkLabel !== undefined) return stripInlineMarkdown(linkLabel)
      const inner = boldItalic ?? bold ?? boldUnder ?? strike ?? italic ?? italicUnder
      if (inner !== undefined) return stripInlineMarkdown(inner)
      if (/^<br/i.test(match)) return '\n'
      return match
    },
  )
}

const OPEN_FENCE_RE = /^[ ]{0,3}(`{3,}|~{3,})([^\n]*)$/
const CLOSE_FENCE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/

function parseProseBlocksWithCutoff(raw: string): {
  blocks: ProseBlock[]
  settledOffset: number
  settledBlockCount: number
} {
  if (!raw.includes('```') && !raw.includes('~~~')) {
    const trimmed = raw.trim()
    return {
      blocks: trimmed ? [{ type: 'text', content: trimmed }] : [],
      settledOffset: 0,
      settledBlockCount: 0,
    }
  }

  const blocks: ProseBlock[] = []
  let settledOffset = 0
  let settledBlockCount = 0
  let textStart = 0
  let openFence: {
    char: string
    len: number
    lang: string
    contentStart: number
  } | null = null

  let pos = 0
  while (pos <= raw.length) {
    const nlIdx = raw.indexOf('\n', pos)
    const lineEnd = nlIdx === -1 ? raw.length : nlIdx
    const nextPos = nlIdx === -1 ? raw.length + 1 : nlIdx + 1
    const line = raw.slice(pos, lineEnd).replace(/\r$/, '')

    if (!openFence) {
      const m = OPEN_FENCE_RE.exec(line)
      if (m) {
        const fence = m[1]!
        const info = (m[2] ?? '').trim()
        // CommonMark §4.5: backtick fence info strings cannot contain backticks.
        if (fence[0] !== '`' || !info.includes('`')) {
          if (pos > textStart) {
            const textChunk = raw.slice(textStart, pos).trim()
            if (textChunk) {
              blocks.push({ type: 'text', content: textChunk })
            }
          }
          const langToken = info.split(/\s+/)[0] ?? ''
          openFence = {
            char: fence[0]!,
            len: fence.length,
            lang: langToken || 'code',
            contentStart: nlIdx === -1 ? raw.length : nlIdx + 1,
          }
        }
      }
    } else {
      const m = CLOSE_FENCE_RE.exec(line)
      if (m && m[1]![0] === openFence.char && m[1]!.length >= openFence.len) {
        blocks.push({
          type: 'code',
          lang: openFence.lang,
          content: raw.slice(openFence.contentStart, pos).replace(/\r?\n$/, ''),
        })
        // Only settle once a newline terminates the closing fence line; at EOF a
        // later streaming chunk could extend "```" into "````" or "```info".
        if (nlIdx !== -1) {
          settledOffset = lineEnd
          settledBlockCount = blocks.length
        }
        openFence = null
        textStart = nextPos
      }
    }

    if (nlIdx === -1) break
    pos = nextPos
  }

  if (openFence) {
    blocks.push({
      type: 'code',
      lang: openFence.lang,
      content: raw.slice(openFence.contentStart).replace(/\r?\n$/, ''),
    })
  } else if (textStart < raw.length) {
    const tail = raw.slice(textStart).trim()
    if (tail) {
      blocks.push({ type: 'text', content: tail })
    }
  }

  return { blocks, settledOffset, settledBlockCount }
}

const EMPTY_CITATIONS: Record<string, string> = Object.freeze({})

export function extractCitationMap(raw: string): Record<string, string> {
  if (!raw.includes('http://') && !raw.includes('https://')) {
    return EMPTY_CITATIONS
  }
  if (!raw.includes(']:') && !raw.includes('] http')) {
    return EMPTY_CITATIONS
  }
  const map: Record<string, string> = {}
  let found = false
  for (const line of raw.split('\n')) {
    const m = /^\s*\[(\d+)\]:?\s+(https?:\/\/\S+)/.exec(line.trim())
    if (m && m[1] && m[2]) {
      map[m[1]] = m[2]
      found = true
    }
  }
  return found ? map : EMPTY_CITATIONS
}

function splitTableCells(rowLine: string): string[] {
  let trimmed = rowLine.trim()
  if (trimmed.startsWith('|')) {
    trimmed = trimmed.slice(1)
  }
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) {
    trimmed = trimmed.slice(0, -1)
  }

  const cells: string[] = []
  let current = ''
  let codeTickCount = 0

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i++
      continue
    }
    if (ch === '`') {
      let run = 1
      while (i + run < trimmed.length && trimmed[i + run] === '`') {
        run++
      }
      current += trimmed.slice(i, i + run)
      if (codeTickCount === 0) {
        codeTickCount = run
      } else if (codeTickCount === run) {
        codeTickCount = 0
      }
      i += run - 1
      continue
    }
    if (ch === '|' && codeTickCount === 0) {
      cells.push(current.trim().replace(/<br\s*\/?>/gi, '\n'))
      current = ''
      continue
    }
    current += ch
  }

  cells.push(current.trim().replace(/<br\s*\/?>/gi, '\n'))
  return cells
}

function parseTableAlignments(separatorLine: string): TableAlignment[] | null {
  const t = separatorLine.trim()
  if (!t.includes('|') || !t.includes('-')) return null
  const cells = splitTableCells(t)
  if (cells.length === 0) return null
  const alignments: TableAlignment[] = []
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) return null
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    alignments.push(left && right ? 'center' : right ? 'right' : 'left')
  }
  return alignments
}

function isTableSeparator(line: string): boolean {
  return parseTableAlignments(line) !== null
}

function segmentLinesAndTables(content: string): SegmentBlock[] {
  const rawLines = content.split('\n')
  if (!content.includes('|')) {
    return rawLines.length > 0 ? [{ type: 'lines', lines: rawLines }] : []
  }
  const segments: SegmentBlock[] = []
  let currentLines: string[] = []
  let i = 0

  while (i < rawLines.length) {
    const line = rawLines[i] ?? ''
    const nextLine = rawLines[i + 1] ?? ''
    const alignments = line.includes('|') ? parseTableAlignments(nextLine) : null

    if (alignments && splitTableCells(line).length === alignments.length) {
      if (currentLines.length > 0) {
        segments.push({ type: 'lines', lines: currentLines })
        currentLines = []
      }
      const headers = splitTableCells(line)
      const rows: string[][] = []
      i += 2
      while (i < rawLines.length) {
        const rLine = (rawLines[i] ?? '').trim()
        if (!rLine || !rLine.includes('|')) break
        if (!isTableSeparator(rLine)) {
          rows.push(splitTableCells(rLine))
        }
        i++
      }
      segments.push({ type: 'table', headers, alignments, rows })
      continue
    }

    currentLines.push(line)
    i++
  }

  if (currentLines.length > 0) {
    segments.push({ type: 'lines', lines: currentLines })
  }

  return segments
}

function blocksToUnits(blocks: ProseBlock[], startBlockIdx = 0): ProseUnit[] {
  const units: ProseUnit[] = []
  blocks.forEach((block, offset) => {
    const bIdx = startBlockIdx + offset
    if (block.type === 'code') {
      units.push({
        kind: 'code',
        key: `code-${bIdx}`,
        block: bIdx,
        lang: block.lang ?? 'code',
        content: block.content,
      })
      return
    }
    segmentLinesAndTables(block.content).forEach((seg, sIdx) => {
      if (seg.type === 'table') {
        units.push({
          kind: 'table',
          key: `tbl-${bIdx}-${sIdx}`,
          block: bIdx,
          headers: seg.headers,
          alignments: seg.alignments,
          rows: seg.rows,
        })
      } else {
        let lIdx = 0
        while (lIdx < seg.lines.length) {
          const line = seg.lines[lIdx]!
          if (line.trim().startsWith('>')) {
            const startIdx = lIdx
            const quoteLines: string[] = []
            while (lIdx < seg.lines.length && seg.lines[lIdx]!.trim().startsWith('>')) {
              quoteLines.push(seg.lines[lIdx]!.trim().replace(/^>\s?/, ''))
              lIdx++
            }
            units.push({
              kind: 'blockquote',
              key: `bq-${bIdx}-${sIdx}-${startIdx}`,
              block: bIdx,
              lines: quoteLines,
            })
            continue
          }
          units.push({
            kind: 'line',
            key: `b${bIdx}-s${sIdx}-l${lIdx}`,
            block: bIdx,
            line,
          })
          lIdx++
        }
      }
    })
  })
  return units
}

export interface ProseParseCache {
  settledPrefix: string
  settledUnits: ProseUnit[]
  settledBlockCount: number
}

export function parseProseUnits(
  text: string,
  cache?: ProseParseCache,
): ProseUnit[] {
  if (
    cache &&
    cache.settledPrefix.length > 0 &&
    text.startsWith(cache.settledPrefix)
  ) {
    const tailText = text.slice(cache.settledPrefix.length)
    const { blocks, settledOffset, settledBlockCount } =
      parseProseBlocksWithCutoff(tailText)
    if (settledOffset > 0) {
      const newlySettledUnits = blocksToUnits(
        blocks.slice(0, settledBlockCount),
        cache.settledBlockCount,
      )
      const unsettledTailUnits = blocksToUnits(
        blocks.slice(settledBlockCount),
        cache.settledBlockCount + settledBlockCount,
      )
      cache.settledPrefix = text.slice(
        0,
        cache.settledPrefix.length + settledOffset,
      )
      cache.settledUnits = [...cache.settledUnits, ...newlySettledUnits]
      cache.settledBlockCount += settledBlockCount
      return [...cache.settledUnits, ...unsettledTailUnits]
    }
    const tailUnits = blocksToUnits(blocks, cache.settledBlockCount)
    return [...cache.settledUnits, ...tailUnits]
  }

  const { blocks, settledOffset, settledBlockCount } =
    parseProseBlocksWithCutoff(text)
  const units = blocksToUnits(blocks, 0)
  if (cache) {
    if (settledOffset > 0) {
      cache.settledPrefix = text.slice(0, settledOffset)
      cache.settledUnits = blocksToUnits(blocks.slice(0, settledBlockCount), 0)
      cache.settledBlockCount = settledBlockCount
    } else {
      cache.settledPrefix = ''
      cache.settledUnits = []
      cache.settledBlockCount = 0
    }
  }
  return units
}

export function proseUnitEqual(a: ProseUnit, b: ProseUnit): boolean {
  if (a === b) return true
  if (a.kind !== b.kind || a.key !== b.key) return false
  if (a.kind === 'code' && b.kind === 'code') {
    return a.lang === b.lang && a.content === b.content
  }
  if (a.kind === 'table' && b.kind === 'table') {
    if (
      a.headers.length !== b.headers.length ||
      !a.headers.every((h, i) => h === b.headers[i])
    ) {
      return false
    }
    if (
      a.alignments.length !== b.alignments.length ||
      !a.alignments.every((al, i) => al === b.alignments[i])
    ) {
      return false
    }
    if (a.rows.length !== b.rows.length) return false
    return a.rows.every(
      (row, r) =>
        row.length === b.rows[r]!.length &&
        row.every((c, ci) => c === b.rows[r]![ci]),
    )
  }
  if (a.kind === 'blockquote' && b.kind === 'blockquote') {
    return (
      a.lines.length === b.lines.length &&
      a.lines.every((line, i) => line === b.lines[i])
    )
  }
  if (a.kind === 'line' && b.kind === 'line') {
    return a.line === b.line
  }
  return false
}

export function stabilizeProseUnits(
  prev: ProseUnit[],
  next: ProseUnit[],
): ProseUnit[] {
  if (prev.length === 0) return next
  const stabilized = next.slice()
  const shared = Math.min(prev.length, next.length)
  for (let i = 0; i < shared; i++) {
    const before = prev[i]!
    if (proseUnitEqual(before, stabilized[i]!)) {
      stabilized[i] = before
    }
  }
  return stabilized
}

export function citationsEqual(
  a: Record<string, string>,
  b: Record<string, string>,
): boolean {
  if (a === b) return true
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  return aKeys.every((k) => b[k] === a[k])
}
