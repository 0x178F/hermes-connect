import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot } from 'test-renderer'

const gestureLog = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; args: unknown[] }>,
}))

vi.mock('react-native', () => ({
  Image: 'Image',
  Linking: { openURL: vi.fn() },
  Modal: 'Modal',
  Platform: { OS: 'ios', select: (c: { ios?: unknown; default?: unknown }) => c.ios ?? c.default },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  Share: { share: vi.fn() },
  StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1, absoluteFill: {} },
  Text: 'Text',
  View: 'View',
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}))
vi.mock('react-native-gesture-handler', () => ({
  Gesture: {
    Native: () => {
      const record = { kind: 'native' }
      const proxy: Record<string, unknown> = new Proxy(record, {
        get(target, prop: string) {
          if (prop in target) return target[prop as keyof typeof target]
          return (...args: unknown[]) => {
            gestureLog.calls.push({ method: prop, args })
            return proxy
          }
        },
      })
      return proxy
    },
  },
  GestureDetector: 'GestureDetector',
}))
vi.mock('react-native-safe-area-context', async () => {
  const { createContext } = await import('react')
  return { SafeAreaInsetsContext: createContext({ top: 0, bottom: 0, left: 0, right: 0 }) }
})
vi.mock('@expo/vector-icons/Feather', () => ({ default: 'Feather' }))
vi.mock('@/components/media/AudioPlayer', () => ({ AudioPlayer: 'AudioPlayer' }))
vi.mock('@/components/media/FilePreviewCard', () => ({ FilePreviewCard: 'FilePreviewCard' }))
vi.mock('@/components/media/PreviewImage', () => ({ PreviewImage: 'PreviewImage' }))
vi.mock('@/components/media/VideoPreviewCard', () => ({ VideoPreviewCard: 'VideoPreviewCard' }))
vi.mock('@/core/i18n', () => ({ useTranslation: () => ({ t: (k: string) => k }) }))
vi.mock('@/core/i18n/translate', () => ({ translate: (k: string) => k }))
vi.mock('@/core/media/shareMedia', () => ({ shareLocalMediaFile: vi.fn() }))
vi.mock('@/store/useSettingsStore', () => ({
  useSettingsStore: (select: (s: { gatewayUrl: string }) => unknown) =>
    select({ gatewayUrl: 'https://example.test' }),
}))

import { ChatDrawerPanGestureContext } from '../src/components/chat/ChatGestureContext'
import {
  computeTableColumnWidths,
  FormattedProse,
} from '../src/components/chat/MarkdownProse'
import { THEME_PALETTES } from '../src/core/theme/tokens'

function flattenText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(flattenText).join('')
  if (node && typeof node === 'object' && 'children' in node) {
    return flattenText((node as { children: unknown[] }).children)
  }
  return ''
}

describe('FormattedProse markdown rendering', () => {
  let root: ReturnType<typeof createRoot>

  beforeEach(() => {
    root = createRoot()
  })

  afterEach(async () => {
    await act(async () => root.unmount())
  })

  it('renders headings H1–H4, relative links, GFM inline styles, task lists, and horizontal code scroll', async () => {
    const md = [
      '# Title H1',
      '## Section H2',
      '### Sub H3',
      '#### Minor H4',
      '',
      'See [doc.md](doc.md) and [Link](https://example.com) with `**literal**`, ``foo ` bar``, ~~old~~, ***both***, *see `code`*, _emph_, snake_case_var, and https://example.com/docs.',
      '',
      '- [x] Done task',
      '+ [ ] Open task',
      '+ Plus bullet',
      '',
      'Col A | Col B',
      '--- | ---',
      'a\\|1 | b2',
      '',
      '```text',
      'Node A <── link ──> Node B <── link ──> Node C',
      '```',
    ].join('\n')

    await act(async () =>
      root.render(<FormattedProse text={md} palette={THEME_PALETTES.dark} />),
    )

    const texts = root.container.queryAll((n) => n.type === 'Text').map((n) => flattenText(n))
    expect(texts.join('\n')).not.toContain('#### Minor H4')
    expect(texts.join('\n')).not.toContain('(doc.md)')
    expect(texts.join('\n')).not.toContain('~~old~~')
    expect(texts.join('\n')).not.toContain('***both***')
    expect(texts.join('\n')).not.toContain('*see')
    expect(texts).toContain('Title H1')
    expect(texts).toContain('Minor H4')
    expect(texts).toContain('doc.md')
    expect(texts).toContain('**literal**')
    expect(texts).toContain('foo ` bar')
    expect(texts).toContain('https://example.com/docs')
    expect(texts).toContain('a|1')
    expect(texts).toContain('Plus bullet')
    expect(texts.join(' ')).toContain('snake_case_var')

    const icons = root.container.queryAll((n) => n.type === 'Feather').map((n) => n.props.name)
    expect(icons).toContain('check-square')
    expect(icons).toContain('square')

    const horizontalScrolls = root.container
      .queryAll((n) => n.type === 'ScrollView')
      .filter((n) => n.props.horizontal === true)
    expect(horizontalScrolls.length).toBeGreaterThanOrEqual(1)
  })

  it('aligns every table column to identical fixed widths across header and rows, respects GFM alignment, and ignores pipes inside code spans', async () => {
    const md = [
      '| ID | Command | Status |',
      '| :--- | :---: | ---: |',
      '| 1 | `foo | bar` | 99% |',
      '| 12345 | a much longer description string that is wider than a single row | 100% |',
    ].join('\n')

    await act(async () =>
      root.render(<FormattedProse text={md} palette={THEME_PALETTES.dark} />),
    )

    // Pipe inside inline code span must stay in column 1, not split into a 4th column
    const flatAll = root.container
      .queryAll((n) => n.type === 'Text')
      .map((n) => flattenText(n))
    expect(flatAll).toContain('foo | bar')

    // Every row in the table must assign identical explicit pixel widths per column index
    const scroll = root.container
      .queryAll((n) => n.type === 'ScrollView')
      .find((n) => n.props.horizontal === true)
    expect(scroll).toBeDefined()
    const tableContainer = scroll!.children[0] as unknown as {
      children: Array<{ children: Array<{ props: { style: unknown }; children: Array<{ props: { style: unknown } }> }> }>
    }
    const rows = tableContainer.children
    expect(rows.length).toBe(3) // 1 header + 2 body rows

    const rowWidths = rows.map((row) =>
      row.children.map((cell) => {
        const styles = Array.isArray(cell.props.style)
          ? cell.props.style
          : [cell.props.style]
        const widthEntry = styles.find(
          (s) => s && typeof s === 'object' && 'width' in s,
        ) as { width?: number } | undefined
        return widthEntry?.width
      }),
    )

    expect(rowWidths[0]).toHaveLength(3)
    expect(rowWidths[0]!.every((w) => typeof w === 'number' && w >= 64)).toBe(true)
    expect(rowWidths[1]).toEqual(rowWidths[0])
    expect(rowWidths[2]).toEqual(rowWidths[0])

    const headerAligns = rows[0]!.children.map((cell) => {
      const textStyles = Array.isArray(cell.children[0]!.props.style)
        ? cell.children[0]!.props.style
        : [cell.children[0]!.props.style]
      const alignObj = textStyles.find(
        (s) => s && typeof s === 'object' && 'textAlign' in s,
      ) as { textAlign?: string } | undefined
      return alignObj?.textAlign
    })
    expect(headerAligns).toEqual(['left', 'center', 'right'])

    const expanded = computeTableColumnWidths(['A', 'B'], [['1', '2']], 2, 340)
    expect(expanded.reduce((a, b) => a + b, 0)).toBe(340)
  })

  it('guards wide horizontal tables from outer Pressable and blocks ChatScreen drawer pan gesture', async () => {
    gestureLog.calls.length = 0
    const fakeDrawerPan = { id: 'drawer-pan' } as never
    const wideMd = [
      '| Col 1 | Col 2 | Col 3 |',
      '| --- | --- | --- |',
      '| Row 1 | Long synthetic cell value alpha beta gamma | Long synthetic cell value delta epsilon zeta |',
    ].join('\n')

    await act(async () =>
      root.render(
        <ChatDrawerPanGestureContext.Provider value={fakeDrawerPan}>
          <FormattedProse text={wideMd} palette={THEME_PALETTES.dark} />
        </ChatDrawerPanGestureContext.Provider>,
      ),
    )

    const detector = root.container.queryAll((n) => n.type === 'GestureDetector')
    expect(detector.length).toBe(1)

    const scroll = root.container
      .queryAll((n) => n.type === 'ScrollView')
      .find((n) => n.props.horizontal === true)
    expect(scroll).toBeDefined()
    expect(scroll!.props.nestedScrollEnabled).toBe(true)
    expect(scroll!.props.directionalLockEnabled).toBe(true)
    expect(scroll!.props.scrollEnabled).toBe(true)
    expect(
      (scroll!.props.contentContainerStyle as { minWidth?: number })?.minWidth,
    ).toBeGreaterThan(360)

    const tableContainer = scroll!.children[0] as unknown as {
      props: { onStartShouldSetResponder?: () => boolean }
    }
    expect(tableContainer.props.onStartShouldSetResponder?.()).toBe(true)

    expect(gestureLog.calls).toContainEqual({
      method: 'enabled',
      args: [true],
    })
    expect(gestureLog.calls).toContainEqual({
      method: 'disallowInterruption',
      args: [true],
    })
    expect(gestureLog.calls).toContainEqual({
      method: 'blocksExternalGesture',
      args: [fakeDrawerPan],
    })
  })

  it('highlights added and removed lines in diff code blocks for both dark and light palettes', async () => {
    const diffMd = [
      '```diff',
      '--- a/file.txt',
      '+++ b/file.txt',
      '@@ -1,2 +1,2 @@',
      ' context line',
      '-old line value',
      '+new line value',
      '```',
    ].join('\n')

    for (const palette of [THEME_PALETTES.dark, THEME_PALETTES.light]) {
      await act(async () =>
        root.render(<FormattedProse text={diffMd} palette={palette} />),
      )

      const addRows = root.container.queryAll((n) => n.props.testID === 'diff-line-add')
      const delRows = root.container.queryAll((n) => n.props.testID === 'diff-line-del')
      const hunkRows = root.container.queryAll((n) => n.props.testID === 'diff-line-hunk')
      const metaRows = root.container.queryAll((n) => n.props.testID === 'diff-line-meta')

      expect(addRows).toHaveLength(1)
      expect(delRows).toHaveLength(1)
      expect(hunkRows).toHaveLength(1)
      expect(metaRows).toHaveLength(2)

      const addStyle = (addRows[0]!.props.style as Array<Record<string, unknown> | false>).filter(Boolean)
      const delStyle = (delRows[0]!.props.style as Array<Record<string, unknown> | false>).filter(Boolean)
      expect(addStyle).toContainEqual({ backgroundColor: palette.diffAddBg })
      expect(delStyle).toContainEqual({ backgroundColor: palette.diffDelBg })
      expect(flattenText(addRows[0])).toContain('+new line value')
      expect(flattenText(delRows[0])).toContain('-old line value')
    }
  })

  it('auto-detects unlabeled unified diffs without misfiring on regular code blocks', async () => {
    const md = [
      '```',
      '@@ -1,1 +1,1 @@',
      '-oldValue',
      '+newValue',
      '```',
      '',
      '```ts',
      'const delta =',
      '+1',
      '-2',
      '```',
    ].join('\n')

    await act(async () =>
      root.render(<FormattedProse text={md} palette={THEME_PALETTES.dark} />),
    )

    expect(root.container.queryAll((n) => n.props.testID === 'diff-line-add')).toHaveLength(1)
    expect(root.container.queryAll((n) => n.props.testID === 'diff-line-del')).toHaveLength(1)
  })

  it('handles stateful diff hunks, CRLF, selectable fallback, and oversized diff bounds', async () => {
    const statefulDiff = [
      '```diff',
      '--- a/query.sql',
      '+++ b/query.sql',
      '@@ -1,3 +1,3 @@',
      '--- removed sql comment',
      '+++ added plus prefix',
      '\\ No newline at end of file',
      '```',
    ].join('\r\n')

    await act(async () =>
      root.render(<FormattedProse text={statefulDiff} palette={THEME_PALETTES.dark} />),
    )

    expect(root.container.queryAll((n) => n.props.testID === 'diff-line-del')).toHaveLength(1)
    expect(root.container.queryAll((n) => n.props.testID === 'diff-line-add')).toHaveLength(1)
    expect(root.container.queryAll((n) => n.props.testID === 'diff-line-meta')).toHaveLength(3)

    // Oversized diffs (>400 lines) fall back to single-Text rendering to avoid UI stalls
    // while keeping the full diff text visible.
    const hugeLines = ['```diff', '@@ -1,450 +1,450 @@']
    for (let i = 0; i < 450; i++) hugeLines.push(`+line ${i}`)
    hugeLines.push('```')
    await act(async () =>
      root.render(
        <FormattedProse text={hugeLines.join('\n')} palette={THEME_PALETTES.dark} />,
      ),
    )
    expect(root.container.queryAll((n) => n.props.testID === 'diff-line-add')).toHaveLength(0)
    const renderedTexts = root.container
      .queryAll((n) => n.type === 'Text')
      .map((n) => flattenText(n))
      .join('\n')
    expect(renderedTexts).toContain('+line 0')
    expect(renderedTexts).toContain('+line 449')
  })

  it('stripInlineMarkdown preserves underscores and asterisks inside inline code spans', async () => {
    const { stripInlineMarkdown } = await import('@/core/markdown')
    expect(stripInlineMarkdown('Call `__init__` and `a * b * c` with **bold**')).toBe(
      'Call __init__ and a * b * c with bold',
    )
  })
})
