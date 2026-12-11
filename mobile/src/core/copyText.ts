import { triggerSelectionHaptic } from '@/core/haptics'

export async function copyText(text: string): Promise<boolean> {
  if (!text) return false
  try {
    const expoClipboard = await import('expo-clipboard')
    if (typeof expoClipboard.setStringAsync !== 'function') return false
    await expoClipboard.setStringAsync(text)
    void triggerSelectionHaptic()
    return true
  } catch {
    return false
  }
}
