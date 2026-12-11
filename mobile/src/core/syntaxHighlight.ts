type SyntaxTokenKind =
  | 'plain'
  | 'keyword'
  | 'string'
  | 'function'
  | 'number'
  | 'comment'

interface SyntaxToken {
  kind: SyntaxTokenKind
  text: string
}

const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
  'def', 'default', 'defer', 'do', 'elif', 'else', 'enum', 'export', 'extends',
  'false', 'finally', 'fn', 'for', 'from', 'func', 'function', 'guard', 'if',
  'impl', 'import', 'in', 'interface', 'is', 'let', 'match', 'mut', 'new',
  'nil', 'None', 'not', 'null', 'or', 'package', 'private', 'pub', 'public',
  'raise', 'return', 'select', 'self', 'Self', 'static', 'struct', 'super',
  'switch', 'this', 'throw', 'trait', 'true', 'True', 'False', 'try', 'type',
  'typeof', 'undefined', 'use', 'val', 'var', 'void', 'where', 'while', 'with',
  'yield', 'SELECT', 'FROM', 'WHERE', 'JOIN', 'INSERT', 'UPDATE', 'DELETE',
])

const TOKEN_RE =
  /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b|<\/?[A-Z][A-Za-z0-9_]*|\b[A-Za-z_$][A-Za-z0-9_$]*(?=\s*\()|\b[A-Za-z_$][A-Za-z0-9_$]*\b)/g

const MAX_HIGHLIGHT_CHARS = 8000

/** Blocks over 8 KB render plain to bound render cost. */
export function tokenizeCode(code: string, lang = ''): SyntaxToken[] {
  if (!code || code.length > MAX_HIGHLIGHT_CHARS) {
    return [{ kind: 'plain', text: code }]
  }
  const normalizedLang = lang.trim().toLowerCase()
  if (normalizedLang === 'text' || normalizedLang === 'txt' || normalizedLang === 'plain') {
    return [{ kind: 'plain', text: code }]
  }

  const out: SyntaxToken[] = []
  let lastIndex = 0
  TOKEN_RE.lastIndex = 0

  let match: RegExpExecArray | null
  while ((match = TOKEN_RE.exec(code)) !== null) {
    if (match.index > lastIndex) {
      out.push({ kind: 'plain', text: code.slice(lastIndex, match.index) })
    }
    const raw = match[0]
    let kind: SyntaxTokenKind = 'plain'
    if (raw.startsWith('//') || raw.startsWith('/*') || raw.startsWith('#')) {
      kind = 'comment'
    } else if (raw.startsWith('"') || raw.startsWith("'") || raw.startsWith('`')) {
      kind = 'string'
    } else if (/^\d/.test(raw)) {
      kind = 'number'
    } else if (raw.startsWith('<')) {
      const prefix = raw.startsWith('</') ? '</' : '<'
      out.push({ kind: 'plain', text: prefix })
      out.push({ kind: 'function', text: raw.slice(prefix.length) })
      lastIndex = match.index + raw.length
      continue
    } else if (KEYWORDS.has(raw)) {
      kind = 'keyword'
    } else if (code[match.index + raw.length] === '(' || /^\s*\(/.test(code.slice(match.index + raw.length, match.index + raw.length + 4))) {
      kind = 'function'
    }
    out.push({ kind, text: raw })
    lastIndex = match.index + raw.length
  }

  if (lastIndex < code.length) {
    out.push({ kind: 'plain', text: code.slice(lastIndex) })
  }
  return out
}

export type DiffLineKind = 'add' | 'del' | 'hunk' | 'meta' | 'context'

interface DiffLine {
  kind: DiffLineKind
  text: string
}

const MAX_DIFF_LINES = 400
const MAX_DIFF_CHARS = 24_000

const DIFF_LANGS = new Set(['diff', 'patch'])
const PLAIN_LANGS = new Set(['', 'code', 'text', 'txt'])
const UNIFIED_DIFF_RE = /^(?:diff --git |@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/m
const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/
const DIFF_FILE_HEADER_RE = /^(?:---|\+\+\+) (?:\S|\/dev\/null)/

export function isDiffBlock(lang: string, content: string): boolean {
  const normalized = lang.trim().toLowerCase()
  if (DIFF_LANGS.has(normalized)) return true
  if (!PLAIN_LANGS.has(normalized)) return false
  return UNIFIED_DIFF_RE.test(content)
}

export function isOversizedDiff(content: string): boolean {
  if (content.length > MAX_DIFF_CHARS) return true
  let newlines = 0
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) {
      newlines++
      if (newlines >= MAX_DIFF_LINES) return true
    }
  }
  return false
}

function classifyDiffLine(line: string, inHunk: boolean): DiffLineKind {
  if (line.startsWith('\\ ')) return 'meta'
  if (!inHunk) {
    if (
      line.startsWith('index ') ||
      line.startsWith('new file mode ') ||
      line.startsWith('deleted file mode ') ||
      line.startsWith('old mode ') ||
      line.startsWith('new mode ') ||
      line.startsWith('rename from ') ||
      line.startsWith('rename to ') ||
      DIFF_FILE_HEADER_RE.test(line)
    ) {
      return 'meta'
    }
  }
  if (line.startsWith('+')) return 'add'
  if (line.startsWith('-')) return 'del'
  return 'context'
}

export function parseDiffLines(content: string): DiffLine[] {
  const rawLines = content.split(/\r?\n/)
  const out: DiffLine[] = new Array(rawLines.length)
  let inHunk = false
  for (let i = 0; i < rawLines.length; i++) {
    const text = rawLines[i] ?? ''
    if (text.startsWith('diff --git ')) {
      inHunk = false
      out[i] = { kind: 'meta', text }
      continue
    }
    if (HUNK_HEADER_RE.test(text)) {
      inHunk = true
      out[i] = { kind: 'hunk', text }
      continue
    }
    const kind = classifyDiffLine(text, inHunk)
    out[i] = { kind, text }
  }
  return out
}
