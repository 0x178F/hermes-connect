import { verifyGatewayConnection } from '@/core/gateway/client'
import { normalizeGatewayInput } from '@/core/gateway/pairPayload'
import {
  createEd25519PopSigner,
  createSealedClaimClient,
} from '@/core/gateway/e2e'

const DEFAULT_CLAIM_TIMEOUT_MS = 4_500

interface ClaimRedeemResult {
  ok: boolean
  token?: string
  reason?: 'auth' | 'unreachable'
}

export async function redeemOneTimePairClaim(
  baseUrl: string,
  claim: string,
  claimPort: number | undefined,
  deviceIdentity: {
    deviceId: string
    devicePublicKey: string
    popPublicKey?: string
  },
  serverPublicKey: string,
  timeoutMs = DEFAULT_CLAIM_TIMEOUT_MS,
): Promise<ClaimRedeemResult> {
  const cleanBase = normalizeGatewayInput(baseUrl)
  if (!cleanBase || !claim || !serverPublicKey?.trim()) {
    return { ok: false, reason: 'unreachable' }
  }
  let sealer: ReturnType<typeof createSealedClaimClient>
  try {
    sealer = createSealedClaimClient(serverPublicKey.trim())
  } catch {
    return { ok: false, reason: 'auth' }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const parsed = new URL(
      cleanBase
        .replace(/^ws:\/\//i, 'http://')
        .replace(/^wss:\/\//i, 'https://'),
    )
    if (claimPort && parsed.protocol === 'http:') {
      parsed.port = String(claimPort)
    }
    const sealedReq = sealer.sealRequest({
      claim,
      deviceId: deviceIdentity.deviceId,
      devicePublicKey: deviceIdentity.devicePublicKey,
      ...(deviceIdentity.popPublicKey
        ? { popPublicKey: deviceIdentity.popPublicKey }
        : {}),
    })
    const res = await fetch(`${parsed.origin}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sealedReq),
      signal: controller.signal,
    })
    if (
      res.status === 400 ||
      res.status === 401 ||
      res.status === 403 ||
      res.status === 410
    ) {
      return { ok: false, reason: 'auth' }
    }
    if (!res.ok) {
      return { ok: false, reason: 'unreachable' }
    }
    const envelope = await res.json()
    const data = sealer.openResponse<{ ok?: boolean; token?: string }>(envelope)
    if (data.ok && typeof data.token === 'string' && data.token.trim()) {
      return { ok: true, token: data.token.trim() }
    }
    return { ok: false, reason: 'auth' }
  } catch {
    return { ok: false, reason: 'unreachable' }
  } finally {
    clearTimeout(timer)
  }
}

export interface PairingCandidate {
  url: string
  token?: string
  profile?: string
  claim?: string
  claimPort?: number
  altUrl?: string
  pk?: string
}

interface PairingResult {
  ok: boolean
  reason?: 'auth' | 'unreachable' | 'missing-key'
  url: string
  token?: string
  profiles?: string[]
  serverPublicKey?: string
}

export function pairingErrorKey(
  reason: PairingResult['reason'],
):
  | 'settings.authExpiredError'
  | 'settings.missingPairingKeyError'
  | 'settings.unreachableError' {
  if (reason === 'auth') return 'settings.authExpiredError'
  if (reason === 'missing-key') return 'settings.missingPairingKeyError'
  return 'settings.unreachableError'
}

export function sameGatewayUrl(a: string, b: string): boolean {
  return (
    a.trim().replace(/\/+$/, '').toLowerCase() ===
    b.trim().replace(/\/+$/, '').toLowerCase()
  )
}

export function candidateFromParams(
  params: Record<string, string | undefined>,
): PairingCandidate | null {
  const url = params.url ?? params.gateway ?? ''
  if (!url.trim()) return null
  const rawClaimPort = params.claimPort
  return {
    url,
    token: params.token ?? params.key,
    profile: params.profile,
    claim: params.claim,
    altUrl: params.alt,
    pk: params.pk,
    claimPort:
      rawClaimPort && /^\d+$/.test(rawClaimPort)
        ? Number(rawClaimPort)
        : undefined,
  }
}

export async function pairGateway(
  candidate: PairingCandidate | null,
  options?: { socketFactory?: NonNullable<Parameters<typeof verifyGatewayConnection>[3]>['socketFactory'] },
): Promise<PairingResult> {
  const url = normalizeGatewayInput(candidate?.url ?? '')
  if (!candidate || !url) {
    return { ok: false, reason: 'unreachable', url }
  }
  if (!candidate.pk?.trim()) {
    return { ok: false, reason: 'missing-key', url }
  }
  let activeUrl = url
  let resolvedToken = candidate.token ?? ''
  const pinnedPk = candidate.pk.trim()
  let signPop: ((message: string) => Promise<string | null>) | undefined

  const bindPopSigner = (popPrivateKey?: string) => {
    if (!popPrivateKey) return
    signPop = createEd25519PopSigner(popPrivateKey)
  }

  const loadDeviceIdentity = async () => {
    // Imported lazily so this module stays free of native storage imports and
    // can be unit tested in plain Node.
    const { getOrCreateDeviceLockIdentity } =
      await import('@/core/storage/mmkvStorage')
    const identity = await getOrCreateDeviceLockIdentity()
    bindPopSigner(identity.popPrivateKey)
    return identity
  }

  if (candidate.claim) {
    const deviceIdentity = await loadDeviceIdentity()

    const redeemWithRetry = async (
      targetUrl: string,
    ): Promise<Awaited<ReturnType<typeof redeemOneTimePairClaim>>> => {
      let last: Awaited<ReturnType<typeof redeemOneTimePairClaim>> = {
        ok: false,
        reason: 'unreachable',
      }
      for (let attempt = 0; attempt < 5; attempt++) {
        last = await redeemOneTimePairClaim(
          targetUrl,
          candidate.claim!,
          candidate.claimPort,
          deviceIdentity,
          pinnedPk,
        )
        if (last.ok || last.reason !== 'unreachable') return last
        if (attempt < 4) {
          await new Promise(resolve => setTimeout(resolve, 1500 * (attempt + 1)))
        }
      }
      return last
    }
    let redeemed = await redeemWithRetry(activeUrl)
    const normalizedAlt = candidate.altUrl
      ? normalizeGatewayInput(candidate.altUrl)
      : ''
    if (
      (!redeemed.ok || !redeemed.token) &&
      redeemed.reason !== 'auth' &&
      normalizedAlt
    ) {
      const altRedeemed = await redeemWithRetry(normalizedAlt)
      if (altRedeemed.ok && altRedeemed.token) {
        redeemed = altRedeemed
        activeUrl = normalizedAlt
      }
    }
    if (!redeemed.ok || !redeemed.token) {
      return { ok: false, reason: redeemed.reason, url: activeUrl }
    }
    resolvedToken = redeemed.token
  } else {
    try {
      await loadDeviceIdentity()
    } catch {
      // Plain-Node environments without native storage proceed with E2E server pinning.
    }
  }
  if (!resolvedToken.trim()) return { ok: false, reason: 'auth', url: activeUrl }

  // Verify over the E2E-sealed + Ed25519 PoP WebSocket channel so tokens never
  // ride HTTP headers across TLS-terminating relays.
  const verifyOpts = {
    serverPublicKey: pinnedPk,
    signPop,
    socketFactory: options?.socketFactory,
  }
  let check = await verifyGatewayConnection(activeUrl, resolvedToken, 4500, verifyOpts)
  for (let attempt = 0; attempt < 3 && !check.ok && check.reason === 'unreachable'; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 2000))
    check = await verifyGatewayConnection(activeUrl, resolvedToken, 4500, verifyOpts)
  }
  if (!check.ok) {
    return { ok: false, reason: check.reason, url: activeUrl }
  }

  return {
    ok: true,
    serverPublicKey: pinnedPk,
    url: activeUrl,
    token: resolvedToken,
    profiles: check.profiles,
  }
}
