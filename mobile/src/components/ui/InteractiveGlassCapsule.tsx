import type { ReactNode } from 'react'
import {
  Pressable,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native'
import { GlassView } from 'expo-glass-effect'

import { PressableScale } from '@/components/ui/PressableScale'
import { canUseNativeLiquidGlass, THEME_PALETTES } from '@/core/theme/tokens'

function flattenViewStyle(style: StyleProp<ViewStyle>): ViewStyle {
  if (typeof StyleSheet.flatten === 'function') {
    return StyleSheet.flatten(style) ?? {}
  }
  if (!style) return {}
  if (Array.isArray(style)) {
    return Object.assign(
      {},
      ...style.map((entry) => flattenViewStyle(entry as StyleProp<ViewStyle>)),
    ) as ViewStyle
  }
  return typeof style === 'object' ? (style as ViewStyle) : {}
}

function splitGlassStyle(
  style: StyleProp<ViewStyle>,
  borderRadius: number,
): { glassStyle: ViewStyle; contentStyle: ViewStyle } {
  const flat = flattenViewStyle(style)
  const {
    flexDirection,
    alignItems,
    justifyContent,
    gap,
    rowGap,
    columnGap,
    padding,
    paddingHorizontal,
    paddingVertical,
    paddingTop,
    paddingBottom,
    paddingLeft,
    paddingRight,
    paddingStart,
    paddingEnd,
    backgroundColor: _bg,
    overflow: _overflow,
    ...outerRest
  } = flat

  const glassStyle: ViewStyle = {
    ...outerRest,
    borderRadius: flat.borderRadius ?? borderRadius,
    borderCurve: 'continuous',
    backgroundColor: 'transparent',
  }

  const contentStyle: ViewStyle = {
    flexDirection,
    alignItems,
    justifyContent,
    gap,
    rowGap,
    columnGap,
    padding,
    paddingHorizontal,
    paddingVertical,
    paddingTop,
    paddingBottom,
    paddingLeft,
    paddingRight,
    paddingStart,
    paddingEnd,
    ...(flat.width !== undefined ? { width: flat.width } : null),
    ...(flat.height !== undefined ? { height: flat.height } : null),
    ...(flat.minHeight !== undefined ? { minHeight: flat.minHeight } : null),
    ...(flat.minWidth !== undefined ? { minWidth: flat.minWidth } : null),
  }

  return { glassStyle, contentStyle }
}

export function InteractiveGlassCapsule({
  style,
  borderRadius = 21,
  hitSlop = 10,
  colorScheme = 'dark',
  onPress,
  accessibilityLabel,
  children,
}: {
  style?: StyleProp<ViewStyle>
  borderRadius?: number
  hitSlop?: number
  colorScheme?: 'light' | 'dark'
  onPress?: () => void
  accessibilityLabel?: string
  children: ReactNode
}) {
  const hasNativeGlass = canUseNativeLiquidGlass()

  if (hasNativeGlass) {
    const { glassStyle, contentStyle } = splitGlassStyle(style, borderRadius)
    const glassTint =
      colorScheme === 'light'
        ? THEME_PALETTES.light.glassTint
        : THEME_PALETTES.dark.glassTint
    return (
      <GlassView
        glassEffectStyle="regular"
        isInteractive={Boolean(onPress)}
        colorScheme={colorScheme}
        tintColor={glassTint}
        style={glassStyle}
      >
        {onPress ? (
          <Pressable
            onPress={onPress}
            hitSlop={hitSlop}
            pressRetentionOffset={16}
            accessibilityRole="button"
            accessibilityLabel={accessibilityLabel}
            style={contentStyle}
          >
            {children}
          </Pressable>
        ) : (
          <View style={contentStyle}>{children}</View>
        )}
      </GlassView>
    )
  }

  if (!onPress) {
    return <View style={style}>{children}</View>
  }

  return (
    <PressableScale
      variant="glass"
      haptic={false}
      onPress={onPress}
      accessibilityLabel={accessibilityLabel}
      hitSlop={hitSlop}
      pressRetentionOffset={16}
      style={style}
    >
      {children}
    </PressableScale>
  )
}
