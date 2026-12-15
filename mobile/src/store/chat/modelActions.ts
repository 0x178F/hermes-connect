import type { ReasoningEffort } from '@/core/gateway/protocol'
import type { HermesGatewayClient } from '@/core/gateway/client'
import { newRequestId } from '@/core/utils'
import { translate } from '@/core/i18n/translate'
import {
  TIER_SUFFIX_RE,
  groupProviderModels,
  pickModelForEffort,
} from '../models'
import {
  holdOutboxFlush,
  mergeSessionFences,
  type ChatApi,
} from './shared'
import type { ChatState } from '../useChatStore'
import { getSessionScopeVersion } from './sessionLifecycle'

export function inferEffortFromModelName(
  model?: string | null,
): ReasoningEffort | null {
  if (!model) return null
  const m = model.trim().match(TIER_SUFFIX_RE)
  if (!m || !m[2]) return null
  return m[2].toLowerCase() as ReasoningEffort
}

export let lastOptimisticModelUpdateAt = 0
// Monotonic refresh request id: only the latest-started inventory refresh may
// write the catalog, so a slower older response cannot overwrite a newer one.
let inventoryRequestSeq = 0

export function resetOptimisticModelUpdate() {
  lastOptimisticModelUpdateAt = 0
}

type ModelSwitchClient = Pick<HermesGatewayClient, 'call'>

/**
 * Canonical model pick: session.mutate {operation:'model'} with the CAS
 * fences. A flagged target answers confirmation_required (a result, not an
 * error) carrying a confirm token, which the phone pre-authorises.
 */
export async function switchSessionModel(
  client: ModelSwitchClient,
  args: {
    sessionId: string
    revision?: number | null
    generation?: number | null
    model: string
    provider?: string | null
    profile?: string
  },
): Promise<{ revision?: number; execution_generation?: number } | undefined> {
  const request_id = newRequestId('mut')
  const base = {
    session_id: args.sessionId,
    request_id,
    expected_revision: args.revision ?? 0,
    expected_generation: args.generation ?? 0,
    operation: 'model',
    profile: args.profile,
  }
  const first = await client.call('session.mutate', {
    ...base,
    payload: { model: args.model, ...(args.provider ? { provider: args.provider } : {}) },
  })
  const flagged = first as {
    status?: string
    confirm?: string
    revision?: number
    execution_generation?: number
  }
  if (flagged?.status === 'confirmation_required' && flagged.confirm) {
    const confirmed = (await client.call('session.mutate', {
      ...base,
      payload: {
        model: args.model,
        ...(args.provider ? { provider: args.provider } : {}),
        confirm: flagged.confirm,
      },
    })) as { revision?: number; execution_generation?: number } | undefined
    return confirmed
  }
  return flagged
}

type ModelActions = Pick<
  ChatState,
  'refreshModelInventory' | 'setReasoningEffort' | 'switchModel'
>

export function createModelActions({ get, set }: ChatApi): ModelActions {
  return {
  refreshModelInventory: async (client, profile = 'default', refresh = false) => {
    if (client.connectionState !== 'open') return get().modelInventory
    const scopeVersion = getSessionScopeVersion()
    const requestSeq = ++inventoryRequestSeq
    // session_id must be absent (not null) when no session is live; there is
    // no canonical getter for 'provider', so the inventory comes from model.options.
    // refresh:true forces a live catalog fetch server-side. The non-blocking
    // cached path can serve a stale curated fallback when the credential
    // fingerprint churns, so the picker asks for live data on open and on pull.
    const optsRes = await client.call('model.options', {
      ...(get().activeSessionId ? { session_id: get().activeSessionId } : {}),
      profile,
      ...(refresh ? { refresh: true } : {}),
    })
    if (scopeVersion !== getSessionScopeVersion()) return get().modelInventory
    // A newer refresh started while this one was in flight; drop this late
    // result so a slower older response cannot overwrite a newer catalog.
    if (requestSeq !== inventoryRequestSeq) return get().modelInventory
    const allOpts = optsRes.providers ?? []
    // Core's own picker lists authenticated-but-not-current providers as
    // switchable; only explicitly unauthenticated ones are hidden. Wire
    // rows key providers by name, so slug is synthesized here as the
    // app-side tab key instead of expecting it from the core.
    const configured = allOpts
      .filter((p) => p.is_current || p.authenticated !== false)
      .sort((a, b) => (b.is_current ? 1 : 0) - (a.is_current ? 1 : 0))
      .map((p) => ({ ...p, slug: p.slug ?? p.name }))
    set({ modelInventory: configured })
    return configured
  },

  setReasoningEffort: async (client, effort, profile = 'default') => {
    if (get().isSwitchingSession) return
    if (client.connectionState !== 'open') return
    const scopeVersion = getSessionScopeVersion()
    lastOptimisticModelUpdateAt = Date.now()
    const prevEffort = get().reasoningEffort
    set({ reasoningEffort: effort })
    const inventory = get().modelInventory
    const currentProvEntry =
      inventory.find((p) => p.slug === get().sessionInfo?.provider) ??
      inventory.find((p) => p.is_current)
    const currentModel =
      get().sessionInfo?.model ?? currentProvEntry?.models?.[0] ?? ''
    const currentProvider =
      get().sessionInfo?.provider ?? currentProvEntry?.slug ?? ''

    let targetVariantModel: string | null = null
    const prov =
      inventory.find((p) => p.slug === currentProvider) ??
      inventory.find((p) => (p.models ?? []).includes(currentModel))

    const suffixMatch = currentModel.match(TIER_SUFFIX_RE)
    if (prov) {
      const grouped = groupProviderModels(prov)
      const baseName = suffixMatch ? suffixMatch[1] : currentModel
      const fam = grouped.find(
        (g) => g.baseName === baseName && g.isTieredFamily,
      )
      if (fam) {
        targetVariantModel = pickModelForEffort(fam, effort)
      }
    } else if (suffixMatch) {
      const fallbackTier: ReasoningEffort =
        effort === 'xhigh' || effort === 'max' || effort === 'ultra'
          ? 'high'
          : effort === 'minimal' || effort === 'none'
            ? 'low'
            : effort
      targetVariantModel = `${suffixMatch[1]}-${fallbackTier}`
    }

    const startedWithoutSession = !get().activeSessionId
    const releaseFlush = startedWithoutSession ? holdOutboxFlush() : null
    let sid = get().activeSessionId
    try {
      if (targetVariantModel && targetVariantModel !== currentModel) {
        const switched = await get().switchModel(
          client,
          targetVariantModel,
          currentProvider || undefined,
          profile,
        )
        if (!switched) {
          if (scopeVersion === getSessionScopeVersion() && get().reasoningEffort === effort) {
            set({ reasoningEffort: prevEffort })
          }
          return
        }
        if (scopeVersion !== getSessionScopeVersion() || get().isSwitchingSession) return
      }

      sid = get().activeSessionId
      if (!sid) {
        sid = await get().startNewSession(client, profile, { skipOutboxFlush: true })
        if (scopeVersion !== getSessionScopeVersion() || get().activeSessionId !== sid || get().isSwitchingSession) return
        set((state) => ({
          reasoningEffort: effort,
          ...(state.sessionInfo
            ? { sessionInfo: { ...state.sessionInfo, reasoning_effort: effort } }
            : {}),
        }))
      }
      await client.call('config.set', {
        key: 'reasoning',
        value: effort,
        session_id: sid,
        profile,
      })
    } catch {
      // Roll the optimistic effort back on failure: the badge must never
      // keep advertising an effort the server refused.
      if (
        scopeVersion === getSessionScopeVersion() &&
        (!sid || get().activeSessionId === sid) &&
        get().reasoningEffort === effort
      ) {
        set({ reasoningEffort: prevEffort, error: translate('errors.modelChangeFailed') })
      }
      return
    } finally {
      releaseFlush?.()
      const currentSid = get().activeSessionId
      if (
        startedWithoutSession &&
        currentSid &&
        scopeVersion === getSessionScopeVersion() &&
        get().outbox.length > 0
      ) {
        void get().flushOutbox(client, profile)
      }
    }
  },

  switchModel: async (client, model, provider, profile = 'default') => {
    if (get().isSwitchingSession) return false
    if (client.connectionState !== 'open') return false
    const scopeVersion = getSessionScopeVersion()
    lastOptimisticModelUpdateAt = Date.now()
    const inferredEffort = inferEffortFromModelName(model)
    // Snapshot for rollback: if the RPC fails we must restore the header the
    // user actually has, not keep advertising the optimistic one.
    let prevInfo = get().sessionInfo
    let prevEffort = get().reasoningEffort
    set((state) => ({
      reasoningEffort: inferredEffort ?? state.reasoningEffort,
      sessionInfo: {
        ...(state.sessionInfo ?? {}),
        model,
        provider: provider ?? state.sessionInfo?.provider,
        reasoning_effort: inferredEffort ?? state.reasoningEffort,
      },
      error: null,
    }))
    let sid = get().activeSessionId
    let startedFresh = false
    let releaseFlush: (() => void) | null = null
    let ok = false
    try {
      if (!sid) {
        releaseFlush = holdOutboxFlush()
        sid = await get().startNewSession(client, profile, {
          skipMainModel: true,
          skipOutboxFlush: true,
        })
        startedFresh = true
        if (scopeVersion !== getSessionScopeVersion() || get().activeSessionId !== sid || get().isSwitchingSession) return false
        prevInfo = get().sessionInfo
        prevEffort = inferEffortFromModelName(prevInfo?.model) ?? prevEffort
        set((state) => ({
          reasoningEffort: inferredEffort ?? state.reasoningEffort,
          sessionInfo: {
            ...(state.sessionInfo ?? {}),
            model,
            provider: provider ?? state.sessionInfo?.provider,
            reasoning_effort: inferredEffort ?? state.reasoningEffort,
          },
        }))
      }
      const info = get().sessionInfo
      const mutated = await switchSessionModel(client, {
        sessionId: sid,
        revision: info?.revision,
        generation: info?.execution_generation,
        model,
        provider,
        profile,
      })
      if (
        scopeVersion === getSessionScopeVersion() &&
        get().activeSessionId === sid
      ) {
        set((state) => ({
          reasoningEffort: inferredEffort ?? state.reasoningEffort,
          sessionInfo: mergeSessionFences(state.sessionInfo, mutated ?? {}, {
            model,
            provider: provider ?? state.sessionInfo?.provider,
            reasoning_effort: inferredEffort ?? state.reasoningEffort,
          }),
        }))
      }
      ok = true
    } catch (err) {
      if (scopeVersion !== getSessionScopeVersion() || (sid && get().activeSessionId !== sid)) return false
      set((state) => ({
        // Roll the optimistic header back unless a newer switch already replaced it.
        ...(state.sessionInfo?.model === model ? { sessionInfo: prevInfo } : {}),
        ...(inferredEffort != null && state.reasoningEffort === inferredEffort
          ? { reasoningEffort: prevEffort }
          : {}),
        error: err instanceof Error ? err.message : translate('errors.modelChangeFailed'),
      }))
      return false
    } finally {
      releaseFlush?.()
      if (
        startedFresh &&
        scopeVersion === getSessionScopeVersion() &&
        get().activeSessionId === sid &&
        get().outbox.length > 0
      ) {
        void get().flushOutbox(client, profile)
      }
    }
    return ok
  },

  }
}
