import { translate } from '@/core/i18n/translate'
import type {
  SlashCompletionItem,
  SlashExecResult,
} from '@/core/gateway/protocol'
import type { HermesGatewayClient } from '@/core/gateway/client'

export function parseSlash(text: string): { name: string; arg: string } | null {
  const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text)
  if (!match) return null
  return {
    name: (match[1] ?? '').toLowerCase(),
    arg: (match[2] ?? '').trim(),
  }
}

export const SLASH_LOCAL_COMMANDS: readonly string[] = ['new', 'reset', 'clear']

export function isLocalSlashCommand(name: string): boolean {
  return SLASH_LOCAL_COMMANDS.includes(name)
}

type SlashDispatchResult =
  | { kind: 'output'; output: string }
  | { kind: 'send'; wireText: string; displayText: string }
  | { kind: 'failed'; reason?: string }

const RELOAD_MCP_CONFIRM_ARGS = new Set(['always', 'approve', 'now', 'once', 'yes'])
const RELOAD_MCP_TIMEOUT_MS = 60_000
const RELOAD_SKILLS_TIMEOUT_MS = 30_000

async function runDirect(
  assertScope: (() => void) | undefined,
  fn: () => Promise<string>,
): Promise<SlashDispatchResult> {
  try {
    const output = await fn()
    assertScope?.()
    return { kind: 'output', output }
  } catch (err) {
    assertScope?.()
    const msg = err instanceof Error ? err.message.trim() : ''
    return { kind: 'failed', ...(msg ? { reason: msg } : {}) }
  }
}

function dispatchDirectSlash(
  client: HermesGatewayClient,
  sessionId: string,
  profile: string,
  parsed: { name: string; arg: string },
  assertScope?: () => void,
): Promise<SlashDispatchResult> | null {
  if (parsed.name === 'reload-mcp' || parsed.name === 'reload_mcp') {
    const argLower = parsed.arg.toLowerCase()
    const confirm = RELOAD_MCP_CONFIRM_ARGS.has(argLower)
    return runDirect(assertScope, async () => {
      const res = await client.call(
        'reload.mcp',
        {
          session_id: sessionId,
          profile,
          ...(confirm ? { confirm: true } : {}),
        },
        RELOAD_MCP_TIMEOUT_MS,
      )
      const base = res.message?.trim() ?? ''
      if (res.status === 'confirm_required') {
        const hint = translate('chat.slashReloadMcpConfirmHint')
        return base
          ? base.includes('/reload-mcp now')
            ? base
            : `${base}\n\n${hint}`
          : hint
      }
      return base || translate('chat.slashCommandDone', { command: parsed.name })
    })
  }

  if (parsed.name === 'reload') {
    return runDirect(assertScope, async () => {
      const res = await client.call('reload.env', {
        session_id: sessionId,
        profile,
      })
      return translate('chat.slashReloadEnvDone', {
        count: Number(res.updated ?? 0),
      })
    })
  }

  if (parsed.name === 'reload-skills' || parsed.name === 'reload_skills') {
    return runDirect(assertScope, async () => {
      const res = await client.call(
        'skills.reload',
        { session_id: sessionId, profile },
        RELOAD_SKILLS_TIMEOUT_MS,
      )
      return (
        res.output?.trim() ||
        translate('chat.slashCommandDone', { command: parsed.name })
      )
    })
  }

  if (parsed.name === 'stop') {
    return runDirect(assertScope, async () => {
      const res = await client.call('process.stop', {
        session_id: sessionId,
        profile,
      })
      return translate('chat.slashProcessStopped', {
        count: Number(res.killed ?? 0),
      })
    })
  }

  return null
}

// Handles direct gateway RPC slash commands first, then tries canonical
// command.dispatch, falling back to legacy slash.exec.
export async function dispatchSlash(
  client: HermesGatewayClient,
  sessionId: string,
  profile: string,
  text: string,
  assertScope?: () => void,
): Promise<SlashDispatchResult> {
  const parsed = parseSlash(text)
  if (!parsed) return { kind: 'send', wireText: text, displayText: text }

  const direct = dispatchDirectSlash(client, sessionId, profile, parsed, assertScope)
  if (direct) return direct

  const dispatched = await client
    .call('command.dispatch', {
      session_id: sessionId,
      profile,
      name: parsed.name,
      ...(parsed.arg ? { arg: parsed.arg } : {}),
    })
    .catch(() => null)
  assertScope?.()

  if (!dispatched) {
    let execRejected = false
    let fallback: SlashExecResult | null = null
    try {
      fallback = await client.call('slash.exec', {
        session_id: sessionId,
        profile,
        command: text.replace(/^\/+/, ''),
      })
    } catch {
      execRejected = true
    }
    assertScope?.()

    if (execRejected) return { kind: 'failed' }
    if (
      (fallback?.type === 'skill' || fallback?.type === 'send') &&
      fallback.message?.trim()
    ) {
      return {
        kind: 'send',
        wireText: fallback.message.trim(),
        displayText: (fallback.display ?? text).trim(),
      }
    }
    const output = fallback?.output?.trim() ?? ''
    if (output) return { kind: 'output', output }
    // A fallback that resolved with empty output keeps the raw-submit
    // behavior; only a rejected fallback means the command never ran.
    return { kind: 'send', wireText: text, displayText: text }
  }

  if (dispatched.type === 'plugin' || dispatched.type === 'exec') {
    const output =
      dispatched.output?.trim() ||
      translate('chat.slashCommandDone', { command: parsed.name })
    return { kind: 'output', output }
  }
  if (
    (dispatched.type === 'skill' || dispatched.type === 'send') &&
    dispatched.message?.trim()
  ) {
    return {
      kind: 'send',
      wireText: dispatched.message.trim(),
      displayText: (dispatched.display ?? text).trim(),
    }
  }
  return { kind: 'send', wireText: text, displayText: text }
}

const SLASH_COMPLETION_CORE: readonly string[] = [
  ...SLASH_LOCAL_COMMANDS.map((name) => `/${name}`),
  '/mobile',
  '/delegation',
  '/compress',
  '/branch',
  '/review',
  '/refine',
  '/goal',
  '/stop',
]

export function dedupeSlashCompletions(
  raw: SlashCompletionItem[],
): SlashCompletionItem[] {
  const seen = new Set<string>()
  const deduped: SlashCompletionItem[] = []
  for (const item of raw) {
    const display = (item.display || `/${item.text.trim()}`).trim()
    if (seen.has(display)) continue
    seen.add(display)
    deduped.push({
      ...item,
      display,
      meta: (item.meta || '')
        .replace(/^[^\w/("']+\s*/, '')
        .trim(),
    })
  }
  return deduped
}

export function orderSlashCompletions(
  items: SlashCompletionItem[],
): SlashCompletionItem[] {
  const core = new Set(SLASH_COMPLETION_CORE)
  const skills = items.filter((x) => x.kind === 'skill')
  const topCmds = items.filter((x) => x.kind !== 'skill' && core.has(x.display))
  const restCmds = items.filter(
    (x) => x.kind !== 'skill' && !core.has(x.display),
  )
  return [...skills, ...topCmds, ...restCmds]
}
