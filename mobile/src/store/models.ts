// Model-family helpers: tier-suffix grouping, reasoning effort support and
// display names. Pure functions over the gateway's model inventory.

import {
  REASONING_EFFORTS,
  isReasoningEffort,
  type ModelOptionProvider,
  type ReasoningEffort,
} from '@/core/gateway/protocol'
import { translate } from '@/core/i18n/translate'
import type { TranslationKey } from '@/core/i18n/translations'

const EFFORT_LABEL_KEYS: Record<ReasoningEffort, TranslationKey> = {
  none: 'modelPicker.effortNone',
  minimal: 'modelPicker.effortMinimal',
  low: 'modelPicker.effortLow',
  medium: 'modelPicker.effortMedium',
  high: 'modelPicker.effortHigh',
  xhigh: 'modelPicker.effortXhigh',
  max: 'modelPicker.effortMax',
  ultra: 'modelPicker.effortUltra',
}

export function effortLabelKey(effort: ReasoningEffort): TranslationKey {
  return EFFORT_LABEL_KEYS[effort]
}

interface GroupedModelFamily {
  baseName: string
  isTieredFamily: boolean
  variants: Partial<Record<ReasoningEffort, string>>
  defaultModel: string
  supportsReasoning: boolean
}

export const TIER_SUFFIX_RE = /^(.*)-(minimal|low|medium|high|xhigh|max|ultra)$/i

/**
 * Selects the model a picker row should target for the active effort: the exact
 * variant when the family provides one, otherwise the nearest fallback.
 */
export function pickModelForEffort(
  group: Pick<GroupedModelFamily, 'variants' | 'defaultModel' | 'supportsReasoning'>,
  effort: ReasoningEffort,
): string {
  if (!group.supportsReasoning) return group.defaultModel
  const exact = group.variants[effort]
  if (exact) return exact
  const fallback: ReasoningEffort =
    effort === 'minimal' || effort === 'none'
      ? 'low'
      : effort === 'xhigh' || effort === 'max' || effort === 'ultra'
        ? 'high'
        : effort
  return group.variants[fallback] ?? group.defaultModel
}

const STANDARD_REASONING_EFFORTS: ReasoningEffort[] = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

export function groupProviderModels(
  provider: ModelOptionProvider,
): GroupedModelFamily[] {
  const models = provider.models ?? []

  const bucketByBase = new Map<
    string,
    Partial<Record<ReasoningEffort, string>>
  >()
  for (const m of models) {
    const match = m.match(TIER_SUFFIX_RE)
    if (match && match[1] && match[2]) {
      const base = match[1]
      const tier = match[2].toLowerCase() as ReasoningEffort
      const existing = bucketByBase.get(base) ?? {}
      existing[tier] = m
      bucketByBase.set(base, existing)
    }
  }

  const hasAnyTieredFamily = Array.from(bucketByBase.values()).some(
    (v) => Object.keys(v).length >= 2,
  )
  const seenBases = new Set<string>()
  const result: GroupedModelFamily[] = []

  for (const m of models) {
    const match = m.match(TIER_SUFFIX_RE)
    if (match && match[1]) {
      const base = match[1]
      const variants = bucketByBase.get(base) ?? {}
      const tierCount = Object.keys(variants).length
      if (tierCount >= 2) {
        if (seenBases.has(base)) continue
        seenBases.add(base)
        const defaultModel =
          variants.high ?? variants.medium ?? variants.low ?? m
        result.push({
          baseName: base,
          isTieredFamily: true,
          variants,
          defaultModel,
          supportsReasoning: true,
        })
        continue
      }
    }

    if (seenBases.has(m)) continue
    seenBases.add(m)

    const capReasoning = provider.capabilities?.[m]?.reasoning
    const nonTieredSupportsReasoning =
      capReasoning === true || (!hasAnyTieredFamily && capReasoning !== false)
    const efforts = nonTieredSupportsReasoning
      ? [...STANDARD_REASONING_EFFORTS]
      : []
    const variantsMap: Partial<Record<ReasoningEffort, string>> = {}
    for (const eff of efforts) {
      variantsMap[eff] = m
    }

    result.push({
      baseName: m,
      isTieredFamily: false,
      variants: variantsMap,
      defaultModel: m,
      supportsReasoning: efforts.length > 0,
    })
  }

  return result
}

function resolveModelFamily(
  raw: string,
  providerSlug?: string | null,
  inventory?: ModelOptionProvider[],
): { matchedProvider: boolean; family: GroupedModelFamily | undefined } {
  if (!raw || !inventory || inventory.length === 0) {
    return { matchedProvider: false, family: undefined }
  }
  const prov =
    inventory.find((p) => p.slug === providerSlug) ??
    inventory.find((p) => (p.models ?? []).includes(raw)) ??
    inventory.find((p) => p.is_current)
  if (!prov) {
    return { matchedProvider: false, family: undefined }
  }
  const match = raw.match(TIER_SUFFIX_RE)
  const base = match?.[1] ?? raw
  const grouped = groupProviderModels(prov)
  const family =
    grouped.find((g) => g.baseName === raw) ??
    grouped.find((g) => g.baseName === base && g.isTieredFamily)
  return { matchedProvider: true, family }
}

export function formatModelDisplayName(
  model?: string | null,
  providerSlug?: string | null,
  inventory?: ModelOptionProvider[],
): string {
  const fallbackModel =
    inventory?.find((p) => p.slug === providerSlug)?.models?.[0] ??
    inventory?.find((p) => p.is_current)?.models?.[0] ??
    ''
  const raw = (model || fallbackModel).trim()
  if (!raw) return translate('modelPicker.title')
  const match = raw.match(TIER_SUFFIX_RE)
  if (!match || !match[1]) return raw

  const base = match[1]
  const { matchedProvider, family } = resolveModelFamily(
    raw,
    providerSlug,
    inventory,
  )
  if (!matchedProvider) return base
  return family && family.isTieredFamily && family.baseName === base
    ? family.baseName
    : raw
}

export function resolveEffectiveEffort(
  availableEfforts: readonly ReasoningEffort[],
  current: ReasoningEffort,
): ReasoningEffort | null {
  if (availableEfforts.length === 0) return null
  if (availableEfforts.includes(current)) return current
  if (availableEfforts.includes('high')) return 'high'
  return availableEfforts[0] ?? null
}

export function getModelCapabilities(
  model?: string | null,
  providerSlug?: string | null,
  inventory?: ModelOptionProvider[],
): {
  supportsReasoning: boolean
  availableEfforts: ReasoningEffort[]
} {
  const raw = (model || '').trim()
  if (!raw) {
    return { supportsReasoning: false, availableEfforts: [] }
  }
  const { matchedProvider, family } = resolveModelFamily(
    raw,
    providerSlug,
    inventory,
  )
  if (!matchedProvider) {
    const supportsReasoning = Boolean(raw.match(TIER_SUFFIX_RE))
    return {
      supportsReasoning,
      availableEfforts: supportsReasoning ? ['low', 'medium', 'high'] : [],
    }
  }
  const supportsReasoning = family ? family.supportsReasoning : false
  const availableEfforts: ReasoningEffort[] = family?.supportsReasoning
    ? REASONING_EFFORTS.filter((lvl) => Boolean(family.variants[lvl]))
    : []

  return {
    supportsReasoning,
    availableEfforts,
  }
}

/** True only when `model` is one of SEVERAL reasoning-tier variants of a family
 * in the live inventory (e.g. gpt-5.6-luna-{low,medium,high}). A product name
 * that merely ends in a tier word — "qwen4-max", "glm-5.3-max" — has no sibling
 * variants, so its suffix is part of the name, NOT an effort selection. For
 * those the server-reported reasoning_effort is authoritative; guessing "max"
 * from the name overwrites the user's pick on every session.info push. */
export function isTieredVariantModel(
  model: string | null | undefined,
  providerSlug: string | null | undefined,
  inventory: ModelOptionProvider[],
): boolean {
  const raw = (model ?? '').trim()
  if (!raw || !TIER_SUFFIX_RE.test(raw)) return false
  const { family } = resolveModelFamily(raw, providerSlug, inventory)
  return Boolean(family?.isTieredFamily)
}

/** Suffix-based effort guess. Only meaningful for genuine tier variants —
 * callers must gate on isTieredVariantModel / tieredEffortFor first. */
export function inferEffortFromModelName(
  model: string | null | undefined,
): ReasoningEffort | null {
  const match = (model ?? '').trim().match(TIER_SUFFIX_RE)
  const suffix = match?.[2]?.toLowerCase()
  return suffix &&
    REASONING_EFFORTS.includes(suffix as (typeof REASONING_EFFORTS)[number])
    ? (suffix as ReasoningEffort)
    : null
}

/** Effort encoded in the model name, but ONLY for a genuine tier variant
 * (>=2 sibling tiers in the live catalog). Product names like "qwen4-max"
 * yield null so the server-reported effort stays authoritative. Single source
 * of the gated-suffix rule shared by every effort call-site. */
export function tieredEffortFor(
  model: string | null | undefined,
  providerSlug: string | null | undefined,
  inventory: ModelOptionProvider[],
): ReasoningEffort | null {
  return isTieredVariantModel(model, providerSlug, inventory)
    ? inferEffortFromModelName(model)
    : null
}

/** Effort to show for the session's current model. Genuine tier variants
 * encode the tier in their name (the picker's contract); every other model
 * defers to the server-reported reasoning_effort, then the previous state.
 * Never let a product-name suffix ("qwen4-max") overwrite the user's pick. */
export function resolveSessionEffort(
  model: string | null | undefined,
  providerSlug: string | null | undefined,
  serverEffort: string | null | undefined,
  inventory: ModelOptionProvider[],
  fallback: ReasoningEffort,
): ReasoningEffort {
  const tiered = tieredEffortFor(model, providerSlug, inventory)
  if (tiered) return tiered
  const raw = typeof serverEffort === 'string' ? serverEffort.trim().toLowerCase() : ''
  return isReasoningEffort(raw) ? raw : fallback
}
