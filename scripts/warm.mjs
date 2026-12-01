#!/usr/bin/env node
/**
 * Warm the .folds.json cache offline: fold every closed session log once so
 * the plugin answers instantly on first open after a restart. Only logs whose
 * last write is older than 30 minutes are trusted as immutable.
 */
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { fold } from '../lib/index.js'

const SESSIONS = '/root/.dsh/sessions'
const OUT = new URL('../.folds.json', import.meta.url).pathname
const FRESH_MS = 30 * 60_000

const existing = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : {}
const now = Date.now()
let done = 0
for (const slug of readdirSync(SESSIONS)) {
  const dir = join(SESSIONS, slug)
  let ids
  try { ids = readdirSync(dir) } catch { continue }
  for (const id of ids) {
    if (existing[id] !== undefined) continue
    const file = join(dir, id, 'session.v4.jsonl.zstd')
    let st
    try { st = statSync(file) } catch { continue }
    if (now - st.mtimeMs < FRESH_MS) continue
    let text
    try {
      text = zstdDecompressSync(readFileSync(file)).toString('utf8')
    } catch (error) {
      console.log('skip', id, String(error?.message ?? error).slice(0, 60))
      continue
    }
    const events = []
    for (const line of text.split('\n')) {
      if (line === '') continue
      try { events.push(JSON.parse(line)) } catch { /* a torn tail line */ }
    }
    text = null
    const { buckets, route } = fold(events)
    existing[id] = {
      tokens: [buckets.uncachedInput, buckets.cacheRead, buckets.cacheWrite, buckets.output],
      route
    }
    done += 1
    console.log(id, events.length, 'events,', (buckets.uncachedInput + buckets.cacheRead + buckets.cacheWrite + buckets.output), 'tok')
  }
}
mkdirSync(new URL('..', import.meta.url).pathname, { recursive: true })
writeFileSync(`${OUT}.tmp`, JSON.stringify(existing))
writeFileSync(OUT, JSON.stringify(existing))
console.log('folded', done, 'new sessions; total', Object.keys(existing).length)
