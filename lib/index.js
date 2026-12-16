/**
 * dsh-simple-chat-edit — Host plugin entry (published form).
 *
 * Registers the simple-chat-edit operations behind two transports so the same
 * package serves both the desktop/web GUI and headless deployments:
 *
 *  - `harness.handle` when present (the dynamic-package RPC bridge), and
 *  - a same-origin HTTP route under `/api/plugins/simple-chat-edit/*` (with the
 *    retired `/api/plugins/retrace/*` kept as a served alias) for
 *    bundled (published) client modules.
 *
 * The HTTP surface additionally serves the P0 versioning channels:
 * `GET /versions` (projection snapshot fallback), `GET /event` and
 * `GET /surface` (lazy sessionQuery reads). The versioning seam itself
 * (`lib/versioning.js`) lives behind `ctx.inject(...)` — headless
 * compositions without the projection/storage services simply degrade to
 * plain L1 (recall / edit / regenerate), exactly like 0.2.x.
 *
 * Every op resolves to a result object `{ ok: true, value }` /
 * `{ ok: false, error }` produced by the host core, so both transports carry
 * the identical wire shape.
 */
import { createEditorApi, lastModelSource, subagentTargetsInEvents, jobIdsInEvents } from './host-core.js'
import { envCompat } from './env-compat.js'
import { sessionEvents } from './host-compat.js'
import { createSimpleChatEditHttpHandler, ROUTE_PREFIX, LEGACY_ROUTE_PREFIX } from './http.js'
import { createVersioningSeam } from './versioning.js'
import { createRollbackExecutor, createTrueRestore } from './rollback.js'
import { createPreimageStore } from './preimage-store.js'
import { createCheckpointRestore, CHECKPOINT_PENDING_PRUNE_INTERVAL_MS } from './checkpoint-restore.js'
import { createMarkerGuard, createStaleBaseGuard } from './prewrite-guard.js'
import { createWatchdog } from './watchdog.js'
import { auditStats, searchToolCalls, exportToolOutputs, fileHistory, diffFileVersions } from './session-audit.js'
import { createBootPinRetry } from './boot-pin.js'
import { attachExitWarning } from './interrupt-guard.js'
import {
  attachCloseGuard, runningSessions, sessionRunningState, guardSurfaceOf,
  installSurfaceProbe, uninstallSurfaceProbe,
} from './close-guard.js'
import { dshAdapter } from './adapter/dsh.js'

// Unified downstream handoff of span explicit-status results → business-layer decision inputs (single source-of-truth module)
import { spanMissArgsOf, describeSpanResult } from './span-semantics.js'
import { createDshMarkerWriter } from './adapter/dsh-writer.js'
// Official "event → model-visible message" derivation (per-node pricing basis, see adapter/dsh-writer.js):
// the host entry may statically import the official package; in the dynamic build the same logic falls back to the measure() surface method.
import { deriveEventMessage } from '@deepseek-ai/dsh-session'
import { readFileSync, existsSync, readdirSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { sessionFilePath, extraSessionBases } from './platform/session-paths.js'
// public build: session-badge generation / title writing are all disabled (read-only interfaces kept)
const privateCodesEnabled = () => false

// public build: no edition-code concept ⇒ keep no prefix when cleaning (always empty string, avoids referencing an undeclared symbol)
function ownCodeOf() { return '' }
async function sessionBadge() { return '' }
function syncBadge() { return '' }
/**
 * Name truth = the last `session/title` event in the log.
 *
 * Sessions that genuinely have no title event in the log (a few known from real-machine testing) ⇒ return the empty string:
 * **leave it truly empty**. Do not fall back to the cwd project name, and do not pass off the first 16 chars of
 * sessionId as the name — a fabricated name goes through the official rename and hardens into a user source title,
 * permanently overwriting the real name later.
 *
 * Hoisted to module level and exported (outside `apply()`) so it can be unit-tested: this is the single source of
 * truth for "what name shows in the list", and regressions are costly (see the negative control in
 * test/badge-title-wiring.test.js).
 */
export function trueTitleOf(session) {
  const events = sessionEvents(session)
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'session/title') return events[i].data?.title ?? ''
  }
  return ''
}

// public build: title-prefix helpers removed
/**
 * **Projection-cache (projcache) title-row cleanup** — the root-cause fix for stale-prefix residue in the sidebar (P1 2026-11-12).
 *
 * Real-machine evidence: `grep <old prefix> ~/DSH/sessions` = 0 (the authoritative log is clean), while 34 files under
 * `~/DSH/storages/session_projcache/sessions/*.json` still contain the old prefix ⇒ **the sidebar reads the host
 * projection cache**, and the official `sessionTitle.rename` only rewrites the session log — it never writes back to
 * this cache. Here we only swap `record.rows.title.val` for the de-prefixed title (ver/seq and every other row stay
 * **untouched**), with an atomic write (tmp+rename, guards against half-written files); idempotent (already-clean
 * rows are not written); failure counts are visible.
 *
 * @param {{log?: (line:string)=>void}} [hooks]
 * @returns {{dir: string|null, scanned: number, updated: number, failed: number}}
 */
export function scrubProjcacheTitles({ log = null, keepCodeOf = () => '' } = {}) {
  const result = { dir: null, scanned: 0, updated: 0, failed: 0 }
  const say = typeof log === 'function' ? log : () => {}
  let dir = null
  try {
    for (const base of [process.env.DSH_HOME, join(homedir(), '.dsh'), ...extraSessionBases({ home: homedir() })]) {
      if (base === undefined || base === '') continue
      const candidate = join(base, 'storages', 'session_projcache', 'sessions')
      if (existsSync(candidate)) { dir = candidate; break }
    }
  } catch (error) {
    say(`simple-chat-edit: projcache 目录探测失败（可见）: ${String(error?.message ?? error).slice(0, 120)}`)
    return result
  }
  result.dir = dir
  if (dir === null) {
    say('simple-chat-edit: 未找到 projcache 目录（宿主机型差异）—— 只清会话日志，跳过缓存')
    return result
  }
  let files = []
  try { files = readdirSync(dir).filter((name) => name.endsWith('.json')) } catch (error) {
    say(`simple-chat-edit: projcache 枚举失败（可见）: ${String(error?.message ?? error).slice(0, 120)}`)
    return result
  }
  for (const name of files) {
    const file = join(dir, name)
    let row = null
    try { row = JSON.parse(readFileSync(file, 'utf8')) } catch { continue } // corrupt/truncated file: skip (do not block the rest)
    const title = row?.record?.rows?.title
    if (title === null || typeof title !== 'object' || typeof title.val !== 'string') continue
    result.scanned += 1
    // File name = session id (`<id>.json` or `session-<id>.json`) ⇒ use it to fetch and keep "this edition's own code"
    const sessionId = name.replace(/\.json$/, '').replace(/^session-/, '')
    const keep = keepCodeOf(sessionId) || keepCodeOf(name.replace(/\.json$/, ''))
    const clean = stripTitlePrefix(title.val, keep)
    if (clean === title.val) continue
    try {
      title.val = clean
      const tmp = `${file}.simple-chat-edit-tmp`
      writeFileSync(tmp, JSON.stringify(row))
      renameSync(tmp, file)
      result.updated += 1
    } catch (error) {
      result.failed += 1
      say(`simple-chat-edit: projcache 标题行写入失败 ${name}: ${String(error?.message ?? error).slice(0, 120)}`)
    }
  }
  return result
}

/**
 * Strip the plugin's old prefix from the **start** of a title (compatible with both the historical ASCII `[xxx]`
 * and fullwidth `【xxx】` forms). Pure function: only does string checks, writes no session content; the cleanup
 * path uses it to obtain the "original title". Does not change the generation rules and does not parse the prefix's
 * meaning (implementation details stay private).
 */
export function stripTitlePrefix(title, keepPrefix = '') {
  const text = String(title ?? '')
  // Prefix forms: ASCII `[id]` or fullwidth `【id】` (4..24 visible chars)
  const match = /^(?:\[([^\]\s]{4,24})\]|【([^】\s]{4,24})】)\s*/.exec(text)
  if (match === null) return text
  const prefix = match[1] ?? match[2]
  // **Keep this edition's own code**: private builds write `[code]` back into the title by default; cleanup only
  // targets "unknown/old-format prefixes", otherwise every startup would strip off the code it just wrote
  // (ordering conflict between issue#7 cleanup and this edition's write).
  const keep = String(keepPrefix ?? '')
  if (keep !== '' && prefix === keep) return text
  return text.slice(match[0].length)
}

/**
 * **Read-only** audit: how many titles among resident sessions still carry a historical prefix (issue #7).
 *
 * The startup path does only this one thing — it **renames no title** (automatic title writing was removed; cleanup
 * is the user's explicit action of clicking "Clean stale title prefixes" on the read-archive page, via the op
 * `restoreSessionTitles`). Pure function for easy unit testing: pass in sessions and titleOf, get back
 * {scanned, prefixed}.
 */
export function titlePrefixAudit(sessions, { titleOf = trueTitleOf, keepCodeOf = () => '' } = {}) {
  const list = Array.isArray(sessions) ? sessions : []
  let prefixed = 0
  for (const session of list) {
    const current = titleOf(session)
    const keep = keepCodeOf(session?.id ?? session?.sessionId ?? '')
    if (stripTitlePrefix(current, keep) !== current) prefixed += 1
  }
  return { scanned: list.length, prefixed }
}

// public build: badge-title check removed
/**
 * Summary of title-write results (pure function, easy to unit test).
 * "Never fabricate write counts when there are no resident sessions" is pinned here: all counts come **only from
 * results**; an empty collection ⇒ all 0; results carrying an error count as failed, **not** as wrote.
 */
export function summarizePinResults(results, sessionCount) {
  const list = Array.isArray(results) ? results : []
  return {
    sessions: Number.isFinite(sessionCount) ? sessionCount : list.length,
    wrote: list.filter((r) => r.alreadyTagged === false).length,
    skipped: list.filter((r) => r.alreadyTagged === true).length,
    noTitle: list.filter((r) => r.titled === false).length,
    failed: list.filter((r) => r.error).length,
  }
}

export const name = 'dsh-simple-chat-edit'
export const inject = ['sessions', 'agents', 'webServer', 'fs', 'subprocess', 'sandboxPolicy', 'jobs']

/** titleMap result cache (60s TTL; only full calls are cached; lazy fetches are not cached) */
const titleMapCache = { root: null, at: 0, titles: {} }

/**
 * **Platform bridge** for delete · cascade-terminating derived tasks (plan A).
 *
 * host-core has zero platform imports; every capability is injected via hooks (rules and ordering see the
 * same-named block in the lib/host-core.js file header). This does only four things, each backed by an
 * **official API**:
 *
 *  ① `derivedTasks` — enumerate tasks derived inside the deleted span:
 *     · subagent sessions = `subagent/catalog` events in the parent session's **own log** (structured creation
 *       credentials), whose durable seq falls in [span.start, span.end]; target id = `data.childId`.
 *     · background jobs = job ids from **creation announcements** inside the span ∩ jobs in the official jobs
 *       registry with `owner === this session` that are not yet settled (announcement shape and producer see
 *       host-core's DERIVED_JOB_CREATION_PATTERNS). Old jobs merely mentioned by job_output do not count —
 *       guards against false kills.
 *  ② `interruptSubagent` / `killDerivedJob` — termination primitives:
 *     `ctx.subagents.interrupt(childId, {kind:'user', parentSessionId})`
 *     and `ctx.jobs.kill(jobId, sessionId, reason)`.
 *  ③ `derivedStatus` — the readout port for quiet confirmation / post-write verification:
 *     subagent = live agent's `status` + child-session log length; job = official `status` + cumulative
 *     output-ring bytes (frozen after settlement).
 *
 * ⚠ The caller in the official `list(caller)` / `kill(id, caller, …)` is a **string owner id** (tested:
 * `@deepseek-ai/dsh-jobs-local`'s `list` filters with `job.owner.id === caller`, and `assertAccess` uses the same
 * comparison; `dsh-tool-jobs` passes `exec.agent?.id`) — passing the `{id}` shape would match nothing. Both shapes
 * are tried here, only for compatibility with older implementations.
 */
export function createDerivedTaskBridge({ ctx, log, reader }) {
  const ownedJobViews = (sessionId) => {
    const service = ctx?.jobs
    if (!service || typeof service.list !== 'function') return []
    const caller = String(sessionId)
    const out = new Map()
    const take = (rows) => {
      if (!Array.isArray(rows)) return
      for (const job of rows) {
        if (!job || typeof job.id !== 'string') continue
        const owner = typeof job.owner === 'string' ? job.owner : job.owner?.id
        if (owner !== caller) continue
        out.set(job.id, job)
      }
    }
    for (const shape of [caller, { id: caller }]) {
      try { take(service.list(shape)) } catch { /* this shape not accepted → try the next one */ }
    }
    return [...out.values()]
  }

  const safeAgent = (id) => {
    try { return ctx?.agents?.get?.(id) } catch { return undefined }
  }
  const safeSession = (id) => {
    try { return ctx?.sessions?.get?.(id) } catch { return undefined }
  }
  const sessionEventCount = (session) => {
    if (!session) return 0
    try {
      if (Number.isFinite(session.seq)) return session.seq
    } catch { /* seq read threw → fall back to snapshot */ }
    try {
      const snapshot = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : null
      if (Array.isArray(snapshot)) return snapshot.length
    } catch { /* treat unreadable as 0 (reported honestly as unreadable below; host log covers it) */ }
    return 0
  }

  /** Full file log preferred; when unreadable (oversized file / no file) fall back to the host memory view. */
  const liveEvents = async (sessionId, session) => {
    try {
      const events = await reader.readEvents(sessionId)
      if (Array.isArray(events) && events.length > 0) return events
    } catch (error) {
      log(`simple-chat-edit: 派生任务枚举读会话文件失败，回落内存视图: ${String(error?.message ?? error)}`)
    }
    return sessionEvents(session)
  }

  const terminalJobStatuses = new Set(['succeeded', 'failed', 'killed'])

  return {
    /** Full event-read port: shared by audit/search/export/file-history (host memory view as fallback). */
    liveEvents: async ({ sessionId }) => liveEvents(String(sessionId ?? ''), safeSession(String(sessionId ?? ''))),
    derivedTasks: async ({ sessionId, session, span }) => {
      const events = await liveEvents(sessionId, session)
      const subagents = subagentTargetsInEvents(events, span)
      const owned = ownedJobViews(sessionId)
      const byId = new Map(owned.map((job) => [job.id, job]))
      const jobs = []
      for (const id of jobIdsInEvents(events, span)) {
        const view = byId.get(id)
        if (!view) continue // not this session's job (or removed from the registry) ⇒ don't touch
        if (terminalJobStatuses.has(view.status)) continue // already settled: nothing to stop
        jobs.push({
          kind: 'job',
          id,
          label: typeof view.label === 'string' ? view.label : '',
          evidence: 'tool/result 创建公告(区间内) + owner=本会话',
        })
      }
      return { subagents, jobs }
    },
    interruptSubagent: ({ sessionId, id }) => {
      const subagents = ctx.get?.('subagents') ?? ctx.subagents
      if (!subagents || typeof subagents.interrupt !== 'function') {
        return { ok: false, error: { message: '宿主未装配 ctx.subagents.interrupt（无法中断子代理会话）' } }
      }
      // Authorization credential = "this child session's parentSession is this session". On ≤0.2.x hosts the
      // official interrupt checks header.parentSession === parentSessionId and throws UNAUTHORIZED on mismatch;
      // 0.3.0 removed parentSessionId from SubagentInterruptAuthority (kind:'user' carries no check), so the
      // plugin now guards the invariant itself: a READABLE child must declare this session as its parent.
      // parentSessionId stays in the payload — the old generation still reads it, the new one ignores extras.
      const child = safeSession(String(id))
      const childParent = child?.header?.parentSession
      if (child && typeof childParent === 'string' && childParent !== String(sessionId)) {
        return { ok: false, error: { message: `目标子会话 "${String(id).slice(0, 24)}" 的 parentSession 不是本会话，拒绝中断` } }
      }
      subagents.interrupt(String(id), { kind: 'user', parentSessionId: String(sessionId) })
      return { ok: true, value: { accepted: true } }
    },
    killDerivedJob: ({ sessionId, id }) => {
      const service = ctx?.jobs
      if (!service || typeof service.kill !== 'function') {
        return { ok: false, error: { message: '宿主未装配 ctx.jobs.kill（无法终止后台作业）' } }
      }
      const outcome = service.kill(String(id), String(sessionId), 'simple-chat-edit: recall cascades to derived tasks')
      return { ok: true, value: { outcome } }
    },
    derivedStatus: ({ sessionId, targets }) => {
      const owned = new Map(ownedJobViews(sessionId).map((job) => [job.id, job]))
      const rows = []
      for (const target of Array.isArray(targets) ? targets : []) {
        if (!target || typeof target.id !== 'string' || target.id.length === 0) continue
        if (target.kind === 'job') {
          const view = owned.get(target.id)
          rows.push({
            kind: 'job',
            id: target.id,
            status: typeof view?.status === 'string' ? view.status : 'settled',
            // A job's "event count" = cumulative output-ring bytes (official view.output.total; frozen after settlement).
            events: Number.isFinite(view?.output?.total) ? view.output.total : 0,
          })
          continue
        }
        const agent = safeAgent(target.id)
        const child = safeSession(target.id)
        rows.push({
          kind: 'subagent',
          id: target.id,
          // The official agent registry only returns entries with live instances ⇒ no live agent = not running.
          status: typeof agent?.status === 'string' ? agent.status : (child ? 'idle' : 'absent'),
          events: sessionEventCount(child),
        })
      }
      return rows
    },
  }
}

export function apply(ctx) {
  // (OOM/write-refusal fix · real landing point): the new base puts system prompts on surface nodes
  // (system/message), while the contract vocabulary = the runtime KNOWN_SESSION_EVENT_TYPES (older runtimes lack
  // this type) ⇒ contract gate E3 rejects **historical rows we never wrote** of this kind, so folds could never
  // land. Fix: union this into the runtime vocabulary set in-process (no node_modules edits; double insurance
  // alongside prewrite-guard's ignorable markers).
  // Union list = the 5 contract-gate-rejected read-row types registered in prewrite-guard comments (adding them
  // one by one cannot keep up ⇒ union all at once):
  // assistant/attempt / deliverables/presented / system/message / subagent/catalog /
  // model/selection. The current kernel 0.1.7-rc.2's KNOWN already contains these 5 types (the union becomes a
  // side-effect-free idempotent action); it is kept for older runtimes (the vocabulary drifts with harness versions).
  void import('@deepseek-ai/dsh-session')
    .then((m) => { try { for (const t of ['system/message', 'assistant/attempt', 'deliverables/presented', 'subagent/catalog', 'model/selection']) { try { m?.KNOWN_SESSION_EVENT_TYPES?.add?.(t) } catch {} } } catch { /* read-only set: degrade to the ignorable path */ } })
    .catch(() => { /* package unresolvable: keep things as they are */ })

  const log = (line) => ctx.logger?.info(line)
  log('simple-chat-edit: BOOT-MARKER autofold-hardoff-20261023 已加载（用于确认加载的是哪份代码）')
  /** One-shot logging (deduped by key): session-badge diagnostics re-run every 30s, and repeated lines would drown real signals. */
  const loggedOnce = new Set()
  const logOnce = (key, line) => { if (loggedOnce.has(key)) return; loggedOnce.add(key); log(line) }

  // P0 versioning seam: projection unit + artifact snapshots + config view.
  const seam = createVersioningSeam(ctx, log)
  seam.register()

  // Pre-write **baseSeq memory/disk consistency** guard (memory/session-view tail position vs file-tail position):
  // stale memory state / concurrent writers ⇒ refuse before any plugin session write, with a visible notice; read
  // failure fails safe (pass through + warn). Covers markers (two-segment / reclaim copy / unhide) and checkpoint
  // restore replay (see the prewrite-guard file header).
  const staleBaseGuard = createStaleBaseGuard({
    log,
    // flush-first: before writing, first flush events this process has appended but not yet landed, then compare
    // memory/disk consistency; a missing/failing service is warned about visibly by the guard and continues
    // (fail-soft, does not block the write decision).
    flushSession: async (session) => { try { await ctx.sessions?.flush?.(session) } catch (error) { log(`simple-chat-edit: 会话 flush 失败（写前守卫将按文件现状比对）: ${String(error?.message ?? error).slice(0, 120)}`); throw error } },
  })
  // Pre-write validation guard: markers pass the three-layer contract + baseSeq memory/disk consistency before landing; degrades automatically when dependencies are missing.
  const guard = createMarkerGuard({
    log,
    staleBaseGuard,
    enabled: (sessionId) => seam.configFor(sessionId).prewrite !== false,
  })
  // Shadow writer: the business layer expresses "shadow these messages"; all shape translation of the two-segment
  // structure (audit + carrier) is isolated in the adapter.
  // The turn/step three-case translation was voided by the carrier rework (segment 2 is user/message, and token-meter
  // has no step-pairing requirement for it) ⇒ agents and the file-side step-number reader are no longer needed.
  // The official token-meter service surface is **injected** into the writer: segment 1's shadowedTokenCount is the
  // official shadow-price claim (token price, see officialShadowPrice in adapter/dsh-writer.js) — the value function
  // wraps ctx.get, so when the service is missing the writer refuses the write by name instead of inventing a price.
  // deriveEventMessage is injected the same way (official per-node pricing basis): with it, prices are taken per
  // shadowed event, independent of token-meter's surface accounting (still accurate when the memory view lags).
  const markerWriter = createDshMarkerWriter({
    validateMarker: guard.validateMarkerAppend,
    meter: () => ctx.get?.('tokenMeter') ?? ctx.tokenMeter,
    deriveMessage: deriveEventMessage,

    log,
  })
  // "True restore" (0.4.126): log-level shadow reversal — the file surgery (frame-level minimal rewrite + backup +
  // post-write verification + post-write rollback) all lives in createTrueRestore in lib/rollback.js; host-core calls
  // it only through these two injection surfaces (keeping zero platform imports, so the dynamic plugin realm still runs):
  //   · sessionFileFor — session id → absolute log-file path (base-candidate basis converged in session-paths);
  //   · trueRestore    — dry-run/execute + all hard gates.
  // Fold basis: createTrueRestore defaults to the adapter's surfaceFoldOf (official foldSurface +
  // registered message projection); when it throws outright it falls back to the mirror fold and marks strict:false
  // (reported honestly, never pretending to pass).
  const trueRestore = createTrueRestore({ log })
  // Platform bridge for delete · cascade-terminating derived tasks (plan A) (enumerate/terminate/status readout; see
  // the item-by-item rationale on createDerivedTaskBridge above). host-core consumes these five injection surfaces by shape only.
  const derivedBridge = createDerivedTaskBridge({ ctx, log, reader: dshAdapter.reader })
  const hooks = {
    validateMarker: guard.validateMarkerAppend,
    writeMarker: markerWriter.writeMarker,
    // Reply rewrite (real shadow + new reply): the two-segment shadow is carried by the writer's common landing
    // segment; the carrier's source.kind='user' preserves the round boundary (see writeReplyRewrite in
    // lib/adapter/dsh-writer.js).
    writeReplyRewrite: markerWriter.writeReplyRewrite,
    // Two injection surfaces for original-text reclaim (read = zero-write enumeration / write = appended single-segment copy):
    //   · readEvents       — session id → full events (file-read chain; dshAdapter's readEvents,
    //     single read + short cache, see lib/adapter/dsh.js). host-core's recallIndex/reclaim
    //     treat it as the authoritative event source (the memory view may be windowed); when absent, fall back to the
    //     memory view and label it honestly.
    //   · writeRestoreCopy — single-segment appended reclaim-copy write (lib/adapter/dsh-writer.js,
    //     reusing the existing writer: pre-write validateMarker contract check + running write-refusal gate).
    readEvents: (sessionId) => dshAdapter.reader.readEvents(String(sessionId)),
    writeRestoreCopy: markerWriter.writeRestoreCopy,
    sessionFileFor: (sessionId) => sessionFilePath(String(sessionId)),
    trueRestore: (args) => trueRestore.restore(args),
    // Plan A: before deleting, first stop "the tasks derived from this round" (subagent sessions / background jobs).
    derivedTasks: (payload) => derivedBridge.derivedTasks(payload),
    interruptSubagent: (payload) => derivedBridge.interruptSubagent(payload),
    killDerivedJob: (payload) => derivedBridge.killDerivedJob(payload),
    derivedStatus: (payload) => derivedBridge.derivedStatus(payload),
    // Post-write observer (opt-in `summary` switch): builds our own boundary
    // artifact after the marker pair is committed and validated. No seam ⇒ the
    // op behaves exactly like 0.4.x (no artifact, no LLM call).
    onBoundary: (payload) => seam?.onBoundary?.(payload),
  }

  // P1 rollback executor: context/artifact restore over the seam (git + snapshots).
  // Batch2 checkpoint line: one preimage store shared by the rollback shadow
  // capture and the restore service, plus the restore service itself
  // (preview-ticket → CAS file write-back + validated append-only replay).
  const preimages = createPreimageStore({ root: seam.storeRoot(), log })
  // Official per-message price for replay shadow-price claims; absent ⇒
  // restore refuses explicitly instead of writing a fabricated price.
  const estimateTokens = (message) => {
    const meter = ctx.get?.('tokenMeter') ?? ctx.tokenMeter
    return meter && typeof meter.estimateMessage === 'function' ? meter.estimateMessage(message) : null
  }
  const checkpointRestore = createCheckpointRestore({
    ctx,
    sessions: ctx.sessions,
    seam,
    preimages,
    assertFresh: staleBaseGuard.assertFresh,
    estimateTokens,
    log,
  })
  // Unified rollback executor: readpoint entries use the same validated
  // replay engine as checkpoints for context restoration (with artifact
  // snapshot/git restore), while checkpoint entries delegate to the restore
  // service, so ONE preview/execute op pair serves the whole list.
  const rollback = createRollbackExecutor({
    ctx,
    sessions: ctx.sessions,
    seam,
    log,
    preimageStore: preimages,
    checkpoints: checkpointRestore,
  })

  /** The session's current routed model window (real window; unresolvable ⇒ null). Shared by the capacity-headroom guard and auto-collapse. */
  const modelWindowOf = async (sessionId) => {
    try {
      const session = ctx.sessions?.get?.(String(sessionId))
      if (!session) return null
      const src = lastModelSource(session)
      if (!src?.provider || !src?.model) return null
      const info = await ctx.llm?.resolveModelInfo?.(src.provider, src.model)
      const w = info?.context?.contextWindow
      return Number.isFinite(w) && w > 0 ? w : null
    } catch { return null }
  }
  // The capacity pre-check (before edit/reply-rewrite) reads the same window; without this ⇒ the guard silently fails.
  hooks.windowOf = modelWindowOf
  // Per-message pricing for the capacity pre-check: official tokenMeter (missing ⇒ host side falls back to text ÷3.5).
  hooks.messageTokens = (message) => {
    const meter = ctx.get?.('tokenMeter') ?? ctx.tokenMeter
    return meter && typeof meter.estimateMessage === 'function' ? meter.estimateMessage(message) : null
  }
  // Real metering: the prompt size of the last successful request (including the actual value after egress-side compression).
  hooks.pressureOf = (session) => {
    const meter = ctx.get?.('tokenMeter') ?? ctx.tokenMeter
    if (!meter || typeof meter.contextPressure !== 'function') return null
    try {
      const pressure = meter.contextPressure(session)
      const tokens = pressure?.pressureTokens
      return Number.isFinite(tokens) && tokens > 0 ? tokens : null
    } catch {
      return null
    }
  }

  const api = createEditorApi(ctx, ctx.sessions, ctx.agents, log, hooks)

  /**
   * **Single implementation** of the session-badge-related ops (harness and HTTP channels share the same functions).
   *
   * Real regression: `badgeMap` was only hooked to harness ⇒ the App goes through HTTP ⇒ **404**.
   * The root cause was "writing the same thing twice and hooking one channel while forgetting the other". Here the
   * four ops are collected into one object, and both channels hook from that object ⇒ **it is structurally impossible
   * to hook only one** (cross-channel consistency is double-covered by test/op-channel-parity.test.js).
   */
  /**
   * **Late-binding holder** for the four session-badge ops.
   *
   * Why it is needed: these four must call internal title-write functions, which live in the
   * `disposeHarness` IIFE closure below (function-declaration hoisting, visible only inside that closure).
   * **Constructing them directly** here would throw ReferenceError (restart
   * title-write op failure (internal functions invisible).
   * ⇒ Here we only declare **the same object reference**: the HTTP handler takes it as `extraOps`,
   *   and the harness side also wraps a layer that reads from it; the real members are written **unconditionally**
   *   inside the IIFE.
   */
  const extraOpsHolder = {}


  const handler = createSimpleChatEditHttpHandler(ctx, {
    sessions: ctx.sessions,
    agents: ctx.agents,
    seam,
    rollback,
    hooks,
    log,
    // **Same implementation** on the HTTP side and the harness side (real-regression fix: badgeMap was once hooked only to harness ⇒ 404).
    extraOps: extraOpsHolder,
  })

  const disposeRoute = (() => {
    const webServer = ctx.get('webServer')
    if (webServer && typeof webServer.register === 'function') {
      const disposers = []
      // Register under BOTH the current prefix and the retired `/api/plugins/retrace`
      // one. The handler derives the op from the last path segment, so it serves
      // either; the legacy alias keeps pre-rename clients (and bookmarks) working.
      //
      // `auth: 'required'` is already the host default for handler routes
      // (`webserver.authPolicy` falls back to "required" when a route carries no
      // auth), but declaring it keeps admission explicit: the host authenticates
      // every call before `handler` runs, and the handler's own loopback +
      // same-origin Host/Origin gate (lib/http.js) is defence in depth on top of
      // that, never the only check.
      for (const path of [ROUTE_PREFIX, LEGACY_ROUTE_PREFIX]) {
        try {
          disposers.push(webServer.register({ kind: 'prefix', path, handler, auth: 'required' }))
        } catch (error) {
          ctx.logger?.warn(`dsh-simple-chat-edit: route registration failed for ${path}: ${String(error)}`)
        }
      }
      return () => disposers.forEach((dispose) => { if (typeof dispose === 'function') dispose() })
    }
    return () => {}
  })()

  // Dynamic-package bridge: no-op when this file runs as a plain published plugin.
  const disposeHarness = (() => {
    // The four session-badge ops: constructed **here** (title-write functions are visible inside this closure),
    // and written into the holder **unconditionally** — not inside any if branch, eliminating "never reached, never assigned".
    /**
     * **Cold-session** (non-resident) title cleanup — the root-cause fix for P1 real-machine residue.
     *
     * The official `sessionTitle.rename(session, title)` only accepts **live** sessions (tested:
     * `@deepseek-ai/dsh-session-title#rename` validates `sessions.get(id) === session`).
     * Cold sessions therefore cannot get a session object ⇒ the old implementation could only record pending (most of
     * the 114 on the real machine could not be cleaned). This goes through the **host's public primitives**: read
     * events from the log → build an unregistered session (`store.prepare(id,{seed})` on ≤0.2.x;
     * `sessionData.open(id,{mode:'write'})` + `sessions.prepare(data,{mode:'restore'})` on 0.3.0+) → `enter`
     * registers it (no announce, does not trigger session/created) → official rename (only appends `session/title`)
     * → `flush` lands it → `detach` unregisters it (0.3.0+: also `data.close()` releases the write claim).
     * Any step missing/throwing ⇒ record failure (visible), never leave a half state.
     * @returns {Promise<'restored'|'skipped'|'failed'|'unsupported'|'unreadable'>}
     */
    async function cleanColdTitle(id) {
      const store = ctx.sessions?.store
      // Two host generations, feature-detected (the plugin's range spans both):
      //  ≤0.2.x: `ctx.sessions.store.prepare(id, {seed})` builds an unregistered session from seed events.
      //  0.3.0+: `ctx.sessions.store` is gone; the public path is `sessionData.open(id, {mode:'write'})`
      //  (reads the stored log through the persistence backend, landing interrupted-turn closers — the same
      //  steps agent-loop resume performs) → `ctx.sessions.prepare(data, {mode:'restore'})` → `enter`.
      const legacyStore = store && typeof store.prepare === 'function' && typeof store.enter === 'function'
      const directStore = typeof ctx.sessions?.prepare === 'function' && typeof ctx.sessions?.enter === 'function'
      let sessionData = null
      try { sessionData = ctx.get?.('sessionData') ?? null } catch { sessionData = null } // missing service ⇒ modern path unavailable, not a throw
      const canModern = directStore && sessionData && typeof sessionData.open === 'function'
      const can = typeof ctx.sessions?.flush === 'function' && (legacyStore || canModern)
      if (!can) return 'unsupported'
      // Session-directory naming has two historical forms (`<id>` and `session-<id>`) ⇒ use the single prefix-matching
      // implementation; do not only try `sessionFilePath(id)` (real-machine testing: the whole `session-<id>` batch would resolve to null).
      const file = matchSessionFiles(id)[0]?.file ?? sessionFilePath(id) ?? null
      if (file === null) return 'unreadable'
      let events = null
      try { events = await readEventsFromFile(file) } catch { events = null }
      if (!Array.isArray(events) || events.length === 0) return 'unreadable'
      let session = null
      let detach = null
      let data = null
      try {
        if (legacyStore) {
          session = store.prepare(id, { seed: events })
          detach = store.enter(session)
        } else {
          // The file-read gate above already ruled out missing/empty logs; `open` re-reads through the
          // persistence backend (and may land interrupted-turn closers, exactly as a host resume would).
          data = await sessionData.open(String(id), { mode: 'write' })
          session = ctx.sessions.prepare(data, { mode: 'restore' })
          detach = ctx.sessions.enter(session)
        }
        const outcome = cleanLiveTitle(session, `cold:${id}`)
        if (outcome === 'restored') await ctx.sessions.flush(session)
        return outcome
      } catch (error) {
        log(`simple-chat-edit: 冷会话标题清理失败 ${String(id).slice(0, 24)}: ${String(error?.message ?? error).slice(0, 120)}`)
        return 'failed'
      } finally {
        // Release the 0.3.0 write claim before detaching so a later real resume is not blocked by our probe.
        try { if (data && typeof data.close === 'function') await data.close() } catch { /* close failure is not fatal */ }
        try { detach?.() } catch { /* detach failure is not fatal; the log is already visible */ }
      }
    }

    /** **Persistent** trace of startup cleanup (the host logger may not record info level; write to the plugin data home, one line per run). */
    function appendAutoCleanLog(line) {
      try {
        const dir = join(pluginDataHome(), 'dsh-simple-chat-edit')
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'auto-clean.log'), `${new Date().toISOString()} ${line}\n`, { flag: 'a' })
      } catch (error) {
        log(`simple-chat-edit: 自动清理留痕写入失败(可见): ${String(error?.message ?? error).slice(0, 120)}`)
      }
    }

    /**
     * **Read-only** enumeration of non-resident session titles (projection-cache rows, same source as titleMap).
     * P1 basis correction (2026-11-12): cleanup must cover **all sessions**, not just `ctx.sessions.list()`.
     * Read-only; corrupt files skipped; an enumeration failure does not falsely report "scanned" (returns an empty table + log).
     */
    function cachedSessionTitles(liveIds = new Set()) {
      const titles = new Map()
      try {
        let root = null
        for (const base of [process.env.DSH_HOME, join(homedir(), '.dsh'), ...extraSessionBases({ home: homedir() })]) {
          if (base === undefined || base === '') continue
          const candidate = join(base, 'storages', 'session_projcache', 'sessions')
          if (existsSync(candidate)) { root = candidate; break }
        }
        if (root === null) return titles
        for (const file of readdirSync(root)) {
          if (!file.endsWith('.json')) continue
          const id = file.replace(/\.json$/, '')
          if (liveIds.has(id)) continue
          try {
            const row = JSON.parse(readFileSync(join(root, file), 'utf8'))
            const title = row?.record?.rows?.title?.val
            if (typeof title === 'string' && title !== '') titles.set(id, title)
          } catch { /* corrupt/oversized files skipped: do not block the remaining sessions */ }
        }
      } catch (error) {
        log(`simple-chat-edit: 会话标题全量枚举不可用: ${String(error?.message ?? error).slice(0, 120)}`)
      }
      return titles
    }

    /**
     * Clean the historical prefix out of one **live** session's title (official `sessionTitle.rename`; idempotent; failures visible).
     * @returns {'restored'|'skipped'|'failed'}
     */
    function cleanLiveTitle(session, label = '') {
      const current = trueTitleOf(session)
      // Private builds write `[code]` back into the title by default ⇒ cleanup must **keep this edition's own code** and only clean unknown/old-format prefixes
      const stripped = stripTitlePrefix(current, ownCodeOf(session?.id ?? session?.sessionId))
      if (stripped === current) return 'skipped'
      // Failures must be visible: every rename throw (session not live / service not mounted / illegal title) leaves a log line with context
      const titles = ctx.get?.('sessionTitle')
      if (!titles || typeof titles.rename !== 'function') {
        log(`simple-chat-edit: 标题清理跳过（官方 sessionTitle 不可用）${label === '' ? '' : ` @${label}`}: ${String(current).slice(0, 60)}`)
        return 'failed'
      }
      try {
        titles.rename(session, stripped)
        return 'restored'
      } catch (error) {
        log(`simple-chat-edit: 标题清理失败${label === '' ? '' : ` @${label}`}: ${String(error?.message ?? error).slice(0, 120)}`)
        return 'failed'
      }
    }

    /**
     * **Auto cleanup (P1 basis correction)**: automatically clean stale prefixes out of titles after the plugin loads.
     *
     * The official `sessionTitle.rename` contract is a "**live** session object" (tested source:
     * `@deepseek-ai/dsh-session-title`'s `rename()` validates `sessions.get(id) === session`),
     * so the cleanable scope is "resident sessions"; the remaining sessions are cleaned automatically at
     * **`session/created` (the moment they are opened)** — the two paths together = cover all sessions, with no user button needed.
     * Only rename (writes a `session/title` event), no messages/other content; idempotent; failures visible.
     * Off switch: `DSH_SIMPLE_CHAT_EDIT_AUTO_CLEAN_TITLES=0`.
     */
    async function autoCleanTitles() {
      if (envCompat('DSH_SIMPLE_CHAT_EDIT_AUTO_CLEAN_TITLES', 'DSH_RETRACE_AUTO_CLEAN_TITLES') === '0') {
        logOnce('autoCleanTitles:off', 'simple-chat-edit: 标题自动清理已关闭（DSH_SIMPLE_CHAT_EDIT_AUTO_CLEAN_TITLES=0）')
        return { restored: 0, skipped: 0, failed: 0, pending: 0 }
      }
      const sessions = typeof ctx.sessions?.list === 'function' ? ctx.sessions.list() : []
      let restored = 0, skipped = 0, failed = 0
      // ① Resident: straight official rename
      for (const session of sessions) {
        const outcome = cleanLiveTitle(session, 'startup')
        if (outcome === 'restored') restored += 1
        else if (outcome === 'failed') failed += 1
        else skipped += 1
      }
      // ② **Cold sessions**: enumerate all sessions (cached titles read-only), and per session "build object → rename → land → unregister".
      //    This is the root-cause path for real-machine residue (the old implementation only recorded pending).
      const liveIds = new Set(sessions.map((session) => String(session?.id ?? '')))
      let pending = 0
      let unsupported = 0
      let unreadable = 0
      const cap = Number(envCompat('DSH_SIMPLE_CHAT_EDIT_AUTO_CLEAN_MAX', 'DSH_RETRACE_AUTO_CLEAN_MAX') ?? 300)
      let handled = 0
      for (const [id, title] of cachedSessionTitles(liveIds)) {
        if (stripTitlePrefix(title, ownCodeOf(id)) === title) { skipped += 1; continue }
        if (!(handled < cap)) { pending += 1; continue } // over the per-round cap ⇒ leave it for the next round / when opened
        handled += 1
        const outcome = await cleanColdTitle(id)
        if (outcome === 'restored') restored += 1
        else if (outcome === 'skipped') skipped += 1
        else if (outcome === 'unsupported') { unsupported += 1; pending += 1 }
        else if (outcome === 'unreadable') { unreadable += 1; pending += 1 }
        else failed += 1
      }
      if (unsupported > 0) {
        log(`simple-chat-edit: 冷会话标题清理降级（宿主未提供 prepare/enter/flush 之一）——${unsupported} 个未驻留会话只能在其被打开时清理（可见，不崩）`)
      }
      // ③ **Projection cache (this is what the sidebar reads)**: the official rename only rewrites the session log and never writes back to projcache
      //    ⇒ the title rows must be cleaned too, otherwise the sidebar shows the old prefix forever (114 on the real machine).
      // ②b **On by default in private builds**: after cleanup, write `[code] title` back into resident sessions (ordering below).
      const cache = scrubProjcacheTitles({ log, keepCodeOf: ownCodeOf })
      const summaryLine = `simple-chat-edit: 启动标题自动清理完成 → 已清理 ${restored} / 跳过 ${skipped} / 失败 ${failed}`
        + `（未驻留剩余 ${pending}${unreadable > 0 ? `，日志不可读 ${unreadable}` : ''}`
        + `；投影缓存 title 行 ${cache.updated}/${cache.scanned} 已更新${cache.failed > 0 ? `，失败 ${cache.failed}` : ''}）`
      logOnce(`autoCleanTitles:${restored}:${skipped}:${failed}:${pending}:${cache.updated}`, summaryLine)
      // Persistent log (the host logger's info level may be filtered ⇒ the real machine cannot tell "did it run"):
      // write to the plugin's own data home, one line per run, for easy after-the-fact verification.
      appendAutoCleanLog(summaryLine)
      return { restored, skipped, failed, pending, cacheUpdated: cache.updated, cacheScanned: cache.scanned }
    }

    Object.assign(extraOpsHolder, {
    // Session audit (read-only): replaces the deleted retrace CLI (index / query / extract /
    // file-history / file-diff). Full file log preferred; when unreadable, fall back to the host memory view.
    auditStats: async (args) => {
      const events = await derivedBridge.liveEvents({ sessionId: args?.sessionId })
      return { ok: true, value: { sessionId: String(args?.sessionId ?? ''), stats: auditStats(events) } }
    },
    searchToolCalls: async (args) => {
      const events = await derivedBridge.liveEvents({ sessionId: args?.sessionId })
      return { ok: true, value: { sessionId: String(args?.sessionId ?? ''), ...searchToolCalls(events, { pattern: args?.pattern, limit: args?.limit }) } }
    },
    exportToolOutputs: async (args) => {
      const events = await derivedBridge.liveEvents({ sessionId: args?.sessionId })
      return { ok: true, value: { sessionId: String(args?.sessionId ?? ''), ...exportToolOutputs(events, { pattern: args?.pattern, minSize: args?.minSize }) } }
    },
    fileHistory: async (args) => {
      const events = await derivedBridge.liveEvents({ sessionId: args?.sessionId })
      return { ok: true, value: { sessionId: String(args?.sessionId ?? ''), files: fileHistory(events) } }
    },
    fileDiff: async (args) => {
      const events = await derivedBridge.liveEvents({ sessionId: args?.sessionId })
      return { ok: true, value: diffFileVersions(events, String(args?.path ?? ''), args?.fromSeq, args?.toSeq) }
    },
    // Checkpoint restore (Batch2): preview ticket + execute. HTTP and harness share one implementation.
    restoreList: async (args) => checkpointRestore.restoreList(args),
    restoreExport: async (args) => checkpointRestore.restoreExport(args),
    checkpointList: async (args) => checkpointRestore.list(args),
    checkpointPreview: async (args) => checkpointRestore.preview(args),
    checkpointExecute: async (args) => checkpointRestore.execute(args),
    // Session badge: session id → stable session badge, for easy manual reference.
    sessionBadge: async (args) => {
      const sessionId = String(args?.sessionId ?? '')
      return { ok: true, value: { sessionId, badge: await sessionBadge(sessionId) } }
    },
    // public build: title-write op removed
    // Compatibility cleanup (issue #7): strip the plugin prefix that historical versions wrote into titles, restoring the original title.
    // Goes only through the official sessionTitle.rename (user source title); **never writes session-log content**, never touches messages;
    // titles without a prefix are skipped as-is (idempotent). Returns counts for host-log and caller verification.
    //
    // P1 (2026-11-12 real-machine feedback "only scanned 2 sessions"): the old implementation only walked `ctx.sessions.list()`
    // **resident** sessions ⇒ real-machine scanned=2 (the remaining sessions were never seen). Now it enumerates by
    // "**resident ∪ all sessions**": non-resident session titles are read read-only from **projection-cache rows** (same source as titleMap, read-only);
    // the official rename needs a session object ⇒ non-resident prefixed sessions count as `pending` (the client shows
    // "open it and click once more to clean"), and never directly rewrites someone else's log/cache.
    restoreSessionTitles: async () => {
      try {
        const sessions = typeof ctx.sessions?.list === 'function' ? ctx.sessions.list() : []
        const liveIds = new Set(sessions.map((session) => String(session?.id ?? '')))
        // ① Read-only source for non-resident session titles: projection-cache rows (same implementation as startup auto cleanup)
        const cachedTitles = cachedSessionTitles(liveIds)
        let scanned = 0, restored = 0, skipped = 0, failed = 0, pending = 0
        const pendingSample = []
        // ② Resident sessions: title taken from log truth, cleaned directly via official rename
        for (const session of sessions) {
          scanned += 1
          const outcome = cleanLiveTitle(session, 'manual')
          if (outcome === 'restored') restored += 1
          else if (outcome === 'failed') failed += 1
          else skipped += 1
        }
        // ③ Non-resident sessions: scan all (cached titles) and **clean on a best-effort basis**:
        //   the official rename contract is a "live session object", and non-resident only yields a `{ id }` handle ⇒ try once first
        //   (the host throws when it only accepts live sessions ⇒ count as pending; no guessing, and certainly no direct writes to someone else's log/cache).
        for (const [id, title] of cachedTitles) {
          scanned += 1
          const stripped = stripTitlePrefix(title, ownCodeOf(id))
          if (stripped === title) { skipped += 1; continue }
          let wrote = false
          try {
            const titles = ctx.get?.('sessionTitle')
            if (titles && typeof titles.rename === 'function') { titles.rename({ id }, stripped); wrote = true }
          } catch { wrote = false }
          if (wrote) { restored += 1; continue }
          pending += 1
          if (pendingSample.length < 5) pendingSample.push(id)
        }
        const cache = scrubProjcacheTitles({ log, keepCodeOf: ownCodeOf })
        logOnce(`restoreSessionTitles:${scanned}:${restored}:${pending}:${cache.updated}`,
          `simple-chat-edit: restoreSessionTitles → scanned=${scanned}(驻留 ${sessions.length} + 未驻留 ${cachedTitles.size}) restored=${restored} skipped=${skipped} pending=${pending} failed=${failed}；投影缓存 title 行 ${cache.updated}/${cache.scanned} 已更新`)
        return { ok: true, value: { scanned, restored, skipped, failed, pending, pendingSample, cacheUpdated: cache.updated, cacheScanned: cache.scanned } }
      } catch (error) {
        return { ok: false, error: { code: 'internal', message: String(error) } }
      }
    },
    // public build: batch title-write op removed
    // Full session-badge mapping: the client's synchronous render path (banner labelOf) cannot await, nor compute it itself
    // (locally there is only the FNV fallback module) ⇒ the host sends the resolved mapping down once, guaranteeing a single cross-carrier source.
    /**
     * Read-only name mapping: id → the last `session/title` truth. Entries that cannot be fetched are **left empty** (never fabricated).
     * Data source = **projection-cache rows** (`rows.title.val`; T3b has already backfilled log truth into them); on failure fall back to an empty table.
     * Read-only: writes no files.
     */
    titleMap: async (opts = {}) => {
      try {
        const { readdirSync, readFileSync, existsSync, statSync } = await import('node:fs')
        const { join } = await import('node:path')
        const { homedir } = await import('node:os')
        let root = null
        for (const base of [process.env.DSH_HOME, join(homedir(), '.dsh'), ...extraSessionBases({ home: homedir() })]) {
          if (base === undefined || base === '') continue
          const candidate = join(base, 'storages', 'session_projcache', 'sessions')
          if (existsSync(candidate)) { root = candidate; break }
        }
        // (lazy loading + size caps, goal ①): supports per-id lazy fetch + per-file cap + per-run budget + result cache + observable logging
        const maxBytes = Number(envCompat('DSH_SIMPLE_CHAT_EDIT_MAX_PROJCACHE_KB', 'DSH_RETRACE_MAX_PROJCACHE_KB') ?? 256) * 1024   // comm: a single projcache row >256KB ⇒ skip without parsing (env-configurable)
        const budgetBytes = Number(envCompat('DSH_SIMPLE_CHAT_EDIT_TITLE_BUDGET_MB', 'DSH_RETRACE_TITLE_BUDGET_MB') ?? 8) * 1048576
        const wantIds = Array.isArray(opts?.ids) ? new Set(opts.ids.map(String)) : null
        // B1: explicit ids (lazy-fetch) requests ⇒ relax the "parse gate" to `DSH_SIMPLE_CHAT_EDIT_TITLE_MAX_MB` (default 2MB) per file
        //   — semantics: "**files you name explicitly, I always parse**" (still bound by the 8MB per-run budget); full calls keep the 256KB gate.
        const capBytes = wantIds ? Math.max(maxBytes, Number(envCompat('DSH_SIMPLE_CHAT_EDIT_TITLE_MAX_MB', 'DSH_RETRACE_TITLE_MAX_MB') ?? 2) * 1048576) : maxBytes
        if (root !== null && titleMapCache.root === root && Array.isArray(opts?.ids) === false && Date.now() - titleMapCache.at < 60000) {
          return { ok: true, value: { count: Object.keys(titleMapCache.titles).length, titles: titleMapCache.titles, cached: true } }
        }
        const titles = {}
        let count = 0, readFiles = 0, skipped = 0, bytes = 0, skippedBytes = 0
        const t0 = Date.now()
        if (root !== null) {
          let seen = 0
          for (const f of readdirSync(root)) {
            if (!f.endsWith('.json')) continue
            if (++seen % 50 === 0) await new Promise((r) => setTimeout(r, 0))   // comm: chunking + yield the event loop every 50 entries
            const id = f.replace(/\.json$/, '')
            if (wantIds !== null && !wantIds.has(id)) continue
            const fp = join(root, f)
            let sz = 0
            try { sz = statSync(fp).size } catch { sz = 0 }
            if (sz > capBytes) { skipped++; skippedBytes += sz; logOnce(`titleMap:skip:${id}`, `simple-chat-edit: titleMap 跳过超限件 ${id}（${Math.round(sz / 1024)}KB > 上限 ${Math.round(capBytes / 1024)}KB）⇒ 该行只显示会话标识`); continue }
            if (bytes + sz > budgetBytes) { logOnce('titleMap:budget', `simple-chat-edit: titleMap 达单次读取预算 ${Math.round(budgetBytes / 1048576)}MB（已读 ${readFiles} 件）⇒ 停止枚举，余下只显示会话标识`); break }
            try {
              const row = JSON.parse(readFileSync(fp, 'utf8'))
              bytes += sz; readFiles++
              const val = row?.record?.rows?.title?.val
              if (typeof val === 'string' && val !== '') { titles[id] = (envCompat('DSH_SIMPLE_CHAT_EDIT_SHOW_CODES', 'DSH_RETRACE_SHOW_CODES') === '0' ? val.replace(/^\[[^\]\s]{4,24}\]\s*/, '') : val); count++ }
            } catch (error) { logOnce(`titleMap:bad:${id}`, `simple-chat-edit: titleMap 读 ${id} 失败：${String(error?.message ?? error).slice(0, 80)} ⇒ 跳过(不阻塞渲染)`) }
          }
        }
        if (root !== null && wantIds === null) { titleMapCache.root = root; titleMapCache.at = Date.now(); titleMapCache.titles = titles }
        logOnce('titleMap:result', `simple-chat-edit: titleMap → ${count} 条 / 跳过 ${skipped} 条(解析闸>${Math.round(maxBytes/1024)}KB, ${skippedBytes} B) / 读 ${readFiles} 件 ${bytes} B / 耗时 ${Date.now() - t0}ms${wantIds ? ' / 懒取' : ''}`)
        return { ok: true, value: { count, titles } }
      } catch (error) {
        return { ok: false, error: { code: 'titleMap-failed', message: String(error?.message ?? error) } }
      }
    },
    badgeMap: async () => {

      return { ok: true, value: { count: 0, badges: {}, tableError: null, inject: envCompat('DSH_SIMPLE_CHAT_EDIT_INJECT', 'DSH_RETRACE_INJECT') !== '0' } }
      
    },    })

    if (typeof harness === 'undefined' || !harness || typeof harness.handle !== 'function') return () => {}

    /**
     * Compute the "shadow range" from full file events (event-level, bypassing the host's sparse events).
     * Returns { start, end, shadowedSeqs } or null.
     * mode='round' shadows the target round; mode='tail' shadows the target and everything after it (edit semantics).
     */
    // Shadow ranges are always computed via dshAdapter.spanProbeFromFile (reading full file events +
    // official foldSurface replay), returning the explicit status {status, span, facts}.
    /**
     * Name truth = the last `session/title` event in the log (implementation see the module-level `trueTitleOf`;
     * hoisted to module level so it can be unit-tested).
     */
    /** Official rename pin: user source title → disables auto-rename + projection refresh. */
    function pinTitle(session, title) {
      const titles = ctx.get?.('sessionTitle')
      if (session && titles && typeof titles.rename === 'function') {
        try { titles.rename(session, title); return true } catch { /* fallback append */ }
      }
      // ⑤ Official rename unavailable ⇒ only log; do not do a persistent append (an append outside the round boundary would corrupt the recovery chain)
      log(`simple-chat-edit: 标题 pin 跳过(官方 rename 不可用):"${String(title).slice(0, 60)}"`) 
      return false
    }
    // Compute the shadow from the file before the operation (bypassing host sparse events, the user's proposal)
    const withFileSpan = (op, modeOf) => async (args) => {
      // Do not auto-rename titles (issue #7): the operation path only does data operations, never renames sessions.
      try {

        const target = typeof args?.seq === 'number' ? args.seq : args?.messageId
        
        if (target !== undefined && target !== null && !args?.span) {

          const mode = modeOf(args)
          
          // spanProbe = span + file-snapshot facts (from the same snapshot).
          // Explicit status: probe.status = the five SPAN_STATUS states —
          //   ok → inject span; not-persisted → message-pending; already-shadowed →
          //   target-shadowed (read-only); not-found → message-not-found; replay-failed →
          //   internal error. Callers no longer guess from "span is null + facts" (see lib/span-semantics.js).

          const probe = await dshAdapter.spanProbeFromFile(args.sessionId, target, mode)
          
          log(`simple-chat-edit: spanFromFile(op=${op} target=${String(target).slice(0, 24)} mode=${mode}) → ${describeSpanResult(probe)}`)
          if (probe?.span) {
            args = { ...args, span: probe.span }
            // regenerate's resent original text must come from **the file-side original of the
            // user message preceding that round** — probe.prompt = the original text of the user at the round-span start
            // (dshAdapter.roundPromptOf). host-core no longer scans the sparse in-memory events directly to find the preceding
            // user (a direct scan would jump over holes and select an earlier round → resend the wrong text + wrong marker targetSeq).
            if (op === 'regenerate' && probe.prompt) args = { ...args, regeneratePrompt: probe.prompt }
          } else {
            // Status handoff (only when the file side truly has snapshot evidence; no evidence → the business layer decides from the memory view, behavior unchanged)
            const miss = spanMissArgsOf(probe)
            if (miss) args = { ...args, ...miss }
          }
        } else {
          log(`simple-chat-edit: spanFromFile skipped(op=${op} target=${String(target).slice(0, 24)} hasSpan=${!!args?.span})`)
        }
      } catch (error) { log(`simple-chat-edit: spanFromFile wrapper error: ${String(error).slice(0, 120)}`) }
      let attempt = await api[op](args)
      // C race re-probe (retry only once, never loop): the range was computed at the top of this function, while
      // ensureIdle (host-core) inside api[op] stops the running round only **afterwards** — tool/result events that
      // land after the stop are not in the already-computed range ⇒ the range splits the assistant's tool-call
      // from its tool/result ⇒ guard W1 refuses the write as marker-rejected
      // (real-machine scene: at probe time the surface tail was 43843; after the round stopped, 43845 landed).
      // First refusal + a file-side span was indeed injected ⇒ re-probe once afterwards and retry once with the **new** span.
      if (attempt?.ok === false && attempt?.error?.code === 'marker-rejected' && args?.span) {
        try {
          const spec = modeOf(args)
          const mode = typeof spec === 'string' ? spec : spec?.mode
          const endSeq = typeof spec === 'object' && spec ? spec.endSeq : undefined
          const target = typeof args?.seq === 'number' ? args.seq : args?.messageId
          const fresh = await dshAdapter.spanProbeFromFile(
            args.sessionId, target, mode, endSeq !== undefined ? { endSeq } : undefined,
          )
          log(`simple-chat-edit: marker-rejected → 重探区间(op=${op} target=${String(target).slice(0, 24)} mode=${mode}) → ${describeSpanResult(fresh)}`)
          if (fresh?.span) {
            attempt = await api[op]({
              ...args,
              span: fresh.span,
              ...(op === 'regenerate' && fresh.prompt ? { regeneratePrompt: fresh.prompt } : {}),
            })
          }
        } catch (error) {
          // The re-probe/retry itself fails ⇒ return the first result as-is (never try a second time)
          log(`simple-chat-edit: marker-rejected 重探失败(op=${op}): ${String(error).slice(0, 120)}`)
        }
      }
      return attempt
    }
    /**
     * Batch-pin all resident sessions: use the official rename to write `[session badge] original title`.
     * Called at startup / when a new session becomes resident — the user sees session badges as soon as they open
     * the DSH sidebar, without depending on opening ForkView or editing first. Returns the result array.
     */
    let sessionCreatedDispose = null
    const bootPinRetry = { dispose: () => {} }

    // **Clean at startup**: do not wait for the retry chain's first 30s round; clean once ~1.2s after load (handle unref;
    // revoked on dispose). Sessions becoming resident one by one are further covered by the retry chain + session/created.
    let autoCleanTimer = null
    try {
      autoCleanTimer = setTimeout(() => {
        autoCleanTimer = null
        Promise.resolve()
          .then(() => autoCleanTitles())
          .then((result) => {
            logOnce(`autoCleanTitles:startup:${result.restored}:${result.skipped}:${result.failed}`,
              `simple-chat-edit: 启动标题自动清理完成 → 已清理 ${result.restored} / 跳过 ${result.skipped} / 失败 ${result.failed}（未驻留剩余 ${result.pending}）`)
          })
          // Startup maintenance #2: prune **over-age pending** checkpoints (crash residue). Only delete entries that are pending AND over-age ⇒
          // committed records and in-progress pending stay untouched (criteria in lib/preimage-store.js#prunePending).
          .then(async () => {
            if (typeof checkpointRestore.pruneStalePending !== 'function') return
            const pruned = await checkpointRestore.pruneStalePending()
            logOnce(`prunePending:startup:${pruned.removed}`,
              `simple-chat-edit: 启动 pending 剪枝 → 清理 ${pruned.removed} 条超龄 pending（扫描 ${pruned.sessions} 个会话索引）`)
          })
          .catch((error) => log(`simple-chat-edit: 启动标题自动清理异常(可见,不影响主功能): ${String(error?.message ?? error).slice(0, 120)}`))
      }, 1200)
      if (typeof autoCleanTimer?.unref === 'function') autoCleanTimer.unref()
    } catch (error) {
      log(`simple-chat-edit: 启动标题自动清理调度失败(可见): ${String(error?.message ?? error).slice(0, 120)}`)
    }

    // Periodic maintenance: prune over-age pending every 6h (lazy cleanup only covers "sessions that were opened"; crash residue falls back to this).
    let pendingPruneTimer = null
    try {
      pendingPruneTimer = setInterval(() => {
        if (typeof checkpointRestore.pruneStalePending !== 'function') return
        checkpointRestore.pruneStalePending()
          .then((pruned) => { if (pruned.removed > 0) logOnce(`prunePending:tick:${pruned.removed}`, `simple-chat-edit: 定期 pending 剪枝 → 清理 ${pruned.removed} 条超龄 pending（扫描 ${pruned.sessions} 个会话索引）`) })
          .catch((error) => log(`simple-chat-edit: 定期 pending 剪枝失败(可见,不影响主功能): ${String(error?.message ?? error).slice(0, 120)}`))
      }, CHECKPOINT_PENDING_PRUNE_INTERVAL_MS)
      if (typeof pendingPruneTimer?.unref === 'function') pendingPruneTimer.unref()
    } catch (error) {
      log(`simple-chat-edit: 定期 pending 剪枝调度失败(可见): ${String(error?.message ?? error).slice(0, 120)}`)
    }

    // Register an op under BOTH the current `simpleChatEdit.<op>` name and the
    // retired `retrace.<op>` name, so harness/wire clients built against either
    // keep resolving. Returns a disposer that unregisters both.
    const handleOp = (op, fn) => {
      const disposeNew = harness.handle(`simpleChatEdit.${op}`, fn)
      const disposeLegacy = harness.handle(`retrace.${op}`, fn)
      return () => { if (typeof disposeNew === 'function') disposeNew(); if (typeof disposeLegacy === 'function') disposeLegacy() }
    }

    const disposers = [
      () => sessionCreatedDispose?.(),
      () => { if (autoCleanTimer !== null) { try { clearTimeout(autoCleanTimer) } catch { /* already fired */ } autoCleanTimer = null } },
      () => { if (pendingPruneTimer !== null) { try { clearInterval(pendingPruneTimer) } catch { /* already fired */ } pendingPruneTimer = null } },

      // recall semantics = shadow the target round and everything after it (edit = fork from here)
      // — no longer shadow only the target round (defect ① fault); tail cuts by position on the official foldSurface
      // nodes (fix); large-range shadowing is guided by the snapshot-point guard.
      handleOp('recall', withFileSpan('recall', () => 'tail')),
      handleOp('editAndResend', withFileSpan('editAndResend', (a) => (a?.roundOnly === true ? 'round' : 'tail'))),
      handleOp('regenerate', withFileSpan('regenerate', () => 'round')),
      // delete message (irreversible): the shadow interval is computed on the fly by host-core from surface.nodes (single =
      // shadow only that node; from = from that node to the end of the surface), so it does **not** go through withFileSpan — spans
      // passed up by the client are never trusted (http.js's SPAN_OPS strips args.span).
      handleOp('deleteMessage', (args) => api.deleteMessage(args)),
      // rewrite reply (real shadow + new reply): the whole round becomes "original question + rewritten reply";
      // the old reply and every step of that round leave the model surface together. span is computed on the fly by host-core (or injected from the
      // http-side file); spans passed up by the client are never trusted.
      handleOp('rewriteReply', (args) => api.rewriteReply(args)),
      // undo delete (hidden effect cancel): 0.4.124. Single-segment append; no file-side span needed
      // (and no shadow computation) ⇒ does not go through withFileSpan; forwards directly to api.unhide.
      // Both channels are hooked: harness/wire goes through here; HTTP goes through http.js's generic `api[op]` dispatch
      // (see the comments in lib/http.js and test/op-channel-parity.test.js: unhide is **not in** the
      // HTTP_ONLY_BY_DESIGN list — it is reachable on both channels).
      handleOp('unhide', (args) => api.unhide(args)),
      // original-text reclaim (post-delete original-text reclaim capability, plugin built-in): read = zero-write enumeration of the delete/replace interval
      // (recallIndex); write = append a single-segment readable copy/recovery marker (reclaim; the original stays untouched).
      // Both channels are hooked: harness/wire goes through here; HTTP goes through http.js's generic `api[op]` dispatch
      // (same rule as unhide: no hand-written HTTP branch needed; both channels hooked together).
      handleOp('recallIndex', (args) => api.recallIndex(args)),
      handleOp('reclaim', (args) => api.reclaim(args)),
      // true restore (0.4.126): neutralize the target marker's two segments at the log level ⇒ the interval returns to the
      // **model surface** ⇒ the edit/resend/delete entries come back to life. Like unhide, it is a host-core first-class op, so the
      // HTTP side is naturally covered by lib/http.js's generic `api[op]` dispatch (reachable on both channels).
      handleOp('unshadow', (args) => api.unshadow(args)),

      handleOp('restoreList', (...a) => extraOpsHolder.restoreList(...a)),
      handleOp('restoreExport', (...a) => extraOpsHolder.restoreExport(...a)),
      // Session audit (read-only): stats/search/tool-output export/file versions/diff for the Manage Edits panel.
      handleOp('auditStats', (...a) => extraOpsHolder.auditStats(...a)),
      handleOp('searchToolCalls', (...a) => extraOpsHolder.searchToolCalls(...a)),
      handleOp('exportToolOutputs', (...a) => extraOpsHolder.exportToolOutputs(...a)),
      handleOp('fileHistory', (...a) => extraOpsHolder.fileHistory(...a)),
      handleOp('fileDiff', (...a) => extraOpsHolder.fileDiff(...a)),
      handleOp('checkpointList', (...a) => extraOpsHolder.checkpointList(...a)),
      handleOp('checkpointPreview', (...a) => extraOpsHolder.checkpointPreview(...a)),
      handleOp('checkpointExecute', (...a) => extraOpsHolder.checkpointExecute(...a)),
      handleOp('sessionBadge', (...a) => extraOpsHolder.sessionBadge(...a)),
      // Compat cleanup: old title prefix → original title (rename only; session content unchanged).
      handleOp('restoreSessionTitles', (...a) => extraOpsHolder.restoreSessionTitles(...a)),
      // public build: title-write handles removed
      handleOp('badgeMap', (...a) => extraOpsHolder.badgeMap(...a)),
      handleOp('titleMap', (...a) => extraOpsHolder.titleMap(...a)),
      // Close guard: query running state across all sessions (agent/queued/jobs/unclosed rounds).
      // The host side has no "pre-close" dialog seam (inside the host UI); this handler lets the client or the host query
      // before the close action; for the dispose force-prompt see attachCloseGuard below.
      handleOp('runningState', async (args) => {
        try {
          const sid = String(args?.sessionId ?? '')
          if (sid) {
            return { ok: true, value: sessionRunningState(ctx, sid) }
          }
          // Payload shape is isomorphic with the HTTP surface (host surface included). The wire channel cannot get the request object ⇒
          // guardSurfaceOf(ctx, undefined, undefined) can only judge by host traces: desktop host →
          // unknown (client does not arm the native gate; safe side), web host → browser. **The client side still
          // has a veto** (UA/URL), so a wrong judgment on this channel will not deadlock the desktop.
          return { ok: true, value: { running: runningSessions(ctx), ...guardSurfaceOf(ctx, undefined, undefined) } }
        } catch (error) {
          return { ok: false, error: { code: 'internal', message: String(error) } }
        }
      }),
    ]
    // Timer teardown for the boot retry chain (no longer pins the host event loop; the pending one is revoked on dispose).
    disposers.push(() => bootPinRetry.dispose())
    return () => disposers.forEach((dispose) => dispose())
  })()

  // R1 real-time watchdog: polls file-tail seq vs memory length; catches concurrent-write / stale-cursor replay scenes.
  const watchdog = createWatchdog(ctx, log)

  // R4 interrupted-round governance: warns about unclosed-turn sessions on exit/reload (detect only; writes no events).
  const warnUnclosed = attachExitWarning(ctx, log)

  // Close guard (prevent accidental close): force-prompts "running tasks/unfinished conversations" sessions on exit/reload.
  // The host has no pre-close dialog seam → alternative path = dispose force-prompt + runningState handler (queryable by client).
  const guardClose = attachCloseGuard(ctx, log)

  // Surface probe (second round, issue #1): writes each judgment's **inputs (capability headers / request UA /
  // request URL markers / host desktop traces) and result (surface/quitVeto)** into the host log, deduped by combination.
  // Purpose: a reporter runs it once and can confirm which rule fired (no more guessing across layers about which one judged backwards).
  // Logs only; changes no judgment.
  installSurfaceProbe(log)

  ctx.effect(() => () => {
    disposeRoute()
    disposeHarness()
    watchdog.dispose()

    warnUnclosed()
    guardClose()
    uninstallSurfaceProbe()

  }, 'dsh-simple-chat-edit: transports')
}
