/**
 * dsh-local-price — Host half.
 *
 * What would this development have cost on paid models? The session logs hold
 * the truth about tokens; a configurable table of REFERENCE prices turns them
 * into money. Every number is folded from the sessions' own event logs through
 * `sessionQuery.readSession` (live-preferred, works for closed subagents too),
 * so nothing depends on a live in-memory event window surviving a restart.
 *
 * The tree = the asked session (walked up to its root) + every descendant
 * session ever recorded under it, live or closed. Money is shown per session
 * (lead and each agent) and totaled, at every configured rate.
 *
 * Cost model note: one huge session's log is hundreds of megabytes, and
 * `readSession` replays it whole. A fold therefore happens ONCE per session:
 * closed sessions are immutable and cached forever (also on disk, surviving a
 * restart); a live session's fold is kept until its next turn/end event, which
 * is the only moment its usage actually grows. Polls after that answer from
 * memory in microseconds.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const name = 'dsh-local-price'
export const inject = ['webServer']

const SUMMARY_PATH = '/api/plugins/dsh-local-price/summary'
const DEFAULT_TTL_MS = 60_000
const DEFAULT_REFOLD_MS = 5 * 60_000
const FOLDS_FILE = join(dirname(new URL(import.meta.url).pathname), '..', '.folds.json')
const MAX_FOLDS = 5000

/** Validate the row config: named reference rates plus which one leads. */
export function config(raw) {
  const value = raw !== null && typeof raw === 'object' ? raw : {}
  const rates = {}
  const table = value.rates !== null && typeof value.rates === 'object' ? value.rates : {}
  for (const key of Object.keys(table)) {
    const entry = table[key]
    if (entry === null || typeof entry !== 'object') continue
    const cost = {
      input: number(entry.input),
      cacheRead: number(entry.cacheRead),
      cacheWrite: number(entry.cacheWrite),
      output: number(entry.output)
    }
    if (cost.input === null || cost.output === null) continue
    rates[key.toLowerCase()] = cost
  }
  if (Object.keys(rates).length === 0) {
    rates['qwen3.8-flash'] = { input: 0.15, cacheRead: 0.016, cacheWrite: 0.2, output: 0.47 }
  }
  let activeRate = typeof value.activeRate === 'string' ? value.activeRate.toLowerCase() : null
  if (activeRate === null || rates[activeRate] === undefined) activeRate = Object.keys(rates)[0]
  const ttlMs = number(value.ttlMs) ?? DEFAULT_TTL_MS
  const refoldMs = Math.max(30_000, number(value.refoldMs) ?? DEFAULT_REFOLD_MS)
  return { rates, activeRate, ttlMs, refoldMs }
}

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

const createState = () => ({ folds: new Map(), foldsLoaded: false, tree: null, inflight: new Set(), stale: new Set(), refoldMs: DEFAULT_REFOLD_MS, treeRefreshing: false })

/** Load the durable fold cache once; closed logs never change, so it may lie. */
function loadFolds(state) {
  if (state.foldsLoaded === true) return
  state.foldsLoaded = true
  try {
    const stored = JSON.parse(readFileSync(FOLDS_FILE, 'utf8'))
    if (stored !== null && typeof stored === 'object') {
      for (const [id, fold] of Object.entries(stored)) {
        if (Array.isArray(fold?.tokens) === true && fold.tokens.length === 4) {
          state.folds.set(id, { tokens: fold.tokens, route: fold.route ?? null, closed: true, foldedAt: Date.parse(fold.foldedAt) || 0 })
        }
      }
    }
  } catch {
    // no cache file yet is the normal first run
  }
}

let saveTimer = null
function scheduleSaveFolds(state) {
  if (saveTimer !== null) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    try {
      const dir = dirname(FOLDS_FILE)
      mkdirSync(dir, { recursive: true })
      const object = {}
      let count = 0
      for (const [id, fold] of state.folds) {
        if (fold.closed !== true) continue
        object[id] = { tokens: fold.tokens, route: fold.route, foldedAt: new Date(fold.foldedAt || 0).toISOString() }
        count += 1
        if (count >= MAX_FOLDS) break
      }
      const temp = `${FOLDS_FILE}.tmp`
      writeFileSync(temp, JSON.stringify(object))
      renameSync(temp, FOLDS_FILE)
    } catch {
      // a failed persist only means re-folding after the next restart
    }
  }, 2_000)
  if (typeof saveTimer.unref === 'function') saveTimer.unref()
}

/**
 * Fold for one session, never blocking the request on a big log.
 *
 * A cached fold answers immediately. When it is stale (a live turn ended, or
 * the session changed liveness) a refold runs in the BACKGROUND and the stale
 * numbers are served meanwhile — a huge session replays in tens of seconds,
 * and no HTTP request should ever wait for that. A cold miss also folds in
 * the background; until it lands the session is simply absent and the
 * response carries a `pending` count so the client can say "computing".
 */
function foldOf(ctx, state, id, live, force) {
  loadFolds(state)
  const cached = state.folds.get(id)
  // Live sessions refold at most once per refoldMs even if many turns ended:
  // the numbers lag by minutes, the host never burns CPU replaying giant logs.
  // An explicit force (the panel's refresh button) skips every throttle.
  if (force !== true) {
    const tooFresh = cached !== undefined && Date.now() - cached.foldedAt < state.refoldMs
    let needs = cached === undefined ? true : (live === true) !== (cached.closed !== true)
    if (needs === false && state.stale.has(id) === true && tooFresh === true) return cached
    if (needs === false && state.stale.has(id) === true) needs = true
    if (!needs && cached !== undefined) return cached
  }
  if (state.inflight.has(id)) return cached ?? null
  state.inflight.add(id)
  const promise = (async () => {
    try {
      const query = ctx.get('sessionQuery')
      if (query === undefined || typeof query.readSession !== 'function') return null
      const snapshot = await query.readSession(id)
      const folded = fold(snapshot?.events)
      const entry = { tokens: [folded.buckets.uncachedInput, folded.buckets.cacheRead, folded.buckets.cacheWrite, folded.buckets.output], route: folded.route, closed: live !== true, foldedAt: Date.now() }
      state.folds.set(id, entry)
      state.stale.delete(id)
      if (entry.closed === true) scheduleSaveFolds(state)
      return entry
    } catch {
      // an unreadable log folds as zeros once; liveness flips refold it later
      state.folds.set(id, { tokens: [0, 0, 0, 0], route: null, closed: live !== true, foldedAt: Date.now(), broken: true })
      state.stale.delete(id)
      return state.folds.get(id)
    } finally {
      state.inflight.delete(id)
    }
  })()
  void promise
  return cached ?? null
}

const ZERO = () => ({ uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 })

/**
 * Fold one event list: total buckets and the route it last ran under.
 *
 * Usage arrives twice per step (a streaming sample and the final report); the
 * later report replaces its own earlier value. The route is the provider/model
 * of the newest request/header — for a local route that is exactly what the
 * reference table converts into virtual money.
 */
export function fold(events) {
  const buckets = ZERO()
  const seen = new Map()
  let route = null
  if (Array.isArray(events) === true) {
    for (const event of events) {
      if (event?.type === 'request/header') {
        const call = event?.data?.header?.config
        if (call !== null && typeof call === 'object' && typeof call.provider === 'string' && typeof call.model === 'string') {
          route = { provider: call.provider, model: call.model }
        }
        continue
      }
      let usage = null
      let step = null
      if (event?.type === 'assistant/chunk' && event?.data?.chunk?.type === 'usage') {
        usage = event.data.chunk.usage
        step = event.data.step
      } else if (event?.type === 'assistant/message' && event.data?.usage !== undefined) {
        usage = event.data.usage
        step = event.data.step
      }
      if (usage === null || usage === undefined) continue
      const key = `${event?.data?.turn ?? '?'}/${step ?? '?'}`
      const current = {
        uncachedInput: number(usage.inputTokens) ?? 0,
        cacheRead: number(usage.cacheReadTokens) ?? 0,
        cacheWrite: number(usage.cacheWriteTokens) ?? 0,
        output: number(usage.outputTokens) ?? 0
      }
      const previous = seen.get(key)
      if (previous !== undefined) {
        for (const field of Object.keys(buckets)) buckets[field] -= previous[field]
      }
      seen.set(key, current)
      for (const field of Object.keys(buckets)) buckets[field] += current[field]
    }
  }
  return { buckets, route }
}

function priceAt(cost, tokens) {
  const [uncached, cacheRead, cacheWrite, output] = tokens
  const readCost = cost.cacheRead ?? cost.input
  const writeCost = cost.cacheWrite ?? cost.input
  return (uncached * cost.input + cacheRead * readCost + cacheWrite * writeCost + output * cost.output) / 1e6
}

/** Walk up to the tree root, then collect every descendant, live or closed. */
async function collectTree(ctx, state, sessionId) {
  const store = ctx.get('sessions')
  const headers = new Map()
  const children = new Map()
  const liveIds = new Set()
  const link = (header, live) => {
    if (typeof header?.id !== 'string') return
    headers.set(header.id, header)
    if (live === true) liveIds.add(header.id)
    else liveIds.delete(header.id)
    const parent = header.parentSession
    if (typeof parent === 'string') {
      if (children.has(parent) === false) children.set(parent, [])
      children.get(parent).push(header.id)
    }
  }
  // Closed sessions first, so a live header (richer title) wins over the disk one.
  for (const header of await persistedHeaders(ctx, state)) link(header, false)
  if (store !== undefined && typeof store.list === 'function') {
    for (const session of store.list()) link(session?.header, true)
  }
  let rootId = sessionId
  for (let guard = 0; guard < 64; guard += 1) {
    const parent = headers.get(rootId)?.parentSession
    if (typeof parent !== 'string' || parent === rootId) break
    if (headers.has(parent) === false) break
    rootId = parent
  }
  if (headers.has(rootId) === false) rootId = sessionId
  const ids = [rootId]
  const queue = [rootId]
  const seen = new Set([rootId])
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      ids.push(child)
      queue.push(child)
    }
  }
  return { rootId, ids, headers, liveIds }
}

/**
 * The closed-session corpus, TTL-cached and stale-while-revalidate: a request
 * never waits for the listing, the refresh runs in the background. The first
 * cold listing answers empty and fills in a moment later — the client polls.
 */
function persistedHeaders(ctx, state) {
  const now = Date.now()
  if (state.tree === null) {
    void refreshHeaders(ctx, state, now)
    return []
  }
  if (now - state.tree.at > state.ttlMs) void refreshHeaders(ctx, state, now)
  return state.tree.headers
}

async function refreshHeaders(ctx, state, startedAt) {
  if (state.treeRefreshing === true) return
  state.treeRefreshing = true
  try {
    const signal = AbortSignal.timeout ? AbortSignal.timeout(30_000) : undefined
    const query = ctx.get('sessionQuery')
    const persistence = ctx.get('sessionPersistence')
    let found = []
    if (query !== undefined && typeof query.listSessions === 'function') found = await query.listSessions(signal)
    else if (persistence !== undefined && typeof persistence.list === 'function') found = await persistence.list(signal)
    const fresh = (Array.isArray(found) === true ? found : [])
      .map((record) => (record?.header !== null && typeof record?.header === 'object' ? record.header : record))
      .filter((header) => typeof header?.id === 'string')
    // a younger refresh wins; older ones must not roll it back
    if (state.tree === null || state.tree.at <= startedAt) state.tree = { at: startedAt, headers: fresh }
  } catch {
    if (state.tree === null) state.tree = { at: startedAt, headers: [] }
  } finally {
    state.treeRefreshing = false
  }
}

async function buildSummary(ctx, settings, state, sessionId, force) {
  if (force === true) void refreshHeaders(ctx, state, Date.now())
  const tree = await collectTree(ctx, state, sessionId)
  const entries = []
  const totals = [0, 0, 0, 0]
  let pending = 0
  for (const id of tree.ids) {
    const folded = foldOf(ctx, state, id, tree.liveIds.has(id), force)
    if (folded === null) { pending += 1; continue }
    const tokens = folded.tokens
    const total = tokens[0] + tokens[1] + tokens[2] + tokens[3]
    if (total === 0 && id !== tree.rootId) continue
    const usdByRate = {}
    for (const [rateName, cost] of Object.entries(settings.rates)) usdByRate[rateName] = priceAt(cost, tokens)
    entries.push({
      sessionId: id,
      isLead: id === tree.rootId,
      title: typeof tree.headers.get(id)?.title === 'string' && tree.headers.get(id).title !== '' ? tree.headers.get(id).title : null,
      provider: folded.route?.provider ?? null,
      model: folded.route?.model ?? null,
      tokens: { uncachedInput: tokens[0], cacheRead: tokens[1], cacheWrite: tokens[2], output: tokens[3] },
      totalTokens: total,
      usdByRate
    })
    for (let index = 0; index < 4; index += 1) totals[index] += tokens[index]
  }
  entries.sort((a, b) => (a.isLead === b.isLead ? 0 : a.isLead ? -1 : 1))
  const totalsUsd = {}
  for (const [rateName, cost] of Object.entries(settings.rates)) totalsUsd[rateName] = priceAt(cost, totals)
  return {
    ok: true,
    rootSessionId: tree.rootId,
    activeRate: settings.activeRate,
    rates: settings.rates,
    sessions: entries,
    pending,
    totals: { tokens: { uncachedInput: totals[0], cacheRead: totals[1], cacheWrite: totals[2], output: totals[3] }, totalTokens: totals[0] + totals[1] + totals[2] + totals[3], usdByRate: totalsUsd },
    updatedAt: new Date().toISOString()
  }
}

function sendJson(res, body) {
  return new Promise((resolve) => {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
    resolve()
  })
}

const apply = (ctx, rawConfig) => {
  const settings = config(rawConfig)
  const state = createState()
  state.ttlMs = settings.ttlMs
  state.refoldMs = settings.refoldMs
  loadFolds(state)
  // A live session's usage grows only at turn boundaries; that event, not a
  // timer, is what makes a cached fold stale.
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return
    const id = session?.header?.id
    if (typeof id === 'string') state.stale.add(id)
  })
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: SUMMARY_PATH,
    handler: (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { 'content-type': 'application/json' })
        res.end('{"ok":false,"reason":"method"}')
        return
      }
      let sessionId = null

          let force = false
      try {
        const params = new URL(req.url ?? '', 'http://127.0.0.1').searchParams
        sessionId = params.get('sessionId')
        force = params.get('force') === '1'
      } catch {
        sessionId = null
      }
      if (typeof sessionId !== 'string' || sessionId === '') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end('{"ok":false,"reason":"sessionId-required"}')
        return
      }
      buildSummary(ctx, settings, state, sessionId, force).then(
        (body) => sendJson(res, body),
        (error) => sendJson(res, { ok: false, reason: 'internal', message: error instanceof Error ? error.message : String(error) })
      )
    }
  }))
}

export { apply, SUMMARY_PATH, buildSummary as __buildSummary, createState as __createState }
