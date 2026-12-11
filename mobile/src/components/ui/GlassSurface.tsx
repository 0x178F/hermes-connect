import type { ReactNode } from 'react'
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native'
import { GlassView } from 'expo-glass-effect'

import { canUseNativeLiquidGlass, type ThemePalette } from '@/core/theme/tokens'

export function GlassSurface({
  palette,
  borderRadius,
  tint = 'strong',
  interactive = true,
  style,
  fallbackStyle,
  children,
}: {
  palette: ThemePalette
  borderRadius: number
  tint?: 'regular' | 'strong'
  interactive?: boolean
  style?: StyleProp<ViewStyle>
  fallbackStyle?: StyleProp<ViewStyle>
  children: ReactNode
}) {
  if (canUseNativeLiquidGlass()) {
    return (
      <GlassView
        glassEffectStyle="regular"
        isInteractive={interactive}
        colorScheme={palette.scheme}
        tintColor={tint === 'strong' ? palette.glassTintStrong : palette.glassTint}
        style={[styles.glass, { borderRadius }, style]}
      >
        {children}
      </GlassView>
    )
  }

  return (
    <View
      style={[
        styles.fallback,
        {
          borderRadius,
          backgroundColor: palette.surfaceElevated,
          borderColor: palette.border,
        },
        style,
        fallbackStyle,
      ]}
    >
      {children}
    </View>
  )
}

const styles = StyleSheet.create({
  glass: {
    borderCurve: 'continuous',
    backgroundColor: 'transparent',
  },
  fallback: {
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
})
