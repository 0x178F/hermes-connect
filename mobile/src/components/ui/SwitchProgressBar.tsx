import { useEffect } from 'react'
import { StyleSheet, useWindowDimensions, View } from 'react-native'
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated'

/**
 * Indeterminate progress line shown under the header during a session switch.
 * Cached switches render immediately while the composer stays locked until
 * hydration lands; this line marks that window.
 */
export function SwitchProgressBar({ color }: { color: string }) {
  const { width } = useWindowDimensions()
  const progress = useSharedValue(0)

  useEffect(() => {
    progress.value = withRepeat(
      withTiming(1, { duration: 1100, easing: Easing.inOut(Easing.quad) }),
      -1,
      false,
    )
    return () => {
      cancelAnimation(progress)
    }
  }, [progress, width])

  const barWidth = Math.max(72, Math.round(width * 0.3))
  const barStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: -barWidth + progress.value * (width + barWidth) },
    ],
  }))

  return (
    <View style={switchProgressStyles.track} pointerEvents="none">
      <Animated.View
        style={[
          switchProgressStyles.bar,
          { width: barWidth, backgroundColor: color },
          barStyle,
        ]}
      />
    </View>
  )
}

const switchProgressStyles = StyleSheet.create({
  track: {
    height: 2,
    width: '100%',
    overflow: 'hidden',
  },
  bar: {
    height: 2,
    borderRadius: 1,
  },
})
