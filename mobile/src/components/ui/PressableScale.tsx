import React, { useCallback } from 'react'
import { Pressable, type StyleProp, type ViewStyle } from 'react-native'
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated'
import * as Haptics from 'expo-haptics'

const GLASS_IN = { duration: 150, dampingRatio: 0.78 }
const GLASS_OUT = { duration: 280, dampingRatio: 0.68 }
const SOLID_IN = { duration: 130, dampingRatio: 0.78 }
const SOLID_OUT = { duration: 220, dampingRatio: 0.72 }

type PressScaleVariant = 'glass' | 'solid'

export function PressableScale({
  variant = 'solid',
  onPress,
  style,
  pressedStyle,
  hitSlop,
  pressRetentionOffset,
  accessibilityLabel,
  accessibilityState,
  disabled = false,
  haptic = true,
  children,
}: {
  variant?: PressScaleVariant
  onPress?: () => void
  style?: StyleProp<ViewStyle>
  pressedStyle?: StyleProp<ViewStyle>
  hitSlop?:
    | number
    | { top: number; bottom: number; left: number; right: number }
  pressRetentionOffset?:
    | number
    | {
        top: number
        bottom: number
        left: number
        right: number
      }
  accessibilityLabel?: string
  accessibilityState?: { disabled?: boolean; selected?: boolean; expanded?: boolean }
  disabled?: boolean
  haptic?: boolean
  children?: React.ReactNode
}) {
  const scale = useSharedValue(1)

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }))

  const handlePressIn = useCallback(() => {
    if (disabled) return
    if (haptic) {
      void Haptics.selectionAsync().catch(() => {})
    }
    if (variant === 'glass') {
      scale.value = withSpring(1.045, GLASS_IN)
    } else {
      scale.value = withSpring(0.955, SOLID_IN)
    }
  }, [disabled, haptic, scale, variant])

  const handlePressOut = useCallback(() => {
    scale.value = withSpring(1, variant === 'glass' ? GLASS_OUT : SOLID_OUT)
  }, [scale, variant])

  return (
    <Pressable
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      onPress={onPress}
      hitSlop={hitSlop}
      pressRetentionOffset={pressRetentionOffset}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={
        disabled || accessibilityState
          ? { ...accessibilityState, ...(disabled ? { disabled: true } : {}) }
          : undefined
      }
    >
      {({ pressed }) => (
        <Animated.View style={[style, pressed && pressedStyle, animatedStyle]}>
          {children}
        </Animated.View>
      )}
    </Pressable>
  )
}
