/**
 * dsh-simple-chat-edit — R1 real-time watchdog.
 *
 * On-scene defense for incident root cause 1/2 of 2026-08 (old-cursor replay, multi-process shared session directory):
 * the host persistence layer asserts "event seq == in-process cursor" but **does not re-check the file tail**
 * (0.2.x: `dsh-session-persistence`'s `appendCore`; 0.3.x: per-batch appends under a `session.lock` write
 * lease, `dsh-session-persistence-jsonl`) — when another process / old cursor writes, the file tail
 * seq leads this process's in-memory session length, and no write path ever notices.
 *
 * This module polls while running: for recently active attached sessions, compare "the seq of the last
 * event at the file tail" with "the in-memory session event count". Only one direction is checked:
 *   fileSeq > events.length → the file was appended by a writer outside this process (anomaly) → snapshot + alert.
 *   fileSeq <= events.length → normal (this process hasn't flushed, or is consistent).
 * Never check fileSeq < events.length (this process's unflushed appends are the norm; it would always false-positive).
 *
 * Design constraints (方案插件实现方案-R1看门狗-R2marker契约.md):
 * - Do not rewrite zstd frame scanning: the tail seq read goes through `dsh-log-contract`'s `tailSeq` (lazy-loaded,
 *   reusing scanZstdFrames to decode the last frame); when the package is missing / loading fails, degrade to "don't check" + warning.
 * - The snapshot is a byte-level copy (ctx.fs.readBytes → write snapshot), no recompression; the scene is preserved as-is.
 * - 5 minutes per session against log flooding; dispose cleanly on unload/hot-reload (no leftover timers/listeners).
 */
import { join } from 'node:path'
// Session file location converged to the single implementation in lib/platform/session-paths.js ($DSH_HOME/sessions →
// each base's sessions from $DSH_SESSION_BASES → ~/.dsh/sessions; both file names recognized). Previously this was separately hardcoded here;
// after the base generation change the watchdog would watch the wrong directory (missed reports).
// The snapshot location is also taken from here (pluginDataHome = **same source** as session bases): previously the official
// resolveDshHome() was used (only recognizes $DSH_HOME → ~/.dsh); when $DSH_HOME is unset and both bases exist,
// "sessions read the configured base, snapshots write to ~/.dsh" — the snapshot is not the copy on the session's base.
import { sessionFilePath, pluginDataHome } from './platform/session-paths.js'
import { sessionEvents } from './host-compat.js'

const CHECK_INTERVAL_MS = 10_000
const ACTIVE_WINDOW_MS = 5 * 60_000
const WARN_COOLDOWN_MS = 5 * 60_000
const SNAPSHOT_DIR = 'dsh-simple-chat-edit/snapshots'

/**
 * Create the watchdog.
 * @param {object} ctx - cordis context (on/logger/fs/subprocess).
 * @param {(line: string) => void} [log] - diagnostic log.
 * @param {object} [options]
 * @param {number} [options.intervalMs] - polling interval (default 10s; tests inject a small value).
 * @param {number} [options.activeWindowMs] - "recently active" window (default 5min).
 * @param {(sessionId: string, filePath: string) => Promise<void>} [options.snapshot]
 *   snapshot hook (default byte-level copy; tests inject a fake).
 * @param {() => Promise<number|null>} [options.tailSeqReader] file tail seq reader
 *   (default lazy-loads dsh-log-contract tailSeq; tests inject a fake).
 * @param {(sessionId: string) => string|null} [options.sessionFileFor]
 *   session file path resolution (default by $DSH_HOME/$DSH_SESSION_BASES/~/.dsh base candidates; tests inject a fake).
 * @param {(cb: () => void, ms: number) => unknown} [options.schedule]
 *   timer creation (default global setInterval; ⚠️ don't use ctx.setInterval — cordis ctx is a
 *   Proxy; accessing an un-injected `timer` property throws "cannot get property ... without inject").
 *   If the returned handle has `unref`, this module calls it (host exit isn't pinned by polling; tests can assert with a fake handle).
 * @param {(handle: unknown) => void} [options.unschedule]
 *   timer destruction (default global clearInterval).
 * @returns {{ dispose(): void }}
 */
export function createWatchdog(ctx, log = () => {}, options = {}) {
  const {
    intervalMs = CHECK_INTERVAL_MS,
    activeWindowMs = ACTIVE_WINDOW_MS,
    warnCooldownMs = WARN_COOLDOWN_MS,
    snapshot = defaultSnapshot,
    tailSeqReader = defaultTailSeqReader,
    sessionFileFor: resolveFile = sessionFileFor,
    schedule = (cb, ms) => setInterval(cb, ms),
    unschedule = (handle) => clearInterval(handle),
  } = options

  /** sessionId → lastSeenTs (timestamp of the most recent session/event). */
  const active = new Map()
  /** sessionId → last alert time (anti-flooding). */
  const lastWarnAt = new Map()
  let timer = null
  let disposed = false

  const onSessionEvent = (session) => {
    if (!session || typeof session.id !== 'string') return
    active.set(session.id, Date.now())
  }

  async function tick() {
    if (disposed) return
    const now = Date.now()
    for (const [sessionId, lastSeen] of active) {
      if (now - lastSeen > activeWindowMs) {
        active.delete(sessionId) // past the window, no longer tracked
        continue
      }
      const filePath = resolveFile(sessionId)
      if (filePath === null) continue
      try {
        const fileSeq = await tailSeqReader(filePath)
        if (fileSeq === null || fileSeq === undefined) continue // read failed / degraded
        const memoryLength = memoryLengthFor(ctx, sessionId)
        // This session isn't in the in-memory view ⇒ can't compare, skip (must not treat as 0; see memoryLengthFor comment)
        if (memoryLength === null) continue
        if (fileSeq > memoryLength && now - (lastWarnAt.get(sessionId) ?? 0) >= warnCooldownMs) {
          lastWarnAt.set(sessionId, now)
          try {
            await snapshot(sessionId, filePath)
            log(`simple-chat-edit-watchdog: 会话 ${sessionId} 文件尾部 seq ${fileSeq} 领先内存 ${memoryLength} —— 疑似并发写入/旧光标回放，已快照到 ${SNAPSHOT_DIR}/`)
          } catch (error) {
            log(`simple-chat-edit-watchdog: 会话 ${sessionId} 检测到文件领先但快照失败：${String(error)}`)
          }
        }
      } catch (error) {
        log(`simple-chat-edit-watchdog: 会话 ${sessionId} 检查失败：${String(error)}`)
      }
    }
  }

  // Subscribe to session events (same usage as dsh-token-meter lib/index.js); only records activity.
  // ⚠️ ctx.on() returns a disposer function (the cleanup function of the cordis fiber effect);
  // don't use ctx.off — cordis has no off method; accessing the undefined property hits a Proxy throw.
  const disposeEvent = ctx.on('session/event', onSessionEvent)

  // ⚠️ Don't use ctx.setInterval: cordis ctx is a Proxy; accessing the un-injected `timer` property
  // directly throws "cannot get property \"timer\" without inject" (measured startup crash).
  // The global setInterval is redirected by the host-runner sandbox (sandbox.js TIMER_REDIRECT).
  timer = schedule(tick, intervalMs)
  // (External issue #1: desktop tray-exit deadlock): a reference-style timer pins the host process to the
  // event loop — the session finished long ago and the plugin has disposed, yet the host still waits on this interval; exit/shutdown
  // is dragged by it. The host is on the Node side ⇒ unref (the browser side has no unref, and the problem doesn't exist there either).
  // The injected schedule goes through this same line, so a test case can capture the unref call with a fake handle.
  if (timer && typeof timer.unref === 'function') timer.unref()
  // Run once immediately, avoiding an empty first cycle after startup.
  tick().catch((error) => log(`simple-chat-edit-watchdog: 首轮检查失败：${String(error)}`))

  return {
    dispose() {
      disposed = true
      if (timer !== null) {
        unschedule(timer)
        timer = null
      }
      if (typeof disposeEvent === 'function') {
        disposeEvent()
      }
      active.clear()
      lastWarnAt.clear()
    },
  }
}

/** Session file path: resolved by $DSH_HOME/$DSH_SESSION_BASES/~/.dsh candidates (returns null if not found; persistence may be absent). */
function sessionFileFor(sessionId) {
  return sessionFilePath(sessionId)
}

/**
 * In-memory session length: the events count for that id in ctx.sessions.
 * **Return null (unknown) when unavailable, not 0** — returning 0 would degrade "this session is not in this process's
 * in-memory view" into "0 events in memory", so `fileSeq > 0` is always true and the watchdog takes a full snapshot of
 * every active session every 5 minutes
 * (the snapshot directory keeps growing). Unknown ≠ behind; better to withhold judgment.
 */
function memoryLengthFor(ctx, sessionId) {
  try {
    const session = typeof ctx.sessions?.get === 'function' ? ctx.sessions.get(sessionId) : undefined
    if (!session) return null
    // Only talk about "length" when there is an event view (new host snapshotEvents / old host events array); neither = unknown.
    const hasEventView = typeof session.snapshotEvents === 'function' || Array.isArray(session?.events)
    if (hasEventView) return sessionEvents(session).length
  } catch { /* ignore */ }
  return null
}

/** Default tail seq read: lazy-load dsh-log-contract's tailSeq; return null on failure (degrade to not checking). */
let tailSeqPromise = null
async function defaultTailSeqReader(filePath) {
  if (tailSeqPromise === null) {
    tailSeqPromise = import('dsh-log-contract')
      .then((m) => (typeof m.tailSeq === 'function' ? m.tailSeq : null))
      .catch((error) => {
        tailSeqPromise = null // allow retry next time
        throw error
      })
  }
  const tailSeq = await tailSeqPromise
  if (tailSeq === null) return null
  return tailSeq(filePath)
}

/**
 * Default snapshot: byte-level copy to `<pluginDataHome()>/dsh-simple-chat-edit/snapshots/<id>-<ts>.jsonl.zstd`
 * ($DSH_HOME set = it; unset = active session base → configured base → ~/.dsh, i.e. **same source as sessions**).
 */
async function defaultSnapshot(sessionId, filePath) {
  const { readFile, mkdir, writeFile } = await import('node:fs/promises')
  const dir = join(pluginDataHome(), SNAPSHOT_DIR)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const bytes = await readFile(filePath)
  const target = join(dir, `${sessionId}-${Date.now()}.jsonl.zstd`)
  await writeFile(target, bytes, { mode: 0o600 })
}
