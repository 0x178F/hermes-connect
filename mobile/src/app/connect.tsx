import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Alert, View } from 'react-native'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { unb64 } from '@/core/crypto/b64'
import {
  normalizeGatewayInput,
  parseHermesPairPayload,
} from '@/core/gateway/pairPayload'
import { serverKeyFingerprint } from '@/core/gateway/e2e'
import {
  candidateFromParams,
  pairGateway,
  pairingErrorKey,
  sameGatewayUrl,
  type PairingCandidate,
} from '@/core/gateway/pairing'
import { useTranslation } from '@/core/i18n'
import { useEffectivePalette } from '@/core/theme/tokens'
import { useSettingsStore } from '@/store/useSettingsStore'

function normalizePairingData(encoded: string): PairingCandidate | null {
  const value = encoded.trim().replace(/=+$/, '')
  if (
    !value ||
    value.length > 8192 ||
    value.length % 4 === 1 ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    return null
  }
  try {
    return parseHermesPairPayload(new TextDecoder().decode(unb64(value)))
  } catch {
    return null
  }
}

export default function DeepLinkConnectRoute() {
  const router = useRouter()
  const { t } = useTranslation()
  const [pairingBusy, setPairingBusy] = useState(true)
  const params = useLocalSearchParams<{
    url?: string
    gateway?: string
    token?: string
    key?: string
    profile?: string
    claim?: string
    claimPort?: string
    alt?: string
    d?: string
    pk?: string
  }>()
  // Repeated query keys (?url=a&url=b) arrive as string[]; coerce to a
  // single string before anything downstream calls .trim() on it.
  const firstParam = (v: string | string[] | undefined): string | undefined =>
    Array.isArray(v) ? v[0] : v

  const appTheme = useSettingsStore((s) => s.appTheme)
  const setConnection = useSettingsStore((s) => s.setConnection)
  const colors = useEffectivePalette(appTheme)

  // The translator ref keeps language changes out of the effect deps so a
  // re-run never tries to redeem the same one-time claim twice.
  const hydrated = useSettingsStore((s) => s.hydrated)
  const tRef = useRef(t)
  tRef.current = t

  useEffect(() => {
    if (hydrated === false) return
    let cancelled = false
    const applyAndNavigate = async () => {
      const t = tRef.current
      const encoded = firstParam(params.d as string | string[] | undefined)
      const rawCandidate: PairingCandidate | null =
        encoded && encoded.trim()
          ? normalizePairingData(encoded)
          : candidateFromParams(
                Object.fromEntries(
                  Object.entries(params).map(([k, v]) => [
                    k,
                    firstParam(v as string | string[] | undefined),
                  ]),
                ) as Record<string, string | undefined>,
              )
      const normalizedUrl = rawCandidate?.url
        ? normalizeGatewayInput(rawCandidate.url)
        : ''
      const normalizedAlt = rawCandidate?.altUrl
        ? normalizeGatewayInput(rawCandidate.altUrl)
        : undefined
      const candidate: PairingCandidate | null =
        rawCandidate && normalizedUrl
          ? {
              ...rawCandidate,
              url: normalizedUrl,
              ...(normalizedAlt ? { altUrl: normalizedAlt } : { altUrl: undefined }),
            }
          : null

      if (!candidate?.url) {
        Alert.alert(t('common.pairingFailed'), t('settings.invalidUrlError'))
        router.replace('/')
        return
      }

      try {
        // Parity with the QR scanner: a tokenless candidate for the same
        // server reuses this device's stored credential; a foreign one
        // never receives it.
        const settings = useSettingsStore.getState()
        const isSameHost =
          Boolean(settings.gatewayUrl?.trim()) &&
          sameGatewayUrl(candidate.url, settings.gatewayUrl)
        const hasPinnedKey = Boolean(settings.serverPublicKey?.trim())
        const hasCandidateKey = Boolean(candidate.pk?.trim())
        const isSameKey =
          hasPinnedKey &&
          (!hasCandidateKey ||
            candidate.pk!.trim() === settings.serverPublicKey!.trim())
        const hasForeignAlt =
          Boolean(candidate.altUrl?.trim()) &&
          !sameGatewayUrl(candidate.altUrl!, settings.gatewayUrl)
        const changesAuthOrProfile =
          Boolean(candidate.claim?.trim()) ||
          Boolean(candidate.token?.trim()) ||
          typeof candidate.claimPort === 'number' ||
          (Boolean(candidate.profile?.trim()) &&
            candidate.profile!.trim() !== (settings.profile || 'default'))

        const displayOrigin = (u: string) => {
          try {
            return new URL(u).origin
          } catch {
            return u
          }
        }

        // Custom URL schemes (hermes://) have no OS origin ownership. Require
        // explicit user confirmation before contacting a new host, using an
        // unconfirmed altUrl, replacing a pinned server key, or changing
        // pairing credentials/profile/claimPort.
        if (!isSameHost || !isSameKey || hasForeignAlt || changesAuthOrProfile) {
          setPairingBusy(false)
          const targetDisplayUrl = candidate.altUrl?.trim()
            ? `${displayOrigin(candidate.url)}\n${displayOrigin(candidate.altUrl.trim())}`
            : displayOrigin(candidate.url)
          const confirmed = await new Promise<boolean>((resolve) => {
            Alert.alert(
              t('settings.deepLinkConfirmTitle'),
              t('settings.deepLinkConfirmBody', {
                url: targetDisplayUrl,
                fingerprint: serverKeyFingerprint(candidate.pk?.trim() ?? '') ?? '-',
              }),
              [
                {
                  text: t('common.cancel'),
                  style: 'cancel',
                  onPress: () => resolve(false),
                },
                {
                  text: t('settings.connectSaveBtn'),
                  onPress: () => resolve(true),
                },
              ],
              { cancelable: false },
            )
          })
          if (cancelled) return
          if (!confirmed) {
            router.replace('/')
            return
          }
          setPairingBusy(true)
        }

        const freshSettings = useSettingsStore.getState()
        const freshSameHost = sameGatewayUrl(candidate.url, freshSettings.gatewayUrl)
        const freshHasPinnedKey = Boolean(freshSettings.serverPublicKey?.trim())
        const canReuseStoredToken =
          !candidate.token &&
          freshSameHost &&
          (!hasCandidateKey ||
            (freshHasPinnedKey &&
              candidate.pk!.trim() === freshSettings.serverPublicKey!.trim()))
        const result = await pairGateway(
          canReuseStoredToken
            ? { ...candidate, token: freshSettings.sessionToken }
            : candidate,
        )
        if (cancelled) return
        if (!result.ok) {
          Alert.alert(t('common.pairingFailed'), t(pairingErrorKey(result.reason)))
          router.replace('/')
          return
        }
        const resolvedProfile =
          candidate.profile ?? (candidate.claim ? 'default' : undefined)
        await setConnection(
          result.url,
          result.token ?? '',
          resolvedProfile,
          undefined,
          result.serverPublicKey,
        )
        if (cancelled) return
        if (result.profiles && result.profiles.length > 0) {
          useSettingsStore.getState().setAvailableProfiles(result.profiles)
        }
      } catch {
        if (!cancelled) {
          Alert.alert(t('common.pairingFailed'), t('settings.unreachableError'))
        }
      }
      if (!cancelled) {
        router.replace('/')
      }
    }

    void applyAndNavigate().finally(() => {
      if (!cancelled) setPairingBusy(false)
    })
    // A newer deep link (or unmount) must own the navigation; a late
    // resolve from the superseded candidate cannot commit over it.
    return () => {
      cancelled = true
    }
  }, [
    hydrated,
    params.alt,
    params.claim,
    params.claimPort,
    params.d,
    params.gateway,
    params.key,
    params.pk,
    params.profile,
    params.token,
    params.url,
    router,
    setConnection,
  ])

  return (
    <View style={{ flex: 1, backgroundColor: colors.background, alignItems: 'center', justifyContent: 'center' }}>
      {pairingBusy ? <ActivityIndicator color={colors.textPrimary} /> : null}
    </View>
  )
}
