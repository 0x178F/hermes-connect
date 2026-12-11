const SCROLLED_UP_THRESHOLD_PX = 64
const SCROLL_TO_BOTTOM_FAB_PX = 180

export const MVCP_LOCKED = { minIndexForVisible: 0 } as const

export function computeInvertedScrollState(offsetY: number): {
  isScrolledUp: boolean
  showScrollToBottom: boolean
} {
  const clamped = Math.max(0, offsetY)
  return {
    isScrolledUp: clamped > SCROLLED_UP_THRESHOLD_PX,
    showScrollToBottom: clamped > SCROLL_TO_BOTTOM_FAB_PX,
  }
}
