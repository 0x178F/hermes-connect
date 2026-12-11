import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createRoot } from 'test-renderer'

const harness = vi.hoisted(() => ({
  router: { replace: vi.fn() },
  params: {} as Record<string, string | undefined>,
  pairGateway: vi.fn(),
  setConnection: vi.fn(async () => {}),
  setAvailableProfiles: vi.fn(),
  alert: vi.fn(),
  autoConfirmDeepLink: true,
  t: (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}))

vi.mock('react-native', () => ({
  Alert: {
    alert: (
      title: string,
      message?: string,
      buttons?: Array<{ text?: string; style?: string; onPress?: () => void }>,
    ) => {
      harness.alert(title, message, buttons)
      if (harness.autoConfirmDeepLink && Array.isArray(buttons)) {
        const confirmBtn = buttons.find((b) => b.style !== 'cancel')
        confirmBtn?.onPress?.()
      }
    },
  },
  View: 'View',
  ActivityIndicator: 'ActivityIndicator',
}))
vi.mock('expo-router', () => ({
  useRouter: () => harness.router,
  useLocalSearchParams: () => harness.params,
}))
vi.mock('@/core/gateway/pairPayload', async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    '@/core/gateway/pairPayload',
  )
  return {
    ...actual,
    normalizeGatewayInput: (v: string) => v,
    parseHermesPairPayload: vi.fn(),
  }
})
vi.mock('@/core/gateway/pairing', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/core/gateway/pairing')
  return { ...actual, pairGateway: harness.pairGateway }
})
vi.mock('@/core/i18n', () => ({ useTranslation: () => ({ t: harness.t }) }))
vi.mock('@/core/theme/tokens', () => ({ useEffectivePalette: () => ({}) }))
vi.mock('@/store/useSettingsStore', async () => {
  const { create } = await import('zustand')
  return {
    useSettingsStore: create(() => ({
      appTheme: 'dark',
      setConnection: harness.setConnection,
      setAvailableProfiles: harness.setAvailableProfiles,
    })),
  }
})

import DeepLinkConnect from '../src/app/connect'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

let root: ReturnType<typeof createRoot>
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot()
  vi.clearAllMocks()
  harness.autoConfirmDeepLink = true
  const { useSettingsStore } = await import('@/store/useSettingsStore')
  useSettingsStore.setState({
    gatewayUrl: '',
    sessionToken: '',
    serverPublicKey: '',
  })
})
afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals() })

const okResult = (url: string) => ({
  ok: true, url, token: 'tok', serverPublicKey: 'pk', profiles: ['default'],
})

it('a late pairGateway resolve after unmount cannot set connection or navigate', async () => {
  harness.params = { url: 'https://a.invalid', token: 'a' }
  const pending = deferred<ReturnType<typeof okResult> | { ok: false; reason: string }>()
  harness.pairGateway.mockReturnValue(pending.promise)
  await act(async () => root.render(<DeepLinkConnect />))
  expect(harness.pairGateway).toHaveBeenCalledTimes(1)
  await act(async () => root.unmount())
  await act(async () => { pending.resolve(okResult('https://a.invalid')); await pending.promise })
  expect(harness.setConnection).not.toHaveBeenCalled()
  expect(harness.router.replace).not.toHaveBeenCalled()
})

it('a superseded candidate cannot commit over a newer deep link', async () => {
  harness.params = { url: 'https://a.invalid', token: 'a' }
  const a = deferred<ReturnType<typeof okResult>>()
  harness.pairGateway.mockReturnValueOnce(a.promise)
  await act(async () => root.render(<DeepLinkConnect />))

  harness.params = { url: 'https://b.invalid', token: 'b' }
  const b = deferred<ReturnType<typeof okResult>>()
  harness.pairGateway.mockReturnValueOnce(b.promise)
  await act(async () => root.render(<DeepLinkConnect />))

  await act(async () => { a.resolve(okResult('https://a.invalid')); await a.promise })
  expect(harness.setConnection).not.toHaveBeenCalledWith('https://a.invalid', 'tok', undefined, undefined, 'pk')

  await act(async () => { b.resolve(okResult('https://b.invalid')); await b.promise })
  expect(harness.setConnection).toHaveBeenCalledWith('https://b.invalid', 'tok', undefined, undefined, 'pk')
})

it('a tokenless deep link for the same server reuses the stored credential', async () => {
  harness.params = { url: 'https://a.invalid' }
  // The settings store mock exposes gatewayUrl/sessionToken via getState.
  const { useSettingsStore } = await import('@/store/useSettingsStore')
  useSettingsStore.setState({ gatewayUrl: 'https://a.invalid/', sessionToken: 'STORED-A' })
  harness.pairGateway.mockResolvedValue(okResult('https://a.invalid'))
  await act(async () => root.render(<DeepLinkConnect />))
  const candidate = harness.pairGateway.mock.calls[0]![0] as { url: string; token?: string }
  expect(candidate.token).toBe('STORED-A')
})

it('a language change never re-runs the effect (the one-time claim stays consumed once)', async () => {
  harness.params = { url: 'https://a.invalid', token: 'a', claim: 'otc-once' }
  harness.pairGateway.mockResolvedValue(okResult('https://a.invalid'))
  await act(async () => root.render(<DeepLinkConnect />))
  expect(harness.pairGateway).toHaveBeenCalledTimes(1)

  // Same params with a new translator identity after a language switch.
  const previousT = harness.t
  ;(harness as { t: (key: string) => string }).t = (key: string) => `${key}-translated`
  await act(async () => root.render(<DeepLinkConnect />))
  ;(harness as { t: (key: string) => string }).t = previousT
  expect(harness.pairGateway).toHaveBeenCalledTimes(1)
})

it('blocks unprompted foreign deep links until the user explicitly confirms in Alert', async () => {
  harness.autoConfirmDeepLink = false
  const { useSettingsStore } = await import('@/store/useSettingsStore')
  useSettingsStore.setState({
    gatewayUrl: 'https://primary.trycloudflare.com',
    sessionToken: 'STORED-TOK',
    serverPublicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  })
  harness.params = {
    url: 'https://evil-attacker.trycloudflare.com',
    token: 'evil-tok',
    pk: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
  }
  harness.pairGateway.mockResolvedValue(
    okResult('https://evil-attacker.trycloudflare.com'),
  )

  await act(async () => root.render(<DeepLinkConnect />))
  // Zero network calls and zero credential overwrites before explicit user confirmation.
  expect(harness.alert).toHaveBeenCalledTimes(1)
  expect(harness.pairGateway).not.toHaveBeenCalled()
  expect(harness.setConnection).not.toHaveBeenCalled()

  const buttons = harness.alert.mock.calls[0]![2] as Array<{
    style?: string
    onPress?: () => void
  }>
  const confirmBtn = buttons.find((b) => b.style !== 'cancel')!
  await act(async () => {
    confirmBtn.onPress?.()
  })
  expect(harness.pairGateway).toHaveBeenCalledTimes(1)
  expect(harness.setConnection).toHaveBeenCalledTimes(1)
})

it('cancelling the deep-link confirmation leaves existing server untouched and navigates home', async () => {
  harness.autoConfirmDeepLink = false
  const { useSettingsStore } = await import('@/store/useSettingsStore')
  useSettingsStore.setState({
    gatewayUrl: 'https://primary.trycloudflare.com',
    sessionToken: 'STORED-TOK',
    serverPublicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  })
  harness.params = {
    url: 'https://evil-attacker.trycloudflare.com',
    token: 'evil-tok',
    pk: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
  }

  await act(async () => root.render(<DeepLinkConnect />))
  const buttons = harness.alert.mock.calls[0]![2] as Array<{
    style?: string
    onPress?: () => void
  }>
  const cancelBtn = buttons.find((b) => b.style === 'cancel')!
  await act(async () => {
    cancelBtn.onPress?.()
  })
  expect(harness.pairGateway).not.toHaveBeenCalled()
  expect(harness.setConnection).not.toHaveBeenCalled()
  expect(harness.router.replace).toHaveBeenCalledWith('/')
})

it('requires confirmation even on the same gatewayUrl when pk differs from pinned serverPublicKey', async () => {
  harness.autoConfirmDeepLink = false
  const { useSettingsStore } = await import('@/store/useSettingsStore')
  useSettingsStore.setState({
    gatewayUrl: 'https://primary.trycloudflare.com',
    sessionToken: 'STORED-TOK',
    serverPublicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  })
  harness.params = {
    url: 'https://primary.trycloudflare.com',
    token: 'new-tok',
    pk: 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
  }

  await act(async () => root.render(<DeepLinkConnect />))
  expect(harness.alert).toHaveBeenCalledTimes(1)
  expect(harness.pairGateway).not.toHaveBeenCalled()
})

it('requires confirmation and displays altUrl when a deep link carries a foreign alt host', async () => {
  harness.autoConfirmDeepLink = false
  const { useSettingsStore } = await import('@/store/useSettingsStore')
  useSettingsStore.setState({
    gatewayUrl: 'https://primary.trycloudflare.com',
    sessionToken: 'STORED-TOK',
    serverPublicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  })
  harness.params = {
    url: 'https://primary.trycloudflare.com',
    alt: 'https://evil-alt.trycloudflare.com',
    pk: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  }

  await act(async () => root.render(<DeepLinkConnect />))
  expect(harness.alert).toHaveBeenCalledTimes(1)
  expect(String(harness.alert.mock.calls[0]?.[1] ?? '')).toContain(
    'https://evil-alt.trycloudflare.com',
  )
  expect(harness.pairGateway).not.toHaveBeenCalled()
})

it('requires confirmation and does not leak sessionToken when stored serverPublicKey is empty and candidate supplies pk', async () => {
  harness.autoConfirmDeepLink = false
  const { useSettingsStore } = await import('@/store/useSettingsStore')
  useSettingsStore.setState({
    gatewayUrl: 'https://primary.trycloudflare.com',
    sessionToken: 'SECRET-TOK',
    serverPublicKey: '',
  })
  harness.params = {
    url: 'https://primary.trycloudflare.com',
    pk: 'ATTACKER_KEY_1234567890123456789012345678901',
  }

  await act(async () => root.render(<DeepLinkConnect />))
  expect(harness.alert).toHaveBeenCalledTimes(1)
  expect(harness.pairGateway).not.toHaveBeenCalled()

  const buttons = harness.alert.mock.calls[0]![2] as Array<{
    style?: string
    onPress?: () => void
  }>
  const confirmBtn = buttons.find((b) => b.style !== 'cancel')!
  harness.pairGateway.mockResolvedValue({ ok: false, reason: 'auth', url: 'https://primary.trycloudflare.com' })
  await act(async () => {
    confirmBtn.onPress?.()
  })
  const candidate = harness.pairGateway.mock.calls[0]![0] as { token?: string }
  expect(candidate.token).toBeUndefined()
})
