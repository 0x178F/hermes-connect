import React, { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { createRoot } from 'test-renderer'

vi.mock('react-native', () => ({
  Platform: { OS: 'ios', select: (c: Record<string, unknown>) => c.ios ?? c.default },
  Pressable: 'Pressable',
  StyleSheet: { create: (s: unknown) => s },
  Text: 'Text',
  View: 'View',
}))
vi.mock('expo-updates', () => ({ reloadAsync: vi.fn(async () => {}) }))
vi.mock('expo-glass-effect', () => ({
  isGlassEffectAPIAvailable: () => false,
  isLiquidGlassAvailable: () => false,
}))

import * as Updates from 'expo-updates'
import { ErrorBoundary } from '../src/components/ui/ErrorBoundary'

const Text = 'Text' as unknown as React.FC<{ children?: React.ReactNode }>

const Throw = (): never => {
  throw new Error('render blew up')
}

const treeText = (root: ReturnType<typeof createRoot>) =>
  JSON.stringify(
    root.container.queryAll(() => true).map(n => n.children ?? n.props ?? null),
  )

describe('ErrorBoundary', () => {
  it('renders children when nothing throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const root = createRoot()
    await act(async () =>
      root.render(
        <ErrorBoundary>
          <Text>safe</Text>
        </ErrorBoundary>,
      ),
    )
    expect(treeText(root)).toContain('safe')
    await act(async () => root.unmount())
    warn.mockRestore()
  })

  it('a render crash lands on the recovery fallback, not a crash loop', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const root = createRoot()
    await act(async () =>
      root.render(
        <ErrorBoundary>
          <Throw />
        </ErrorBoundary>,
      ),
    )
    const text = treeText(root)
    expect(text).toContain('Something went wrong')
    expect(text).not.toContain('render blew up')
    expect(text).toContain('Restart')
    await act(async () => root.unmount())
    warn.mockRestore()
  })

  it('clears error state to re-mount children when Updates.reloadAsync fails in embedded/dev mode', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(Updates.reloadAsync).mockRejectedValueOnce(new Error('Updates disabled'))
    let shouldThrow = true
    const Flaky = () => {
      if (shouldThrow) throw new Error('transient crash')
      return <Text>recovered</Text>
    }
    const root = createRoot()
    await act(async () =>
      root.render(
        <ErrorBoundary>
          <Flaky />
        </ErrorBoundary>,
      ),
    )
    expect(treeText(root)).toContain('Something went wrong')
    expect(treeText(root)).not.toContain('transient crash')
    shouldThrow = false
    const btn = root.container.queryAll((n) => n.type === 'Pressable')[0]!
    await act(async () => {
      btn.props.onPress()
    })
    expect(treeText(root)).toContain('recovered')
    await act(async () => root.unmount())
    warn.mockRestore()
  })
})
