/**
 * dsh-simple-chat-edit — lib/prewrite-guard.js
 *
 * ★ Pre-write validation — created for session-write failures.
 *
 * Failure scene: the round-1 failure was precisely "a violating write was not intercepted": after surface-replace's
 * `sourceEventSeqs` was emptied it was written to disk → session loading threw `SessionPersistenceCorruptionError`;
 * round 2 changed the marker to append → the client engine crashed (rt.js). If validation happened before writing,
 * the session would never have been corrupted.
 *
 * This module hooks marker writes (delete/edit/resend/regenerate/restore-append's replacement-type empty assistant
 * messages) onto `dsh-log-contract`'s pre-write validator: `createPreWriter(...).validateAppend(...)`
 * shares the same judgment set with the offline health check (S5 coverage / M1 engine / P1/P2 marker semantics / S8 foldSurface
 * final validation), guaranteeing "problems seen by the health check = problems intercepted before write".
 *
 * Design constraints:
 * - host-core stays zero-import (runnable in the dynamic plugin realm); the validator is injected into `createEditorApi` via
 *   `hooks.validateMarker` (lib/host-core.js);
 * - the dependency on `dsh-log-contract` is **lazily loaded** at runtime (`await import`) — when the package is missing / loading fails
 *   the guard degrades silently (log only), the plugin keeps working, and the guardian never breaks the main function;
 * - `prewriterFactory` is injectable (fakes for tests), by default pointing at `createPreWriter`;
 * - `enabled(sessionId)` gating (all on by default): pre-write validation can be turned off entirely (full
 *   replay validation of large sessions has second-scale cost, see the dev log).
 *
 * Failure semantics: any error-level violation → throws `marker-rejected` (the op wrapper layer converts it to
 * `{ ok: false, error: { code: 'marker-rejected', ... } }`), **nothing lands on disk**.
 *
 * R2's T1 fold self-check (token meter pairing: assistant/message must fall inside an open step)
 * is retired together with the carrier rework — the second segment of the two-segment structure is `user/message`, which token-meter
 * has no step-pairing requirement for, so the self-check lost its object (the original implementation replicated dsh-log-contract checks.js's
 * tokenMeterViolations state machine verbatim; removed).
 */
import { editorError } from './host-core.js'
import { AUDIT_EVENT_TYPE, carrierShadowedSeqs } from './marker-carrier.js'
import { nextAppendSeq, sessionEvents } from './host-compat.js'
import { sessionFilePath } from './platform/session-paths.js'
import { envCompat } from './env-compat.js'

/**
 * Rollback magnitude threshold (snapshot-point guard, fix).
 *
 * Business semantics (production-grade running guarantee):
 * - The surface-node proportion shadowed by one edit/delete/resend > this threshold = **rollback request** —
 *   equivalent to substantially rewriting the production baseline → refuse to land, guide toward creating an official branch from the snapshot point;
 * - Same source as the client-side SHADOW_SAFETY_RATIO (0.4): the UI degradation judgment and the pre-write blocking share one threshold;
 * - The threshold can be overridden via createMarkerGuard({ rollbackRatio }) (tests / future config).
 */
export function __normalizeReplaceForV3(ev, opts = {}) {
  // Correction (the real cause of delete/edit being rejected by [S1]/[S8]):
  //   the current runtime (v3)'s foldSurface **requires** `system/message` to carry surfaceOp
  //   ([S1] surface candidate type "system/message" must carry the surfaceOp marker).
  //   Previously stripped unconditionally ⇒ we caused every edit/delete to be rejected ourselves ⇒ **default changed to not stripping**;
  //   only strip when explicitly required (v4/alpha path, or env DSH_SIMPLE_CHAT_EDIT_STRIP_HEAD_SURFACEOP=1, old name DSH_RETRACE_STRIP_HEAD_SURFACEOP still recognized).
  const stripHead = opts.stripProtectedHeadSurfaceOp === true || envCompat('DSH_SIMPLE_CHAT_EDIT_STRIP_HEAD_SURFACEOP', 'DSH_RETRACE_STRIP_HEAD_SURFACEOP') === '1'
  if (ev?.type === 'system/message' && stripHead) {
    const d = ev?.data
    if (d && typeof d === 'object' && 'surfaceOp' in d) { const { surfaceOp: _drop, ...rest } = d; return { ...ev, data: rest } }
    if ('surfaceOp' in (ev ?? {})) { const { surfaceOp: _drop2, ...rest } = ev; return rest }
    return ev
  }
  const so = ev?.data?.surfaceOp ?? ev?.surfaceOp
  if (so && typeof so === 'object' && so.op === 'replace' && so.startSeq === undefined) {
    const num = (x) => (typeof x === 'string' && /^\d+$/.test(x) ? Number(x) : x)
    const a = num(so.start), b = num(so.end)
    if (Number.isSafeInteger(a) && Number.isSafeInteger(b) && a >= 0 && b >= 0) {
      const fixed = { op: 'replace', startSeq: a, endSeq: b }
      return ev?.data?.surfaceOp ? { ...ev, data: { ...ev.data, surfaceOp: fixed } } : { ...ev, surfaceOp: fixed }
    }
  }
  return ev
}

export const ROLLBACK_RATIO = 0.4

/**
 * Rollback magnitude judgment (redesign — no longer uses "proportion"):
 *
 * Field experience: DSH 2.0.3's host Session is constructed with an "event window" (official Session
 * constructor(log, baseSeq) comment "complete log or loaded event window"),
 * `session.surface.nodes` may only be a **windowed surface** (when editing the last message
 * there are only ~12 nodes). Using proportion as the denominator → 12/12 = 100% → editing the newest message is also wrongly blocked.
 *
 * New judgment: **absolute shadowed count** (shadowedSeqs.length, not dependent on the total surface count) —
 * - ≤ ROLLBACK_MIN_SHADOWED nodes (≈ 20 rounds): every session may edit/delete;
 * - > threshold: only blocked when the **session is large enough** (event count > ROLLBACK_MIN_EVENTS)
 *   (this protection targets early edits in large sessions, avoiding false hits on small sessions).
 * Denominator signal: prefer the host's full event count (not windowed).
 */
export const ROLLBACK_MIN_SURFACE = 20

/**
 * Absolute shadow threshold (**default 40 → 1000**, revision, configurable).
 * Meta-question (same as "who initiates"): **the official side does not block us — we block ourselves** —
 * safety rules must distinguish [who initiates] (user's deliberate edit/delete vs accidental rollback), otherwise they block the function's core usage to death
 * (our own UI says "delete this message and the conversation after it" ⇒ shadowing "everything after it" is exactly that semantics).
 */
export const ROLLBACK_MIN_SHADOWED = 1000

/** Environment override: DSH_SIMPLE_CHAT_EDIT_ROLLBACK_MIN_SHADOWED (old name DSH_RETRACE_ROLLBACK_MIN_SHADOWED still recognized; missing/invalid ⇒ 1000). */
export function rollbackMinShadowedOf(env = globalThis?.process?.env) {
  const v = Number(envCompat('DSH_SIMPLE_CHAT_EDIT_ROLLBACK_MIN_SHADOWED', 'DSH_RETRACE_ROLLBACK_MIN_SHADOWED', env))
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : ROLLBACK_MIN_SHADOWED
}

/** Extreme rule: **shadow proportion > 0.9 AND shadowed nodes > 2000** ⇒ only then truly block. */
export const ROLLBACK_EXTREME_RATIO = 0.9
export const ROLLBACK_EXTREME_NODES = 2000

/**
 * Absolute confirmation line: a single rewrite that **shadows ≥ 500 conversation nodes** ⇒ uniformly require the user's secondary confirmation.
 * Field incident (2026-12-06): editing the session's first message went through fromScratch ⇒ shadowed 4199 nodes (the entire history),
 * the old rule used `shadowed / total events` as the proportion (4199/15687 ≈ 0.27 < 0.9) ⇒ judged "non-extreme" and passed directly,
 * history vanished from the UI completely with no prompt at all. The denominator must be the **conversation node count**, and an absolute line must be added.
 */
export const ROLLBACK_CONFIRM_NODES = 500

/** Session scale threshold: only event count > 2000 counts as a "large session" (short sessions are never blocked). */
export const ROLLBACK_MIN_EVENTS = 2000

/**
 * Whether this marker comes from rollback (restore op) — rollback itself is the official mechanism for
 * "rolling back from a snapshot point", and should no longer be blocked by the rollback magnitude guard (otherwise large-range rollbacks are
 * forever unavailable, and the error text guides "cut a branch" while the plugin has no such operation = dead end). Problem A.
 */
export function isRestoreMarker(envelope) {
  // Two carrier shapes: the id is on data.message.id in the old shape, and on data.id in the second segment of the two-segment structure.
  const id = envelope?.data?.message?.id ?? envelope?.data?.id
  return typeof id === 'string' && id.startsWith('retrace-restore-')
}

/**
 * Rollback magnitude judgment (returns true = should block).
 * Not dependent on the windowed surface total: only blocks when the absolute shadowed count > threshold and the session is large enough.
 */
export function rollbackShareOf(session, envelope, opts = {}) {
  if (!session || !envelope) return 0
  // The shadowed node count takes the carrier caliber (in the two-segment structure the first item of sourceEventSeqs is the audit seq, not counted in the shadowed count).
  const shadowed = carrierShadowedSeqs(envelope).length
  if (shadowed <= 0) return 0
  const minShadowed = Number.isFinite(opts?.minShadowed) && opts.minShadowed > 0 ? opts.minShadowed : rollbackMinShadowedOf()
  if (shadowed <= minShadowed) return 0 // Shadowed ≤ threshold: allow (default 1000, configurable)
  // Session scale: **prefer the conversation node count** (surface); events is only a fallback when the surface is unreadable.
  // The old implementation took `max(eventCount, surfaceTotal)`: the vast majority of total events are
  // non-conversation events (on site 15687 events vs 4199 surface nodes); using it as the denominator would
  // dilute "shadowing the entire history" to 0.27 ⇒ the extreme line never triggers (see the ROLLBACK_CONFIRM_NODES comment).
  const surfaceTotal = Array.isArray(session.surface?.nodes) ? session.surface.nodes.length : 0
  const scale = surfaceTotal > 0 ? surfaceTotal : sessionEvents(session).length
  if (scale <= ROLLBACK_MIN_EVENTS) return 0 // Small-session exemption
  // The returned proportion is for log reference only (the blocking judgment is already done by the absolute threshold)
  return shadowed / Math.max(scale, 1)
}


/* ─────────────────────────────────────────────────────────────────────────────
 * Pre-write **baseSeq memory/disk consistency** guard (stale memory state / concurrent writer defense line, 2026-11)
 *
 * Failure scene: the old memory state keeps writing after the file tail was rewritten / appended by another writer ⇒ seq rewind/overlap;
 * the official persistence layer only reports "seq gap", without indicating "memory is stale". We perform a
 * memory/disk consistency comparison **before any plugin session write**:
 *   ① memory/session view tail position (the last safe-integer seq of `sessionEvents(session)`)
 *   ② file tail actual tail position (`dsh-log-contract`'s `tailSeq`, only decodes the last frame)
 * Inconsistent (either direction: memory ahead = rewind; file ahead = concurrent writer) ⇒ **refuse to write** + visible prompt
 * "Detected stale state or concurrent writer: please reload the session before operating" + log + health count.
 * ⚠️ **flush the session first** before reading the file (optionally injectable): otherwise the normal state of
 * "just appended by this process, not yet landed" would be misjudged as "memory ahead (rewind)" (the same lesson from watchdog). When flush is unavailable/fails,
 * still compare; this false-positive risk is on record (see the receipt risk item).
 *
 * Coverage list (all plugin session append paths; all pass through this guard or the same assertFresh):
 *   1. Two-segment marker write (audit claim + carrier) — `lib/adapter/dsh-writer.js` writeMarker →
 *      `validateMarker` (phase pre / pair both pass through this guard)
 *   2. Single-segment reclaim copy write — `writeRestoreCopy` → `validateMarker`
 *   3. Un-delete (unhide) single-segment marker — `lib/host-core.js` → `validateMarker`
 *   4. checkpoint restore's append-only replay batch — `lib/checkpoint-restore.js`
 *      execute → `assertFresh` (injected by `lib/index.js`)
 *   · If new append paths appear in the future, they must likewise pass `assertFresh` first.
 *   · Fold-type markers (op:fold) go through the #1 two-segment path; fold-derived display cards are client-side projection nodes,
 *     this tree does not write sessions ⇒ no independent write path (new write paths must pass `assertFresh` first, see the previous item).
 *
 * **Read-failure fail-safe (default pass + visible warning)**: when there is no session file (not persisted / different base),
 * `tailSeq` cannot be read (permissions/corruption/oversized-file degradation) and judgment is impossible ⇒ pass and emit one visible warning (deduplicated per session
 * for 60s). Reason: this guard is the second defense line against "stale-state corruption"; if read failures uniformly refused writes, normal users'
 * edits/deletes would all be locked out (and the official persistence layer itself errors on unwritable files); here "visible degradation" buys availability,
 * counts go into the health report for later audit. env `DSH_SIMPLE_CHAT_EDIT_STALE_BASE=0` (old name `DSH_RETRACE_STALE_BASE` still recognized) can turn it off entirely (for troubleshooting).
 */
export const STALE_BASE_CODE = 'session-stale'
export const STALE_BASE_MESSAGE = '检测到旧态或并发写者：请重载会话后再操作'

/** The last seq of the memory/session view; no events ⇒ -1 (unknown, handled by the fail-safe). */
export function memoryLastSeq(session) {
  try {
    const events = sessionEvents(session)
    if (!Array.isArray(events) || events.length === 0) return -1
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const seq = events[i]?.seq
      if (Number.isSafeInteger(seq)) return seq
    }
    return -1
  } catch { return -1 }
}

/** Default file-tail seq reader (lazily loads dsh-log-contract.tailSeq; returns null on failure). */
let tailSeqFnPromise = null
async function defaultTailSeqReader(filePath) {
  if (tailSeqFnPromise === null) {
    tailSeqFnPromise = import('dsh-log-contract')
      .then((m) => (typeof m.tailSeq === 'function' ? m.tailSeq : null))
      .catch(() => { tailSeqFnPromise = null; return null })
  }
  const fn = await tailSeqFnPromise
  if (typeof fn !== 'function') return null
  return fn(filePath)
}

/**
 * Build the memory/disk consistency guard (reader/path resolution injectable, convenient for unit-testing the four states).
 * @param {{log?:Function, tailSeqReader?:Function, sessionFileFor?:Function, now?:Function, cautionMs?:number, env?:object}} [opts]
 */
export function createStaleBaseGuard({ log = () => {}, tailSeqReader = defaultTailSeqReader, sessionFileFor = (sessionId) => sessionFilePath(String(sessionId)), flushSession = null, now = () => Date.now(), cautionMs = 60_000, env = globalThis?.process?.env } = {}) {
  const stats = { checked: 0, ok: 0, stale: 0, readFailed: 0, noFile: 0, noMemory: 0, flushFailed: 0 }
  const warned = new Map()
  const cache = new Map() // sessionId → { at, memorySeq, fileSeq, ok }
  const disabled = String(envCompat('DSH_SIMPLE_CHAT_EDIT_STALE_BASE', 'DSH_RETRACE_STALE_BASE', env) ?? '') === '0'
  const sayVisible = (key, line) => {
    const at = now()
    const prev = warned.get(key) ?? 0
    if (at - prev < cautionMs) return
    warned.set(key, at)
    try { log(line) } catch { /* Log outlet failure does not affect the write judgment */ }
  }
  /** Read failure / unable to judge ⇒ fail-safe pass + visible warning (does not block normal user operations). */
  const failSafe = (sessionId, code, detail) => {
    if (code === 'no-file') stats.noFile += 1
    else stats.readFailed += 1
    sayVisible(`${code}:${sessionId}`, `simple-chat-edit: 写前 baseSeq 检查无法判定（${code}）⇒ fail-safe 放行；原因：${detail}（见 lib/prewrite-guard.js「读失败 fail-safe」）`)
    return { ok: true, skipped: code }
  }
  async function assertFresh(session) {
    if (disabled) return { ok: true, skipped: 'disabled' }
    if (!session || typeof session.id !== 'string' || session.id === '') return { ok: true, skipped: 'no-session' }
    const sessionId = session.id
    stats.checked += 1
    let filePath = null
    try { filePath = sessionFileFor(sessionId) } catch { filePath = null }
    if (typeof filePath !== 'string' || filePath === '') return failSafe(sessionId, 'no-file', '会话文件不存在或未持久化')
    // flush-first: write down the events this process has already appended but not yet landed, so that the normal "not yet landed"
    // state is not misjudged as rewind (the same lesson in lib/watchdog.js: "never check fileSeq < events.length").
    if (typeof flushSession === 'function') {
      try { await flushSession(session) } catch (error) {
        stats.flushFailed += 1
        sayVisible(`flush:${sessionId}`, `simple-chat-edit: 写前 baseSeq 检查的会话 flush 失败（可见；继续用文件现状比对）：${String(error?.message ?? error).slice(0, 120)}`)
      }
    }
    let fileSeq = null
    try { fileSeq = await tailSeqReader(filePath) } catch (error) {
      return failSafe(sessionId, 'read-failed', `tailSeq 抛错：${String(error?.message ?? error).slice(0, 120)}`)
    }
    if (!Number.isSafeInteger(fileSeq)) return failSafe(sessionId, 'read-failed', `tailSeq 返回不可判值：${String(fileSeq)}`)
    const memorySeq = memoryLastSeq(session)
    if (memorySeq < 0) { stats.noMemory += 1; return failSafe(sessionId, 'no-memory', '内存/会话视图无带 seq 的事件') }
    const cached = cache.get(sessionId)
    if (cached && cached.memorySeq === memorySeq && cached.fileSeq === fileSeq && now() - cached.at < 1000) {
      if (!cached.ok) throw staleError(memorySeq, fileSeq)
      stats.ok += 1
      return { ok: true, memorySeq, fileSeq: cached.fileSeq }
    }
    if (memorySeq !== fileSeq) {
      stats.stale += 1
      cache.set(sessionId, { at: now(), memorySeq, fileSeq, ok: false })
      const direction = memorySeq > fileSeq ? '内存领先（文件回卷/截断）' : '文件领先（并发写者/外部追加）'
      try { log(`simple-chat-edit: 写前 baseSeq 不一致（${direction}）⇒ 拒绝写入：内存 lastSeq=${memorySeq} 文件 lastSeq=${fileSeq} session=${sessionId}`) } catch { /* fail-soft */ }
      throw staleError(memorySeq, fileSeq)
    }
    stats.ok += 1
    cache.set(sessionId, { at: now(), memorySeq, fileSeq, ok: true })
    return { ok: true, memorySeq, fileSeq }
  }
  function staleError(memorySeq, fileSeq) {
    const err = editorError(STALE_BASE_CODE, STALE_BASE_MESSAGE)
    try { err.memorySeq = memorySeq; err.fileSeq = fileSeq } catch { /* frozen error does not affect throwing */ }
    return err
  }
  return {
    assertFresh,
    stats: () => ({ ...stats }),
    health: () => ({ enabled: !disabled, code: STALE_BASE_CODE, message: STALE_BASE_MESSAGE, counters: { ...stats } }),
  }
}

/**
 * Build the marker pre-write validator.
 * @param {object} [options]
 * @param {(line: string) => void} [options.log] diagnostic log on rejection/degradation
 * @param {(input: {events: Array}) => { validateAppend(candidate: object): {ok: boolean, violations?: Array} }} [options.prewriterFactory]
 *   default: `dsh-log-contract`'s `createPreWriter`; tests inject a fake.
 * @param {(sessionId: string) => boolean} [options.enabled] gating (always true by default).
 * @returns {{ validateMarkerAppend(session, envelope): Promise<void> }}
 */
export function createMarkerGuard({ log = () => {}, prewriterFactory, enabled = () => true, rollbackRatio = ROLLBACK_RATIO, staleBaseGuard, staleTailSeqReader, staleSessionFileFor, env } = {}) {
  let factory = prewriterFactory ?? null
  const baseGuard = staleBaseGuard === false ? null : (staleBaseGuard ?? createStaleBaseGuard({ log, tailSeqReader: staleTailSeqReader, sessionFileFor: staleSessionFileFor, env }))
  return {
    /**
     * Validate the "complete event envelope about to be appended"; error-level violations throw `marker-rejected` (nothing lands).
     * @param {object} envelope - the event envelope to be written (the second segment of the two-segment structure).
     * @param {{phase?: 'pre'|'post', auditSeq?: number}} [extra] - the phase marker given by the writer:
     *   `pre` = neither segment has landed (only run the seq-independent business gates ⇒ zero writes on rejection);
     *   `post`/default = segment 1 has landed, segment 2 has not (run the full three-layer contract validation).
     * @returns {Promise<{ t1Ok: boolean }>} always `{ t1Ok: true }` (historical return shape preserved:
     *   callers judge by `result?.t1Ok === false`; lingering in old assemblies does not blow up).
     */
    async validateMarkerAppend(session, envelope, extra = {}) {
      if (typeof enabled === 'function' && enabled(session?.id) === false) return { t1Ok: true }
      // ★ Every plugin write path through this hook (marker/reclaim copy/unhide marker) → pre-write memory/disk consistency baseSeq guard;
      //   inconsistency throws session-stale (visible prompt); read failure fail-safes to pass + warning (see the file-header coverage list).
      if (baseGuard !== null) await baseGuard.assertFresh(session)
      // Snapshot-point guard: rollback request (shadowing too large)
      // Refuse to land — the production baseline does not support in-place large rewrites; guide toward creating an official branch from the snapshot point.
      // Checked independently before contract validation (business rule, orthogonal to legality); enforced at the host layer, blocked even if the UI bypasses.
      // Exemption: restore (rollback itself is legitimate); the judgment uses the absolute shadowed count (not dependent on the windowed surface).
      if (
        envelope?.surfaceOp?.op === 'replace' &&
        Array.isArray(envelope.sourceEventSeqs) &&
        !isRestoreMarker(envelope)
      ) {
        const shadowedN = carrierShadowedSeqs(envelope).length
        const share = rollbackShareOf(session, envelope, { minShadowed: rollbackMinShadowedOf() })
        // User's explicit edit/delete is **no longer exempt**: it is precisely the incident source (explicitly editing the first message ⇒ shadowing the entire history).
        // Explicit operations now "require secondary confirmation" instead of passing silently.
        const extreme = (share > ROLLBACK_EXTREME_RATIO && shadowedN > ROLLBACK_EXTREME_NODES) || shadowedN >= ROLLBACK_CONFIRM_NODES
        const explicit = extra?.explicitUserTarget === true
        if (share > 0 && !extreme) {
          // [Warn but do not block]: over threshold but not extreme ⇒ write log + continue, do not throw.
          log(`simple-chat-edit: rollback guard — **告警不拦**（遮蔽 ${shadowedN} 节点 / 占比 ${share.toFixed(3)}；来源=${explicit ? '用户显式删除或编辑' : '非显式'}；阈值 ${rollbackMinShadowedOf()}；极端线 占比>${ROLLBACK_EXTREME_RATIO} 且 >${ROLLBACK_EXTREME_NODES}）`)
        }
        if (extreme) {
          const evN = (sessionEvents(session) ?? []).length
          const surfN = Array.isArray(session?.surface?.nodes) ? session.surface.nodes.length : 0
          if (extra?.confirmLargeSpan === true) {
            // The user has already seen "will remove N messages" in the UI and clicked confirm ⇒ pass (leave a trace).
            log(`simple-chat-edit: rollback guard — **用户已确认大幅改写**（遮蔽 ${shadowedN} 节点 / 占比 ${share.toFixed(3)}；会话 events=${evN} surface=${surfN}）`)
          } else {
            log(`simple-chat-edit: rollback guard — **需二次确认**（遮蔽 ${shadowedN} 节点 / 占比 ${share.toFixed(3)}；来源=${explicit ? '用户显式' : '非显式'}；会话 events=${evN} surface=${surfN}）`)
            // Structured receipt: the client pops a "will remove N messages" confirmation box by code + needsConfirm/shadowed,
            // and after the user confirms, retries with `confirmLargeSpan: true` (see lib/client.js).
            throw editorError(
              'rollback-guide',
              `This edit would remove ${shadowedN} messages from the conversation view. Confirm to continue, or narrow the edit.`,
              { needsConfirm: true, shadowed: shadowedN, share: Number(share.toFixed(3)), explicit },
            )
          }
        }
      }
      // Phase pre: segment 1 has not yet landed ⇒ the contract validator cannot see the audit event (would misjudge
      // "sourceEventSeqs references an earlier event"), so this phase only runs the business gates above.
      if (extra?.phase === 'pre') return { t1Ok: true }
      if (factory === null) {
        try {
          factory = (await import('dsh-log-contract')).createPreWriter
        } catch (error) {
          log(`simple-chat-edit: prewrite guard unavailable (dsh-log-contract not loadable): ${String(error)}`)
          factory = false // remember the failure; don't retry per write
          return { t1Ok: true }
        }
      }
      if (factory === false) return { t1Ok: true }
      // `seq` is the only field that cannot be known in advance: the envelope **must not** carry a forged append position.
      // `createPreWriter.validateAppend` only assigns by the current log tail when `candidate.seq === undefined`;
      // carrying a fake seq (historically hardcoded 0) is judged `[E2] seq 0 not contiguous: rewound,
      // expected N` → `[S6]` → `[S8]` triple, and the whole write is rejected.
      // Here we **name it explicitly** and intercept first: explicit failure + diagnosable reason, instead of treating the triple report as the first scene.
      // Legitimate cases (seq exactly equals the append position) pass — the contract itself allows carrying the correct seq.
      const events = sessionEvents(session)
      const expectedSeq = nextAppendSeq(session)
      if (envelope !== null && typeof envelope === 'object' && Object.hasOwn(envelope, 'seq') && envelope.seq !== undefined && envelope.seq !== expectedSeq) {
        throw editorError(
          'marker-rejected',
          `Marker envelope carries seq ${String(envelope.seq)} but the live log tail implies ${expectedSeq}: the writer must OMIT seq and let the pre-writer assign the append position (fix the producer, do not relax this guard; see lib/adapter/dsh-writer.js).`,
        )
      }
      // Phase `pair` (write-path defect): validate the **two planned segments** (audit segment + carrier segment) as
      // one complete sequence **before any append**. The audit event is synthesized into the event table at the position
      // where it will be written (`expectedSeq`), and the carrier then lands at `expectedSeq + 1`. This way a "validation
      // failure" can no longer leave an already-appended segment 1 (the old flow landed segment 1 first and only rejected at post ⇒
      // orphan `compaction/prune`, the official shadow-price claim left unconsumed).
      // The expected value is re-checked synchronously by the caller with `nextAppendSeq` before append; inconsistencies are intercepted by name.
      const auditData = extra?.audit
      const isPair = extra?.phase === 'pair' && auditData !== undefined
      if (isPair && Number.isSafeInteger(extra?.auditSeq) && extra.auditSeq !== expectedSeq) {
        throw editorError(
          'marker-pair-race',
          `Pair validation is stale: the writer planned the audit segment at seq ${extra.auditSeq} but the live log tail implies ${expectedSeq}; nothing was written — re-plan and retry.`,
        )
      }
      let verdict
      // Root-cause fix: the prewriter must be visible outside the try (the baseline diff must call validateEdit after the try)
      let prewriter = null
      try {
        // ★ Explicitly pass `header` (dsh-log-contract ≥0.3.13).
        //   sessions of this host are format v4 on the 0.3.x line (on-disk file name
        //   `session.v4.jsonl.zstd`, first frame `{"type":"session","version":4,…}`; older hosts
        //   wrote v3; `Session.header.version` is stamped to `SESSION_FORMAT_VERSION` by
        //   `@deepseek-ai/dsh-session`). The header is the single source of version truth, so this
        //   call site stays correct across both generations.
        //   When only `events` is passed, 0.3.13 **infers the version from event shapes**, and the inference is heuristic:
        //   a v3 log "without system/message and without any replace" would only infer 2
        //   (`vocab.js`'s `inferFormatVersion`: `assistant/attempt` exists in both v2/v3)
        //   ⇒ `normalizeReplaceOp(op, 2)` reads the old `{start,end}` keys, and on the
        //   modern `{startSeq,endSeq}` we write it directly returns null ⇒ legitimate edit/delete markers are judged
        //   S4/S8 rejected. Passing `header` (= the single source of version truth, the same
        //   approach as the contract's own `preWriterFromLog`) fixes the version within this call, no longer affected by shapes.
        // The new base puts the system prompt on surface nodes (system/message lines),
        // and the current dsh-session runtime vocabulary does not include that type ⇒ contract gate E3 rejects these lines that we **never wrote**,
        // causing folds to never land and retry repeatedly. Fix: only on the validation copy, add the `ignorable` marker to these lines
        // (**do not touch the real log**, and do not modify node_modules/dsh-log-contract).
        // Pass the whole class (stop whack-a-mole): the contract vocabulary drifts with harness versions — the types rejected in this round's measurement
        // assistant/attempt 704 ｜ deliverables/presented 297 ｜ system/message 121 ｜
        // subagent/catalog 69 ｜ model/selection 19… adding them one by one cannot keep up.
        // Changed to: on the validation copy, **every line not written by this write** is treated as `ignorable` (checks.js's rule only requires that marker),
        // while the lines we write (AUDIT + the envelope pending write) stay under **strict validation** (the gate serves "what we write out").
        // S4: the file may contain v0/v1/v2 shapes `{op:'replace',start,end}` left by old expansion tools,
        // and the gate takes the file header v3 as a one-size cut ⇒ on the validation copy **normalize per line** to v3 `{op:'replace',startSeq,endSeq}`.
        const normalizeReplace = (ev) => {
          // S8 defense (do not strip by default; the same rule as __normalizeReplaceForV3): in the surface vocabulary
          // `system/message` is a surface candidate type and already carries surfaceOp (kernel
          // SURFACE_EVENT_TYPES 5 types, same as that [S1] entry). The switch here is left for **old runtimes**:
          // host's original wording
          // "session event \"system/message\" is not surface-eligible and cannot carry surfaceOp ⇒ session loading would be rejected".
          // Only under an explicit switch do we **strip** this field on the validation copy (real logs and the contract package are untouched); the root fix is on the expansion side (interop patch).
          const STRIP_HEAD = extra?.stripProtectedHeadSurfaceOp === true || envCompat('DSH_SIMPLE_CHAT_EDIT_STRIP_HEAD_SURFACEOP', 'DSH_RETRACE_STRIP_HEAD_SURFACEOP') === '1'
          if (ev?.type === 'system/message' && STRIP_HEAD) {
            const d = ev?.data
            if (d && typeof d === 'object' && 'surfaceOp' in d) {
              const { surfaceOp: _drop, ...rest } = d
              return { ...ev, data: rest }
            }
            if ('surfaceOp' in (ev ?? {})) { const { surfaceOp: _drop2, ...rest } = ev; return rest }
            return ev
          }
          const so = ev?.data?.surfaceOp ?? ev?.surfaceOp
          // S4 patched shape by shape: v0/v1/v2 shape {op:'replace',start,end} → v3 {startSeq,endSeq};
          // endpoints get non-negative safe-integer validation (numeric strings also accepted); missing/invalid are left as-is for the contract gate to judge (no guessing).
          if (so && typeof so === 'object' && so.op === 'replace' && so.startSeq === undefined) {
            const num = (x) => (typeof x === 'string' && /^\d+$/.test(x) ? Number(x) : x)
            const a = num(so.start), b = num(so.end)
            if (Number.isSafeInteger(a) && Number.isSafeInteger(b) && a >= 0 && b >= 0) {
              const fixed = { op: 'replace', startSeq: a, endSeq: b }
              return ev?.data?.surfaceOp ? { ...ev, data: { ...ev.data, surfaceOp: fixed } } : { ...ev, surfaceOp: fixed }
            }
          }
          return ev
        }
        const headerVersion = Number(session?.header?.version ?? 0)
        const planMap = (ev) => (headerVersion >= 3 ? normalizeReplace(ev) : ev)
        const ownTypes = new Set([AUDIT_EVENT_TYPE, envelope?.type].filter(Boolean))
        const markIgnorable = (list) => (Array.isArray(list) ? list.map((ev) => planMap(ev && ev.ignorable !== true && !ownTypes.has(ev.type) ? { ...ev, ignorable: true } : ev)) : list)
        const plannedEvents = markIgnorable(isPair
          ? [...events, { seq: expectedSeq, type: AUDIT_EVENT_TYPE, data: auditData }]
          : events)
        prewriter = factory({ events: plannedEvents, header: session?.header ?? null })
        verdict = prewriter.validateAppend(envelope)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw editorError('marker-rejected', `Marker pre-write validation failed: ${message}`)
      }
      if (!verdict?.ok) {
        // Root-cause fix: **baseline diff** — when the existing log itself violates, it should not be used to block this write.
        //   · Baseline = validate the existing event table "without this write" with the same contract (`prewriter.validateEdit(events)`);
        //   · Only violations that "**first appear in this write**" are rejected; violations "**already in the baseline**" degrade to warnings (leave a trace).
        //   Basis: after 2.0.15/rc.2 tightened the rules, the **official historical lines** in old logs (e.g. existing tool/result replacements) themselves violate,
        //   yet loadSessionLog/the host can still load them ⇒ using them to block our writes is the **wrong direction** (edits/deletes all blocked).
        const keyOf = (v) => `${v?.id}|${v?.message}`
        let baselineKeys = new Set()
        try {
          const base = prewriter.validateEdit(events)
          if (Array.isArray(base?.violations)) baselineKeys = new Set(base.violations.map(keyOf))
        } catch { /* Baseline unavailable ⇒ no degradation (stay on the strict side) */ }
        const rawAll = Array.isArray(verdict?.violations) ? verdict.violations : []
        // (checked against the kernel's measured behavior): **remove the version-drift false-positive rules E6/E9** —
        //   E6/E9 are rules written against dsh-session@0.1.5-rc.1, while the active kernel 0.1.7-rc.2 has changed:
        //   · the kernel `lib/index.js` requires `system/message`'s source.kind === 'system-prompt',
        //     while dsh-log-contract@0.3.17 `lib/checks.js` still judges by `kind==='plugin'` + non-empty plugin
        //     ⇒ **opposite directions**: measured, the same **real line** (written by the kernel itself, source={"kind":"system-prompt"})
        //     is kernel ACCEPT / E9 reports violation; a real v3 migration line (source=plugin) is kernel THROW / E9 lets pass.
        //   · the kernel `:1148` role table `"tool/result": "tool"`, while `checks.js` still expects `'user'` ⇒ E6.
        //   Consequences of not removing: (1) screen flooding (full E9×335/108 sessions; the 5387 in the log is the total existing-line count including all rules);
        //   (2) the `id|message` key below **contains seq**; once seq is reshuffled (the key contains seq, reshuffling changes the identity of existing lines), existing violations
        //   get classified into `ours` ⇒ **refuse to write** with ERROR `marker-rejected` (edits/deletes cannot be sent out) — must be plugged.
        //   ⛔ Once upstream dsh-log-contract fixes it (E9→system-prompt, E6→tool), this block can be deleted entirely.
        const driftRules = new Set(['E6', 'E9'])
        const drifted = rawAll.filter((v) => driftRules.has(v?.id))
        const all = rawAll.filter((v) => !driftRules.has(v?.id))
        if (drifted.length > 0) {
          log(`simple-chat-edit: contract guard — 剔除 ${drifted.length} 条**内核版本漂移**误报(E6/E9; 现役内核不要求该形状, 按内核实测行为核对)`)
        }
        const preexisting = all.filter((v) => baselineKeys.has(keyOf(v)))
        const ours = all.filter((v) => !baselineKeys.has(keyOf(v)))
        if (preexisting.length > 0) {
          const sample = preexisting.slice(0, 3).map((v) => `[${v.id}] ${v.message}`).join(' | ').slice(0, 300)
          log(`simple-chat-edit: contract guard — ${preexisting.length} 条**既有行**违规已降级为警告(基线差分; 2026-09-28 修订)｜示例: ${sample}`)
        }
        if (ours.length > 0) {
          const detail = ours.map((v) => `[${v.id}/${v.severity}] ${v.message}`).join(' | ')
          log(`simple-chat-edit: marker write rejected by contract guard: ${detail}`)
          throw editorError('marker-rejected', `Marker write rejected by contract guard: ${detail}`)
        }
      }
      // Success path (restoration: the previous block replacement accidentally deleted this line ⇒ all cases return undefined)
      return { t1Ok: true }
    },
    /** Counters of the pre-write baseSeq memory/disk consistency guard (for the health report; null when not assembled). */
    staleStats: () => (baseGuard !== null && typeof baseGuard.stats === 'function' ? baseGuard.stats() : null),
    /** Directly exposes assertFresh (non-marker write paths like checkpoint restore reuse the same judgment). */
    assertFresh: baseGuard === null ? async () => ({ ok: true, skipped: 'disabled' }) : baseGuard.assertFresh,
    health: () => (baseGuard !== null && typeof baseGuard.health === 'function' ? baseGuard.health() : { enabled: baseGuard !== null }),
  }
}
