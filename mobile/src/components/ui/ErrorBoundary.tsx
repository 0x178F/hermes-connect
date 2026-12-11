import React from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import * as Updates from 'expo-updates'

import { translate } from '@/core/i18n/translate'
import { THEME_PALETTES } from '@/core/theme/tokens'

type Props = { children: React.ReactNode }
type State = { error: Error | null }

/** Catches render crashes and offers a full reload (which also pulls the latest OTA bundle). */
export class ErrorBoundary extends React.Component<Props, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  override componentDidCatch(error: Error) {
    // Observable for triage; never rethrow from here.
    console.warn('[ErrorBoundary]', error.message)
  }

  override render() {
    if (!this.state.error) return this.props.children
    const showDetails = typeof __DEV__ !== 'undefined' && __DEV__
    return (
      <View style={styles.center}>
        <Text style={styles.title}>{translate('errors.crashTitle')}</Text>
        {showDetails && this.state.error.message ? (
          <Text style={styles.body} numberOfLines={4}>
            {this.state.error.message}
          </Text>
        ) : null}
        <Pressable
          style={styles.button}
          accessibilityRole="button"
          onPress={() => {
            void Updates.reloadAsync().catch(() => {
              this.setState({ error: null })
            })
          }}
        >
          <Text style={styles.buttonText}>{translate('errors.crashRestart')}</Text>
        </Pressable>
      </View>
    )
  }
}

const fallbackColors = THEME_PALETTES.dark

const styles = StyleSheet.create({
  center: {
    alignItems: 'center',
    backgroundColor: fallbackColors.background,
    flex: 1,
    gap: 14,
    justifyContent: 'center',
    padding: 28,
  },
  title: { color: fallbackColors.textPrimary, fontSize: 19, fontWeight: '700' },
  body: { color: fallbackColors.textSecondary, fontSize: 14, textAlign: 'center' },
  button: {
    backgroundColor: fallbackColors.accent,
    borderRadius: 12,
    paddingHorizontal: 22,
    paddingVertical: 12,
  },
  buttonText: { color: fallbackColors.background, fontSize: 15, fontWeight: '600' },
})
