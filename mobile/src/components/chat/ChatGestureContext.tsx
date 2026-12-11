import { createContext, useContext, useMemo } from 'react'
import { ScrollView, type ScrollViewProps } from 'react-native'
import {
  Gesture,
  GestureDetector,
  type GestureType,
} from 'react-native-gesture-handler'

/**
 * Exposes ChatScreen's full-canvas horizontal drawer pan gesture so nested
 * horizontal ScrollViews (markdown tables, code blocks) can block it on iOS
 * and prevent left/right drags from opening the sidebar or losing touches.
 */
export const ChatDrawerPanGestureContext = createContext<GestureType | null>(
  null,
)

function useChatDrawerPanGesture(): GestureType | null {
  return useContext(ChatDrawerPanGestureContext)
}

export function HorizontalProseScrollView({
  scrollEnabled = true,
  children,
  ...rest
}: ScrollViewProps) {
  const drawerPanGesture = useChatDrawerPanGesture()

  const nativeScrollGesture = useMemo(() => {
    if (!drawerPanGesture) return null
    return Gesture.Native()
      .enabled(scrollEnabled)
      .disallowInterruption(true)
      .shouldCancelWhenOutside(false)
      .blocksExternalGesture(drawerPanGesture)
  }, [drawerPanGesture, scrollEnabled])

  const scrollView = (
    <ScrollView
      horizontal
      nestedScrollEnabled
      directionalLockEnabled
      scrollEnabled={scrollEnabled}
      {...rest}
    >
      {children}
    </ScrollView>
  )

  if (!nativeScrollGesture) {
    return scrollView
  }

  return (
    <GestureDetector gesture={nativeScrollGesture}>{scrollView}</GestureDetector>
  )
}
