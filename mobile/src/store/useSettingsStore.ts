import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'

import {
  type SavedGatewayServer,
  defaultServerLabel,
  sanitizeSavedServer,
  upsertSavedServerList,
} from '@/core/gateway/pairPayload'
import { sameGatewayUrl } from '@/core/gateway/pairing'
import {
  deleteServerToken,
  loadServerToken,
  saveServerToken,
  zustandMMKVStorage,
} from '@/core/storage/mmkvStorage'
import { type AppThemeMode } from '@/core/theme/tokens'
import { detectDeviceLanguage, translate } from '@/core/i18n/translate'
import type { SupportedLocale } from '@/core/i18n/translations'

export interface RendezvousConfig {
  base: string
  topic: string
  key: string
  /**
   * Pinned server key and profile that own this board so a board from one
   * server cannot rotate another server's URL.
   */
  serverPublicKey: string
  profile: string
}

interface SettingsState {
  gatewayUrl: string
  profile: string
  availableProfiles: string[]
  sessionToken: string
  savedServers: SavedGatewayServer[]
  /** Address board config, learned over the sealed channel after connect. */
  rendezvous: RendezvousConfig | null
  expoPushToken: string | null
  pinnedModels: string[]
  appTheme: AppThemeMode
  appLanguage: SupportedLocale
  mainModel: string
  mainModelProvider: string
  hydrated: boolean
  /** Last server-token/switch failure, rendered by the settings screen. */
  error: string | null
  setExpoPushToken: (token: string | null) => void
  setMainModel: (model: string, provider: string) => void
  togglePinModel: (modelKey: string) => void
  setAppTheme: (theme: AppThemeMode) => void
  setAppLanguage: (lang: SupportedLocale) => void
  setConnection: (
    gatewayUrl: string,
    sessionToken: string,
    profile?: string,
    name?: string,
    serverPublicKey?: string,
  ) => Promise<void>
  serverPublicKey: string
  setAvailableProfiles: (profiles: string[]) => void
  selectSavedServer: (serverId: string) => Promise<void>
  removeSavedServer: (serverId: string) => Promise<void>
  /** Rotates the saved tunnel URL after a verified rendezvous announcement. */
  refreshTunnelUrl: (oldUrl: string, newUrl: string) => void
  hydrateSecureToken: () => Promise<void>
}

const HYDRATION_WAIT_TIMEOUT_MS = 5_000
let selectServerSeq = 0

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set, get) => ({
      gatewayUrl: '',
      profile: 'default',
      availableProfiles: ['default'],
      sessionToken: '',
      savedServers: [],
      rendezvous: null,
      serverPublicKey: '',
      expoPushToken: null,
      pinnedModels: [],
      appTheme: 'auto',
      appLanguage: detectDeviceLanguage(),
      mainModel: '',
      mainModelProvider: '',
      hydrated: false,
      error: null,

      setExpoPushToken: (token: string | null) => set({ expoPushToken: token }),

      setMainModel: (model: string, provider: string) => {
        set({
          mainModel: model.trim(),
          mainModelProvider: provider.trim(),
        })
      },

      togglePinModel: (modelKey: string) =>
        set((state) => ({
          pinnedModels: state.pinnedModels.includes(modelKey)
            ? state.pinnedModels.filter((k) => k !== modelKey)
            : [modelKey, ...state.pinnedModels],
        })),

      setAppTheme: (theme: AppThemeMode) => {
        set({ appTheme: theme })
      },

      setAppLanguage: (lang: SupportedLocale) => {
        set({ appLanguage: lang })
      },

      setConnection: async (gatewayUrl, sessionToken, profile, name, serverPublicKey) => {
        const cleanUrl = gatewayUrl.trim().replace(/\/+$/, '')
        const cleanToken = sessionToken.trim()
        const reqId = ++selectServerSeq
        let saveError: string | null = null
        if (cleanUrl && cleanToken) {
          const saved = await saveServerToken(cleanUrl, cleanToken)
          if (reqId !== selectServerSeq) return
          if (!saved) {
            saveError = translate('errors.serverSwitchFailed')
          }
        }
        set((state) => {
          const nextUrl = cleanUrl || state.gatewayUrl
          const existingServer = state.savedServers.find(
            (server) => sameGatewayUrl(server.url, nextUrl),
          )
          const sameUrl = sameGatewayUrl(state.gatewayUrl, nextUrl)
          const nextServerPublicKey =
            serverPublicKey !== undefined
              ? serverPublicKey
              : sameUrl
                ? state.serverPublicKey || existingServer?.serverPublicKey || ''
                : existingServer?.serverPublicKey || ''
          const sameServerIdentity =
            sameUrl &&
            (!nextServerPublicKey ||
              !state.serverPublicKey ||
              nextServerPublicKey === state.serverPublicKey)
          const nextProfile =
            (profile ?? '').trim() ||
            (sameServerIdentity ? state.profile : existingServer?.profile || 'default')
          const sameScope = sameServerIdentity && nextProfile === state.profile
          return {
            error: saveError,
            gatewayUrl: nextUrl,
            sessionToken: cleanToken,
            profile: nextProfile,
            serverPublicKey: nextServerPublicKey,
            ...(!sameScope
              ? {
                  availableProfiles: ['default'],
                  mainModel: '',
                  mainModelProvider: '',
                }
              : {}),
            // A board belongs to one server identity; switching servers
            // drops it until the new connection's rendezvous.info arrives.
            rendezvous:
              state.rendezvous &&
              state.rendezvous.serverPublicKey === nextServerPublicKey &&
              state.rendezvous.profile === nextProfile
                ? state.rendezvous
                : null,
            // Tokens live in SecureStore (per URL); never persist them here.
            savedServers: upsertSavedServerList(state.savedServers, {
              url: nextUrl,
              profile: nextProfile,
              name,
              serverPublicKey: nextServerPublicKey,
            }),
          }
        })
      },

      setAvailableProfiles: (profiles: string[]) => {
        const cleaned = Array.from(
          new Set(
            ['default', ...(Array.isArray(profiles) ? profiles : [])]
              .map((p) => (typeof p === 'string' ? p.trim() : ''))
              .filter(Boolean),
          ),
        )
        set({ availableProfiles: cleaned })
      },

      selectSavedServer: async (serverId: string) => {
        const target = get().savedServers.find((s) => s && s.id === serverId)
        if (!target) return
        const reqId = ++selectServerSeq
        set({ error: null })
        try {
          const loaded = await loadServerToken(target.url)
          if (reqId !== selectServerSeq) return
          const token = loaded || ''
          await get().setConnection(
            target.url,
            token,
            target.profile,
            target.name,
            target.serverPublicKey ?? '',
          )
        } catch {
          if (reqId === selectServerSeq) {
            set({ error: translate('errors.serverSwitchFailed') })
          }
        }
      },

      removeSavedServer: async (serverId: string) => {
        const state = get()
        const removed = state.savedServers.find((s) => s && s.id === serverId)
        const reqId = ++selectServerSeq
        set({ error: null })

        try {
          if (removed) await deleteServerToken(removed.url)
        } catch {
          set({ error: translate('errors.serverSwitchFailed') })
        }

        const isStillCurrent = () =>
          Boolean(removed && sameGatewayUrl(removed.url, get().gatewayUrl ?? ''))

        if (!isStillCurrent()) {
          set((cur) => ({
            savedServers: cur.savedServers.filter((s) => s && s.id !== serverId),
          }))
          return
        }

        const latestRemaining = get().savedServers.filter((s) => s && s.id !== serverId)
        const nextServer = latestRemaining[0]
        if (nextServer) {
          let nextToken = ''
          try {
            nextToken = (await loadServerToken(nextServer.url)) || ''
          } catch {
            set({ error: translate('errors.serverSwitchFailed') })
          }
          if (reqId !== selectServerSeq) {
            set((cur) => ({
              savedServers: cur.savedServers.filter((s) => s && s.id !== serverId),
            }))
            return
          }
          set((cur) => {
            const nextSaved = cur.savedServers.filter((s) => s && s.id !== serverId)
            const stillRemovingActive =
              removed && sameGatewayUrl(removed.url, cur.gatewayUrl ?? '')
            if (!stillRemovingActive) {
              return { savedServers: nextSaved }
            }
            return {
              gatewayUrl: nextServer.url,
              sessionToken: nextToken,
              profile: nextServer.profile || 'default',
              serverPublicKey: nextServer.serverPublicKey ?? '',
              rendezvous: null,
              availableProfiles: ['default'],
              mainModel: '',
              mainModelProvider: '',
              savedServers: nextSaved,
            }
          })
        } else {
          set((cur) => {
            const stillRemovingActive =
              removed && sameGatewayUrl(removed.url, cur.gatewayUrl ?? '')
            if (!stillRemovingActive) {
              return {
                savedServers: cur.savedServers.filter((s) => s && s.id !== serverId),
              }
            }
            return {
              gatewayUrl: '',
              sessionToken: '',
              profile: 'default',
              serverPublicKey: '',
              rendezvous: null,
              availableProfiles: ['default'],
              mainModel: '',
              mainModelProvider: '',
              savedServers: [],
            }
          })
        }
      },

      refreshTunnelUrl: (oldUrl, newUrl) => {
        const from = oldUrl.trim().replace(/\/+$/, '')
        const to = newUrl.trim().replace(/\/+$/, '')
        if (!from || !to || sameGatewayUrl(from, to)) return
        set((state) => ({
          gatewayUrl: sameGatewayUrl(state.gatewayUrl, from) ? to : state.gatewayUrl,
          savedServers: state.savedServers.map((s) => {
            if (!sameGatewayUrl(s.url, from)) return s
            // Auto-derived host labels must follow the URL so the settings
            // screen does not keep showing the initial pairing address.
            const autoLabel = defaultServerLabel(from)
            return {
              ...s,
              url: to,
              ...(s.name === autoLabel ? { name: defaultServerLabel(to) } : {}),
            }
          }),
        }))
      },

      hydrateSecureToken: async () => {
        // Wait for persisted settings to finish async rehydration before reading
        // gatewayUrl, otherwise partialized credentials would stay empty for
        // the session.
        if (!useSettingsStore.persist.hasHydrated()) {
          await new Promise<void>(resolve => {
            let unsub: (() => void) | null = null
            const timer = setTimeout(() => {
              unsub?.()
              resolve()
            }, HYDRATION_WAIT_TIMEOUT_MS)
            unsub = useSettingsStore.persist.onFinishHydration(() => {
              clearTimeout(timer)
              unsub?.()
              resolve()
            })
          })
        }
        // Do not mark hydrated with empty defaults if encrypted storage stayed
        // locked (e.g. background wake while iOS Keychain is unavailable).
        if (!useSettingsStore.persist.hasHydrated()) {
          return
        }
        const snapshot = get()
        const snapshotUrl = snapshot.gatewayUrl

        let activeServerToken = ''
        if (snapshotUrl) {
          try {
            activeServerToken = await loadServerToken(snapshotUrl)
          } catch {
            // Keychain locked (e.g. background launch); stay unhydrated so
            // foreground resume retries without clobbering state.
            return
          }
        }

        const current = get()
        const sameConnection =
          current.gatewayUrl === snapshotUrl &&
          current.sessionToken === snapshot.sessionToken
        const activeServer = current.savedServers.find(
          (server) => sameGatewayUrl(server.url, current.gatewayUrl),
        )
        set({
          hydrated: true,
          ...(sameConnection
            ? {
                sessionToken: activeServerToken || snapshot.sessionToken,
                serverPublicKey:
                  activeServer?.serverPublicKey ?? snapshot.serverPublicKey,
              }
            : {}),
        })
      },
    }),
    {
      name: 'hermes-mobile-settings',
      // unlockSecureStorage() must run first; the boot path rehydrates.
      skipHydration: true,
      version: 3,
      storage: createJSONStorage(() => zustandMMKVStorage),
      migrate: (persistedState) => {
        const persisted = (persistedState ?? {}) as Partial<SettingsState>
        return {
          gatewayUrl:
            typeof persisted.gatewayUrl === 'string' ? persisted.gatewayUrl : '',
          serverPublicKey:
            typeof persisted.serverPublicKey === 'string'
              ? persisted.serverPublicKey
              : '',
          profile:
            typeof persisted.profile === 'string' && persisted.profile.trim()
              ? persisted.profile
              : 'default',
          savedServers: Array.isArray(persisted.savedServers)
            ? persisted.savedServers
                .filter((s) => s && typeof s.url === 'string')
                .map(sanitizeSavedServer)
            : [],
          expoPushToken:
            typeof persisted.expoPushToken === 'string' || persisted.expoPushToken === null
              ? persisted.expoPushToken
              : null,
          rendezvous: persisted.rendezvous ?? null,
          pinnedModels: Array.isArray(persisted.pinnedModels)
            ? persisted.pinnedModels
            : [],
          ...(persisted.appTheme ? { appTheme: persisted.appTheme } : {}),
          ...(persisted.appLanguage ? { appLanguage: persisted.appLanguage } : {}),
          ...(typeof persisted.mainModel === 'string'
            ? { mainModel: persisted.mainModel }
            : {}),
          ...(typeof persisted.mainModelProvider === 'string'
            ? { mainModelProvider: persisted.mainModelProvider }
            : {}),
        }
      },
      partialize: (state) => ({
        gatewayUrl: state.gatewayUrl,
        serverPublicKey: state.serverPublicKey,
        profile: state.profile,
        savedServers: Array.isArray(state.savedServers)
          ? state.savedServers
              .filter((s) => s && typeof s.url === 'string')
              .map(sanitizeSavedServer)
          : [],
        expoPushToken: state.expoPushToken,
        // Persisted so tunnel rotations can be recovered after a cold start
        // via polling when push delivery is unavailable.
        rendezvous: state.rendezvous,
        pinnedModels: state.pinnedModels,
        appTheme: state.appTheme,
        appLanguage: state.appLanguage,
        mainModel: state.mainModel,
        mainModelProvider: state.mainModelProvider,
      }),
      merge: (persistedState, currentState) => {
        const p = (persistedState ?? {}) as Partial<SettingsState>
        const mergedUrl =
          typeof p.gatewayUrl === 'string'
            ? p.gatewayUrl
            : currentState.gatewayUrl
        const mergedProfile =
          typeof p.profile === 'string' && p.profile.trim()
            ? p.profile
            : currentState.profile
        const baseServers = (
          Array.isArray(p.savedServers)
            ? p.savedServers
            : currentState.savedServers
        )
          .filter((server) => server && typeof server.url === 'string')
          .map(sanitizeSavedServer)
        const serverPublicKey =
          typeof p.serverPublicKey === 'string'
            ? p.serverPublicKey
            : currentState.serverPublicKey
        const savedServers = mergedUrl
          ? upsertSavedServerList(baseServers, {
              url: mergedUrl,
              profile: mergedProfile,
              serverPublicKey,
            })
          : baseServers
        const activeServer = savedServers.find(
          (server) => sameGatewayUrl(server.url, mergedUrl),
        )
        return {
          ...currentState,
          gatewayUrl: mergedUrl,
          profile: mergedProfile,
          serverPublicKey: mergedUrl
            ? activeServer?.serverPublicKey ?? serverPublicKey ?? ''
            : '',
          expoPushToken:
            typeof p.expoPushToken === 'string' || p.expoPushToken === null
              ? p.expoPushToken
              : currentState.expoPushToken,
          rendezvous: p.rendezvous !== undefined ? p.rendezvous : currentState.rendezvous,
          pinnedModels: Array.isArray(p.pinnedModels)
            ? p.pinnedModels
            : currentState.pinnedModels,
          appTheme: p.appTheme ?? currentState.appTheme,
          appLanguage: p.appLanguage ?? currentState.appLanguage,
          mainModel:
            typeof p.mainModel === 'string'
              ? p.mainModel
              : currentState.mainModel,
          mainModelProvider:
            typeof p.mainModelProvider === 'string'
              ? p.mainModelProvider
              : currentState.mainModelProvider,
          savedServers,
        }
      },
    },
  ),
)
