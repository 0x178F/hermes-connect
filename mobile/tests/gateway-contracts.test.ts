/**
 * Wire-contract drift test: mobile/src/core/gateway/protocol.ts vs the core's
 * tui_gateway/contracts registry, snapshotted in fixtures/gateway-contracts.json.
 *
 * The fixture is regenerated from a Hermes Agent core checkout and committed;
 * this test never touches the core, so CI stays self-contained. If it fails,
 * the core wire contract drifted relative to the TypeScript types.
 *
 * Rules:
 *  1. fixture method missing from protocol.ts            -> WARN (unused opportunity)
 *  2. protocol.ts method missing from fixture            -> FAIL (the core dropped it)
 *  3. param field: typed by the app but absent from the
 *     primary leg (canonical, else sidecar)              -> FAIL (the core refuses it)
 *     absent from the secondary leg only                  -> WARN (leg variance)
 *  4. result/event payload field: typed by the app but
 *     absent from every leg                               -> FAIL (phantom read)
 *     offered by the core but untyped                     -> WARN (unused data)
 */
import { describe, expect, it } from 'vitest'
import ts from 'typescript'
import fixtureRaw from './fixtures/gateway-contracts.json?raw'
import protocolRaw from '../src/core/gateway/protocol.ts?raw'

/** Methods that never reach the core: the gatekeeper consumes them locally. */
const MOBILE_ONLY_METHODS = new Set([
  'push.register',
  'push.unregister',
  'rendezvous.info',
  'preview.fetch',
])

/**
 * Events the client synthesizes itself (client.ts): server-to-client request
 * frames ('approval'/'clarify' methods, srq- ids) are re-emitted as
 * *.request events, request.cancel frames become *.settled. Their payload
 * shape is a client-side decision, not wire drift.
 */
const INTERNAL_EVENTS: Record<string, string> = {
  'approval.settled': 'client.ts synthesizes this from request.cancel frames',
  'clarify.settled': 'client.ts synthesizes this from request.cancel frames',
}

/** App event name -> the core server-to-client request whose params it mirrors. */
const SRQ_EVENTS: Record<string, string> = {
  'approval.request': 'approval',
  'clarify.request': 'clarify',
}

/**
 * Frame-envelope fields: every event frame carries these at the top level.
 * Some app payload blocks mirror them inside the payload (message.start);
 * the comparison strips them instead of failing.
 */
const ENVELOPE_FIELDS = new Set(['session_id', 'execution_generation', 'seq', 'replay_epoch', 'replayed'])

/**
 * params.profile on the canonical leg is a routing key, not a model field:
 * the dispatcher reads it (sibling-profile routing) and strips it from the
 * _PROFILE_IMPLICIT verbs before contract validation (see
 * gateway/session_controls.py::AuthorityConnection.dispatch). Every canonical
 * method therefore accepts it regardless of what its Params model declares.
 */
const CANONICAL_ROUTING_PARAM = 'profile'

/**
 * Known, deliberate deviations from the core wire shape. Key = "<method|event>.<params|result|payload>.<path>"
 * (a trailing ".*" allowlists a subtree). Every entry states why.
 */
const FIELD_ALLOWLIST: Record<string, string> = {
  'session.resume.result.title':
    'tolerance read (sessionLifecycle fallback chain); both legs ship the title inside info.*, not at the top level',
  'process.list.result.processes[].label':
    'dashboard-leg tolerance; the reader falls back to command when label is absent',
  'session.list.result.sessions[].last_active':
    'legacy-tolerance read: canonical picker rows carry last_active_at; sessionRows.ts accepts both names',
  'session.create.result.info.execution_generation':
    'SessionLiveInfo is the client-side CAS view; generation/revision ride the result top level and event envelopes, not the core info node',
  'session.create.result.info.revision':
    'SessionLiveInfo is the client-side CAS view; generation/revision ride the result top level and event envelopes, not the core info node',
  'session.resume.result.info.execution_generation':
    'SessionLiveInfo is the client-side CAS view; generation/revision ride the result top level and event envelopes, not the core info node',
  'session.resume.result.info.revision':
    'SessionLiveInfo is the client-side CAS view; generation/revision ride the result top level and event envelopes, not the core info node',
  'session.resume.result.pending_approval[].prompt_id':
    'client-synthesized alias: approval.request events carry prompt_id (from the srq frame id); wire rows key by request_id',
  'approval.pending.result.approvals[].prompt_id':
    'client-synthesized alias: approval.request events carry prompt_id (from the srq frame id); wire rows key by request_id',
  'model.options.result.providers[].slug':
    'client-derived view field: refreshModelInventory synthesizes slug from name (wire rows carry name only)',
  'tool.start.payload.tool_call_id': 'legacy alias; readers fall back to tool_id (gatewayEvents.ts)',
  'tool.progress.payload.tool_call_id': 'legacy alias; readers fall back to tool_id (gatewayEvents.ts)',
  'tool.complete.payload.tool_call_id': 'legacy alias; readers fall back to tool_id (gatewayEvents.ts)',
  'tool.complete.payload.error':
    'legacy serve-leg error field; canonical readers also inspect result and result_text (gatewayEvents.ts)',
  'reload.mcp.params.profile':
    'canonical v1.0.0 reload_mcp accepts profile (gateway/session_ancillary.py); gatekeeper SERVE_STRIP_KEYS strips it on the legacy serve leg',
  'approval.request.payload.prompt_id':
    'client.ts synthesizes prompt_id from the srq frame id before emitting the event',
  'clarify.request.payload.*':
    'client.ts flattens questions[0] into the payload and synthesizes prompt_id/request_id from the frame as a client-side shape',
}

type FixtureTree = string | { [k: string]: unknown } | null

interface Shape {
  /** every declared field path, e.g. "sessions[].last_active_at" */
  paths: Set<string>
  /** prefixes whose children the contract leaves open (extra="allow", dict payloads, refs) */
  open: Set<string>
}

function shapeFromFixture(node: FixtureTree, prefix: string, out: Shape): void {
  if (node === null) {
    if (prefix) out.open.add(prefix)
    else out.open.add('') // payload-less event: nothing to compare
    return
  }
  if (typeof node === 'string') {
    if (node === '$dict' || node === '$ref' || node === '$unparsed') {
      if (prefix) out.open.add(prefix)
      else out.open.add('')
    }
    return // $scalar: leaf, children of this path are the parent's business
  }
  if (Array.isArray(node)) return
  if (node.$open === true) out.open.add(prefix)
  if (typeof node.$list === 'string' || typeof node.$list === 'object') {
    shapeFromFixture(node.$list as FixtureTree, prefix ? `${prefix}[]` : '[]', out)
    return
  }
  if (Array.isArray(node.$union)) {
    for (const branch of node.$union) shapeFromFixture(branch as FixtureTree, prefix, out)
    return
  }
  for (const [name, child] of Object.entries(node)) {
    if (name.startsWith('$')) continue
    const childPath = prefix ? `${prefix}.${name}` : name
    out.paths.add(childPath)
    shapeFromFixture(child as FixtureTree, childPath, out)
  }
}

function fixtureLegShape(leg: unknown): Shape {
  const out: Shape = { paths: new Set(), open: new Set() }
  shapeFromFixture((leg ?? null) as FixtureTree, '', out)
  return out
}

const sourceFile = ts.createSourceFile(
  'protocol.ts',
  protocolRaw,
  ts.ScriptTarget.Latest,
  /* setParentNodes */ true,
)

const interfaces = new Map<string, ts.InterfaceDeclaration>()
const typeAliases = new Map<string, ts.TypeAliasDeclaration>()
for (const statement of sourceFile.statements) {
  if (ts.isInterfaceDeclaration(statement)) interfaces.set(statement.name.text, statement)
  else if (ts.isTypeAliasDeclaration(statement)) typeAliases.set(statement.name.text, statement)
}

/**
 * Type parameters (GatewayEvent's K) resolve to nothing by design: the
 * comparator only walks field names, so a type-arg reference is an opaque
 * leaf, not a parser gap. Everything else must resolve or the test fails.
 */
const KNOWN_TYPE_PARAMS = new Set(['K'])
const unresolvedRefs = new Set<string>()

function shapeFromTypeNode(node: ts.TypeNode, prefix: string, out: Shape, depth: number): void {
  if (depth > 10) return
  if (ts.isParenthesizedTypeNode(node)) {
    shapeFromTypeNode(node.type, prefix, out, depth + 1)
    return
  }
  if (ts.isTypeLiteralNode(node)) {
    shapeFromMembers(node.members, prefix, out, depth)
    return
  }
  if (ts.isArrayTypeNode(node)) {
    shapeFromTypeNode(node.elementType, prefix ? `${prefix}[]` : '[]', out, depth + 1)
    return
  }
  if (ts.isUnionTypeNode(node)) {
    for (const t of node.types) {
      if (ts.isLiteralTypeNode(t) && (t.literal.kind === ts.SyntaxKind.NullKeyword || t.literal.kind === ts.SyntaxKind.UndefinedKeyword)) continue
      shapeFromTypeNode(t, prefix, out, depth + 1)
    }
    return
  }
  if (ts.isIntersectionTypeNode(node)) {
    for (const t of node.types) shapeFromTypeNode(t, prefix, out, depth + 1)
    return
  }
  if (ts.isTypeReferenceNode(node)) {
    const name = node.typeName.getText()
    if (name === 'Record') {
      const arg = node.typeArguments?.[1]
      const never = !!arg && arg.kind === ts.SyntaxKind.NeverKeyword
      if (!never) out.open.add(prefix) // Record<string, X>: keys unknown to the parser
      return
    }
    const iface = interfaces.get(name)
    if (iface) {
      shapeFromInterface(iface, prefix, out, depth)
      return
    }
    const alias = typeAliases.get(name)
    if (alias) {
      shapeFromTypeNode(alias.type, prefix, out, depth + 1)
      return
    }
    if (KNOWN_TYPE_PARAMS.has(name)) return // opaque leaf by design
    unresolvedRefs.add(name) // surfaced by an assertion below
    out.open.add(prefix)
    return
  }
  // keywords, literals, indexed access, mapped types: opaque leaf
}

function propertyName(member: ts.PropertySignature): string {
  return member.name.getText().replace(/^['"]|['"]$/g, '')
}

function shapeFromMembers(members: readonly ts.TypeElement[], prefix: string, out: Shape, depth: number): void {
  for (const member of members) {
    if (ts.isIndexSignatureDeclaration(member)) {
      out.open.add(prefix)
      continue
    }
    if (!ts.isPropertySignature(member) || !member.type) continue
    const childPath = prefix ? `${prefix}.${propertyName(member)}` : propertyName(member)
    out.paths.add(childPath)
    shapeFromTypeNode(member.type, childPath, out, depth + 1)
  }
}

function shapeFromInterface(iface: ts.InterfaceDeclaration, prefix: string, out: Shape, depth: number): void {
  if (depth > 10) return
  for (const clause of iface.heritageClauses ?? []) {
    for (const heritageType of clause.types) {
      if (ts.isIdentifier(heritageType.expression)) {
        const parent = interfaces.get(heritageType.expression.text)
        if (parent) shapeFromInterface(parent, prefix, out, depth + 1)
      }
    }
  }
  shapeFromMembers(iface.members, prefix, out, depth + 1)
}

function interfaceShape(name: string): Shape {
  const out: Shape = { paths: new Set(), open: new Set() }
  const iface = interfaces.get(name)
  if (iface) shapeFromInterface(iface, '', out, 0)
  return out
}

interface AppMethod {
  params: Shape
  result: Shape
}

function parseRpcMethodMap(): Map<string, AppMethod> {
  const methods = new Map<string, AppMethod>()
  const map = interfaces.get('RpcMethodMap')
  if (!map) throw new Error('RpcMethodMap not found in protocol.ts')
  for (const member of map.members) {
    if (!ts.isPropertySignature(member) || !member.type || !ts.isTypeLiteralNode(member.type)) continue
    const name = propertyName(member)
    const params: Shape = { paths: new Set(), open: new Set() }
    const result: Shape = { paths: new Set(), open: new Set() }
    for (const part of member.type.members) {
      if (!ts.isPropertySignature(part) || !part.type) continue
      const partName = propertyName(part)
      const target = partName === 'params' ? params : partName === 'result' ? result : null
      if (!target) continue
      if (ts.isTypeReferenceNode(part.type) && !part.type.typeArguments) {
        const named = interfaceShape(part.type.typeName.getText())
        target.paths = named.paths
        target.open = named.open
      } else {
        shapeFromTypeNode(part.type, '', target, 0)
      }
    }
    methods.set(name, { params, result })
  }
  if (methods.size < 20) throw new Error(`parsed only ${methods.size} RPC methods (protocol.ts shape changed?)`)
  return methods
}

function parseEventPayloadMap(): Map<string, Shape> {
  const events = new Map<string, Shape>()
  const map = interfaces.get('GatewayEventPayloadMap')
  if (!map) throw new Error('GatewayEventPayloadMap not found in protocol.ts')
  for (const member of map.members) {
    if (!ts.isPropertySignature(member) || !member.type) continue
    const name = propertyName(member)
    const out: Shape = { paths: new Set(), open: new Set() }
    shapeFromTypeNode(member.type, '', out, 0)
    for (const env of ENVELOPE_FIELDS) {
      out.paths.delete(env)
      for (const p of [...out.paths]) if (p === env || p.startsWith(`${env}.`)) out.paths.delete(p)
    }
    events.set(name, out)
  }
  if (events.size < 12) throw new Error(`parsed only ${events.size} events (protocol.ts shape changed?)`)
  return events
}

function allowedByAllowlist(scope: string, field: string): string | undefined {
  return FIELD_ALLOWLIST[`${scope}.${field}`] ?? FIELD_ALLOWLIST[`${scope}.*`]
}

function fixtureHas(shape: Shape, field: string): boolean {
  if (shape.paths.has(field)) return true
  for (const openPrefix of shape.open) {
    if (openPrefix === '' || field === openPrefix || field.startsWith(`${openPrefix}.`) || field.startsWith(`${openPrefix}[].`)) return true
  }
  return false
}

const fixture = JSON.parse(fixtureRaw) as {
  version: number
  core: { commit: string }
  counts: { methods: number; canonical_methods: number; events: number; server_requests: number }
  methods: Record<string, { canonical?: unknown; sidecar?: unknown }>
  events: Record<string, unknown>
  server_requests: Record<string, unknown>
  unparsed: string[]
}

const appMethods = parseRpcMethodMap()
const appEvents = parseEventPayloadMap()

describe('gateway contract fixture', () => {
  it('is a real dump, not an empty shell', () => {
    expect(fixture.version).toBe(1)
    expect(fixture.unparsed).toEqual([])
    expect(fixture.counts.methods).toBeGreaterThanOrEqual(200)
    expect(fixture.counts.canonical_methods).toBeGreaterThanOrEqual(40)
    expect(fixture.counts.events).toBeGreaterThanOrEqual(60)
    expect(fixture.counts.server_requests).toBeGreaterThanOrEqual(10)
    expect(fixture.core.commit).toMatch(/^[0-9a-f]{40}$/)
  })

  it('parsed every named type protocol.ts references', () => {
    // Every referenced named type must resolve or be explicitly listed.
    expect([...unresolvedRefs]).toEqual([])
  })
})

describe('protocol.ts vs core gateway contracts (drift)', () => {
  it('every app method exists in the core', () => {
    const failures: string[] = []
    for (const [name] of appMethods) {
      if (MOBILE_ONLY_METHODS.has(name)) continue
      if (!fixture.methods[name]) {
        failures.push(`method '${name}' is not in the core registry (removed upstream? -32601 at runtime)`)
      }
    }
    expect(failures).toEqual([])
  })

  it('method params match the primary leg', () => {
    const failures: string[] = []
    for (const [name, app] of appMethods) {
      if (MOBILE_ONLY_METHODS.has(name)) continue
      const entry = fixture.methods[name]
      if (!entry) continue
      const canonical = entry.canonical ? fixtureLegShape((entry.canonical as { params: unknown }).params) : null
      const sidecar = entry.sidecar ? fixtureLegShape((entry.sidecar as { params: unknown }).params) : null
      const primary = canonical ?? sidecar
      if (!primary) continue
      for (const field of app.params.paths) {
        const allowed = allowedByAllowlist(`${name}.params`, field)
        const isRoutingProfile = field === CANONICAL_ROUTING_PARAM && canonical !== null
        if (fixtureHas(primary, field)) continue
        if (isRoutingProfile) continue
        if (allowed !== undefined) continue
        failures.push(`${name}.params.${field} is not accepted by the core's primary leg (refused 4000/4001)`)
      }
    }
    expect(failures).toEqual([])
  })

  it('method result fields exist on at least one leg', () => {
    const failures: string[] = []
    for (const [name, app] of appMethods) {
      if (MOBILE_ONLY_METHODS.has(name)) continue
      const entry = fixture.methods[name]
      if (!entry) continue
      const legs = [entry.canonical, entry.sidecar].filter(Boolean).map((leg) => fixtureLegShape((leg as { result: unknown }).result))
      for (const field of app.result.paths) {
        if (legs.some((leg) => fixtureHas(leg, field))) continue
        if (allowedByAllowlist(`${name}.result`, field) !== undefined) continue
        failures.push(`${name}.result.${field} is sent by no leg (phantom read, undefined at runtime)`)
      }
    }
    expect(failures).toEqual([])
  })

  it('event names and payload fields match the core event registry', () => {
    const failures: string[] = []
    for (const [name, app] of appEvents) {
      if (name in INTERNAL_EVENTS) continue
      const srqName = SRQ_EVENTS[name]
      if (srqName) {
        const srq = fixture.server_requests[srqName] as { params?: unknown } | undefined
        if (!srq) {
          failures.push(`event '${name}' maps to server request '${srqName}' which the core no longer serves`)
          continue
        }
        const core = fixtureLegShape(srq.params)
        for (const field of app.paths) {
          if (fixtureHas(core, field)) continue
          if (allowedByAllowlist(`${name}.payload`, field) !== undefined) continue
          failures.push(`${name}.payload.${field} is not in the core's '${srqName}' request params`)
        }
        continue
      }
      const core = fixture.events[name]
      if (core === undefined) {
        failures.push(`event '${name}' is not a core event (nor an internal/allowlisted one)`)
        continue
      }
      const coreShape = fixtureLegShape(core)
      for (const field of app.paths) {
        if (fixtureHas(coreShape, field)) continue
        if (allowedByAllowlist(`${name}.payload`, field) !== undefined) continue
        failures.push(`${name}.payload.${field} is not in the core event payload`)
      }
    }
    expect(failures).toEqual([])
  })
})
