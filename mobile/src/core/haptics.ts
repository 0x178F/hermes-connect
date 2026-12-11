export async function triggerSelectionHaptic(): Promise<void> {
  try {
    const haptics = await import('expo-haptics')
    await haptics.selectionAsync()
  } catch {}
}

export async function triggerImpactHaptic(
  style: 'light' | 'medium' = 'medium',
): Promise<void> {
  try {
    const haptics = await import('expo-haptics')
    const feedback =
      style === 'light'
        ? haptics.ImpactFeedbackStyle.Light
        : haptics.ImpactFeedbackStyle.Medium
    await haptics.impactAsync(feedback)
  } catch {}
}
