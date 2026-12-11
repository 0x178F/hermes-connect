import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import Animated, {
  cancelAnimation,
  Easing,
  Extrapolation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { BlurView } from 'expo-blur'

import { useTranslation } from '@/core/i18n'
import { overlays, useEffectivePalette } from '@/core/theme/tokens'
import { useSettingsStore } from '@/store/useSettingsStore'

const SHEET_EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1)

export function BottomSheet({
  visible,
  onClose,
  height = '72%',
  children,
}: {
  visible: boolean
  onClose: () => void
  height?: number | `${number}%`
  children: React.ReactNode
}) {
  const insets = useSafeAreaInsets()
  const { height: windowHeight } = useWindowDimensions()
  const { t } = useTranslation()
  const appTheme = useSettingsStore((s) => s.appTheme)
  const colors = useEffectivePalette(appTheme)

  const resolvedHeight =
    typeof height === 'number'
      ? Math.min(height, windowHeight - insets.top - 24)
      : Math.round(
          windowHeight *
            (Math.min(94, Math.max(25, Number.parseFloat(height) || 72)) / 100),
        )

  const [mounted, setMounted] = useState(visible)
  const mountedRef = useRef(visible)
  mountedRef.current = mounted
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const resolvedHeightRef = useRef(resolvedHeight)
  resolvedHeightRef.current = resolvedHeight
  const closingByGestureRef = useRef(false)
  const translateY = useSharedValue(resolvedHeight + 48)
  const dragStartY = useSharedValue(0)

  const handleClose = useCallback(() => {
    Keyboard.dismiss()
    onClose()
  }, [onClose])

  const finishClose = useCallback(() => {
    if (!visibleRef.current) {
      setMounted(false)
    }
  }, [])

  const markGestureClose = useCallback(() => {
    closingByGestureRef.current = true
    handleClose()
  }, [handleClose])

  useEffect(() => {
    return () => {
      cancelAnimation(translateY)
    }
  }, [translateY])

  useEffect(() => {
    if (visible) {
      closingByGestureRef.current = false
      setMounted(true)
      translateY.value = withSpring(0, {
        duration: 280,
        dampingRatio: 0.86,
        overshootClamping: true,
      })
      return
    }
    if (!mountedRef.current) return
    if (closingByGestureRef.current) {
      closingByGestureRef.current = false
      return
    }
    translateY.value = withTiming(
      resolvedHeightRef.current + 48,
      { duration: 200, easing: SHEET_EASE_OUT },
      () => {
        runOnJS(finishClose)()
      },
    )
  }, [finishClose, translateY, visible])

  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetY(6)
        .onStart(() => {
          dragStartY.value = translateY.value
        })
        .onUpdate((e) => {
          const next = dragStartY.value + e.translationY
          translateY.value = next < 0 ? next * 0.14 : next
        })
        .onEnd((e) => {
          const projectedY =
            translateY.value + ((e.velocityY / 1000) * 0.998) / (1 - 0.998)
          if (
            projectedY > resolvedHeight * 0.35 ||
            translateY.value > 72 ||
            e.velocityY > 550
          ) {
            translateY.value = withSpring(
              resolvedHeight + 48,
              {
                duration: 240,
                dampingRatio: 1,
                velocity: e.velocityY,
                overshootClamping: true,
              },
              () => {
                runOnJS(finishClose)()
              },
            )
            runOnJS(markGestureClose)()
          } else {
            translateY.value = withSpring(0, {
              duration: 260,
              dampingRatio: 0.86,
              velocity: e.velocityY,
              overshootClamping: true,
            })
          }
        }),
    [dragStartY, finishClose, markGestureClose, resolvedHeight, translateY],
  )

  const backdropStyle = useAnimatedStyle(() => ({
    opacity: interpolate(
      translateY.value,
      [0, resolvedHeight],
      [1, 0],
      Extrapolation.CLAMP,
    ),
  }))

  const sheetStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
  }))

  if (!mounted && !visible) return null

  return (
    <Modal
      visible={mounted || visible}
      transparent
      statusBarTranslucent
      animationType="none"
      onRequestClose={handleClose}
    >
      <KeyboardAvoidingView
        style={styles.root}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <Animated.View style={[styles.backdrop, backdropStyle]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={handleClose}
            accessibilityRole="button"
            accessibilityLabel={t('common.closeSheet')}
          />
        </Animated.View>

        <Animated.View
          style={[
            styles.sheet,
            {
              height: resolvedHeight,
              borderColor: colors.glassChromeBorder,
              paddingBottom: Math.max(insets.bottom, 18),
            },
            sheetStyle,
          ]}
        >
          <BlurView
            intensity={78}
            tint={colors.blurTint}
            style={StyleSheet.absoluteFill}
          />
          <View
            pointerEvents="none"
            style={[
              StyleSheet.absoluteFill,
              { backgroundColor: colors.sidebarOverlayBg },
            ]}
          />
          <GestureDetector gesture={panGesture}>
            <View style={styles.handleZone}>
              <View
                style={[
                  styles.handleBar,
                  { backgroundColor: colors.textMuted },
                ]}
              />
            </View>
          </GestureDetector>
          <View style={styles.content}>{children}</View>
        </Animated.View>
      </KeyboardAvoidingView>
    </Modal>
  )
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  backdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: overlays.scrimStrong,
  },
  sheet: {
    marginHorizontal: 8,
    marginBottom: 8,
    borderRadius: 36,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    overflow: 'hidden',
  },
  handleZone: {
    alignItems: 'center',
    paddingTop: 12,
    paddingBottom: 10,
  },
  handleBar: {
    width: 36,
    height: 4.5,
    borderRadius: 3,
    opacity: 0.45,
  },
  content: {
    flex: 1,
    gap: 12,
    paddingTop: 2,
  },
})
