import React, { memo, useMemo, useRef, useState } from 'react'
import {
  Linking,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import Feather from '@expo/vector-icons/Feather'

import { HorizontalProseScrollView } from '@/components/chat/ChatGestureContext'
import { CodeBlockView } from '@/components/chat/CodeBlockView'
import { AudioPlayer } from '@/components/media/AudioPlayer'
import { FilePreviewCard } from '@/components/media/FilePreviewCard'
import { ImageLightboxModal } from '@/components/media/ImageLightboxModal'
import { PreviewImage } from '@/components/media/PreviewImage'
import { VideoPreviewCard } from '@/components/media/VideoPreviewCard'
import { useCopyFeedback } from '@/components/ui/useCopyFeedback'
import { buildPreviewUrl } from '@/core/gateway/pairPayload'
import { useTranslation } from '@/core/i18n'
import {
  citationsEqual,
  extractCitationMap,
  parseProseUnits,
  proseUnitEqual,
  stabilizeProseUnits,
  stripInlineMarkdown,
  type ProseParseCache,
  type ProseUnit,
  type TableAlignment,
} from '@/core/markdown'
import {
  type ThemePalette,
  radius,
  spacing,
  typography,
} from '@/core/theme/tokens'
import {
  PREVIEW_DOCUMENT_EXT_PATTERN,
  SAFE_PREVIEW_FILE_RE,
} from '@/core/gateway/preview'
import { useSettingsStore } from '@/store/useSettingsStore'

const SAFE_URL_PROTOCOLS = new Set(['https:', 'http:', 'mailto:'])

const PREVIEW_DOC_LINK_RE = new RegExp(
  `^!\\[([^\\]]*)\\]\\(((?:\\/preview\\/|preview:\\/\\/)[^\\s)]+\\.(?:${PREVIEW_DOCUMENT_EXT_PATTERN})(?:\\?[^\\s)]*)?)\\)$`,
  'i',
)
const PREVIEW_DOC_BARE_RE = new RegExp(
  `^()((?:\\/preview\\/|preview:\\/\\/)[^\\s)]+\\.(?:${PREVIEW_DOCUMENT_EXT_PATTERN})(?:\\?[^\\s)]*)?)$`,
  'i',
)

export function openSafeExternalUrl(rawUrl: string): void {
  let href: string
  try {
    const parsed = new URL(rawUrl)
    if (!SAFE_URL_PROTOCOLS.has(parsed.protocol)) return
    if (parsed.username || parsed.password) return
    href = parsed.href
  } catch {
    return
  }
  void Promise.resolve(Linking.openURL(href)).catch(() => {})
}

const MEDIA_DIRECTIVE_RE =
  /^MEDIA:.*?(?:^|[\\/])cache[\\/](?:scratch|mobile-previews)[\\/]([^\\/\s]+)$/i

/**
 * Maps desktop-style `MEDIA:/.../.hermes/cache/(scratch|mobile-previews)/<file>`
 * lines to `/preview/<file>` so mobile renders them as native media previews.
 */
export function normalizeMediaDirective(trimmed: string): string {
  const match = MEDIA_DIRECTIVE_RE.exec(trimmed)
  const fileName = match?.[1]
  if (
    !fileName ||
    fileName.includes('..') ||
    !SAFE_PREVIEW_FILE_RE.test(fileName)
  ) {
    return trimmed
  }
  return `/preview/${fileName}`
}

type ProseStyles = ReturnType<typeof createProseStyles>

const proseStyleCache = new WeakMap<ThemePalette, ProseStyles>()

function getProseStyles(palette: ThemePalette): ProseStyles {
  let cached = proseStyleCache.get(palette)
  if (!cached) {
    cached = createProseStyles(palette)
    proseStyleCache.set(palette, cached)
  }
  return cached
}

const SAFE_LINK_HREF_RE = /^(?:https?:\/\/|mailto:)/i

function trimTrailingUrlPunctuation(raw: string): { url: string; trailing: string } {
  let url = raw
  let trailing = ''
  while (url.length > 0) {
    const last = url[url.length - 1]!
    if (/[.,;:!?]/.test(last)) {
      trailing = last + trailing
      url = url.slice(0, -1)
      continue
    }
    if (last === ')') {
      const opens = (url.match(/\(/g) ?? []).length
      const closes = (url.match(/\)/g) ?? []).length
      if (closes > opens) {
        trailing = last + trailing
        url = url.slice(0, -1)
        continue
      }
    }
    break
  }
  return { url, trailing }
}

function renderInlineMarkdown(
  line: string,
  baseKey: string,
  styles: ProseStyles,
  citations: Record<string, string> = {},
  inBold = false,
): React.ReactNode[] {
  const normalized = line.replace(/<br\s*\/?>/gi, '\n')
  // Order matters: inline code first so syntax inside backticks stays literal.
  const tokenRegex =
    /``((?:[^`]|`(?!`))+?)``|`([^`]+)`|\[([^\]]+)\]\(((?:[^\s()]|\([^\s()]*\))+)\)|\*\*\*([\s\S]+?)\*\*\*|\*\*([\s\S]+?)\*\*|(?<!\w)__([^_\n]+?)__(?!\w)|~~([^~\n]+?)~~|\*([^*\n]+?)\*|(?<!\w)_([^_\n]+?)_(?!\w)|\[(\d+)\]|(https?:\/\/(?:[^\s()]|\([^\s()]*\))+)/g
  const nodes: React.ReactNode[] = []
  let lastIdx = 0
  let m: RegExpExecArray | null
  let partIdx = 0

  while ((m = tokenRegex.exec(normalized)) !== null) {
    if (m.index > lastIdx) {
      nodes.push(normalized.slice(lastIdx, m.index))
    }

    if (m[1] !== undefined || m[2] !== undefined) {
      let code = m[1] ?? m[2] ?? ''
      // CommonMark §6.1: strip one matching leading+trailing space on non-blank spans.
      if (
        m[1] !== undefined &&
        code.length >= 2 &&
        code.startsWith(' ') &&
        code.endsWith(' ') &&
        code.trim().length > 0
      ) {
        code = code.slice(1, -1)
      }
      nodes.push(
        <Text
          key={`${baseKey}-c-${partIdx++}`}
          style={[styles.inlineCode, inBold && styles.inlineBold]}
        >
          {code}
        </Text>,
      )
    } else if (m[3] && m[4]) {
      const label = m[3]
      const target = m[4]
      const labelNodes = renderInlineMarkdown(
        label,
        `${baseKey}-lnk-${partIdx}`,
        styles,
        citations,
        inBold,
      )
      if (SAFE_LINK_HREF_RE.test(target)) {
        nodes.push(
          <Text
            key={`${baseKey}-lnk-${partIdx++}`}
            style={styles.inlineLink}
            onPress={() => openSafeExternalUrl(target)}
          >
            {labelNodes} ↗
          </Text>,
        )
      } else {
        nodes.push(
          <Text key={`${baseKey}-ref-${partIdx++}`} style={styles.inlineRef}>
            {labelNodes}
          </Text>,
        )
      }
    } else if (m[5]) {
      nodes.push(
        <Text
          key={`${baseKey}-bi-${partIdx++}`}
          style={[styles.inlineBold, styles.inlineItalic]}
        >
          {renderInlineMarkdown(
            m[5],
            `${baseKey}-bi-${partIdx}`,
            styles,
            citations,
            true,
          )}
        </Text>,
      )
    } else if (m[6] || m[7]) {
      const body = m[6] ?? m[7]!
      nodes.push(
        <Text key={`${baseKey}-b-${partIdx++}`} style={styles.inlineBold}>
          {renderInlineMarkdown(
            body,
            `${baseKey}-b-${partIdx}`,
            styles,
            citations,
            true,
          )}
        </Text>,
      )
    } else if (m[8]) {
      nodes.push(
        <Text key={`${baseKey}-s-${partIdx++}`} style={styles.inlineStrike}>
          {renderInlineMarkdown(
            m[8],
            `${baseKey}-s-${partIdx}`,
            styles,
            citations,
            inBold,
          )}
        </Text>,
      )
    } else if (m[9] || m[10]) {
      const body = m[9] ?? m[10]!
      nodes.push(
        <Text key={`${baseKey}-i-${partIdx++}`} style={styles.inlineItalic}>
          {renderInlineMarkdown(
            body,
            `${baseKey}-i-${partIdx}`,
            styles,
            citations,
            inBold,
          )}
        </Text>,
      )
    } else if (m[11]) {
      const refNum = m[11]
      const refUrl = citations[refNum]
      if (refUrl) {
        nodes.push(
          <Text
            key={`${baseKey}-cit-${partIdx++}`}
            style={styles.citationBadge}
            onPress={() => openSafeExternalUrl(refUrl)}
          >
            {' '}
            [{refNum}]
          </Text>,
        )
      } else {
        nodes.push(`[${refNum}]`)
      }
    } else if (m[12]) {
      const { url, trailing } = trimTrailingUrlPunctuation(m[12])
      nodes.push(
        <Text
          key={`${baseKey}-url-${partIdx++}`}
          style={styles.inlineLink}
          onPress={() => openSafeExternalUrl(url)}
        >
          {url}
        </Text>,
      )
      if (trailing) nodes.push(trailing)
    }

    lastIdx = tokenRegex.lastIndex
  }

  if (lastIdx < normalized.length) {
    nodes.push(normalized.slice(lastIdx))
  }

  return nodes.length > 0 ? nodes : [normalized]
}

interface ProseLineProps {
  unit: ProseUnit
  palette: ThemePalette
  styles: ProseStyles
  citations: Record<string, string>
  gatewayUrl: string
  onPreview: (uri: string | null) => void
  /** Inline text selection per block; off when a parent handles long-press copy. */
  selectable: boolean
}

function proseLinePropsEqual(
  prev: ProseLineProps,
  next: ProseLineProps,
): boolean {
  return (
    proseUnitEqual(prev.unit, next.unit) &&
    prev.palette === next.palette &&
    prev.styles === next.styles &&
    prev.gatewayUrl === next.gatewayUrl &&
    prev.onPreview === next.onPreview &&
    prev.selectable === next.selectable &&
    citationsEqual(prev.citations, next.citations)
  )
}

const TABLE_CELL_PAD_X = 11
const TABLE_MIN_COL_WIDTH = 64
const TABLE_MAX_COL_WIDTH = 224

function estimateTextLineWidth(text: string, unitPx: number): number {
  let units = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp > 0x2e80) {
      units += 1.65
    } else if (/[ilI1.,:;|!'` ]/.test(ch)) {
      units += 0.55
    } else if (/[WMm@%#&]/.test(ch)) {
      units += 1.25
    } else if (/\p{Lu}/u.test(ch)) {
      units += 1.08
    } else {
      units += 0.96
    }
  }
  return Math.ceil(units * unitPx)
}

function estimateCellWidth(raw: string, isHeader: boolean): number {
  const plain = stripInlineMarkdown(raw.replace(/<br\s*\/?>/gi, '\n'))
  const unitPx = isHeader ? 7.9 : 7.4
  let maxLine = 0
  for (const line of plain.split('\n')) {
    const w = estimateTextLineWidth(line.trim(), unitPx)
    if (w > maxLine) maxLine = w
  }
  return maxLine + TABLE_CELL_PAD_X * 2 + 4
}

export function computeTableColumnWidths(
  headers: string[],
  rows: string[][],
  colCount: number,
  containerWidth = 0,
): number[] {
  const maxWidth = colCount >= 4 ? 196 : TABLE_MAX_COL_WIDTH
  const widths: number[] = []
  for (let c = 0; c < colCount; c++) {
    let colW = estimateCellWidth(headers[c] ?? '', true)
    for (let r = 0; r < rows.length; r++) {
      const cellW = estimateCellWidth(rows[r]?.[c] ?? '', false)
      if (cellW > colW) colW = cellW
    }
    widths.push(Math.max(TABLE_MIN_COL_WIDTH, Math.min(maxWidth, colW)))
  }

  const total = widths.reduce((sum, w) => sum + w, 0)
  const target = Math.floor(containerWidth)
  if (target > 0 && total > 0 && total < target) {
    const extra = target - total
    let distributed = 0
    for (let c = 0; c < widths.length; c++) {
      const share =
        c === widths.length - 1
          ? extra - distributed
          : Math.floor((extra * widths[c]!) / total)
      widths[c]! += share
      distributed += share
    }
  }
  return widths
}

const MarkdownTableView = React.memo(function MarkdownTableView({
  unit,
  styles,
  citations,
  selectable,
}: {
  unit: Extract<ProseUnit, { kind: 'table' }>
  styles: ProseStyles
  citations: Record<string, string>
  selectable: boolean
}) {
  const [containerWidth, setContainerWidth] = useState(0)
  const colCount = Math.max(
    unit.headers.length,
    ...unit.rows.map((r) => r.length),
  )

  const colWidths = useMemo(
    () =>
      computeTableColumnWidths(
        unit.headers,
        unit.rows,
        colCount,
        containerWidth,
      ),
    [unit.headers, unit.rows, colCount, containerWidth],
  )

  const totalWidth = colWidths.reduce((sum, w) => sum + w, 0)
  const isScrollable =
    containerWidth > 0 ? totalWidth > containerWidth + 1 : totalWidth > 300

  const alignStyle = (cIdx: number): { textAlign: TableAlignment } => ({
    textAlign: unit.alignments[cIdx] ?? 'left',
  })

  return (
    <View
      style={styles.tableWrapper}
      onLayout={(e) => {
        const w = Math.floor(e.nativeEvent.layout.width)
        if (w > 0 && w !== containerWidth) {
          setContainerWidth(w)
        }
      }}
    >
      <HorizontalProseScrollView
        scrollEnabled={isScrollable}
        bounces={isScrollable}
        showsHorizontalScrollIndicator={isScrollable}
        style={styles.tableScroll}
        contentContainerStyle={{ minWidth: totalWidth }}
      >
        <View
          style={[styles.tableContainer, { width: totalWidth }]}
          onStartShouldSetResponder={isScrollable ? () => true : undefined}
        >
          <View style={[styles.tableRow, styles.tableHeaderRow]}>
            {Array.from({ length: colCount }).map((_, cIdx) => (
              <View
                key={`th-${cIdx}`}
                style={[
                  styles.tableCell,
                  styles.tableHeaderCell,
                  cIdx === 0 ? styles.tableCellFirst : null,
                  { width: colWidths[cIdx] },
                ]}
              >
                <Text
                  style={[styles.tableHeaderText, alignStyle(cIdx)]}
                  selectable={selectable}
                >
                  {renderInlineMarkdown(
                    unit.headers[cIdx] ?? '',
                    `th-${unit.key}-${cIdx}`,
                    styles,
                    citations,
                    true,
                  )}
                </Text>
              </View>
            ))}
          </View>
          {unit.rows.map((row, rIdx) => (
            <View
              key={`tr-${rIdx}`}
              style={[
                styles.tableRow,
                rIdx % 2 === 1 ? styles.tableRowAlt : null,
                rIdx === unit.rows.length - 1 ? styles.tableRowLast : null,
              ]}
            >
              {Array.from({ length: colCount }).map((_, cIdx) => (
                <View
                  key={`td-${rIdx}-${cIdx}`}
                  style={[
                    styles.tableCell,
                    cIdx === 0 ? styles.tableCellFirst : null,
                    { width: colWidths[cIdx] },
                  ]}
                >
                  <Text
                    style={[styles.tableCellText, alignStyle(cIdx)]}
                    selectable={selectable}
                  >
                    {renderInlineMarkdown(
                      row[cIdx] ?? '',
                      `td-${unit.key}-${rIdx}-${cIdx}`,
                      styles,
                      citations,
                    )}
                  </Text>
                </View>
              ))}
            </View>
          ))}
        </View>
      </HorizontalProseScrollView>
    </View>
  )
})

const BlockquoteView = React.memo(function BlockquoteView({
  lines,
  lineKey,
  palette,
  styles,
  citations,
  selectable,
}: {
  lines: string[]
  lineKey: string
  palette: ThemePalette
  styles: ProseStyles
  citations: Record<string, string>
  selectable: boolean
}) {
  const { t } = useTranslation()
  const { copied, copy } = useCopyFeedback()
  const plainText = useMemo(
    () => lines.map(stripInlineMarkdown).join('\n').trim(),
    [lines],
  )

  return (
    <View style={styles.blockquoteRow}>
      <View style={styles.blockquoteBody}>
        {lines.map((quoteBody, idx) =>
          quoteBody.trim() ? (
            <Text
              key={`${lineKey}-q-${idx}`}
              style={styles.blockquoteText}
              selectable={selectable}
            >
              {renderInlineMarkdown(
                quoteBody,
                `${lineKey}-q-${idx}`,
                styles,
                citations,
              )}
            </Text>
          ) : (
            <View key={`${lineKey}-q-${idx}`} style={{ height: 4 }} />
          ),
        )}
      </View>
      {plainText.length > 0 ? (
        <Pressable
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel={
            copied ? t('chat.copied') : t('chat.copyMessage')
          }
          onPress={() => {
            void copy(plainText)
          }}
          style={({ pressed }) => [
            styles.blockquoteCopyBtn,
            pressed && styles.blockquoteCopyPressed,
          ]}
          testID="blockquote-copy-button"
        >
          <Feather
            name={copied ? 'check' : 'copy'}
            size={13}
            color={copied ? palette.textPrimary : palette.textSecondary}
          />
        </Pressable>
      ) : null}
    </View>
  )
})

const ProseLine = React.memo(function ProseLine({
  unit,
  palette,
  styles,
  citations,
  gatewayUrl,
  onPreview,
  selectable,
}: ProseLineProps) {
  if (unit.kind === 'code') {
    return (
      <CodeBlockView
        lang={unit.lang}
        content={unit.content}
        palette={palette}
        selectable={selectable}
      />
    )
  }

  if (unit.kind === 'table') {
    return (
      <MarkdownTableView
        unit={unit}
        styles={styles}
        citations={citations}
        selectable={selectable}
      />
    )
  }

  if (unit.kind === 'blockquote') {
    return (
      <BlockquoteView
        lines={unit.lines}
        lineKey={unit.key}
        palette={palette}
        styles={styles}
        citations={citations}
        selectable={selectable}
      />
    )
  }

  const line = unit.line
  const lineKey = unit.key
  const trimmed = line.trim()
  const leading = line.match(/^([ \t]*)/)?.[1] ?? ''
  const isIndented = leading.includes('\t') || leading.length >= 2

  if (!trimmed) {
    return <View style={{ height: 6 }} />
  }
  if (/^(?:-(?:\s*-){2,}|\*(?:\s*\*){2,}|_(?:\s*_){2,})$/.test(trimmed)) {
    return <View style={styles.hrLine} />
  }
  const headingMatch = /^(#{1,6})\s+([\s\S]+)$/.exec(trimmed)
  if (headingMatch) {
    const level = headingMatch[1]!.length
    const clean = headingMatch[2]!.replace(/\s+#+\s*$/, '')
    const headingStyle =
      level === 1
        ? styles.headingLg
        : level === 2
          ? styles.headingMd
          : level === 3
            ? styles.headingSm
            : styles.headingXs
    return (
      <Text style={headingStyle} selectable={selectable}>
        {renderInlineMarkdown(clean, lineKey, styles, citations)}
      </Text>
    )
  }

  const mediaLine = normalizeMediaDirective(trimmed)

  const audioMatch =
    /^!\[([^\]]*)\]\(((?:\/preview\/|preview:\/\/)[^\s)]+\.(?:wav|mp3|m4a|ogg)(?:\?[^\s)]*)?)\)$/i.exec(
      mediaLine,
    ) ??
    /^()((?:\/preview\/|preview:\/\/)[^\s)]+\.(?:wav|mp3|m4a|ogg)(?:\?[^\s)]*)?)$/i.exec(
      mediaLine,
    )
  if (audioMatch && audioMatch[2]) {
    const audioUri = buildPreviewUrl(audioMatch[2], gatewayUrl)
    return <AudioPlayer uri={audioUri} />
  }

  const videoMatch =
    /^!\[([^\]]*)\]\(((?:https?:\/\/|\/preview\/|preview:\/\/)[^\s)]+\.(?:mp4|mov|webm)(?:\?[^\s)]*)?)\)$/i.exec(
      mediaLine,
    ) ??
    /^()((?:https?:\/\/|\/preview\/|preview:\/\/)[^\s)]+\.(?:mp4|mov|webm)(?:\?[^\s)]*)?)$/i.exec(
      mediaLine,
    )
  if (videoMatch && videoMatch[2]) {
    const videoUri = buildPreviewUrl(videoMatch[2], gatewayUrl)
    return (
      <VideoPreviewCard uri={videoUri} label={videoMatch[1] || undefined} />
    )
  }

  const fileMatch =
    PREVIEW_DOC_LINK_RE.exec(mediaLine) ?? PREVIEW_DOC_BARE_RE.exec(mediaLine)
  if (fileMatch && fileMatch[2]) {
    const fileUri = buildPreviewUrl(fileMatch[2], gatewayUrl)
    return (
      <FilePreviewCard uri={fileUri} label={fileMatch[1] || undefined} />
    )
  }

  const imageMatch =
    /^!\[([^\]]*)\]\(((?:https?:\/\/|data:image\/|\/preview\/|preview:\/\/)[^\s)]+)\)$/.exec(
      mediaLine,
    ) ??
    /^()((?:https?:\/\/|\/preview\/|preview:\/\/)[^\s)]+\.(?:png|jpe?g|webp|gif)(?:\?[^\s)]*)?)$/i.exec(
      mediaLine,
    )
  if (imageMatch && imageMatch[2]) {
    const imgUri = buildPreviewUrl(imageMatch[2], gatewayUrl)
    return (
      <PreviewImage
        uri={imgUri}
        style={styles.inlineImage}
        onPress={(resolved) => onPreview(resolved)}
      />
    )
  }

  const sourceRefMatch = /^\[(\d+)\]:?\s+(https?:\/\/\S+)$/.exec(trimmed)
  if (sourceRefMatch && sourceRefMatch[1] && sourceRefMatch[2]) {
    const num = sourceRefMatch[1]
    const url = sourceRefMatch[2]
    let displayUrl = url.replace(/^https?:\/\/(www\.)?/, '')
    if (displayUrl.length > 52) {
      displayUrl = `${displayUrl.slice(0, 50)}…`
    }
    return (
      <Pressable
        style={styles.sourceRefRow}
        onPress={() => openSafeExternalUrl(url)}
      >
        <Text style={styles.sourceRefBadge}>[{num}]</Text>
        <Text style={styles.sourceRefUrl} numberOfLines={1}>
          {displayUrl}
        </Text>
      </Pressable>
    )
  }

  const numberedMatch = /^(\d+\.)\s+([\s\S]+)$/.exec(trimmed)
  if (numberedMatch) {
    return (
      <View style={[styles.bulletRow, isIndented && styles.bulletRowIndented]}>
        <Text style={styles.numberedDot}>{numberedMatch[1]}</Text>
        <Text style={styles.assistantText} selectable={selectable}>
          {renderInlineMarkdown(
            numberedMatch[2] ?? '',
            lineKey,
            styles,
            citations,
          )}
        </Text>
      </View>
    )
  }

  const taskMatch = /^[-*+•]\s+\[([ xX])\]\s+([\s\S]+)$/.exec(trimmed)
  if (taskMatch) {
    const checked = taskMatch[1]!.toLowerCase() === 'x'
    return (
      <View style={[styles.bulletRow, isIndented && styles.bulletRowIndented]}>
        <Feather
          name={checked ? 'check-square' : 'square'}
          size={15}
          color={styles.bulletDot.color}
          style={styles.taskCheckbox}
        />
        <Text
          style={[styles.assistantText, checked && styles.inlineStrike]}
          selectable={selectable}
        >
          {renderInlineMarkdown(taskMatch[2] ?? '', lineKey, styles, citations)}
        </Text>
      </View>
    )
  }

  if (/^[-*+•]\s+/.test(trimmed)) {
    const body = trimmed.replace(/^[-*+•]\s+/, '')
    return (
      <View style={[styles.bulletRow, isIndented && styles.bulletRowIndented]}>
        <Text style={styles.bulletDot}>{isIndented ? '◦' : '•'}</Text>
        <Text style={styles.assistantText} selectable={selectable}>
          {renderInlineMarkdown(body, lineKey, styles, citations)}
        </Text>
      </View>
    )
  }

  return (
    <Text style={styles.assistantText} selectable={selectable}>
      {renderInlineMarkdown(line, lineKey, styles, citations)}
    </Text>
  )
}, proseLinePropsEqual)

export const FormattedProse = memo(function FormattedProse({
  text,
  palette,
  selectable = true,
}: {
  text: string
  palette: ThemePalette
  /** Enable per-block inline text selection (iOS selects one Text node at a time). */
  selectable?: boolean
}) {
  const { t } = useTranslation()
  const styles = getProseStyles(palette)
  const citations = useMemo(() => extractCitationMap(text), [text])
  const [previewUri, setPreviewUri] = useState<string | null>(null)
  const gatewayUrl = useSettingsStore((s) => s.gatewayUrl) ?? ''

  const unitsRef = useRef<ProseUnit[]>([])
  const parseCacheRef = useRef<ProseParseCache>({
    settledPrefix: '',
    settledUnits: [],
    settledBlockCount: 0,
  })
  const units = useMemo(() => {
    const stabilized = stabilizeProseUnits(
      unitsRef.current,
      parseProseUnits(text, parseCacheRef.current),
    )
    unitsRef.current = stabilized
    return stabilized
  }, [text])

  // Group consecutive text-block units under their paragraph wrapper (code
  // units stand alone) to keep the element tree stable across stream flushes.
  const groups = useMemo(() => {
    const out: Array<{ key: string; code: boolean; units: ProseUnit[] }> = []
    for (const unit of units) {
      if (unit.kind === 'code') {
        out.push({ key: `code-${unit.block}`, code: true, units: [unit] })
        continue
      }
      const last = out[out.length - 1]
      if (last && !last.code && last.units[0]!.block === unit.block) {
        last.units.push(unit)
      } else {
        out.push({ key: `text-${unit.block}`, code: false, units: [unit] })
      }
    }
    return out
  }, [units])

  return (
    <View style={styles.proseContainer}>
      {previewUri ? (
        <ImageLightboxModal
          uri={previewUri}
          closeLabel={t('chat.closePreview')}
          onClose={() => setPreviewUri(null)}
        />
      ) : null}
      {groups.map((group) =>
        group.code ? (
          <ProseLine
            key={group.key}
            unit={group.units[0]!}
            palette={palette}
            styles={styles}
            citations={citations}
            gatewayUrl={gatewayUrl}
            onPreview={setPreviewUri}
            selectable={selectable}
          />
        ) : (
          <View key={group.key} style={styles.paragraphGroup}>
            {group.units.map((unit) => (
              <ProseLine
                key={unit.key}
                unit={unit}
                palette={palette}
                styles={styles}
                citations={citations}
                gatewayUrl={gatewayUrl}
                onPreview={setPreviewUri}
                selectable={selectable}
              />
            ))}
          </View>
        ),
      )}
    </View>
  )
})

function createProseStyles(palette: ThemePalette) {
  return StyleSheet.create({
    proseContainer: {
      gap: spacing.sm,
    },
    paragraphGroup: {
      gap: 5,
    },
    headingLg: {
      ...typography.titleLg,
      fontWeight: '700',
      color: palette.textPrimary,
      marginTop: 10,
      marginBottom: 3,
    },
    headingMd: {
      ...typography.titleMd,
      fontSize: 17.5,
      fontWeight: '700',
      color: palette.textPrimary,
      marginTop: 9,
      marginBottom: 2,
    },
    headingSm: {
      ...typography.bodyMedium,
      fontWeight: '700',
      color: palette.textPrimary,
      marginTop: 6,
      marginBottom: 1,
    },
    headingXs: {
      ...typography.caption,
      fontSize: 13.5,
      fontWeight: '700',
      color: palette.textSecondary,
      marginTop: 5,
      marginBottom: 1,
    },
    hrLine: {
      height: 1,
      backgroundColor: palette.border,
      marginVertical: 8,
    },
    blockquoteRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 8,
      borderLeftWidth: 2,
      borderLeftColor: palette.textSecondary,
      paddingLeft: 10,
      marginVertical: 3,
    },
    blockquoteBody: {
      flex: 1,
      gap: 4,
    },
    blockquoteText: {
      ...typography.body,
      color: palette.textSecondary,
    },
    blockquoteCopyBtn: {
      padding: 4,
      marginTop: 1,
    },
    blockquoteCopyPressed: {
      opacity: 0.55,
    },
    bulletRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 8,
      paddingLeft: 2,
    },
    bulletRowIndented: {
      paddingLeft: 18,
    },
    bulletDot: {
      ...typography.body,
      color: palette.textSecondary,
    },
    taskCheckbox: {
      marginTop: 4,
    },
    numberedDot: {
      ...typography.body,
      color: palette.textSecondary,
      fontWeight: '600',
      minWidth: 18,
    },
    assistantText: {
      ...typography.body,
      color: palette.textPrimary,
      flexShrink: 1,
    },
    inlineBold: {
      fontWeight: '700',
      color: palette.textPrimary,
    },
    inlineItalic: {
      fontStyle: 'italic',
      color: palette.textSecondary,
    },
    inlineStrike: {
      textDecorationLine: 'line-through',
      color: palette.textSecondary,
    },
    inlineCode: {
      ...typography.mono,
      fontSize: 12.5,
      backgroundColor: palette.surfaceElevated,
      color: palette.textPrimary,
    },
    inlineLink: {
      color: palette.textPrimary,
      textDecorationLine: 'underline',
      fontWeight: '600',
    },
    inlineRef: {
      color: palette.textPrimary,
      fontWeight: '600',
    },
    citationBadge: {
      ...typography.mono,
      fontSize: 11.5,
      fontWeight: '600',
      color: palette.textSecondary,
    },
    sourceRefRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingVertical: 2,
    },
    sourceRefBadge: {
      ...typography.mono,
      fontSize: 11.5,
      fontWeight: '600',
      color: palette.textSecondary,
      minWidth: 26,
    },
    sourceRefUrl: {
      ...typography.caption,
      color: palette.textSecondary,
      textDecorationLine: 'underline',
      flexShrink: 1,
    },
    tableWrapper: {
      width: '100%',
      marginVertical: 6,
    },
    tableScroll: {
      width: '100%',
    },
    tableContainer: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: palette.border,
      borderRadius: radius.md,
      borderCurve: 'continuous',
      overflow: 'hidden',
      backgroundColor: palette.surface,
    },
    tableRow: {
      flexDirection: 'row',
      alignItems: 'stretch',
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: palette.border,
    },
    tableRowAlt: {
      backgroundColor: palette.surfaceSubtle,
    },
    tableHeaderRow: {
      backgroundColor: palette.surfaceElevated,
    },
    tableRowLast: {
      borderBottomWidth: 0,
    },
    tableCell: {
      flexShrink: 0,
      flexGrow: 0,
      paddingHorizontal: TABLE_CELL_PAD_X,
      paddingVertical: 8,
      borderLeftWidth: StyleSheet.hairlineWidth,
      borderLeftColor: palette.border,
      justifyContent: 'flex-start',
    },
    tableHeaderCell: {
      justifyContent: 'center',
    },
    tableCellFirst: {
      borderLeftWidth: 0,
    },
    tableHeaderText: {
      ...typography.caption,
      fontSize: 12.5,
      lineHeight: 17,
      fontWeight: '700',
      color: palette.textPrimary,
    },
    tableCellText: {
      ...typography.caption,
      fontSize: 12.5,
      lineHeight: 18,
      color: palette.textPrimary,
    },
    inlineImage: {
      width: '100%',
      height: 440,
      borderRadius: 10,
    },
  })
}
