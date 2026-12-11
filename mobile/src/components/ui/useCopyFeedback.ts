import { useCallback, useEffect, useRef, useState } from 'react'

import { copyText } from '@/core/copyText'

export function useCopyFeedback(resetKey?: string) {
  const [slot, setSlot] = useState<{ key: string | undefined; copied: boolean }>(
    () => ({ key: resetKey, copied: false }),
  )
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const copied = slot.key === resetKey ? slot.copied : false

  useEffect(
    () => () => {
      mountedRef.current = false
      if (timerRef.current) clearTimeout(timerRef.current)
    },
    [],
  )

  const copy = useCallback(
    async (text: string | undefined | null): Promise<boolean> => {
      if (!text || !(await copyText(text))) return false
      if (!mountedRef.current) return true
      setSlot({ key: resetKey, copied: true })
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => {
        if (!mountedRef.current) return
        setSlot((prev) =>
          prev.key === resetKey ? { key: resetKey, copied: false } : prev,
        )
      }, 1500)
      return true
    },
    [resetKey],
  )

  return { copied, copy }
}
