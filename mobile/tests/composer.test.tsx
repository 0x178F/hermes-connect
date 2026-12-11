import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot } from 'test-renderer'

interface PickerAsset {
  base64?: string
  fileName?: string
  mimeType?: string
}

interface PickerResult {
  canceled: boolean
  assets?: PickerAsset[]
}

const native = vi.hoisted(() => ({
  imagePicker: vi.fn<() => Promise<PickerResult>>(),
  cameraPicker: vi.fn<() => Promise<PickerResult>>(),
  documentPicker: vi.fn(),
  permission: vi.fn(),
  client: { call: vi.fn() },
}))

vi.mock('react-native', async () => {
  const { createElement } = await import('react')
  return {
    View: 'View',
    Text: 'Text',
    TextInput: 'TextInput',
    ScrollView: 'ScrollView',
    Image: 'Image',
    Pressable: ({
      children,
      ...props
    }: {
      children?: React.ReactNode | ((state: { pressed: boolean }) => React.ReactNode)
    }) =>
      createElement(
        'Pressable',
        props,
        typeof children === 'function' ? children({ pressed: false }) : children,
      ),
    StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1, absoluteFill: {} },
    Keyboard: { dismiss: vi.fn() },
    Alert: { alert: vi.fn() },
    Share: { share: vi.fn() },
  }
})
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  FadeInDown: { duration: () => undefined },
  useSharedValue: (value: unknown) => ({ value }),
  useAnimatedStyle: (fn: () => unknown) => fn(),
  withSequence: (...v: unknown[]) => v.at(-1),
  withSpring: (v: unknown) => v,
}))
vi.mock('expo-haptics', () => ({
  impactAsync: vi.fn(async () => {}),
  selectionAsync: vi.fn(async () => {}),
  notificationAsync: vi.fn(async () => {}),
  ImpactFeedbackStyle: {},
  NotificationFeedbackType: {},
}))
vi.mock('@expo/vector-icons/Feather', () => ({ default: 'Feather' }))
vi.mock('expo-glass-effect', () => ({ GlassView: 'GlassView' }))
vi.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: native.imagePicker,
  launchCameraAsync: native.cameraPicker,
  requestCameraPermissionsAsync: native.permission,
}))
vi.mock('expo-document-picker', () => ({ getDocumentAsync: native.documentPicker }))
vi.mock('expo-file-system', () => ({
  File: class {
    size = 10
    base64 = async () => 'YQ=='
  },
}))
vi.mock('@/runtime/GatewayProvider', () => ({
  useGateway: () => ({ client: native.client, connectionState: 'open' }),
}))
vi.mock('@/core/i18n', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@/core/theme/tokens', () => ({
  useEffectivePalette: () => ({}),
  canUseNativeLiquidGlass: () => false,
  spacing: {},
  radius: {},
  typography: {},
}))
vi.mock('@/components/ui/BottomSheet', async () => {
  const { createElement } = await import('react')
  return {
    BottomSheet: ({
      children,
      visible,
    }: {
      children?: React.ReactNode
      visible?: boolean
    }) => (visible ? createElement('Sheet', null, children) : null),
  }
})
vi.mock('@/store/useChatStore', async () => {
  const { create } = await import('zustand')
  return {
    useChatStore: create(() => ({
      activeSessionId: 'A' as string | null,
      storedSessionId: null as string | null,
      isSwitchingSession: false,
    })),
  }
})
vi.mock('@/store/useSettingsStore', async () => {
  const { create } = await import('zustand')
  return {
    useSettingsStore: create(() => ({
      profile: 'default',
      appTheme: 'dark',
      gatewayUrl: 'wss://a.example',
      sessionToken: 'A-token',
    })),
  }
})

import { Composer } from '../src/components/chat/Composer'
import { useChatStore } from '../src/store/useChatStore'

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

describe('Composer', () => {
  let root: ReturnType<typeof createRoot>

  const composerProps = {
    isStreaming: false,
    onInterrupt: vi.fn(),
    onSend: vi.fn(async () => {}),
  }
  const input = () => root.container.queryAll((n) => n.type === 'TextInput')[0]!
  const changeText = async (text: string) => {
    await act(async () => {
      input().props.onChangeText(text)
    })
  }
  const pressables = () => root.container.queryAll((n) => n.type === 'Pressable')
  const sendButton = () => pressables().at(-1)!
  const press = async (node: ReturnType<typeof pressables>[number]) => {
    await act(async () => {
      node.props.onPress()
    })
  }
  const buttonsWithText = (text: string) =>
    root.container.queryAll(
      (node) =>
        node.type === 'Pressable' &&
        node.queryAll((child) => child.type === 'Text' && child.children.includes(text))
          .length > 0,
    )
  const choosePhotos = async () => {
    await press(pressables()[0]!)
    const button = pressables().find(
      (n) =>
        n.queryAll((c) => c.type === 'Text' && c.children.includes('chat.attachPhotos'))
          .length > 0,
    )!
    await press(button)
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    root = createRoot()
    useChatStore.setState({
      activeSessionId: 'A',
      storedSessionId: null,
      isSwitchingSession: false,
    })
    vi.clearAllMocks()
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('exposes accessibility labels on primary composer controls', async () => {
    await act(async () => root.render(<Composer {...composerProps} />))
    const labels = () =>
      root.container
        .queryAll((n) => n.props.accessibilityLabel)
        .map((n) => n.props.accessibilityLabel)
    expect(labels()).toContain('chat.attachLabel')
    expect(labels()).not.toContain('chat.sendLabel')

    await changeText('hello')
    expect(labels()).toContain('chat.sendLabel')

    await act(async () => root.render(<Composer {...composerProps} isStreaming />))
    expect(labels()).toContain('chat.stopLabel')
    expect(labels()).toContain('chat.attachLabel')
  })

  it('preserves draft text and exposes send failure when session.create rejects', async () => {
    const pending = deferred()
    const onSend = vi.fn(() => pending.promise)
    await act(async () => root.render(<Composer {...composerProps} onSend={onSend} />))
    await changeText('unsent draft')
    await press(sendButton())
    expect(input().props.value).toBe('unsent draft')
    await act(async () => {
      pending.reject(new Error('session.create rejected'))
      await pending.promise.catch(() => {})
    })
    expect(input().props.value).toBe('unsent draft')
    expect(
      root.container.queryAll((n) => n.props.accessibilityRole === 'alert'),
    ).toHaveLength(1)
  })

  it('clears only submitted text on send, preserving edits typed while the Promise is in flight', async () => {
    const pending = deferred()
    const onSend = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(undefined)
    await act(async () => root.render(<Composer {...composerProps} onSend={onSend} />))
    await changeText('first')
    await press(sendButton())
    await changeText('new text while sending')
    await press(sendButton())
    expect(onSend).toHaveBeenCalledTimes(1)
    await act(async () => {
      pending.resolve()
      await pending.promise
    })
    expect(input().props.value).toBe('new text while sending')
    await press(sendButton())
    expect(input().props.value).toBe('')
    expect(onSend).toHaveBeenLastCalledWith('new text while sending', undefined)
  })

  it('preserves a slash completion selected while a send is pending', async () => {
    vi.useFakeTimers()
    native.client.call.mockResolvedValue({
      items: [{ text: 'review', display: '/review', meta: '' }],
    })
    let finishSend!: () => void
    const onSend = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishSend = resolve
        }),
    )
    await act(async () =>
      root.render(
        <Composer isStreaming={false} onSend={onSend} onInterrupt={vi.fn()} />,
      ),
    )
    await changeText('/re')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60)
    })

    const send = root.container.queryAll(
      (node) =>
        node.type === 'Pressable' && node.props.accessibilityLabel === 'chat.sendLabel',
    )[0]!
    await press(send)
    expect(onSend).toHaveBeenCalledWith('/re', undefined)

    const suggestion = buttonsWithText('/review')[0]!
    await press(suggestion)
    expect(input().props.value).toBe('/review ')

    await act(async () => {
      finishSend()
    })
    expect(input().props.value).toBe('/review ')
  })

  it('prevents a picker started for session A from attaching or staging into session B', async () => {
    const picker = deferred<PickerResult>()
    native.imagePicker.mockReturnValue(picker.promise)
    const onAttachImage = vi.fn(async () => ({ attached: true }))
    await act(async () =>
      root.render(<Composer {...composerProps} onAttachImage={onAttachImage} />),
    )
    await choosePhotos()
    await act(async () => {
      useChatStore.setState({ activeSessionId: 'B' })
    })
    await act(async () => {
      picker.resolve({ canceled: false, assets: [{ base64: 'YQ==', fileName: 'A.png' }] })
      await picker.promise
    })
    expect(onAttachImage).not.toHaveBeenCalled()
    expect(
      root.container.queryAll(
        (n) => n.type === 'Text' && n.children.includes('A.png'),
      ),
    ).toHaveLength(0)
  })

  it('blocks send while upload is in flight and drops stale session A staging when switching to B', async () => {
    native.imagePicker.mockResolvedValue({
      canceled: false,
      assets: [{ base64: 'YQ==', fileName: 'A.png' }],
    })
    const upload = deferred<{ attached: boolean }>()
    const onAttachImage = vi.fn(() => upload.promise)
    const onSend = vi.fn(async () => {})
    await act(async () =>
      root.render(
        <Composer
          {...composerProps}
          onSend={onSend}
          onAttachImage={onAttachImage}
        />,
      ),
    )
    await changeText('draft')
    await choosePhotos()
    await press(sendButton())
    expect(onSend).not.toHaveBeenCalled()
    await act(async () => {
      useChatStore.setState({ activeSessionId: 'B' })
    })
    await act(async () => {
      upload.resolve({ attached: true })
      await upload.promise
    })
    expect(
      root.container.queryAll(
        (n) => n.type === 'Text' && n.children.includes('A.png'),
      ),
    ).toHaveLength(0)
  })

  it('scopes staged attachments while preserving text and upload across null-to-first-session creation', async () => {
    await act(async () => {
      useChatStore.setState({ activeSessionId: null })
    })
    native.imagePicker.mockResolvedValue({
      canceled: false,
      assets: [{ base64: 'YQ==', fileName: 'first.png' }],
    })
    const onAttachImage = vi.fn(async () => {
      useChatStore.setState({ activeSessionId: 'first' })
      return { attached: true }
    })
    await act(async () =>
      root.render(<Composer {...composerProps} onAttachImage={onAttachImage} />),
    )
    await changeText('initial draft')
    await choosePhotos()
    expect(input().props.value).toBe('initial draft')
    expect(
      root.container.queryAll(
        (n) => n.type === 'Text' && n.children.includes('first.png'),
      ),
    ).toHaveLength(1)
    await act(async () => {
      useChatStore.setState({ activeSessionId: 'B' })
    })
    expect(
      root.container.queryAll(
        (n) => n.type === 'Text' && n.children.includes('first.png'),
      ),
    ).toHaveLength(0)
  })

  it('opens photo picker inline without Sheet/Modal collision and normalizes HEIC photo to JPEG', async () => {
    const onAttachImage = vi.fn(async () => ({ attached: true }))
    const onSend = vi.fn(async () => {})
    native.imagePicker.mockResolvedValue({
      canceled: false,
      assets: [
        {
          base64: '/9j/4AAQSkZJRg==',
          fileName: 'IMG_0042.HEIC',
          mimeType: 'image/heic',
        },
      ],
    })

    await act(async () =>
      root.render(
        <Composer
          {...composerProps}
          onAttachImage={onAttachImage}
          onSend={onSend}
        />,
      ),
    )

    await press(pressables()[0]!)
    expect(
      root.container.queryAll((n) => (n.type as unknown) === 'Sheet'),
    ).toHaveLength(0)

    const photoBtn = pressables().find(
      (n) =>
        n.queryAll((c) => c.type === 'Text' && c.children.includes('chat.attachPhotos'))
          .length > 0,
    )!
    await press(photoBtn)

    expect(onAttachImage).toHaveBeenCalledWith(
      '/9j/4AAQSkZJRg==',
      'IMG_0042.jpg',
      'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
    )
    expect(
      root.container.queryAll(
        (n) => n.type === 'Text' && n.children.includes('IMG_0042.jpg'),
      ),
    ).toHaveLength(1)
    await press(sendButton())
    expect(onSend).toHaveBeenCalledWith(
      'chat.inspectImagePrompt',
      'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
    )
  })

  it('keeps staged images and clears text when reconnect rotates runtime id on the same stored session', async () => {
    useChatStore.setState({
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      isSwitchingSession: false,
    })
    const pending = deferred<void>()
    const onSend = vi.fn(() => pending.promise)
    const onAttachImage = vi.fn(async () => ({ attached: true }))
    native.imagePicker.mockResolvedValue({
      canceled: false,
      assets: [{ base64: '/9j/4AAQSkZJRg==', fileName: 'snap.jpg', mimeType: 'image/jpeg' }],
    })

    await act(async () =>
      root.render(
        <Composer
          {...composerProps}
          onAttachImage={onAttachImage}
          onSend={onSend}
        />,
      ),
    )

    await choosePhotos()
    await changeText('message across reconnect')

    await press(sendButton())
    await act(async () => {
      useChatStore.setState({ activeSessionId: 'runtime-a2', storedSessionId: 'stored-a' })
    })
    expect(
      root.container.queryAll(
        (n) => n.type === 'Text' && n.children.includes('snap.jpg'),
      ),
    ).toHaveLength(1)

    await act(async () => {
      pending.resolve()
      await pending.promise
    })
    expect(input().props.value).toBe('')
    expect(
      root.container.queryAll(
        (n) => n.type === 'Text' && n.children.includes('snap.jpg'),
      ),
    ).toHaveLength(0)
  })

  it('clears text on first send from a blank chat even while startNewSession toggles isSwitchingSession', async () => {
    useChatStore.setState({
      activeSessionId: null,
      storedSessionId: null,
      isSwitchingSession: false,
    })
    const createPending = deferred<void>()
    const submitPending = deferred<void>()
    const onSend = vi.fn(async () => {
      useChatStore.setState({ isSwitchingSession: true })
      await createPending.promise
      useChatStore.setState({
        activeSessionId: 'first-rt',
        storedSessionId: 'first-stored',
        isSwitchingSession: false,
      })
      await submitPending.promise
    })
    await act(async () => root.render(<Composer {...composerProps} onSend={onSend} />))
    await changeText('hello first chat')
    await press(sendButton())
    // Settle session creation first so Composer re-renders with the new storedSessionId
    // before onSend resolves (proves storedSessionChanged honors ownFirstSession).
    await act(async () => {
      createPending.resolve()
      await createPending.promise
    })
    await act(async () => {
      submitPending.resolve()
      await submitPending.promise
    })
    expect(input().props.value).toBe('')
  })

  it('unlocks sending in session B immediately when switching away from an in-flight upload in session A', async () => {
    native.imagePicker.mockResolvedValue({
      canceled: false,
      assets: [{ base64: 'YQ==', fileName: 'slow.png' }],
    })
    const upload = deferred<{ attached: boolean }>()
    const onAttachImage = vi.fn(() => upload.promise)
    const onSend = vi.fn(async () => {})
    await act(async () =>
      root.render(
        <Composer {...composerProps} onAttachImage={onAttachImage} onSend={onSend} />,
      ),
    )
    await choosePhotos()
    await act(async () => {
      useChatStore.setState({ activeSessionId: 'B', storedSessionId: 'stored-b' })
    })
    await changeText('send in B while A upload hangs')
    await press(sendButton())
    expect(onSend).toHaveBeenCalledWith('send in B while A upload hangs', undefined)
    await act(async () => {
      upload.resolve({ attached: true })
      await upload.promise
    })
  })

  it('drops a picker started on an offline cached session when storedSessionId switches', async () => {
    useChatStore.setState({
      activeSessionId: null,
      storedSessionId: 'stored-a',
      isSwitchingSession: false,
    })
    const picker = deferred<PickerResult>()
    native.imagePicker.mockReturnValue(picker.promise)
    const onAttachImage = vi.fn(async () => ({ attached: true }))
    await act(async () =>
      root.render(<Composer {...composerProps} onAttachImage={onAttachImage} />),
    )
    await choosePhotos()
    await act(async () => {
      useChatStore.setState({ activeSessionId: null, storedSessionId: 'stored-b' })
    })
    await act(async () => {
      picker.resolve({ canceled: false, assets: [{ base64: 'YQ==', fileName: 'A.png' }] })
      await picker.promise
    })
    expect(onAttachImage).not.toHaveBeenCalled()
  })
})
