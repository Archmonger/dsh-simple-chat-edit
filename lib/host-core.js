/**
 * dsh-simple-chat-edit — Host core.
 *
 * Shared business logic for message recall ("Delete"), edit-and-resend ("Edit & resend")
 * and regenerate ("Regenerate") over one DSH Session.
 *
 * The DSH conversation log is append-only, but the model-visible *surface*
 * supports positional replacement (the same primitive compaction uses): a new
 * surface-eligible event carrying `surfaceOp: { op: 'replace', start, end }`
 * shadows every node in [start..end] from the derived model history. This
 * module asks the injected writer for the **two-segment carrier** the official
 * format actually allows — a log-only `compaction/prune` audit event plus a
 * `user/message` replacement whose `content` carries the recall/fold trace text
 * (shape rules in lib/marker-carrier.js) — so the conversation rewinds to before
 * the target while the durable transcript keeps an audit trail AND the model
 * sees a short, honest trace instead of the removed content.
 *
 * Pure ESM with zero **platform** imports: safe to run inside the dynamic-package
 * sandbox and inside a published package alike. Every op resolves to a transport-
 * neutral result object `{ ok: true, value }` or `{ ok: false, error }` and
 * never rejects (transport failures are the caller's concern).
 *
 * — Two convergences in this file:
 * 1. **Single source of truth for span semantics** (item 2): the round-head fallback / tail-slice /
 *    interval-segment rules moved to lib/span-semantics.js (spanAt); this file only provides the
 *    "node sequence + round-boundary predicate" — previously the business layer (this file) and the
 *    adapter layer (adapter/dsh.js) each kept their own slicing rules, and the semantics would sooner
 *    or later diverge (audit: "preview and write will not match sooner or later").
 * 2. **Span-miss judgment reads explicit status** (item 1): args.spanStatus (the SPAN_STATUS given by
 *    the file layer) takes priority; only when there is no status (file unreadable / direct call /
 *    test stub) does it fall back to the in-memory judgment.
 */
import { SPAN_STATUS, spanForSeq, isRoundBoundaryEvent, roundStartIndex } from './span-semantics.js'


import { assertSpanShape, assertMarkerShape } from './adapter/contract.js'
import { MARKER_ID_PREFIXES, carrierShadowedSeqs, isCarrierMarkerEvent } from './marker-carrier.js'
// Read-only index for "delete/replace intervals" (pure functions, zero platform dependencies): read =
// zero-write enumeration; the readable text of reclaimed copies lives in the same module (single source
// of truth, no second copy).
import { buildRecallIndex, recallsOf, recallOf, intervalForMarker, reclaimCopyText, eventReadableText } from './recall-index.js'
// Host event-view compatibility (new host: snapshotEvents/eventAt; old host: events array).
import { sessionEvents, eventAt } from './host-compat.js'
// Pure block validation for assistant-message edits (no platform imports).
import { buildReplyContent, normaliseTurnStep } from './reply-blocks.js'

export const EDITOR_PLUGIN = 'simple-chat-edit'

/**
 * Message-id prefix every event this plugin appends carries (client discriminator).
 * RENAME RULE: when the plugin changes identity, KEEP this prefix unchanged for
 * new markers — or, if it must change, add the old value to the legacy prefix
 * lists in lib/client.js (MARKER_PREFIXES / LEGACY_MARKER_PREFIXES) and
 * lib/version-index.js (MARKER_ID_PREFIXES) so old markers keep rendering and
 * classifying. Recognition must never be broken by a rename.
 */
export const MARKER_ID_PREFIX = 'retrace'

/** A fresh marker event id: `<prefix>-<op>-<time36>-<rand>`. */
export function editorId(op) {
  return `${MARKER_ID_PREFIX}-${op}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/** An error carrying a stable wire `code` (mirrors the editor result shape). */
export function editorError(code, message, details) {
  const error = new Error(message)
  error.code = code
  // Attach structured troubleshooting info (messageId/seq etc.), passed through to the wire via the op envelope
  if (details && typeof details === 'object') error.details = details
  return error
}

/**
 * Target shadowed by an earlier fold/recall/compact (history read-only) — the copy gives the right
 * answer: expand that block then edit, or append a new message to revise. The host side is Chinese
 * itself (no longer passes English through); the client localizes again by code (zh/en share the copy,
 * see lib/client.js error.*).
 */
export const SHADOWED_TARGET_MESSAGE = '该消息位于已折叠块(历史只读):展开该块后编辑,或追加新消息修订；也可用「恢复」（unshadow，⚠ 会重写历史副本）把区间放回模型面后再删除/编辑'

/**
 * Target message is "being committed" (just committed / file flush lagging; the span snapshot has not
 * picked it up yet) — retryable, nothing wrong with the user's message.
 */
export const PENDING_TARGET_MESSAGE = '消息生成中,完成后可编辑'

/**
 * Shadow-range replay failed (internal error). Previously this kind of failure shared null with
 * "already shadowed" → the user saw "history read-only" (misleading and unactionable); now it reports
 * the internal error honestly.
 */
export const SPAN_REPLAY_FAILED_MESSAGE = '遮蔽范围计算失败(内部错误):会话日志重放异常,请重试或反馈该会话'

/** Copy for when the file side confirms the target does not exist (neither "committing" nor "shadowed"). */
export const TARGET_NOT_FOUND_MESSAGE = '目标消息不在会话日志中(可能已删除或消息 id 无效)'

// ─────────────────────────────────────────────────────────────────────────────
// Undo delete (unhide) — 0.4.124
//
// Requirement: the UI must offer an "Undo delete" action that brings hidden messages back into view.
// This adds the append-only write it needs: write one "cancel marker" whose semantics = cancel the
// **hide effect** of an existing marker.
//
// Shape (**different** from the existing two-segment marker: only 1 segment): `user/message` +
// `surfaceOp: 'append'`.
//   ① **Only 1 segment**. The existing marker's first segment `compaction/prune` is the official
//      shadow-price claim (`shadowedTokenCount` = token price of the shadowed interval); writing a
//      second segment = claiming once more that "these nodes are shadowed" ⇒ that would hide them
//      again, the opposite direction. ⛔ Never write it.
//   ② `surfaceOp: 'append'` (**not** replace). What is undone is the "display", not the "surface":
//      - the official replace semantics (`dsh-session`'s `replacementRange`) necessarily require
//        start/end to be nodes currently on the surface and **move that interval off** the surface
//        ⇒ copying the marker's replace would swap the original marker carrier off the surface
//        itself, and the client could not even see "which marker was cancelled" (requirement: the
//        cancelled marker's own notice row must show "Restored");
//      - append is **grow-only**: the surface (model context) and existing log rows lose **not one
//        byte**; only a human-readable trace row is added ⇒ aligned with "append-only, never
//        rewrite/delete existing log rows".
//   ③ data uses the four official `user/message` vocabulary members {role,id,content,source}
//      **plus** two business members {op:'unhide', cancels:<marker seq>}. Adding members is allowed:
//      the kernel message-shape validation (assertMessageEventShape in `dsh-session/lib/index.js`)
//      only checks id/role/source/content and does no exact-key-set validation; `dsh-log-contract`'s
//      E6 uses the same criteria
//      
//      test/unhide.test.js "real dsh-log-contract" case).
//   ④ `cancels` takes the **seq of the cancelled marker's carrier** (not the marker id): the rule is
//      "which existing log row was cancelled", and seq is the stable minimal identifier in an
//      append-only log; client marker nodes already carry `data.seq` (directly usable by the
//      hidePlan consumer), while the id would need another parse layer. The read side is lenient: ids
//      are also accepted (hand-patched logs / future writer changes cannot silently break it).
//   ⑤ `source.kind = 'model'` (same reason as the existing carrier): the round-boundary predicate
//      only accepts kind==='user'; writing 'user' would be treated as real user input and split
//      swap-rounds.
//   ⑥ `content` is non-empty human-readable copy: empty content would project as "the user sent an
//      empty message".
// ─────────────────────────────────────────────────────────────────────────────

/** Op name for undo delete (same name in client callOp / harness simpleChatEdit.unhide / HTTP route segment). */
export const UNHIDE_OP = 'unhide'

/**
 * **Distinct id prefix** for the cancel marker = `<MARKER_ID_PREFIX>-unhide-`.
 * ⛔ Do not reuse `retrace-restore-` (taken by rollback markers; the client maps them to op:'restore'
 * + copy "Rolled back to this checkpoint"), and ⛔ do not use the recall/edit/regenerate/fold
 * prefixes (they would be treated as new hide markers).
 */
export const UNHIDE_ID_PREFIX = `${MARKER_ID_PREFIX}-${UNHIDE_OP}-`

/** Body of the cancel marker (one human-readable sentence; non-empty — empty content would read as "the user sent an empty message"). */
export const UNHIDE_TRACE_TEXT = '（已恢复显示被删除的内容：这些内容重新可见；模型上下文与删除痕迹不变，日志只增不减）'

/** Op segment of this plugin's marker id (host-side counterpart of the client's markerOpFromId; each side holds its own copy, no cross-realm imports). */
const MARKER_OP_SEGMENTS = ['unhide', 'recall', 'edit', 'regenerate', 'restore', 'fold', 'delete', 'reply-rewrite']

/**
 * The delete marker's op segment. Deletion is irreversible by design: the
 * client's unhide path only recognises recall/edit/regenerate/fold markers, so
 * a deleted message can never be brought back through the UI.
 */
export const DELETE_OP = 'delete'

/* ═══════════════════════════════════════════════════════════════════════════
 * True restore (`unshadow`) — 0.4.126
 *
 * A second alternative operation, alongside `unhide` (which only restores the **display**, single-segment
 * append, model surface unchanged): neutralize the target marker's **two segments** (carrier
 * user/message+replace + paired compaction/prune audit) in place at the **log layer** into log-only
 * shape (surfaceOp/sourceEventSeqs removed, type changed to `retrace/marker`, `ignorable:true`,
 * seq/line-count/time/data all untouched) ⇒ the official fold no longer shadows the interval ⇒ the
 * interval returns to the **model surface**, `target-shadowed` disappears, and the
 * edit/resend/delete entries come back to life.
 *
 * Why not append an event (step-1 research conclusion, verbatim basis): the official surfaceOp
 * vocabulary is **closed** (`@deepseek-ai/dsh-session` 0.1.7-rc.2 `lib/index.js`: only `"append"` and
 * the exactly-three-member `{op:'replace',startSeq,endSeq}`), with **no** un-replace/unfold/restore;
 * and fold uses `splice` to move the replaced interval off the surface (`:443-452`/`:460-472`) ⇒ an
 * append-only log mathematically cannot put removed nodes back on the surface.
 *
 * This file only does **business judgment and error translation**; all file surgery (frame-level minimal
 * rewrite + backup + post-write verification) is isolated behind the injection surface
 * `hooks.trueRestore` (createTrueRestore in lib/rollback.js) → host-core keeps zero platform imports
 * (runnable in the dynamic plugin realm).
 * ⛔ The two holdings of `NEUTRALIZED_MARKER_TYPE` are pinned by paired cases in
 * test/true-restore.test.js.
 * ═════════════════════════════════════════════════════════════════════════ */

/** Op name for true restore (same name in client callOp / harness simpleChatEdit.unshadow / HTTP route segment). */
export const UNSHADOW_OP = 'unshadow'

/** Neutralized-state type (same value as NEUTRALIZED_MARKER_TYPE in lib/rollback.js; each site holds its own copy). */
export const NEUTRALIZED_MARKER_TYPE = 'retrace/marker'

/** Whether the event is already in neutralized state (log-only shape: type match + ignorable + no surfaceOp/sourceEventSeqs). */
export function isNeutralizedMarkerEvent(event) {
  return event?.type === NEUTRALIZED_MARKER_TYPE
    && event.ignorable === true
    && event.surfaceOp === undefined
    && event.sourceEventSeqs === undefined
}

/**
 * This plugin's marker id → op segment ('' = not this plugin's marker id).
 * ⚠️ Same vocabulary as `markerOpFromId` in lib/client.js: the two sites **each hold their own copy**
 * (the client bundle and the host host-core cannot import each other), pinned by paired cases in
 * test/unhide.test.js.
 */
export function markerOpOfMarkerId(id) {
  if (typeof id !== 'string' || id.length === 0) return ''
  for (const prefix of MARKER_ID_PREFIXES) {
    for (const op of MARKER_OP_SEGMENTS) {
      if (id.startsWith(`${prefix}-${op}-`)) return op
    }
  }
  return ''
}

/** Latest known provider/model: from the last request header, else last assistant message. */
export function lastModelSource(session) {
  const events = sessionEvents(session)
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event.type === 'request/header') {
      const config = event.data?.header?.config
      if (
        config &&
        typeof config.provider === 'string' && config.provider.length > 0 &&
        typeof config.model === 'string' && config.model.length > 0
      ) {
        return { provider: config.provider, model: config.model }
      }
    }
    if (event.type === 'assistant/message') {
      const source = event.data?.message?.source
      if (
        source && source.kind === 'model' &&
        typeof source.provider === 'string' && source.provider.length > 0 &&
        typeof source.model === 'string' && source.model.length > 0
      ) {
        return { provider: source.provider, model: source.model }
      }
    }
  }
  return null
}

// ─────────────────────────────────────────────────────────────────────────────
// Delete · cascade-terminating this round's derived tasks (plan A)
//
// Field defect: delete only stops "the current round" (client pauseRunningTurn → session
// cancel, plus ensureIdle in this file); **subagent sessions and background jobs derived from this
// round are not in the termination scope** ⇒ after deletion they keep writing events into their
// own sessions, and the timeline continues.
//
// Only terminate tasks with an **explicit creation relationship** to this round; never guess by
// "time proximity". Three rules:
//  ① subagent sessions (continuable child) — the `subagent/catalog` events in the parent session's
//     **own log** are the only structured creation credentials:
//       parent.append('subagent/catalog', {version,childId,childCreatedAt,mode,label})
//     (write implementation: `establishCatalogChild` in catalog.js of
//      `@deepseek-ai/dsh-subagent` and the child-session establishment point in continuation.js —
//      when a child session is established it is appended to the **parent** session synchronously.)
//     This event has a **durable seq** in the parent session log ⇒ "the creation happened inside this
//     deleted stretch of history" is a log fact, not a guess. The child session's own v4 header also
//     carries parentSession / origin:'subagent' / delegationDepth for cross-checking (host-core does
//     not need to read it).
//  ② background jobs — the official jobs registry (owner = this session's agent id) ∩
//     **creation announcements** inside the interval.
//     The two audited producers and their announcement originals:
//       · dsh-tool-subagent's `started background subagent job <jobId>`
//       · dsh-tool-workflow's  `started in the background as job <jobId>.`
//     Only jobs whose "id appears in a creation announcement inside the interval AND owner === this
//     session AND unsettled" enter the set; old jobs merely **mentioned** inside the interval by
//     job_output-like calls do not count (guards against false kills).
//  ③ scripts/subprocesses — reclaimed with their job's termination (the job producer implements
//     cancel itself, e.g. signalling the process group); this file never sends signals beyond job
//     ownership (and has no platform capability to).
//  ④ foreground (blocking) subagents — aborted together with the parent round's cancel (see
//     ensureIdle); not enumerated separately.
//
// Execution order (**all done before writing the marker**, see the recall op):
//   enumerate → terminate concurrently (one timeout per target, default 10s) → quiet confirmation
//   (status leaves running/stopping) → write marker → post-write verification (default wait 3s,
//   assert new-event count = 0).
// A quiet-confirmation timeout still lets the marker write through, but is honestly recorded in the
// "not-quiet set" and lands in the host log.
//
// Fallback notice (not an option, but only shows up at very low probability): only when ① tasks were
// indeed enumerated, ② a terminate call failed/threw or succeeded but quiet confirmation timed out
// (equivalent: failed to stop), ③ one retry still fails / still not quiet — does the recall result
// attach **one** name-the-target `derivedNotice` (which task did not stop + how to stop it manually).
// An unreadable status surface **alone** does not constitute a notice (there is no evidence "it is
// still running"); it is only honestly recorded as `verified:false` + host log.
// On the normal path the occurrence count is always 0 (pinned by assertions in
// test/rollback-derived-tasks.test.js).
// ─────────────────────────────────────────────────────────────────────────────

/** Per-derived-task terminate-call cap (default; op parameter `derivedTerminateMs` overrides). */
export const DERIVED_TERMINATE_TIMEOUT_MS = 10000
/** Cap for waiting "all quiet" after termination (default; op parameter `derivedQuietMs` overrides). */
export const DERIVED_QUIET_TIMEOUT_MS = 10000
/** Verification window after writing the marker, default 3s (op parameter `derivedVerifyMs` overrides). */
export const DERIVED_VERIFY_MS = 3000
/** Quiet-confirmation poll interval (op parameter `derivedPollMs` overrides). */
export const DERIVED_POLL_MS = 200
/** Terminate-retry count for the fallback notice (1; op parameter `derivedRetries` overrides). */
export const DERIVED_RETRIES = 1

/**
 * Shape of background-job **creation announcements** (one audited producer each, see ② above):
 *   dsh-tool-subagent  `started background subagent job <jobId>`
 *   dsh-tool-workflow  `… started in the background as job <jobId>.`
 * The third pattern is a shape fallback: `started … job <id>` (a new producer is recognized as long
 * as it keeps this human-readable announcement).
 * An extracted id must first be intersected with "jobs owned by this session that are unsettled" to
 * count as a target ⇒ a mis-extraction can only come up empty
 * (false-kill protection is guaranteed by this ownership intersection; see the derivedTasks injection
 * surface in lib/index.js).
 */
const DERIVED_JOB_CREATION_PATTERNS = [
  /started background subagent job\s+([A-Za-z0-9._:-]+)/i,
  /started in the background as job\s+([A-Za-z0-9._:-]+)/i,
  /\bstarted\b[^.\n]{0,120}?\bjob\s+([A-Za-z0-9][A-Za-z0-9._:-]*)/i,
]

/** Readable text fields in one event (tool/call arguments, tool/result's two content layers). */
function derivedEventText(event) {
  const data = event?.data
  if (!data || typeof data !== 'object') return ''
  const parts = []
  if (typeof data.arguments === 'string') parts.push(data.arguments)
  const content = data.message?.content
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      if (typeof block.text === 'string') parts.push(block.text)
      if (Array.isArray(block.content)) {
        for (const inner of block.content) {
          if (inner && typeof inner.text === 'string') parts.push(inner.text)
        }
      }
    }
  }
  return parts.join('\n')
}

/** Whether an event seq falls inside the deleted interval (span's positional contiguous segment → numeric range). */
export function inRecalledSpan(seq, span) {
  return Number.isSafeInteger(seq) && Number.isSafeInteger(span?.start) && Number.isSafeInteger(span?.end)
    && seq >= span.start && seq <= span.end
}

/**
 * Subagent-creation facts inside the interval → target list.
 * Rule = the **seq** of `subagent/catalog` events (structured creation credentials) in the parent
 * session log falls inside `[span.start, span.end]`; target id = `data.childId`.
 * @param {Array} events - parent-session event view (sessionEvents)
 * @param {{start:number,end:number}} span - deleted interval
 * @returns {Array<{kind:'subagent',id:string,label:string,evidence:string}>}
 */
export function subagentTargetsInEvents(events, span) {
  const out = []
  if (!Array.isArray(events)) return out
  for (const event of events) {
    if (!event || event.type !== 'subagent/catalog') continue
    if (!inRecalledSpan(event.seq, span)) continue
    const id = event.data?.childId
    if (typeof id !== 'string' || id.length === 0) continue
    out.push({
      kind: 'subagent',
      id,
      label: typeof event.data?.label === 'string' ? event.data.label : '',
      evidence: `subagent/catalog seq=${event.seq}`,
    })
  }
  return out
}

/**
 * Background-job **creation announcements** inside the interval → job id candidates.
 * Only handles "the log explicitly says a job just started"; the caller must still intersect with
 * unsettled jobs owned by this session
 * (ownership rules live on the platform side; see the derivedTasks injection surface in lib/index.js).
 * @param {Array} events - session event view
 * @param {{start:number,end:number}} span - deleted interval
 * @returns {string[]} job id candidates (deduped)
 */
export function jobIdsInEvents(events, span) {
  const ids = new Set()
  if (!Array.isArray(events)) return []
  for (const event of events) {
    if (!event || !inRecalledSpan(event.seq, span)) continue
    const text = derivedEventText(event)
    if (text.length === 0) continue
    for (const pattern of DERIVED_JOB_CREATION_PATTERNS) {
      const match = pattern.exec(text)
      if (!match) continue
      const id = match[1].replace(/[.,;:]+$/, '')
      if (id.length > 0) ids.add(id)
    }
  }
  return [...ids]
}

/**
 * "Quiet" rule: neither running nor winding down.
 * agent side status ∈ {running, idle, …}; job side status ∈ {running, stopping,
 * succeeded, failed, killed} (see killJob in @deepseek-ai/dsh-jobs-local: first set to
 * stopping, only reaches a terminal state after settlement) ⇒ running and stopping both
 * **do not count** as stopped.
 */
export function derivedStatusIsQuiet(status) {
  return status !== 'running' && status !== 'stopping'
}

/**
 * Fallback-notice copy (**the only** production point): names the target + how to stop it manually.
 * @param {Array<{kind:string,id:string,status?:string,terminateError?:string|null}>} stuck
 * @returns {string} empty string = no notice needed (always empty on the normal path)
 */
export function derivedStuckNotice(stuck) {
  if (!Array.isArray(stuck) || stuck.length === 0) return ''
  const lines = stuck.map((task) => {
    const why = task.terminateError ? `；终止调用失败：${task.terminateError}` : ''
    const status = typeof task.status === 'string' && task.status !== '' ? task.status : '未知'
    return task.kind === 'subagent'
      ? `子代理会话 ${task.id}（状态 ${status}${why}）：手动停止 → 用 interrupt_agent 中断它，或先切到该子会话再点停止。`
      : `后台作业 ${task.id}（状态 ${status}${why}）：手动停止 → 用 job_kill 指定 job_id=${task.id}。`
  })
  return `删除已完成，但下列派生任务未能停止（时间线可能继续）：${lines.join(' ')}`
}

/**
 * Write the "shadow marker" — the business layer's only entry point.
 *
 * Edit/undo/branch/skip = generic message-list projection operations; the business layer only
 * expresses "shadow these messages"
 * (span = {start, end, shadowedSeqs}). **All DSH turn/step translation is isolated in
 * the adapter** (lib/adapter/dsh-writer.js: three-case turn assignment, full turn envelope,
 * agent-loop counter advance, step-number windowing defense) — host-core is unaware of turn/step.
 *
 * The platform writer is injected via hooks.writeMarker (zero imports in the dynamic-plugin realm;
 * host-core
 * does not import adapter; adapter conversely imports this file's editorId/editorError/
 * lastModelSource).
 */
export function createEditorApi(ctx, sessions, agents, log = () => {}, hooks = {}) {
  /** One in-flight op per session; later ops wait for the earlier one. */
  const locks = new Map()

  /**
   * Post-write observer (optional): the boundary was committed AND validated, so
   * the seam may now build its own artifact for it (the digest + the opt-in LLM
   * summary). It runs OUTSIDE the op path: a synchronous throw is logged and a
   * returned promise is deliberately not awaited, so an edit/recall never waits
   * on an artifact write or an LLM call.
   */
  function notifyBoundary(op, session, span, markerEvent, newText) {
    const hook = hooks.onBoundary
    if (typeof hook !== 'function') return
    try {
      hook({ op, sessionId: session?.id, session, markerSeq: markerEvent?.seq, span, newText })
    } catch (error) {
      log(`simple-chat-edit: onBoundary hook failed: ${String(error?.message ?? error)}`)
    }
  }

  /**
   * Write the "shadow marker" — the business layer's only entry point.
   * The platform writer (DSH three-case translation) is injected via hooks.writeMarker; this function
   * only assembles
   * the business intent (op + targetSeq + originalText) and forwards it; a missing writer = platform
   * not wired.
   */
  async function writeMarker(session, span, op, targetSeq, originalText, extra = {}) {
    const writer = hooks?.writeMarker
    if (typeof writer !== 'function') {
      throw editorError('writer-unavailable', 'No marker writer (adapter) is wired; cannot shadow messages.')
    }
    // Contract made runtime: business layer → adapter = cross-layer boundary.
    // The span passed out must comply first (otherwise the writer's surfaceOp/sourceEventSeqs would
    // write a marker inconsistent with
    // the replay surface). Violation → contract-violation (named explicitly), never silent.
    // (Throwing assertions all run **before any write** —)
    assertSpanShape(span, 'host-core.writeMarker.span')
    // extra passes through to the writer: explicitUserTarget (user explicitly deletes/edits) and
    // confirmLargeSpan (user already confirmed on the UI that "N messages will be removed") both rely
    // on it to reach the prewrite guard.
    const markerEvent = await writer(session, span, { op, targetSeq, originalText, ...extra })
    try {
      // Exit self-check: the marker returned by the adapter must comply (the assumption base for
      // downstream readers of seq/editor/surfaceOp).
      // Note: at this point it is **already written** (the real writer self-checks before append; see
      // dsh-writer); a half-state is rejected
      // — flush what was written to disk before failing (otherwise "the client reports failure while
      // the surface actually changed").
      assertMarkerShape(markerEvent, 'host-core.writeMarker.marker')
    } catch (error) {
      await flushSafely(session)
      throw error
    }
    return markerEvent
  }

  /**
   * Write "reply rewrite" (two-segment shadow + new reply) — the business layer's only entry point.
   * Same discipline as writeMarker: assert the span first, then self-check the carrier shape after the
   * write (the carrier's source.kind is 'user', so the self-check must pass kind explicitly — the
   * default 'model' would misreport).
   */
  async function writeReplyRewrite(session, span, meta) {
    const writer = hooks?.writeReplyRewrite
    if (typeof writer !== 'function') {
      throw editorError('writer-unavailable', 'No reply writer (adapter) is wired; cannot rewrite a reply.')
    }
    assertSpanShape(span, 'host-core.writeReplyRewrite.span')
    const written = await writer(session, span, meta)
    try {
      assertMarkerShape(written?.carrier, 'host-core.writeReplyRewrite.carrier', { sourceKind: 'user' })
    } catch (error) {
      await flushSafely(session)
      throw error
    }
    return written
  }

  function locked(sessionId, fn) {
    const previous = locks.get(sessionId) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(fn)
    locks.set(sessionId, next)
    void next.finally(() => {
      if (locks.get(sessionId) === next) locks.delete(sessionId)
    }).catch(() => {})
    return next
  }

  function requireSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw editorError('bad-request', 'sessionId must be a non-empty string')
    }
    const session = sessions.get(sessionId)
    if (!session) throw editorError('session-not-found', `session "${sessionId}" not found`)
    return session
  }

  /**
   * Ensure the agent is idle (fault fix, settled per measured behavior): while the agent is responding,
   * **do not reject** — automatically request a stop (`agent.cancel`) and wait for it to wind down
   * cleanly (`whenIdle`).
   *
   * Why the stop must be awaited: when an edit/resend happens while the agent still has an open step,
   * DSH's resend mechanism references every assistant/chunk of the old step into the new
   * assistant/message's
   * `sourceEventSeqs`, and the token-meter throws `belongs to another step` on cross-step references
   * (dsh-token-meter
   * lib/index.js) → the same screen-flooding that crushes the host. Stop first → the step closes
   * cleanly → the edit executes at a round boundary and no longer triggers cross-step references.
   *
   * When the agent has no cancel/whenIdle (headless/test stub), fall back to throwing agent-busy
   * (original behavior).
   *
   * Two hardenings (a separate survey path + this path checking the official source verbatim):
   *   1) queuing window: the rule adds inbox queuing (see inboxHasPending);
   *   2) wait cap: whenIdle replaced by whenIdleWithTimeout.
   */

  /** Stop-wait cap (hardening 2): see whenIdleWithTimeout. */
  const AGENT_STOP_TIMEOUT_MS = 15000

  /**
   * Queuing rule (hardening 1). Official Agent.inbox public surface (verbatim; same shape in both
   * kernel versions):
   *   current kernel 0.1.7-rc.2 = @deepseek-ai/dsh-agent-loop/lib/index.js (inside the desktop app)
   *     :752  inbox;   ← ReactLoopAgent field
   *     :80/84/88  get nextTurn() / get nextStep() / get hasPending()
   *                → `state["next-turn"].length > 0 || state["next-step"].length > 0` (88-91)
   *     :815  cancel(cause, options) defaults to this.inbox.clear() (816-819)
   *   old kernel 0.1.1-rc.2 = @deepseek-ai/dsh-agent/lib/index.js (profile copy)
   *     :34/38/40-41  the same three surfaces (hasPending = both queuing lists non-empty); :357 built
   * by agent-loop
   * Once the agent enters the idle phase, status reads 'idle' (current :790-792 / old dsh-agent-loop
   * lib/index.js: idle and maintenance both map to 'idle'), yet the inbox can still hold
   * queued rounds; judging by status alone ⇒ after the delete marker is written the queued rounds
   * still run, breaking delete semantics.
   *
   * fail-soft (backward compatible): an old kernel or a different shape (no inbox / no boolean
   * hasPending /
   * throwing getter) is uniformly treated as "no queuing" — behavior identical to before the change,
   * leaving just one log line; no exception from reading the inbox is ever propagated. The current
   * kernel's inbox is projection-driven: `current()` throws directly when the projection is
   * unregistered (current :174-177, throw site :176), so the try/catch here is a real path, not
   * decoration.
   */
  function inboxHasPending(agent) {
    let inbox
    try {
      inbox = agent?.inbox
    } catch (error) {
      log(`simple-chat-edit: agent.inbox unreadable (treated as no pending work): ${String(error?.message ?? error)}`)
      return false
    }
    if (!inbox || typeof inbox !== 'object') return false
    try {
      if (typeof inbox.hasPending === 'boolean') return inbox.hasPending
      // No boolean hasPending (slightly different shape): judge emptiness by the lengths of the two
      // official queuing arrays only; neither is an array ⇒ cannot judge ⇒ do not treat as pending.
      const nextTurn = Array.isArray(inbox.nextTurn) ? inbox.nextTurn.length : 0
      const nextStep = Array.isArray(inbox.nextStep) ? inbox.nextStep.length : 0
      return nextTurn + nextStep > 0
    } catch (error) {
      log(`simple-chat-edit: agent.inbox.hasPending unreadable (treated as no pending work): ${String(error?.message ?? error)}`)
      return false
    }
  }

  /**
   * "Does this session have an in-flight round?" — the sole session-state gate for unshadow (and any
   * write path that edits the log in place).
   * Rule sources (all from the official public surface, item by item):
   *   ① `session.isRunning === true` (the same-source truth as the client's runningState; see the
   * existing read at :1445 of this file);
   *   ② `agent.status` ∈ {running, stopping} — official Agent.status phase strings
   *      (current @deepseek-ai/dsh-agent-loop/lib/index.js maps idle/maintenance both to idle,
   *       the running phase reads 'running'; for stopping see the job-side analogous phase, see the
   * derivedStatusIsQuiet comment);
   *   ③ `inboxHasPending(agent)` — rounds already queued but not yet started (rule and
   * injection-surface comment: see inboxHasPending).
   * Why queuing matters beyond stopping: a queued round can start at any moment ⇒ it races this
   * tool's "temp file + rename" writes to the same file, and an append may land in an unlinked old
   * inode (real data loss) — this is a data-integrity gate, not a "user experience" one.
   * Unreadable (old kernel / test stub / throwing field) is uniformly passed as "no in-flight" (same
   * fail-soft criteria as before the change), leaving a trace only at the caller — never close the
   * entry entirely just because it cannot be judged.
   * @returns {string} '' = nothing in flight; else 'running-reply' | 'stopping-reply' | 'queued-turn'
   */
  function sessionInFlightReason(session, agent) {
    if (session?.isRunning === true) return 'running-reply'
    let status
    try {
      status = agent?.status
    } catch (error) {
      log(`simple-chat-edit: agent.status unreadable (treated as no in-flight turn): ${String(error?.message ?? error)}`)
      status = undefined
    }
    if (status === 'running') return 'running-reply'
    if (status === 'stopping') return 'stopping-reply'
    if (inboxHasPending(agent)) return 'queued-turn'
    return ''
  }

  /**
   * Bounded wait for whenIdle (hardening 2).
   * Official implementation `async whenIdle() { do await (activity = this.activityDone); while (activity !== this.activityDone) }`
   * (current @deepseek-ai/dsh-agent-loop/lib/index.js; old version same file :460-464) — when the
   * driver is stuck on any await (a tool/adapter that never returns), that promise never settles,
   * and an uncapped await would leave the recall request pending forever (HTTP hangs, and later ops
   * on the same session pile up behind the locked() queue). Timeout throws → the existing
   * agent-stop-failed exit.
   * The timer is unref'd (optional chaining) so it never holds the process/tests; both paths clear it.
   */
  async function whenIdleWithTimeout(agent, timeoutMs = AGENT_STOP_TIMEOUT_MS) {
    let timer
    try {
      return await Promise.race([
        agent.whenIdle(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`agent.whenIdle() did not settle within ${timeoutMs}ms`))
          }, timeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  async function ensureIdle(agent) {
    let status
    try {
      status = agent?.status
    } catch (error) {
      log(`simple-chat-edit: agent.status unreadable (treated as no active work): ${String(error?.message ?? error)}`)
      status = undefined
    }
    // Status surface undecidable (old kernel / test stub has no status) ⇒ same as before the change:
    // pass through directly; do not flip the verdict just because the inbox has content (hardening 1
    // only applies to agents whose status surface is readable).
    if (typeof status !== 'string') return
    const running = status === 'running'
    const pending = inboxHasPending(agent)
    if (!running && !pending) return
    if (typeof agent.cancel === 'function' && typeof agent.whenIdle === 'function') {
      try {
        // The official AgentCancelCause type has only four variants: user/parent/hook/disposed
        // (dsh-commands typert.host.js) — { kind: 'user' } is synonymous with the UI stop button,
        // and the interrupted turn/end records the reason per official semantics.
        agent.cancel({ kind: 'user' })
        await whenIdleWithTimeout(agent)
        return
      } catch (error) {
        throw editorError('agent-stop-failed', `Failed to stop the running reply before editing: ${String(error)}`)
      }
    }
    throw editorError(
      'agent-busy',
      'The agent is still responding. Stop the current reply before recalling or editing.',
    )
  }

  /** Locate the durable seq of a user/assistant message by its stable message id. */
  function findMessageSeq(session, messageId) {
    if (typeof messageId !== 'string' || messageId.length === 0) {
      throw editorError('bad-request', 'messageId must be a non-empty string')
    }
    const events = sessionEvents(session)
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      const id = event.type === 'user/message'
        ? event.data?.id
        : event.type === 'assistant/message'
          ? event.data?.message?.id
          : undefined
      if (typeof id === 'string' && id === messageId) return event.seq
    }
    return -1
  }

  /**
   * Shadow computation (bypassing sparse events entirely): find round boundaries in surface.nodes (the
   * full seq list) instead of walking the sparse host events array (host events may only be partially
   * loaded; undefined holes from sparse traversal cause full-range shadowing).
   *
   * Slicing rules (round-head fallback / tail slicing / interval segments) are **no longer implemented
   * in this file**; everything calls spanForSeq from lib/span-semantics.js — the same implementation
   * as the adapter layer (computeSpan in adapter/dsh.js, main path uses the full file + official
   * foldSurface nodes), so business-layer and adapter-layer span semantics can never diverge again
   * (audit: "preview and write will sooner or later not match").
   * This function only: takes the node sequence (in-memory surface.nodes), supplies the
   * round-boundary predicate, and feeds the target seq.
   * - mode='round': shadow the round containing the target — used by edit/regenerate;
   * - mode='tail' : shadow from the target round's head to the end of the surface — used by
   * fromScratch/recall.
   */
  function shadowSpanFrom(session, startSeq, { mode = 'round' } = {}) {
    const events = sessionEvents(session)
    const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : []
    if (!Array.isArray(events) || !events[startSeq]) return null
    return spanForSeq(nodes, startSeq, {
      mode,
      isBoundary: (seq) => isRoundBoundary(events[seq]),
    })
  }


  /**
   * Round-boundary predicate (single source of truth): only real user input is a round boundary. The
   * runtime also appends `user/message` entries for injected context/steering (source.kind !== 'user',
   * e.g. environment snapshots), and they must **not** split an exchange round. The implementation
   * lives in lib/span-semantics.js (the same copy as the adapter layer; previously this file and dsh.js
   * each carried a duplicate).
   */
  const isRoundBoundary = isRoundBoundaryEvent

  /**
   * The exchange-round span containing `seq`: the user input plus everything
   * the agent produced for it (all assistant/tool nodes up to the next user
   * input). Recalling one message therefore removes the whole round — input
   * AND output — from the model surface.
   *
   * Fix (bypassing sparse events entirely): find round boundaries in surface.nodes (the full seq
   * list) instead of walking the sparse host events array — the host's events may only be partially
   * loaded
   * 
   * walking it, undefined holes mean the next user is never found → end runs to the tail → everything
   * gets shadowed). events[nodes[i]] looks up only the nodes that actually exist, on demand — no
   * hole-walking.
   */
  function roundSpanFrom(session, seq) {
    return shadowSpanFrom(session, seq, { mode: 'round' })
  }

  function extractUserText(content) {
    if (!Array.isArray(content)) return ''
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('')
  }

  /**
   * span miss → which error code it lands on (judgment = **read explicit state**, no more guessing
   * from null).
   *
   * First-choice evidence: args.spanStatus — the explicit status given by the file layer (adapter/dsh.js
   * computeSpan):
   *   not-persisted    → 'pending'     target seq exceeds the file-snapshot max seq (just committed,
   *                                    not flushed yet; retryable, `message-pending`); a message id not
   *                                    findable in the append-only log (same cause) also lands here;
   *   already-shadowed → 'shadowed'    target is in the log but an earlier replace already moved it off
   *                                    the current surface (history is read-only);
   *   not-found        → 'not-found'   file snapshot readable yet positively confirms the target
   *                                    doesn't exist;
   *   replay-failed    → 'replay-failed' surface replay failed (internal error, never passes itself
   *                                    off as "already shadowed").
   *
   * Fallback evidence (no status: file unreadable / host-core called directly / test stub) — in-memory
   * judgment, consistent with 0.4.24 semantics, in two steps:
   *  1. only args.spanFacts (old-caller compatibility): target seq > file-snapshot max seq → pending;
   *     otherwise shadowed;
   *  2. no file facts → judge in memory:
   *     a. an earlier replace marker's sourceEventSeqs (data.shadowedSeqs as fallback) hits the target
   *        → shadowed (deterministic evidence from fold/recall/compact);
   *     b. the target event exists and its seq exceeds the surface's known max node (recent tail
   *        append, not yet in the snapshot) → pending;
   *     c. everything else undecidable → shadowed (conservative, keeps 0.4.23-and-earlier semantics).
   */
  function spanMissKind(session, seq, args) {
    const status = args?.spanStatus
    if (status === SPAN_STATUS.NOT_PERSISTED) return 'pending'
    if (status === SPAN_STATUS.ALREADY_SHADOWED) return 'shadowed'
    if (status === SPAN_STATUS.REPLAY_FAILED) return 'replay-failed'
    if (status === SPAN_STATUS.NOT_FOUND) {
      // The file layer only proves "this target is not in the snapshot", not the cause (not yet flushed
      // vs nonexistent) — combine the facts it gives with the in-memory seq we hold to complete the
      // evidence:
      //   the snapshot was read up to fileMaxSeq and the target's in-memory seq **exceeds** the snapshot
      //   end → not yet flushed → retryable;
      //   otherwise the snapshot covers that stretch yet lacks the id → definite not-found.
      const facts = args?.spanFacts
      if (facts && facts.targetSeq === -1 && typeof facts.fileMaxSeq === 'number'
        && facts.fileMaxSeq >= 0 && seq > facts.fileMaxSeq) return 'pending'
      return 'not-found'
    }
    const facts = args?.spanFacts
    if (facts && typeof facts.fileMaxSeq === 'number' && facts.fileMaxSeq >= 0) {
      return seq > facts.fileMaxSeq ? 'pending' : 'shadowed'
    }
    const events = sessionEvents(session)
    const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : []
    if (Array.isArray(events)) {
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i]
        if (!ev || ev.surfaceOp?.op !== 'replace') continue
        // How a carrier's shadowed seqs are taken (segment 2 of the two-segment structure includes the
        // audit-seq lead-in item; the old shape doesn't) — converged to the single marker-carrier
        // implementation; this file does not keep its own copy.
        const seqsOf = carrierShadowedSeqs(ev)
        const shadowedSeqs = seqsOf.length > 0 ? seqsOf : null
        if (shadowedSeqs && shadowedSeqs.includes(seq)) return 'shadowed'
      }
      if (events[seq]) {
        let maxNode = -1
        for (const s of nodes) if (typeof s === 'number' && s > maxNode) maxNode = s
        if (maxNode >= 0 && seq > maxNode) return 'pending'
        if (maxNode < 0) {
          // No surface nodes (surface lagging/unloaded overall): judge pending (retryable) only when the
          // target is the last real message event in the event stream; otherwise indistinguishable →
          // shadowed (conservative).
          for (let i = events.length - 1; i >= 0; i--) {
            const ev = events[i]
            if (ev && (ev.type === 'user/message' || ev.type === 'assistant/message')) {
              return ev.seq === seq ? 'pending' : 'shadowed'
            }
          }
        }
      }
    }
    return 'shadowed'
  }

  /**
   * **Cause-discrimination details** for replay-failed: this state is shared by two causes
   * — ① surface replay **throws** ② surface replay **succeeds but nodes are empty** (legitimate empty
   * surface). Both texts say "internal error", so the code alone cannot discriminate; merging the
   * adapter's key fact fields into the error details
   * (nodes / cause / fileMaxSeq / targetSeq) lets logs and frontend tell them apart.
   * No new SPAN_STATUS members: the state machine/contract/frontend localization all stay unchanged.
   */
  function replayFailedDetails(args) {
    const facts = args?.spanFacts
    if (!facts || typeof facts !== 'object') return {}
    const picked = {}
    if (typeof facts.nodes === 'number') picked.nodes = facts.nodes
    if (typeof facts.cause === 'string') picked.cause = facts.cause
    if (typeof facts.fileMaxSeq === 'number') picked.fileMaxSeq = facts.fileMaxSeq
    if (typeof facts.targetSeq === 'number') picked.targetSeq = facts.targetSeq
    return Object.keys(picked).length ? { spanFacts: picked } : {}
  }

  /**
   * The span-miss branch throws uniformly: error code by **explicit status** —
   * pending → message-pending (retryable); shadowed → target-shadowed (Chinese actionable copy);
   * not-found → message-not-found (same error code as the in-memory findMessageSeq);
   * replay-failed → span-replay-failed (internal error, not passing itself off as shadowed; details
   * carry the cause-discrimination facts).
   */
  function throwSpanMiss(session, seq, args, messageId) {
    const details = { messageId, seq }
    // Closed-set exhaustiveness: all four known kinds have explicit branches (when a new kind is added
    // without a case, test/closed-open-sets.test.js's source assertion goes red). Unknown values go to
    // default: they don't bubble up and crash the host, but leave a **visible trace** (the old behavior
    // treated everything as target-shadowed, conflating "genuinely shadowed" with "a new failure mode
    // emerged" — the trace makes the latter diagnosable).
    const kind = spanMissKind(session, seq, args)
    switch (kind) {
      case 'pending':
        throw editorError('message-pending', PENDING_TARGET_MESSAGE, details)
      case 'not-found':
        throw editorError('message-not-found', TARGET_NOT_FOUND_MESSAGE, details)
      case 'replay-failed':
        throw editorError('span-replay-failed', SPAN_REPLAY_FAILED_MESSAGE, { ...details, ...replayFailedDetails(args) })
      case 'shadowed':
        throw editorError('target-shadowed', SHADOWED_TARGET_MESSAGE, details)
      default: {
        // Unknown value: visible trace + upgradeable (details.unknownKind lets the upper layer/telemetry
        // promote it to a standalone error code), never silently swallowed. The old implementation ended
        // unknown together with 'shadowed' as target-shadowed — the two were indistinguishable.
        log(`simple-chat-edit: span 未命中分支出现未知 kind=${String(kind)} ⇒ 保守按 target-shadowed 收场（闭集已穷尽；出现未知值=新失败模式，请补判据）`)
        throw editorError('target-shadowed', SHADOWED_TARGET_MESSAGE, { ...details, unknownKind: String(kind) })
      }
    }
  }

  /**
   * The new user message for edit/resend. `images` are the image blocks from the original message (the
   * client passes them up with args; regenerate takes them fresh from the original content): the old
   * implementation sent text only ⇒ the host resent plain text and the original message's attachments
   * were silently dropped (field report: "images disappear after editing"). Image blocks are re-attached
   * to the new message verbatim, matching the official user message's content shape
   * (`{type:'image', attachment}`).
   */
  function resendMessage(text, op, images) {
    const content = [{ type: 'text', text }]
    for (const block of Array.isArray(images) ? images : []) {
      if (block && block.type === 'image' && block.attachment && typeof block.attachment === 'object') {
        content.push({ type: 'image', attachment: block.attachment })
      }
    }
    return {
      id: editorId(op),
      role: 'user',
      content,
      source: { kind: 'user', rpcId: editorId('retrace') },
    }
  }

  async function flushSafely(session) {
    try {
      if (typeof sessions.flush === 'function') await sessions.flush(session)
    } catch (error) {
      log(`simple-chat-edit: flush failed: ${String(error)}`)
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Delete · cascade-terminating derived tasks (plan A) — rules and order: see the same-named block at
  // the top of the file.
  // Everything goes through the hooks injection surface; this file has zero platform imports (dynamic
  // plugin realm works as usual).
  //   hooks.derivedTasks({sessionId,session,span})  → enumerate (platform side: full file log + jobs registry)
  //   hooks.interruptSubagent({sessionId,id,target})→ terminate subagent (equivalent to official interrupt)
  //   hooks.killDerivedJob({sessionId,id,target})   → terminate job (equivalent to official job_kill)
  //   hooks.derivedStatus({sessionId,targets})      → [{kind,id,status,events}] (quiet confirmation + post-write check)
  // ───────────────────────────────────────────────────────────────────────────

  /** Per-call timeout/retry (op parameters can override; defaults see the file-top constants). */
  function derivedOptions(args) {
    const num = (value, fallback) => (Number.isFinite(value) && value >= 0 ? value : fallback)
    return {
      terminateMs: num(args?.derivedTerminateMs, DERIVED_TERMINATE_TIMEOUT_MS),
      quietMs: num(args?.derivedQuietMs, DERIVED_QUIET_TIMEOUT_MS),
      verifyMs: num(args?.derivedVerifyMs, DERIVED_VERIFY_MS),
      pollMs: num(args?.derivedPollMs, DERIVED_POLL_MS),
      retries: Number.isSafeInteger(args?.derivedRetries) && args.derivedRetries >= 0 ? args.derivedRetries : DERIVED_RETRIES,
    }
  }

  const derivedSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

  /** Bounded wait on a promise: timeout/reject both land as results — nothing rethrown, no unhandled rejections. */
  function withDerivedTimeout(promise, ms) {
    let timer
    return Promise.race([
      Promise.resolve(promise).then(
        (value) => ({ timedOut: false, value }),
        (error) => ({ timedOut: false, error }),
      ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), ms)
        timer.unref?.()
      }),
    ]).finally(() => clearTimeout(timer))
  }

  /** Platform enumeration result → target list (lenient in: array / {subagents,jobs} / {subagentIds,jobIds}). */
  function normalizeDerivedTargets(raw) {
    const out = []
    const push = (kind, item) => {
      if (typeof item === 'string' && item.length > 0) {
        out.push({ kind, id: item, label: '', evidence: 'hook' })
        return
      }
      if (!item || typeof item.id !== 'string' || item.id.length === 0) return
      out.push({
        kind: typeof item.kind === 'string' && item.kind !== '' ? item.kind : kind,
        id: item.id,
        label: typeof item.label === 'string' ? item.label : '',
        evidence: typeof item.evidence === 'string' ? item.evidence : 'hook',
      })
    }
    if (!raw) return out
    if (Array.isArray(raw)) { for (const item of raw) push('subagent', item); return out }
    const groups = [[raw.subagents, 'subagent'], [raw.subagentIds, 'subagent'], [raw.jobs, 'job'], [raw.jobIds, 'job']]
    for (const [list, kind] of groups) {
      if (!Array.isArray(list)) continue
      for (const item of list) push(kind, item)
    }
    return out
  }

  /**
   * Enumerate tasks derived inside the deleted interval.
   * ① platform injection surface (production main path, reads the full file log + official jobs registry)
   * ② in-memory log fallback (subagents: `subagent/catalog`'s durable seq falls inside the interval)
   * ③ background jobs have no in-memory fallback: ownership and settlement status can only come from
   *   the official jobs registry (rules in the comments)
   */
  async function enumerateDerivedTargets(session, sessionId, span) {
    const found = new Map()
    const add = (target) => {
      if (!target || typeof target.id !== 'string' || target.id.length === 0) return
      const key = `${target.kind}:${target.id}`
      if (!found.has(key)) found.set(key, target)
    }
    if (typeof hooks?.derivedTasks === 'function') {
      try {
        const raw = await hooks.derivedTasks({ sessionId, session, span })
        for (const target of normalizeDerivedTargets(raw)) add(target)
      } catch (error) {
        log(`simple-chat-edit: 派生任务枚举(平台注入面)失败，回落内存日志: ${String(error?.message ?? error)}`)
      }
    }
    for (const target of subagentTargetsInEvents(sessionEvents(session), span)) add(target)
    // ③ Background jobs go **only** through the platform injection surface (see above): deciding "is it
    //    from this round" needs "the creation announcement falls inside the interval"; deciding "is it
    //    this session's and still open" needs the official jobs registry's owner/status — the latter is
    //    unreachable from host-core. ⛔ Never guess-kill by ids found in the log (that is exactly how
    //    you'd false-kill someone else's job).
    return [...found.values()]
  }

  function derivedTargetKey(target) {
    return `${target?.kind}:${target?.id}`
  }

  /** Terminate one target (called concurrently; timeout/exception always lands as a result, never thrown). */
  async function terminateDerivedTarget(sessionId, target, terminateMs) {
    const terminate = target.kind === 'subagent' ? hooks?.interruptSubagent : hooks?.killDerivedJob
    const base = { kind: target.kind, id: target.id, label: target.label, evidence: target.evidence }
    if (typeof terminate !== 'function') {
      return { ...base, ok: false, timedOut: false, error: '终止能力未装配（宿主缺 interruptSubagent/killDerivedJob 注入面）' }
    }
    const raced = await withDerivedTimeout(
      Promise.resolve().then(() => terminate({ sessionId, id: target.id, target })),
      terminateMs,
    )
    if (raced.timedOut) return { ...base, ok: false, timedOut: true, error: `终止调用超时（${terminateMs}ms）` }
    if (raced.error !== undefined) {
      return { ...base, ok: false, timedOut: false, error: String(raced.error?.message ?? raced.error) }
    }
    const value = raced.value
    if (value && value.ok === false) {
      return { ...base, ok: false, timedOut: false, error: String(value.error?.message ?? value.error ?? '终止调用被拒') }
    }
    return { ...base, ok: true, timedOut: false, error: null }
  }

  /** The single read port for runtime state + event counts. null = the host has not wired the read surface (undecidable, report honestly). */
  async function readDerivedState(sessionId, targets) {
    if (typeof hooks?.derivedStatus !== 'function') return null
    try {
      const raw = await hooks.derivedStatus({ sessionId, targets })
      const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.rows) ? raw.rows : []
      const map = new Map()
      for (const row of rows) {
        if (!row || typeof row.id !== 'string' || row.id.length === 0) continue
        const value = {
          status: typeof row.status === 'string' ? row.status : undefined,
          events: Number.isFinite(row.events) ? row.events : undefined,
        }
        if (typeof row.kind === 'string' && row.kind !== '') map.set(`${row.kind}:${row.id}`, value)
        map.set(row.id, value)
      }
      return map
    } catch (error) {
      log(`simple-chat-edit: 派生任务状态读数失败: ${String(error?.message ?? error)}`)
      return null
    }
  }

  function derivedRowOf(state, target) {
    if (!state) return undefined
    return state.get(derivedTargetKey(target)) ?? state.get(target.id)
  }

  /** Quiet confirmation: poll until every `status` leaves running/stopping (on timeout, return the not-quiet set). */
  async function awaitDerivedQuiet(sessionId, targets, { quietMs, pollMs }) {
    const deadline = Date.now() + quietMs
    for (;;) {
      const state = await readDerivedState(sessionId, targets)
      if (state === null) {
        return { quiet: [], unquiet: targets.map((t) => ({ ...t, status: 'unreadable' })), unreadable: true }
      }
      const unquiet = []
      for (const target of targets) {
        const row = derivedRowOf(state, target)
        if (!derivedStatusIsQuiet(row?.status)) unquiet.push({ ...target, status: row?.status ?? 'unreadable' })
      }
      if (unquiet.length === 0) return { quiet: targets.slice(), unquiet: [], unreadable: false }
      if (Date.now() >= deadline) {
        const running = new Set(unquiet.map(derivedTargetKey))
        return { quiet: targets.filter((t) => !running.has(derivedTargetKey(t))), unquiet, unreadable: false }
      }
      await derivedSleep(Math.max(1, pollMs))
    }
  }

  /**
   * Admission judgment for the fallback notice: only targets "observed still running/stopping" or whose
   * "terminate call failed/timed out **and** the status surface is unreadable (can't dare assume stopped)"
   * count as not stopped.
   * If the task ended on its own (the status surface already left running), don't report it — avoid false
   * notices; a failed terminate call with a normal, quiescent status surface is likewise not reported
   * (only report what actually failed to stop).
   */
  function derivedStuckList(targets, attempts, quiet) {
    const failed = new Map(attempts.filter((a) => a.ok !== true).map((a) => [derivedTargetKey(a), a]))
    const unquiet = new Map(quiet.unquiet.map((t) => [derivedTargetKey(t), t]))
    const out = []
    for (const target of targets) {
      const key = derivedTargetKey(target)
      const fail = failed.get(key)
      const row = unquiet.get(key)
      const stillRunning = Boolean(row) && row.status !== 'unreadable'
      const unreadable = quiet.unreadable === true || row?.status === 'unreadable'
      if (stillRunning) {
        out.push({
          kind: target.kind, id: target.id, label: target.label, status: row.status,
          terminateError: fail?.error ?? null, terminateTimedOut: fail?.timedOut === true, reason: 'still-running',
        })
        continue
      }
      if (fail && unreadable) {
        out.push({
          kind: target.kind, id: target.id, label: target.label, status: 'unknown',
          terminateError: fail.error ?? null, terminateTimedOut: fail.timedOut === true, reason: 'status-unreadable',
        })
      }
    }
    return out
  }

  /**
   * Everything before writing the marker: enumerate → terminate concurrently → quiet confirmation →
   * (retry once on failure).
   * This function never throws (everything inside is guarded); the fallback notice is only allowed when
   * the returned `stuck` is non-empty.
   */
  async function terminateDerivedBeforeMarker(session, sessionId, span, args) {
    const opts = derivedOptions(args)
    // The host has wired no terminate capability at all (interruptSubagent/killDerivedJob not injected)
    // ⇒ this round **neither enumerates, nor terminates, nor notifies**: without a reading of "which task
    // didn't stop", any notice is just noise. Leave one honest host-log line instead (this is a wiring
    // gap, not "derived tasks that won't stop").
    if (typeof hooks?.interruptSubagent !== 'function' && typeof hooks?.killDerivedJob !== 'function') {
      log('simple-chat-edit: 删除连带终止不可用（宿主未注入 interruptSubagent/killDerivedJob）——本轮不枚举派生任务，也不出兜底提示')
      return { targets: [], attempts: [], quiet: [], unquiet: [], unreadable: false, stuck: [], verifyMs: opts.verifyMs, skipped: 'no-terminate-capability' }
    }
    let targets = []
    try {
      targets = await enumerateDerivedTargets(session, sessionId, span)
    } catch (error) {
      log(`simple-chat-edit: 派生任务枚举失败（跳过连带终止）: ${String(error?.message ?? error)}`)
    }
    if (targets.length === 0) {
      return { targets: [], attempts: [], quiet: [], unquiet: [], unreadable: false, stuck: [], verifyMs: opts.verifyMs }
    }
    log(`simple-chat-edit: 删除连带终止 → 枚举到 ${targets.length} 个派生任务: ${targets.map((t) => derivedTargetKey(t)).join(', ')}`)
    let attempts = await Promise.all(targets.map((target) => terminateDerivedTarget(sessionId, target, opts.terminateMs)))
    let quiet = await awaitDerivedQuiet(sessionId, targets, opts)
    let stuck = derivedStuckList(targets, attempts, quiet)
    for (let round = 0; round < opts.retries && stuck.length > 0; round += 1) {
      const keys = new Set(stuck.map((row) => `${row.kind}:${row.id}`))
      const retryTargets = targets.filter((t) => keys.has(derivedTargetKey(t)))
      log(`simple-chat-edit: 派生任务终止失败/未静默 ${stuck.length} 个 → 重试 ${round + 1}/${opts.retries}: ${retryTargets.map((t) => derivedTargetKey(t)).join(', ')}`)
      const again = await Promise.all(retryTargets.map((target) => terminateDerivedTarget(sessionId, target, opts.terminateMs)))
      const byKey = new Map(again.map((row) => [derivedTargetKey(row), row]))
      attempts = attempts.map((row) => byKey.get(derivedTargetKey(row)) ?? row)
      quiet = await awaitDerivedQuiet(sessionId, targets, opts)
      stuck = derivedStuckList(targets, attempts, quiet)
    }
    return { targets, attempts, quiet: quiet.quiet, unquiet: quiet.unquiet, unreadable: quiet.unreadable, stuck, verifyMs: opts.verifyMs }
  }

  /**
   * The check **after** writing the marker: wait `verifyMs`, then assert these targets' new-event count
   * = 0.
   * Non-zero (or still not quiet) ⇒ hand it to the caller to land in the host log and the result
   * (visible, not silent).
   */
  async function verifyDerivedAfterMarker(sessionId, cascade, verifyMs) {
    const targets = cascade?.targets ?? []
    if (targets.length === 0) return { verified: true, afterMarkerActivity: [] }
    const snapshot = (state) => {
      const out = new Map()
      for (const target of targets) {
        const row = derivedRowOf(state, target)
        out.set(derivedTargetKey(target), { status: row?.status, events: row?.events })
      }
      return out
    }
    const baseline = await readDerivedState(sessionId, targets)
    if (baseline === null) {
      log('simple-chat-edit: 派生任务写后核对不可用（宿主缺 derivedStatus 注入面）——未核对，如实上报')
      return { verified: false, afterMarkerActivity: [] }
    }
    const before = snapshot(baseline)
    await derivedSleep(verifyMs)
    const after = await readDerivedState(sessionId, targets)
    if (after === null) {
      log('simple-chat-edit: 派生任务写后核对第二次读数失败——未核对，如实上报')
      return { verified: false, afterMarkerActivity: [] }
    }
    const now = snapshot(after)
    const activity = []
    for (const target of targets) {
      const key = derivedTargetKey(target)
      const b = before.get(key)
      const a = now.get(key)
      if (Number.isFinite(b?.events) && Number.isFinite(a?.events) && a.events > b.events) {
        activity.push({ kind: target.kind, id: target.id, newEvents: a.events - b.events, status: a.status ?? null })
      } else if (!derivedStatusIsQuiet(a?.status)) {
        activity.push({ kind: target.kind, id: target.id, newEvents: null, status: a?.status ?? 'unreadable' })
      }
    }
    return { verified: true, afterMarkerActivity: activity }
  }

  /** Derived-task segment of the recall result (observable surface; the normal path **never carries** derivedNotice). */
  function derivedResultPayload(cascade, verify, error) {
    const payload = {
      enumerated: cascade.targets.map((row) => ({ kind: row.kind, id: row.id, ...(row.label ? { label: row.label } : {}) })),
      terminated: cascade.attempts.map((row) => ({ kind: row.kind, id: row.id, ok: row.ok === true, timedOut: row.timedOut === true, error: row.error ?? null })),
      quiet: cascade.quiet.map((row) => derivedTargetKey(row)),
      unquiet: cascade.unquiet.map((row) => ({ kind: row.kind, id: row.id, status: row.status ?? 'unknown' })),
      verified: verify.verified,
      afterMarkerActivity: verify.afterMarkerActivity,
      stuck: cascade.stuck.map((row) => ({ kind: row.kind, id: row.id, status: row.status ?? 'unknown', reason: row.reason ?? 'unknown', terminateError: row.terminateError ?? null })),
    }
    if (cascade.skipped) payload.skipped = cascade.skipped
    if (error) payload.error = error
    return payload
  }

  /** Wrap one op body into the transport-neutral result convention. */
  function op(fn) {
    return (args) =>
      locked(String(args?.sessionId ?? ''), () =>
        Promise.resolve()
          .then(() => fn(args))
          .then(
            (value) => ({ ok: true, value }),
            (error) => ({
              ok: false,
              error: {
                // editorError's troubleshooting info (messageId/seq) passes through to the wire;
                // placed first — code/message are always authoritative, never overridden by details.
                ...(error && typeof error.details === 'object' && error.details ? error.details : {}),
                code: error && typeof error.code === 'string' ? error.code : 'internal',
                message: error instanceof Error ? error.message : String(error),
              },
            }),
          ),
      )
  }

  /**
   * A (measured requirement: "that /goal must be deletable/editable"): **resolve the target by seq** —
   *   events like `command/run` **have no messageId** (only commandId/seq/args), while the shadow layer
   *   only takes seq.
   *   Prefer explicit `args.seq`; otherwise fall back to the messageId path (behavior unchanged).
   */
  function resolveTarget(session, args) {
    const direct = Number(args?.seq)
    if (Number.isSafeInteger(direct) && direct >= 0) {
      const ev = eventAt(session, direct)
      if (ev) return { seq: direct, event: ev, viaSeq: true }
    }
    const messageId = String(args?.messageId ?? '')
    const seq = findMessageSeq(session, messageId)
    return { seq, event: seq === -1 ? null : eventAt(session, seq), viaSeq: false, messageId }
  }

  /** Original text of command-type events (command/run etc.): `args` first, fall back to `/<name>`. */
  function commandTextOf(event) {
    if (!event || event.type !== 'command/run') return ''
    const d = event?.data ?? {}
    const a = typeof d.args === 'string' ? d.args.trim() : ''
    if (a !== '') return a
    return typeof d.name === 'string' && d.name !== '' ? `/${d.name}` : ''
  }

  /** Extract the durable text of a user or assistant message by seq. */
  function messageTextOf(session, seq) {
    const event = eventAt(session, seq)
    if (!event) return ''
    const data = event.type === 'user/message' ? event.data : event.data?.message
    return extractUserText(data?.content)
  }

  /** Delete: remove the whole exchange round (input + output) around one message. */
  const recall = op(async (args) => {
    const sessionId = String(args?.sessionId ?? '')
    const session = requireSession(sessionId)
    await ensureIdle(agents.get(sessionId))
    let tgt = resolveTarget(session, args)
    const messageId = tgt.retargeted === true ? String(tgt.event?.data?.id ?? '') : String(args?.messageId ?? '')
    const seq = tgt.seq
    if (seq === -1 || tgt.event === null) throw editorError('message-not-found', 'Message not found in this session.')
    // Delete semantics = shadow the target round and everything after it (edit = fork from this point)
    // — fallback uses tail; the main path has index.js inject spanFromFile (official foldSurface nodes).
    // Large-range shadowing is guided by the snapshot-point guard branch (the correct exit for very old
    // messages).
    // A null span is not directly treated as "shadowed" — first distinguish "committing (file/snapshot
    // lag, retryable)" from "truly shadowed (fold/recall/compact already removed, history read-only)".
    let span = args?.span ?? shadowSpanFrom(session, seq, { mode: 'tail' })
    let shadowedCount = span?.shadowedSeqs?.length ?? 0
    if (!span) throwSpanMiss(session, seq, args, messageId)
    const recallText = messageTextOf(session, seq) || commandTextOf(tgt.event)
    // ── Plan A: before writing the marker, first cleanly stop the tasks derived from the deleted interval ──
    // Order: enumerate → terminate concurrently (per-target timeout) → quiet confirmation (a precondition
    // for writing the marker; on timeout, proceed but record in the not-quiet set) → write marker →
    // post-write check. Everything internally guarded: if the cascade termination itself misbehaves, the
    // delete is still written, and that failure is reported honestly as derived.error.
    let cascade
    let cascadeError = null
    try {
      cascade = await terminateDerivedBeforeMarker(session, sessionId, span, args)
    } catch (error) {
      cascadeError = String(error?.message ?? error)
      log(`simple-chat-edit: ⚠ 删除连带终止内部异常（删除继续，但派生任务未被终止）: ${cascadeError}`)
      cascade = { targets: [], attempts: [], quiet: [], unquiet: [], unreadable: false, stuck: [], verifyMs: 0 }
    }
    if (cascade.unquiet.length > 0) {
      log(`simple-chat-edit: ⚠ 删除静默确认超时，未静默任务 ${cascade.unquiet.map((r) => `${derivedTargetKey(r)}(${r.status ?? 'unknown'})`).join(', ')} —— 按设计继续写 marker（记入结果 unquiet）`)
    }
    const markerEvent = await writeMarker(session, span, 'recall', seq, recallText, {
      ...(tgt.viaSeq ? { explicitUserTarget: true } : {}),
      confirmLargeSpan: args?.confirmLargeSpan === true,
    })
    await flushSafely(session)
    const verify = await verifyDerivedAfterMarker(sessionId, cascade, cascade.verifyMs)
    const notice = derivedStuckNotice(cascade.stuck)
    if (notice !== '') log(`simple-chat-edit: ⚠ 删除兜底提示（有派生任务未能停止）: ${notice}`)
    if (verify.afterMarkerActivity.length > 0) {
      log(`simple-chat-edit: ⚠ 删除写 marker(seq=${markerEvent.seq}) 之后这些派生任务仍有新事件: ${JSON.stringify(verify.afterMarkerActivity)}`)
    }
    if (verify.verified === false && cascade.targets.length > 0) {
      log(`simple-chat-edit: ⚠ 删除写后核对未完成（读数面不可用），${cascade.targets.length} 个派生任务的事件数未被核对`)
    }
    notifyBoundary('recall', session, span, markerEvent, '')
    const recallResult = {
      op: 'recall',
      messageId,
      seq,
      markerSeq: markerEvent.seq,
      shadowed: shadowedCount,
      text: recallText,
      viaSeq: tgt.viaSeq === true,
      derived: derivedResultPayload(cascade, verify, cascadeError),
      // Fallback notice (by design): present only when tasks were enumerated AND the terminate call
      // failed/timed out AND one retry still failed to stop them.
      // The normal path never carries this key — pinned by test/rollback-derived-tasks.test.js assertions.
      ...(notice !== '' ? { derivedNotice: notice } : {}),
    }
    return recallResult
  })

  /**
   * Capacity pre-check (the **request-scale** guard shared by edit/rewrite).
   *
   * Why it's needed: an edit only shadows [start..end]; the history **before** the interval stays as-is,
   * and the next request sends every remaining node to the model. If the remaining history alone exceeds
   * the model window, upstream will certainly reject (field: `prompt (1488302 tokens) leaves no room to
   * answer in the context (262144)`) — the user gets a blunt provider 400 instead of "this edit can't be
   * done".
   *
   * Estimation: `data` JSON character count of the kept nodes / 3.5 (cheaper than tokenMeter, and a rough
   * estimate good enough for "clearly over the window" suffices). Over 90% of the window ⇒ throw
   * `capacity-guard` + `needsConfirm`; the client pops a confirmation dialog, and after the user confirms,
   * replays with `confirmCapacity: true` (when it really is over the window, upstream still rejects — but
   * that's a choice the user knowingly made, not something the plugin quietly sent out).
   */
  const assertEditFits = async (session, span, args) => {
    if (args?.confirmCapacity === true) return
    const windowOf = hooks.windowOf
    if (typeof windowOf !== 'function' || !span) return
    const window = await windowOf(session?.id)
    if (!Number.isFinite(window) || window <= 0) return
    const budget = Math.floor(window * 0.9)
    // Prefer **real measurement**: the "actual prompt size sent in the last request" recorded by the
    // official tokenMeter. An edit only removes nodes (plus adds one resent message), so the last
    // measured value is the safe upper bound for this request; it is also the only number that reflects
    // egress-side compression (e.g. billion-context folding 2M of history into 187k).
    const measured = typeof hooks.pressureOf === 'function' ? hooks.pressureOf(session) : null
    if (Number.isFinite(measured) && measured > 0) {
      if (measured <= budget) return
      throw editorError(
        'capacity-guard',
        `The last request in this conversation already used about ${measured} tokens, and the model window is ${window} tokens — an edit from here cannot fit. Delete earlier messages first, or continue anyway.`,
        { needsConfirm: true, tokens: measured, window, budget, measured: true },
      )
    }
    const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : []
    const start = nodes.indexOf(span.start)
    const end = nodes.indexOf(span.end)
    if (start < 0 || end < start) return
    // Only estimate when there is no measured value (brand-new fork / this session has no successful
    // request yet), and the estimation basis = **the model messages that will actually be sent**, not the
    // raw event JSON: a tool/result event's JSON is several times larger than the message it derives
    // (metadata, audit fields), and event-character-count ÷3.5 would estimate 1.5M tokens of history as
    // 9M ⇒ the number in the dialog would be both alarming and untrue. With tokenMeter, price each
    // message with the official `estimateMessage`; without it, fall back to message text ÷3.5.
    const meter = hooks.messageTokens
    let tokens = 0
    for (let i = 0; i < nodes.length; i += 1) {
      if (i >= start && i <= end) continue
      const e = eventAt(session, nodes[i])
      if (!e) continue
      let message = null
      try {
        message = typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(e) : null
      } catch {
        message = null
      }
      if (message && typeof meter === 'function') {
        const priced = meter(message)
        if (Number.isFinite(priced) && priced > 0) {
          tokens += priced
          continue
        }
      }
      tokens += Math.ceil(JSON.stringify(message ?? e.data ?? e).length / 3.5)
    }
    if (tokens <= budget) return
    throw editorError(
      'capacity-guard',
      `This edit keeps about ${tokens} tokens of earlier history, but the model window is ${window} tokens — the next request would exceed it. Continue anyway, or delete earlier messages first.`,
      { needsConfirm: true, tokens, window, budget, measured: false },
    )
  }

  /**
   * Edit and resend: replace one user message with `text` and drop everything after it,
   * then re-trigger the agent — the conversation continues from that point on.
   * `roundOnly` is the degraded fallback: it shadows only the edited message and
   * its own reply (used when the history is read-only and a full rewind is
   * refused), so the later turns stay untouched.
   */
  const editAndResend = op(async (args) => {
    const sessionId = String(args?.sessionId ?? '')
    const text = args?.text
    // Image blocks from the original message (the client takes them from the message content and uploads
    // them with args); re-attached to the new message on resend.
    const images = Array.isArray(args?.images) ? args.images : []
    const roundOnly = args?.roundOnly === true
    const session = requireSession(sessionId)
    const agent = agents.get(sessionId)
    await ensureIdle(agent)
    const tgt = resolveTarget(session, args)
    const seq = tgt.seq
    if (seq === -1 || tgt.event === null) throw editorError('message-not-found', 'Message not found in this session.')
    const event = tgt.event
    // A: **Command-type targets (command/run) can also be edited and re-sent** — they are not round
    //   boundaries (isRoundBoundary is false), but they have a seq even without a messageId ⇒ the shadow
    //   layer is fully usable; text backfill takes `data.args`.
    const isCommand = event?.type === 'command/run'
    if (!isRoundBoundary(event) && !isCommand) {
      throw editorError('not-user-message', 'Only user messages can be edited and re-sent.')
    }
    const messageId = String(args?.messageId ?? (typeof event?.data?.commandId === 'string' ? event.data.commandId : ''))
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw editorError('blank-text', 'The edited message must not be empty.')
    }
    if (!agent || typeof agent.followup !== 'function') {
      throw editorError('agent-unavailable', 'No live agent for this session; cannot re-send.')
    }
    const originalText = messageTextOf(session, seq) || commandTextOf(event)
    // Edit = "start over from this message": shadow the target message and everything after it (surface
    // tail). The old implementation treated `fromScratch` as "start from the session's first user input"
    // ⇒ editing any message shadowed the entire surface (4221 nodes in the field), completely opposite to
    // the user's expectation (remove only this one and the few after it).
    // The target message is itself a round boundary ⇒ shadowSpanFrom's start falls back to itself, never
    // crossing it.
    // `roundOnly` is the degraded path for "shadow only this round" (fallback send when history is
    // read-only). If a span is passed in externally (host reads the full file and computes it, bypassing
    // sparse events), use the external span directly.
    const span = args?.span ?? (roundOnly ? roundSpanFrom(session, seq) : shadowSpanFrom(session, seq, { mode: 'tail' }))
    if (!span) throwSpanMiss(session, seq, args, messageId)
    await assertEditFits(session, span, args)
    const markerEvent = await writeMarker(session, span, 'edit', seq, originalText, {
      ...(tgt.viaSeq ? { explicitUserTarget: true } : {}),
      confirmLargeSpan: args?.confirmLargeSpan === true,
    })
    await flushSafely(session)
    notifyBoundary('edit', session, span, markerEvent, text)
    const message = resendMessage(text.trim(), 'resend', images)
    agent.followup(message)
    return {
      op: 'edit',
      messageId,
      seq,
      resendMessageId: message.id,
      shadowed: span.shadowedSeqs.length,
      text: text.trim(),
      originalText,
    }
  })

  /** Regenerate: rewind to the user prompt that produced one assistant reply, then re-send it. */
  const regenerate = op(async (args) => {
    const sessionId = String(args?.sessionId ?? '')
    const messageId = String(args?.messageId ?? '')
    const session = requireSession(sessionId)
    const agent = agents.get(sessionId)
    await ensureIdle(agent)
    const seq = findMessageSeq(session, messageId)
    if (seq === -1) throw editorError('message-not-found', 'Message not found in this session.')
    const event = eventAt(session, seq)
    if (event?.type !== 'assistant/message') {
      throw editorError('not-assistant-message', 'Regenerate targets an assistant reply.')
    }
    // Judgment order aligned with recall/editAndResend — args.span (file injection) takes priority;
    // with no span, first look for the preceding user input on the in-memory surface; "target not found on
    // the in-memory surface" is no longer unconditionally treated as the final shadow verdict (in commit
    // races the in-memory surface can lag behind just-committed events; old code at :413 threw
    // target-shadowed directly, inconsistent with recall/edit's span-null judgment).
    const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : []
    const idx = nodes.indexOf(seq)
    let userSeq = -1
    if (args?.span) {
      // When the file has already injected the round span (its start = the preceding user of the target's
      // same round, computed from the file's full events + official nodes), **never directly scan the
      // sparse host events for the preceding user** — host in-memory events are a windowed view (with
      // undefined holes); direct scanning jumps over holes (the holes are exactly where that round's user
      // is) or over shadowed intervals, selecting a user from an **earlier round** → resends wrong text +
      // marker targetSeq pointing at the wrong round. The preceding user and the original text are always
      // taken from the file side: args.regeneratePrompt (index.js/http.js bring it back from
      // spanProbeFromFile's prompt, = the original text of the round-span start user); when the file side
      // can't bring it out, only do a "span-start single point" in-memory check (single-point read, no
      // scanning); unreadable/not a round boundary → conservatively report no-prompt (prefer an error,
      // never cross the shadowed region to resend an earlier round's text).
      const filePrompt = args.regeneratePrompt
      const promptSeq = Number.isSafeInteger(filePrompt?.seq) && filePrompt.seq >= 0 ? filePrompt.seq : -1
      if (promptSeq !== -1 && typeof filePrompt?.text === 'string') {
        userSeq = promptSeq
      } else if (Number.isSafeInteger(args.span.start) && isRoundBoundary(eventAt(session, args.span.start))) {
        userSeq = args.span.start
      }
    } else if (idx !== -1) {
      // Search forward in nodes (the full seq list) for the nearest user input — don't traverse sparse
      // events. Fallback rules are **not reimplemented in this file**; reuse span-semantics'
      // roundStartIndex (single implementation; a second fallback loop is blocked by the structural
      // assertion test/span-single-truth.test.js).
      // When no round boundary is found, roundStartIndex stops at the passed-in position (idx-1): that
      // position is not a round boundary → userSeq stays -1 (verbatim-consistent with the old loop's
      // semantics: orphan replies are not re-sent).
      const startPos = roundStartIndex(nodes, idx - 1, (s) => isRoundBoundary(eventAt(session, s)))
      if (isRoundBoundary(eventAt(session, nodes[startPos]))) userSeq = nodes[startPos]
    }
    // Orphan reply (target is on the surface, no preceding user input): no span source carries a prompt
    // to re-send
    if (idx !== -1 && userSeq === -1) {
      throw editorError('no-prompt', 'No user message precedes this reply; cannot regenerate.')
    }
    const span = args?.span ?? (userSeq !== -1 ? roundSpanFrom(session, userSeq) : null)
    if (!span) throwSpanMiss(session, seq, args, messageId)
    // File span exists but didn't lock the same-round user (probe didn't bring back a prompt, and the
    // span start is unreadable in memory / not a round boundary) → conservative no-prompt: don't resend
    // wrong text.
    if (userSeq === -1) {
      throw editorError('no-prompt', 'No user message precedes this reply; cannot regenerate.')
    }
    // Resend-text source — the file-side prompt (promptSeq has locked that round's user, reliable even
    // with memory holes) takes priority; otherwise a single-point read of in-memory events[userSeq]
    // (userSeq is already limited to that round's user position; no scanning at all).
    const fileText = args?.regeneratePrompt?.seq === userSeq && typeof args.regeneratePrompt.text === 'string'
      ? args.regeneratePrompt.text
      : null
    const text = fileText ?? extractUserText(eventAt(session, userSeq)?.data?.content)
    if (!text.trim()) {
      throw editorError('no-text', 'The original message carries no text to regenerate from.')
    }
    // Images from the original message: the client can pass them up with args; also take a fresh copy
    // when the original content is in memory.
    const originalContent = eventAt(session, userSeq)?.data?.content
    const images = Array.isArray(args?.images)
      ? args.images
      : (Array.isArray(originalContent) ? originalContent.filter((block) => block?.type === 'image') : [])
    if (!agent || typeof agent.followup !== 'function') {
      throw editorError('agent-unavailable', 'No live agent for this session; cannot re-send.')
    }
    // Fix: regenerate also uses "in-round shadowing" — shadow only the target user's reply round, not
    // through to the tail (otherwise regenerating an early reply would shadow the whole surface tail,
    // triggering guard false-blocks).
    const markerEvent = await writeMarker(session, span, 'regenerate', userSeq, text, {
      confirmLargeSpan: args?.confirmLargeSpan === true,
    })
    await flushSafely(session)
    notifyBoundary('regenerate', session, span, markerEvent, text)
    const message = resendMessage(text.trim(), 'resend', images)
    agent.followup(message)
    return {
      op: 'regenerate',
      messageId,
      seq,
      resendMessageId: message.id,
      shadowed: span.shadowedSeqs.length,
    }
  })

  /**
   * Delete a message (**irreversible**). The only difference from recall is the interval:
   *   · scope='single' — shadow **the target node itself** (start=end=seq);
   *   · scope='from'   — shadow from the target node to the **surface tail** ("delete history starting
   *     here").
   * Neither **requires a round boundary**: deleting an assistant reply should not cascade-delete its
   * question, and deleting a user input should not take the whole round either — that is exactly its
   * semantic difference from recall (whole round/tail).
   *
   * Delete only writes a marker (two-segment carrier, the same proven write path as recall/edit), so the
   * model surface immediately no longer contains these nodes; the log still only grows, never shrinks.
   * **No undo entry**: the marker's op segment is fixed to 'delete'; the client's unhide only recognizes
   * recall/edit/regenerate/fold.
   */
  const deleteMessage = op(async (args) => {
    const sessionId = String(args?.sessionId ?? '')
    const session = requireSession(sessionId)
    await ensureIdle(agents.get(sessionId))
    const tgt = resolveTarget(session, args)
    const seq = tgt.seq
    if (seq === -1 || tgt.event === null) throw editorError('message-not-found', 'Message not found in this session.')
    const event = tgt.event
    const messageId = String(
      args?.messageId
        ?? (event.type === 'user/message' ? event.data?.id : event.data?.message?.id)
        ?? '',
    )
    const scope = args?.scope === 'from' ? 'from' : 'single'
    const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : []
    let span = args?.span ?? null
    if (!span) {
      const idx = nodes.indexOf(seq)
      if (idx === -1) throwSpanMiss(session, seq, args, messageId)
      span = scope === 'single'
        ? { start: seq, end: seq, shadowedSeqs: [seq] }
        : { start: seq, end: nodes[nodes.length - 1], shadowedSeqs: nodes.slice(idx) }
    }
    const originalText = messageTextOf(session, seq)
    const markerEvent = await writeMarker(session, span, DELETE_OP, seq, originalText, {
      confirmLargeSpan: args?.confirmLargeSpan === true,
    })
    await flushSafely(session)
    notifyBoundary('delete', session, span, markerEvent, '')
    return {
      op: 'delete',
      messageId,
      seq,
      scope,
      markerSeq: Number.isSafeInteger(markerEvent?.seq) ? markerEvent.seq : null,
      shadowed: span.shadowedSeqs.length,
      originalText,
    }
  })

  /**
   * **Reply rewrite** (real shadowing + resend, not a display-layer overlay).
   *
   * What users want is "editing means editing": the changed reply must **really** be swapped out of the
   * model context, not an illusion stacked on top of the interface. DSH does not allow replacing
   * `assistant/message` in place (kernel: `assistant/message` carries its own source stream and cannot
   * carry `sourceEventSeqs`; while replace must list every shadowed node), so there is only one way to
   * truly remove the old reply — **whole-round reload**:
   *   ① two-segment shadowing (audit + carrier) moves [round-start question … round-end] entirely off the
   *     model surface;
   *   ② the carrier = **the original question verbatim** (`source.kind='user'`, round boundary preserved);
   *   ③ immediately append a new `assistant/message` = the user's kept/rewritten blocks.
   * Result: the model surface keeps only "original question + rewritten reply"; the old reply and every
   * step of that round disappear together.
   *
   * The client sends `items` (`{kind:'keep'|'text', index}`); this layer only does interval and business
   * validation — structural legitimacy is adjudicated at a single point by lib/reply-blocks.js (tool calls
   * can neither be rewritten nor kept — their `tool/call`/`tool/result` are shadowed together with the
   * whole round).
   */
  const rewriteReply = op(async (args) => {
    const sessionId = String(args?.sessionId ?? '')
    const session = requireSession(sessionId)
    await ensureIdle(agents.get(sessionId))
    const tgt = resolveTarget(session, args)
    const seq = tgt.seq
    if (seq === -1 || tgt.event === null) throw editorError('message-not-found', 'Message not found in this session.')
    const event = tgt.event
    if (event?.type !== 'assistant/message') {
      throw editorError('not-assistant-message', 'Only an assistant reply can be rewritten here.')
    }
    const message = event?.data?.message
    const messageId = String(args?.messageId ?? message?.id ?? '')
    // Interval: the file-side injected span takes priority (bypassing the host's sparse in-memory
    // events); otherwise fall back by round on the surface.
    const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : []
    let span = args?.span ?? null
    let promptSeq = Number.isSafeInteger(span?.start) ? span.start : -1
    if (!span) {
      const idx = nodes.indexOf(seq)
      if (idx === -1) throwSpanMiss(session, seq, args, messageId)
      const startPos = roundStartIndex(nodes, idx, (s) => isRoundBoundary(eventAt(session, s)))
      promptSeq = nodes[startPos]
      if (!isRoundBoundary(eventAt(session, promptSeq))) {
        throw editorError('no-prompt', 'No user message starts this turn; cannot rewrite the reply.')
      }
      span = roundSpanFrom(session, promptSeq)
    }
    await assertEditFits(session, span, args)
    if (!span) throwSpanMiss(session, seq, args, messageId)
    // The editor lists **every block of the whole round** (each step's reasoning / text / tool-call);
    // the host rebuilds on the same basis: every assistant/message in the interval, content concatenated
    // in ascending seq order. Taking only the target message's content would make "delete one specific
    // tool call" inexpressible (that message often carries only one reasoning block + one text block).
    const turnContent = []
    let lastAssistant = null
    const spanSeqs = Array.isArray(span.shadowedSeqs) ? span.shadowedSeqs : []
    for (const s of spanSeqs) {
      const e = eventAt(session, s)
      if (e?.type !== 'assistant/message') continue
      const content = Array.isArray(e?.data?.message?.content) ? e.data.message.content : []
      for (const block of content) turnContent.push(block)
      lastAssistant = e
    }
    const originalContent = turnContent.length > 0
      ? turnContent
      : (Array.isArray(message?.content) ? message.content : [])
    // If the whole round changed after the editor was opened, the block counts won't match ⇒ keeping by
    // index would keep the wrong blocks.
    if (Number.isSafeInteger(args?.blockCount) && args.blockCount !== originalContent.length) {
      throw editorError(
        'reply-stale',
        'The reply changed since the editor was opened; reopen the editor and try again.',
      )
    }
    const built = buildReplyContent(args?.items, originalContent)
    if (built.ok !== true) throw editorError('bad-reply-items', built.error)
    // Carrier content = the round question's **original content blocks** (verbatim, not a text summary).
    const promptEvent = eventAt(session, promptSeq)
    if (!isRoundBoundary(promptEvent)) {
      throw editorError('no-prompt', 'No user message starts this turn; cannot rewrite the reply.')
    }
    const promptContent = Array.isArray(promptEvent?.data?.content) ? promptEvent.data.content : []
    if (promptContent.length === 0) {
      throw editorError('no-prompt', 'The prompt that starts this turn carries no content.')
    }
    // The old turn/step are kept in the request shape for compatibility, but writeReplyRewrite now
    // derives fresh legal V4 turn/step coordinates from the live log tail (assistant/message must
    // sit inside an open turn+step; reusing the shadowed round's closed coordinates made the log
    // fail the next host load).
    const sourceEvent = lastAssistant ?? event
    const turn = normaliseTurnStep(sourceEvent?.data?.turn)
    const step = normaliseTurnStep(sourceEvent?.data?.step)
    if (turn === null || step === null) {
      throw editorError('bad-request', 'This reply carries no turn/step; cannot rewrite it.')
    }
    const written = await writeReplyRewrite(session, span, {
      op: 'reply-rewrite',
      targetSeq: promptSeq,
      promptContent,
      replyContent: built.content,
      turn,
      step,
      confirmLargeSpan: args?.confirmLargeSpan === true,
    })
    await flushSafely(session)
    notifyBoundary('reply-rewrite', session, span, written.carrier, '')
    return {
      op: 'reply-rewrite',
      messageId,
      seq,
      promptSeq,
      carrierSeq: Number.isSafeInteger(written?.carrier?.seq) ? written.carrier.seq : null,
      replySeq: Number.isSafeInteger(written?.reply?.seq) ? written.reply.seq : null,
      blocks: built.content.length,
      shadowed: span.shadowedSeqs.length,
    }
  })

  /**
   * Undo a deletion (restore display): append **one** "cancel marker" `user/message` that cancels an
   * existing marker's hiding effect. append-only: existing log lines (two-segment markers / shadowed
   * nodes) are **not touched by a single byte**, and no second-segment audit is written either (see the
   * "undo deletion (unhide)" block in the file header for shape and rationale).
   *
   * Target resolution: `args.markerSeq` first (the `data.seq` on the client's marker node), otherwise
   * `args.markerId`. The target must be **this plugin's marker carrier** (`isCarrierMarkerEvent`:
   * user/message + valid replace interval + this plugin's id) ⇒ only markers we wrote ourselves are
   * recognized; compaction checkpoints / official compression segments are not.
   *
   * Idempotent: if the same marker is already cancelled (the log already holds a cancel marker with
   * `cancels === <that marker seq>`) ⇒ **no second line is written**; returns `{ alreadyCancelled: true }`
   * plus the existing line's seq. Repeated clicks / repeated calls therefore never pile up cancel lines
   * (and even if they did it would be **harmless**: the client unions them as a set — just one extra
   * trace line).
   *
   * Write validation: reuses the existing marker write-validation path (`hooks.validateMarker`, formal
   * assembly = lib/prewrite-guard.js's full contract validation); the envelope carries **no seq** (the
   * prewriter assigns it from the log tail; a forged seq would be judged E2/S6/S8 triple, see
   * test/marker-append-seq.test.js).
   *
   * No `ensureIdle`: a cancel marker is a **single-segment append** (no two-segment marker token-meter
   * step pairing constraint) and needs no round boundary; interrupting the user's running round for one
   * "restore display" would be an overreaction. It writes as usual while the session is running, but
   * leaves one log line (visible, not silent).
   */
  const unhide = op(async (args) => {
    const sessionId = String(args?.sessionId ?? '')
    const session = requireSession(sessionId)
    const events = sessionEvents(session)
    const wantSeq = Number(args?.markerSeq)
    const wantId = typeof args?.markerId === 'string' ? args.markerId : ''
    if ((!Number.isSafeInteger(wantSeq) || wantSeq < 0) && wantId === '') {
      throw editorError('bad-request', 'unhide needs markerSeq (integer) or markerId (non-empty string)')
    }
    let target
    if (Number.isSafeInteger(wantSeq) && wantSeq >= 0) {
      target = eventAt(session, wantSeq)
    } else {
      for (let i = events.length - 1; i >= 0; i--) {
        const event = events[i]
        if (event?.type === 'user/message' && String(event.data?.id ?? '') === wantId) { target = event; break }
      }
    }
    if (!target) {
      throw editorError('marker-not-found', '未找到该删除/编辑标记(可能已不在会话日志里)',
        { markerSeq: Number.isSafeInteger(wantSeq) ? wantSeq : -1, markerId: wantId })
    }
    // A cancel marker cannot cancel itself — checked **before** the carrier shape, otherwise the error
    // code would land on marker-not-found (a cancel marker is a single-segment append and was never a
    // replace carrier), giving the user the wrong reason.
    if (target.type === 'user/message' && target.data?.op === UNHIDE_OP) {
      throw editorError('marker-not-cancellable', '该标记本身已经是「撤销删除」标记,不能再取消', { markerSeq: target.seq })
    }
    if (!isCarrierMarkerEvent(target)) {
      throw editorError('marker-not-found',
        'unhide 只取消本插件的删除/编辑标记(两段结构的第 2 段);该 seq 不是 marker 载体',
        { markerSeq: target.seq })
    }
    const targetOp = markerOpOfMarkerId(target.data?.id)
    if (targetOp === 'reply-rewrite') {
      throw editorError(
        'marker-not-restorable',
        '该标记来自「改写回复」:它后面还跟着重写 assistant 回复与 step/turn 信封，不能作为普通删除标记撤销。请用回滚/重新编辑。',
        { markerSeq: target.seq },
      )
    }
    // Idempotent: a cancel marker for the same target already exists ⇒ return the existing one directly
    // (zero writes).
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      if (event?.type !== 'user/message' || event.data?.op !== UNHIDE_OP) continue
      if (Number(event.data?.cancels) !== Number(target.seq)) continue
      return {
        op: UNHIDE_OP,
        markerSeq: target.seq,
        markerId: String(target.data?.id ?? ''),
        markerOp: targetOp,
        cancelSeq: event.seq,
        cancels: target.seq,
        alreadyCancelled: true,
        shadowed: 0,
      }
    }
    const model = lastModelSource(session)
    if (!model) {
      throw editorError(
        'no-model-header',
        'This session has no model header yet; send at least one message before cancelling a marker.',
      )
    }
    const data = {
      role: 'user',
      id: editorId(UNHIDE_OP),
      op: UNHIDE_OP,
      cancels: Number(target.seq),
      content: [{ type: 'text', text: UNHIDE_TRACE_TEXT }],
      source: { kind: 'model', provider: model.provider, model: model.model },
    }
    // Same validation path as marker writes (envelope carries no seq; phase defaults to full contract
    // validation).
    if (typeof hooks?.validateMarker === 'function') {
      await hooks.validateMarker(session, { type: 'user/message', data, surfaceOp: 'append' })
    }
    if (session?.isRunning === true) {
      log(`simple-chat-edit: unhide 在会话运行中写入取消标记(单段追加,无轮边界约束)`)
    }
    const event = session.append('user/message', data, { surfaceOp: 'append' })
    await flushSafely(session)
    return {
      op: UNHIDE_OP,
      markerSeq: target.seq,
      markerId: String(target.data?.id ?? ''),
      markerOp: targetOp,
      cancelSeq: event.seq,
      cancels: target.seq,
      alreadyCancelled: false,
      shadowed: 0,
    }
  })

  /* ═══════════════════════════════════════════════════════════════════════════
   * Original-text reclaim (reclaim / recallIndex) — the in-plugin alternative to "after a deletion, the
   * original text is only reachable through offline tools": two ops, split read/write as follows (hard
   * requirement; the code comments are the semantic explanation):
   *   · Read = **zero-write enumeration** (`recallIndex`): enumerates every deletion/replacement
   *     (replace) interval in the session log — "which deletion shadowed this message, which shadowed
   *     original-text seqs are involved, where the original text is". Zero writes throughout (no append,
   *     no flush, no state changes); the single source of truth for interval resolution lives in
   *     lib/recall-index.js (pure functions); read events come from the injected read-file chain
   *     (hooks.readEvents, production = dshAdapter reading the full session file), falling back to the
   *     host's in-memory view when absent and labeling that honestly.
   *   · Write = **append a new copy, never touch the original** (`reclaim`): appends the target
   *     interval's shadowed original text as a human-readable copy / restore marker (single-segment
   *     `user/message` + `surfaceOp:'append'`, the same carrier shape as the unhide cancel marker).
   *     Zero deletions, zero modifications, zero reordering — the existing lines of shadowed original
   *     text and two-segment markers are not touched by a single byte; new content lands only at the log
   *     tail ⇒ revertible (just ignore / dispose of the copy; the original can always be recovered
   *     through the unshadow path). Disk writes go through the injected
   *     `hooks.writeRestoreCopy` (lib/adapter/dsh-writer.js, reusing the existing writer: pre-write
   *     validateMarker contract validation + a persistent append gate that refuses writes while running;
   *     the two-segment path's paired-audit discipline is preserved as-is — this write does not write
   *     the first-segment claim; see that method's comments for details).
   *   · The op segment is named `reclaim` (reclaim): not a fold ⇒ the auto-collapse default-off gate
   *     (AUTOFOLD_HARD_DISABLED + isAutoFoldSource only checks op='fold') can never trigger.
   * ═══════════════════════════════════════════════════════════════════════════ */

  /** Op name for original-text reclaim writes (same name in the harness simpleChatEdit.reclaim / HTTP
   * route segment; written into data.op). */
  const RECLAIM_OP = 'reclaim'

  /**
   * Event source shared by interval enumeration and reclaim: the injected read-file chain
   * (hooks.readEvents) first; falls back to the host's in-memory event view when absent or failed
   * (possibly windowed ⇒ the result labels eventsSource honestly).
   */
  async function fullEventsOf(sessionId, session) {
    const reader = hooks?.readEvents
    if (typeof reader === 'function') {
      try {
        const list = await reader(sessionId)
        if (Array.isArray(list) && list.length > 0) return { events: list, source: 'file' }
      } catch (error) {
        log(`simple-chat-edit: 读文件链失败,回落内存事件视图(recallIndex/reclaim): ${String(error?.message ?? error)}`)
      }
    }
    return { events: sessionEvents(session), source: 'memory' }
  }

  /** Existing reclaim copy (data.op='reclaim' with a matching restores value) ⇒ returns that event if present. */
  function findExistingReclaim(list, recallSeq) {
    if (!Array.isArray(list)) return null
    for (const event of list) {
      if (event?.type !== 'user/message' || event?.data?.op !== RECLAIM_OP) continue
      if (Number(event?.data?.restores) === Number(recallSeq)) return event
    }
    return null
  }

  /**
   * Deletion/replacement interval enumeration (read = zero-write): lists every replace shadow interval
   * (entry shape in lib/recall-index.js) and answers by `seq`/`messageId` "was this message deleted, by
   * which shadow, and where is the original text (the original text still sits on the same seqs in the
   * log)". This op writes nothing.
   */
  const recallIndex = op(async (args) => {
    const sessionId = String(args?.sessionId ?? '')
    const session = requireSession(sessionId)
    const { events, source } = await fullEventsOf(sessionId, session)
    const index = buildRecallIndex(events, { sessionId })
    let query = null
    const hasSeq = Number.isSafeInteger(Number(args?.seq)) && Number(args?.seq) >= 0
    const hasMessageId = typeof args?.messageId === 'string' && args.messageId.length > 0
    if (hasSeq || hasMessageId) {
      let seq = hasSeq ? Number(args.seq) : -1
      if (seq === -1) {
        const wanted = String(args.messageId)
        for (const event of events) {
          const id = event?.type === 'user/message'
            ? event?.data?.id
            : event?.type === 'assistant/message' ? event?.data?.message?.id : undefined
          if (typeof id === 'string' && id === wanted) { seq = event.seq; break }
        }
      }
      if (seq === -1) {
        throw editorError('message-not-found', TARGET_NOT_FOUND_MESSAGE, { messageId: String(args?.messageId ?? '') })
      }
      let event = null
      for (const candidate of events) {
        if (candidate?.seq === seq) { event = candidate; break }
      }
      query = {
        seq,
        recalled: recallOf(index, seq) !== null,
        by: recallOf(index, seq),
        intervals: recallsOf(index, seq),
        original: {
          seq,
          type: event?.type ?? null,
          present: event !== null,
          text: event ? eventReadableText(event) : '',
        },
      }
    }
    return {
      op: 'recallIndex',
      sessionId,
      eventsSource: source,
      events: events.length,
      intervals: index.intervals,
      shadowedSeqs: index.shadowedSeqs,
      query,
    }
  })

  /**
   * Original-text reclaim (write = append a single-segment readable copy / restore marker): **appends**
   * the original text shadowed by the target deletion/replacement interval as a human-readable copy into
   * a new event; zero deletions, zero modifications, zero reordering (the original is untouched; only
   * new lines at the tail). Target resolution, three ways: markerSeq (carrier seq) / markerId (carrier
   * data.id) / seq (the shadowed original message's seq ⇒ take the most recent interval that shadowed
   * it). Idempotent: a reclaim copy already exists for the same marker ⇒ zero writes, returns
   * alreadyReclaimed. In-flight-turn gate (same criterion as unshadow): refuses while the session is
   * replying / has queued turns, with an actionable reason.
   */
  const reclaim = op(async (args) => {
    const sessionId = String(args?.sessionId ?? '')
    const session = requireSession(sessionId)
    const wantMarkerSeq = Number(args?.markerSeq)
    const wantId = typeof args?.markerId === 'string' ? args.markerId : ''
    const wantSeq = Number(args?.seq)
    const hasMarker = (Number.isSafeInteger(wantMarkerSeq) && wantMarkerSeq >= 0) || wantId !== ''
    const hasSeq = Number.isSafeInteger(wantSeq) && wantSeq >= 0
    if (!hasMarker && !hasSeq) {
      throw editorError('bad-request', 'reclaim needs markerSeq, markerId or seq (the shadowed message)')
    }
    const { events, source } = await fullEventsOf(sessionId, session)
    const index = buildRecallIndex(events, { sessionId })
    let entry
    if (hasMarker) {
      entry = intervalForMarker(index, { markerSeq: wantMarkerSeq, markerId: wantId })
      if (!entry) {
        throw editorError('marker-not-found', '未找到该删除/替换标记(可能已不在会话日志里)',
          { markerSeq: Number.isSafeInteger(wantMarkerSeq) ? wantMarkerSeq : -1, markerId: wantId })
      }
    } else {
      entry = recallOf(index, wantSeq)
      if (!entry) {
        throw editorError('message-not-recalled', `seq=${wantSeq} 的消息没有被任何删除/替换遮蔽,没有可回收的原文`, { seq: wantSeq })
      }
    }
    // Idempotent (zero writes): a reclaim copy already exists for the same marker ⇒ return the existing
    // one.
    const existing = findExistingReclaim(events, entry.recallSeq) ?? findExistingReclaim(sessionEvents(session), entry.recallSeq)
    if (existing) {
      return {
        op: RECLAIM_OP,
        restores: entry.recallSeq,
        markerId: entry.markerId,
        sourceSeqs: entry.targetSeqs,
        reclaimSeq: existing.seq,
        alreadyReclaimed: true,
        appended: false,
        shadowed: 0,
        eventsSource: source,
      }
    }
    // The copy text is based on **the full events** (the in-memory view may be windowed and cannot fetch
    // the whole original).
    const text = reclaimCopyText(events, entry)
    if (text.trim() === '') {
      throw editorError('no-text', '该区间没有可读原文(回收副本为空,未写入)', { restores: entry.recallSeq })
    }
    // In-flight-turn gate (same reason as unshadow): an in-flight turn would write to disk concurrently
    // with this write.
    const inFlight = sessionInFlightReason(session, agents?.get?.(sessionId))
    if (inFlight !== '') {
      const detail = inFlight === 'stopping-reply'
        ? '该会话的回复正在收尾(stopping)'
        : inFlight === 'queued-turn'
          ? '该会话还有排队中的轮次(inbox 未清空)'
          : '该会话正在回复(轮次进行中)'
      throw editorError(
        'session-running',
        `${detail}——请先停止当前回复(点会话里的停止按钮/等它停稳)再回收原文;在飞轮次会与本次追加并发`,
        { sessionId, restores: entry.recallSeq, reason: inFlight },
      )
    }
    const writer = hooks?.writeRestoreCopy
    if (typeof writer !== 'function') {
      throw editorError('writer-unavailable', 'No restore-copy writer (adapter) is wired; cannot append the reclaimed copy.')
    }
    const written = await writer(session, {
      op: RECLAIM_OP,
      restores: entry.recallSeq,
      sourceSeqs: entry.targetSeqs,
      content: [{ type: 'text', text }],
    })
    await flushSafely(session)
    if (!Number.isSafeInteger(written?.seq) || written.seq < 0) {
      throw editorError('marker-write-failed', '回收副本写入后未拿到合法 seq(副本事件形状异常)', { restores: entry.recallSeq })
    }
    return {
      op: RECLAIM_OP,
      restores: entry.recallSeq,
      markerId: entry.markerId,
      sourceSeqs: entry.targetSeqs,
      reclaimSeq: written.seq,
      alreadyReclaimed: false,
      appended: true,
      shadowed: 0,
      eventsSource: source,
    }
  })

  /**
   * True restore (log-level shadow revocation, 0.4.126) — the second alternative operation alongside
   * `unhide`.
   *
   * `unhide` only restores **display** (a single-segment append cancel marker; the model surface is
   * unchanged, `target-shadowed` as before); `unshadow` neutralizes the target marker's **two segments**
   * in place at the log level ⇒ the interval returns to the model surface ⇒ the edit/resend/delete
   * entries come back to life. For why only the log can be rewritten instead of appending events, see the
   * "true restore (unshadow)" block in the file header for the verbatim kernel basis.
   *
   * Target resolution: `args.markerSeq` first (the `data.seq` on the client's marker node), otherwise
   * `args.markerId`; must be **this plugin's marker carrier** (`isCarrierMarkerEvent`) or **already
   * neutralized** (idempotent ⇒ zero writes).
   *
   * Safety gates (hard; all before the write; any one failing ⇒ refuse and give a readable reason):
   *   ① session-file locating (injection surface `hooks.sessionFileFor`);
   *   ② fold rehearsal + interval-return-to-surface proof (in-engine; re-shadowed by a later replace ⇒
   *     refuse);
   *   ③ `lsof` shows no holders (in-engine; lsof unavailable ⇒ fail-closed);
   *   ④ the target has **no in-flight turns** — running (session is running) / stopping (reply is
   *     finishing) / inbox has queued (see sessionInFlightReason) ⇒ refuse, with the reason giving an
   *     actionable action ("stop the current reply first, then restore"). This is the **only**
   *     session-state refusal reason: the currently active session is no longer a refusal reason (no
   *     standalone refusal based on `args.currentSessionId === sessionId`) — the button lives right
   *     inside that session, and requiring a switch-away would make the entry unreachable; the
   *     host-memory/disk divergence caused by rewriting a session in use is caught by the engine's
   *     post-write verification + the client's local "truly restored" view ledger.
   * Idempotent: already neutralized ⇒ `alreadyRestored:true` + `zeroWrite:true` (zero writes).
   * ⛔ No events are appended (appending would fight the "neutralize" semantics and would also lose the
   * idempotent zero-write guarantee) — the two neutralized lines themselves are the persistent trace
   * (data.id / data.op / seq all preserved).
   *
   * Post-write "needs re-read" signal (the only channel visible to the client on the spot; the platform
   * has no official re-read interface): in the result
   * `reread = { required, sessionId, reason:'log-rewritten', neutralizedSeqs, markerId }`. The client
   * uses it to (a) record the marker into the local ledger ⇒ the session view **on this frame** no
   * longer injects hiding CSS / no longer suppresses action rows, and (b) try its best to call the
   * official client session surface's `resync()`. The verbatim basis and boundaries of the platform
   * investigation are written in lib/client.js's "true restore: needs re-read signal" block. After a
   * successful write the host **must** bring the fact "disk changed, memory not re-read" back to the
   * client with the result (no silence allowed).
   */
  const unshadow = op(async (args) => {
    const sessionId = String(args?.sessionId ?? '')
    const session = requireSession(sessionId)
    const events = sessionEvents(session)
    const wantSeq = Number(args?.markerSeq)
    const wantId = typeof args?.markerId === 'string' ? args.markerId : ''
    if ((!Number.isSafeInteger(wantSeq) || wantSeq < 0) && wantId === '') {
      throw editorError('bad-request', 'unshadow needs markerSeq (integer) or markerId (non-empty string)')
    }
    let target
    if (Number.isSafeInteger(wantSeq) && wantSeq >= 0) {
      target = eventAt(session, wantSeq)
    } else {
      for (let i = events.length - 1; i >= 0; i--) {
        const event = events[i]
        const id = String(event?.data?.id ?? event?.data?.message?.id ?? '')
        if (id === wantId) { target = event; break }
      }
    }
    if (!target) {
      throw editorError('marker-not-found', '未找到该删除/编辑标记(可能已不在会话日志里)',
        { markerSeq: Number.isSafeInteger(wantSeq) ? wantSeq : -1, markerId: wantId })
    }
    if (target.type === 'user/message' && target.data?.op === UNHIDE_OP) {
      throw editorError('marker-not-cancellable', '该标记本身是「撤销删除」标记(单段 append,没有遮蔽区间),没有可真正恢复的内容', { markerSeq: target.seq })
    }
    const already = isNeutralizedMarkerEvent(target)
    if (!already && !isCarrierMarkerEvent(target)) {
      throw editorError('marker-not-found',
        'unshadow 只恢复本插件的删除/编辑标记(两段结构的第 2 段);该 seq 既不是 marker 载体也不是已恢复态',
        { markerSeq: target.seq })
    }
    const targetOp = markerOpOfMarkerId(String(target.data?.id ?? ''))
    if (!already && targetOp === '') {
      throw editorError('marker-not-found', 'unshadow 只恢复本插件写的标记(id 前缀不属于本插件)', { markerSeq: target.seq })
    }
    if (!already && targetOp === 'reply-rewrite') {
      throw editorError(
        'marker-not-restorable',
        '该标记来自「改写回复」:它后面还跟着重写 assistant 回复与 step/turn 信封,单独中和载体+审计会留下孤儿回复。请用回滚/重新编辑,不能做日志级真正恢复。',
        { markerSeq: target.seq },
      )
    }
    if (typeof hooks?.trueRestore !== 'function') {
      throw editorError('unshadow-unavailable',
        '当前宿主没有装配「真正恢复」(日志层面撤销)能力——该能力需要注入 trueRestore(见 lib/index.js 装配)', { markerSeq: target.seq })
    }
    if (typeof hooks?.sessionFileFor !== 'function') {
      throw editorError('unshadow-unavailable', '当前宿主没有注入会话文件定位面(sessionFileFor)', { markerSeq: target.seq })
    }
    const file = await hooks.sessionFileFor(sessionId)
    if (typeof file !== 'string' || file.length === 0) {
      throw editorError('session-file-not-found', `找不到会话 ${sessionId} 的日志文件(无法做日志层面恢复)`, { sessionId })
    }
    // Provenance (audit seq / shadowed set) is based on **the disk**: the in-memory view may have had its
    // top-level provenance stripped by the event pipeline — the engine derives it from disk itself; here
    // we only pass down the copy obtainable from memory as a hint.
    const cited = Array.isArray(target.sourceEventSeqs) ? target.sourceEventSeqs : []
    const auditHint = Number.isSafeInteger(cited[0]) ? cited[0] : null
    // In-flight-turn gate (the only session-state gate; rules and reasons in sessionInFlightReason's
    // comments). Placed on the op side for **direct refusal**: ① the reason copy comes from the business
    // layer (actionable, same source as the client's copy); ② the engine is never called (not even a disk
    // read, zero side effects); ③ the same-named gate on the engine side (lib/rollback.js's
    // session-running) is kept as the **last line of defense** against direct engine calls bypassing the
    // op.
    const inFlight = sessionInFlightReason(session, agents?.get?.(sessionId))
    if (inFlight !== '') {
      const detail = inFlight === 'stopping-reply'
        ? '该会话的回复正在收尾(stopping)'
        : inFlight === 'queued-turn'
          ? '该会话还有排队中的轮次(inbox 未清空)'
          : '该会话正在回复(轮次进行中)'
      throw editorError(
        'session-running',
        `${detail}——请先停止当前回复(点会话里的停止按钮/等它停稳)再执行「真正恢复」;在飞轮次会与本工具的日志改写并发,追加可能丢失`,
        { sessionId, markerSeq: target.seq, reason: inFlight },
      )
    }
    const result = await hooks.trueRestore({
      file,
      carrierSeq: target.seq,
      auditSeq: auditHint,
      shadowedSeqs: cited.length > 1 ? cited.slice(1) : [],
      markerId: String(target.data?.id ?? ''),
      sessionId,
      running: false,
      runningReason: '',
      dryRun: args?.dryRun === true,
    })
    const written = result?.alreadyRestored !== true && result?.dryRun !== true
    if (written) {
      // The platform has no official "session log re-read / cache invalidation" interface (verbatim
      // basis in lib/client.js's "true restore: needs re-read signal" block): the host's in-memory log
      // is still old at this moment, the disk is already in the neutralized state. Say so honestly, and
      // hand "needs re-read" to the client as a structured signal (the client uses it for a local
      // correction of the session view + trying its best to call the official resync); manual
      // refresh/reopen is still the last fallback.
      log(`simple-chat-edit: unshadow 已改写会话日志(${file});宿主内存视图未重读 ⇒ 已下发 reread 信号,需重开该会话/刷新页面才看到恢复后的内容(marker seq ${target.seq}${result?.auditSeq !== null && result?.auditSeq !== undefined ? ` / 审计 ${result.auditSeq}` : ''})`)
    }
    const neutralizedSeqs = [
      target.seq,
      ...(Number.isSafeInteger(result?.auditSeq) ? [result.auditSeq] : []),
    ]
    return {
      op: UNSHADOW_OP,
      markerSeq: target.seq,
      markerId: String(target.data?.id ?? ''),
      markerOp: targetOp,
      alreadyRestored: result?.alreadyRestored === true,
      zeroWrite: result?.zeroWrite === true,
      dryRun: result?.dryRun === true,
      reloadRequired: written,
      // "Needs re-read" signal (the only channel visible to the client on the spot; boundaries in the op
      // doc and lib/client.js): also carried on alreadyRestored — the disk is already in the neutralized
      // state, the UI may still show the old view, and the client's local ledger must be updated too.
      reread: result?.dryRun === true ? null : {
        required: written || result?.alreadyRestored === true,
        sessionId,
        reason: 'log-rewritten',
        alreadyRestored: result?.alreadyRestored === true,
        neutralizedSeqs,
        markerId: String(target.data?.id ?? ''),
      },
      file: result?.file ?? file,
      backupPath: result?.backupPath ?? null,
      auditSeq: result?.auditSeq ?? auditHint,
      neutralizedSeqs,
      shadowed: result?.surface?.shadowedTotal ?? 0,
      restored: result?.surface?.restored ?? 0,
      stillHidden: result?.surface?.stillHidden ?? [],
      surface: result?.surface ?? null,
      frames: result?.frames ?? null,
      verify: result?.verify ?? null,
    }
  })

  return {
    recall: (args) => recall(args),
    editAndResend: (args) => editAndResend(args),
    regenerate: (args) => regenerate(args),
    deleteMessage: (args) => deleteMessage(args),
    rewriteReply: (args) => rewriteReply(args),
    unhide: (args) => unhide(args),
    unshadow: (args) => unshadow(args),
    recallIndex: (args) => recallIndex(args),
    reclaim: (args) => reclaim(args),
  }
}
