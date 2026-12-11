import { memo, useMemo } from 'react'
import { Pressable, Share, StyleSheet, Text, View } from 'react-native'
import Feather from '@expo/vector-icons/Feather'

import { HorizontalProseScrollView } from '@/components/chat/ChatGestureContext'
import { useCopyFeedback } from '@/components/ui/useCopyFeedback'
import { useTranslation } from '@/core/i18n'
import {
  type DiffLineKind,
  isDiffBlock,
  isOversizedDiff,
  parseDiffLines,
  tokenizeCode,
} from '@/core/syntaxHighlight'
import { type ThemePalette, spacing, typography } from '@/core/theme/tokens'

const styleCache = new WeakMap<ThemePalette, ReturnType<typeof createStyles>>()

function getStyles(palette: ThemePalette) {
  let cached = styleCache.get(palette)
  if (!cached) {
    cached = createStyles(palette)
    styleCache.set(palette, cached)
  }
  return cached
}

type CodeBlockStyles = ReturnType<typeof createStyles>

const DiffRow = memo(function DiffRow({
  kind,
  text,
  styles,
  selectable,
}: {
  kind: DiffLineKind
  text: string
  styles: CodeBlockStyles
  selectable: boolean
}) {
  return (
    <View
      style={[
        styles.diffLine,
        kind === 'add' && styles.diffAddRow,
        kind === 'del' && styles.diffDelRow,
      ]}
      testID={kind === 'context' ? undefined : `diff-line-${kind}`}
    >
      <Text
        style={[
          styles.diffLineText,
          kind === 'add' && styles.diffAddText,
          kind === 'del' && styles.diffDelText,
          kind === 'hunk' && styles.diffHunkText,
          kind === 'meta' && styles.diffMetaText,
        ]}
        selectable={selectable}
      >
        {text || ' '}
      </Text>
    </View>
  )
})

export function CodeBlockView({
  lang,
  content,
  palette,
  selectable,
}: {
  lang: string
  content: string
  palette: ThemePalette
  selectable: boolean
}) {
  const { t } = useTranslation()
  const styles = getStyles(palette)
  const { copied, copy } = useCopyFeedback()
  const isDiff = useMemo(() => isDiffBlock(lang, content), [lang, content])
  // Bound huge diffs so 3,000-line patches fall back to a single Text node.
  const useDiffRows = isDiff && !isOversizedDiff(content)
  const diffLines = useMemo(
    () => (useDiffRows ? parseDiffLines(content) : null),
    [useDiffRows, content],
  )
  const tokens = useMemo(
    () =>
      useDiffRows
        ? []
        : isDiff
          ? [{ kind: 'plain' as const, text: content }]
          : tokenizeCode(content, lang),
    [useDiffRows, isDiff, content, lang],
  )

  return (
    <View style={styles.codeBlock}>
      <View style={styles.codeHeader}>
        <Text style={styles.codeLang}>{lang || 'code'}</Text>
        {content.length > 0 ? (
          <View style={styles.codeActions}>
            <Pressable
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel={
                copied ? t('chat.copied') : t('chat.copyCode')
              }
              onPress={() => {
                void copy(content)
              }}
              style={({ pressed }) => [
                styles.codeActionBtn,
                pressed && styles.codeActionPressed,
              ]}
              testID="code-copy-button"
            >
              <Feather
                name={copied ? 'check' : 'copy'}
                size={13}
                color={copied ? palette.textPrimary : styles.codeLang.color}
              />
              {copied ? (
                <Text style={styles.codeCopiedText}>
                  {t('chat.copied')}
                </Text>
              ) : null}
            </Pressable>
            <Pressable
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel={t('common.share')}
              onPress={() => {
                void Share?.share?.({ message: content })?.catch(() => {})
              }}
              style={({ pressed }) => [
                styles.codeActionBtn,
                pressed && styles.codeActionPressed,
              ]}
            >
              <Feather name="share" size={13} color={styles.codeLang.color} />
            </Pressable>
          </View>
        ) : null}
      </View>
      <HorizontalProseScrollView
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={diffLines ? styles.diffScrollContent : undefined}
      >
        <View
          onStartShouldSetResponder={() => true}
          style={diffLines ? styles.diffContainer : undefined}
        >
          {diffLines ? (
            diffLines.map((line, i) => (
              <DiffRow
                key={i}
                kind={line.kind}
                text={line.text}
                styles={styles}
                selectable={selectable}
              />
            ))
          ) : (
            <Text style={styles.codeText} selectable={selectable}>
              {tokens.length === 1 && tokens[0]?.kind === 'plain'
                ? content
                : tokens.map((tok, i) =>
                    tok.kind === 'plain' ? (
                      tok.text
                    ) : (
                      <Text
                        key={i}
                        style={
                          tok.kind === 'keyword'
                            ? styles.syntaxKeyword
                            : tok.kind === 'string'
                              ? styles.syntaxString
                              : tok.kind === 'function'
                                ? styles.syntaxFunction
                                : tok.kind === 'number'
                                  ? styles.syntaxNumber
                                  : styles.syntaxComment
                        }
                      >
                        {tok.text}
                      </Text>
                    ),
                  )}
            </Text>
          )}
        </View>
      </HorizontalProseScrollView>
    </View>
  )
}

function createStyles(palette: ThemePalette) {
  return StyleSheet.create({
    codeBlock: {
      backgroundColor: palette.surface,
      borderRadius: 16,
      borderCurve: 'continuous',
      overflow: 'hidden',
      marginVertical: 4,
    },
    codeHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: palette.surfaceElevated,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: palette.border,
      paddingHorizontal: spacing.md,
      paddingVertical: 7,
    },
    codeActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 14,
    },
    codeActionBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      padding: 2,
    },
    codeActionPressed: {
      opacity: 0.55,
    },
    codeCopiedText: {
      ...typography.caption,
      fontSize: 11.5,
      color: palette.textPrimary,
      fontWeight: '500',
    },
    codeLang: {
      ...typography.mono,
      fontSize: 11,
      color: palette.textSecondary,
    },
    codeText: {
      ...typography.mono,
      fontSize: 12.5,
      color: palette.textPrimary,
      padding: spacing.md,
    },
    syntaxKeyword: {
      color: palette.syntaxKeyword,
      fontWeight: '600',
    },
    syntaxString: {
      color: palette.syntaxString,
    },
    syntaxFunction: {
      color: palette.syntaxFunction,
    },
    syntaxNumber: {
      color: palette.syntaxNumber,
    },
    syntaxComment: {
      color: palette.syntaxComment,
    },
    diffScrollContent: {
      flexGrow: 1,
    },
    diffContainer: {
      flexGrow: 1,
      paddingVertical: spacing.sm,
    },
    diffLine: {
      paddingHorizontal: spacing.md,
      paddingVertical: 1,
    },
    diffAddRow: {
      backgroundColor: palette.diffAddBg,
    },
    diffDelRow: {
      backgroundColor: palette.diffDelBg,
    },
    diffLineText: {
      ...typography.mono,
      fontSize: 12.5,
      color: palette.textPrimary,
    },
    diffAddText: {
      color: palette.diffAddText,
    },
    diffDelText: {
      color: palette.diffDelText,
    },
    diffHunkText: {
      color: palette.syntaxFunction,
    },
    diffMetaText: {
      color: palette.textSecondary,
    },
  })
}
