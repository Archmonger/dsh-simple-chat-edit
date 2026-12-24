/**
 * dsh-simple-chat-edit — Client plugin entry (published form).
 *
 * Adds to the Web conversation view:
 *  1. an action strip on assistant replies ("Delete" / "Regenerate") via the
 *     `conversation.chat.assistant-actions` list seat,
 *  2. an action row under every user message ("Edit" / "Delete") with an inline
 *     editor; after a delete the deleted text is echoed into the composer,
 *  3. a `recall-marker` node that HIDES every shadowed message row from the
 *     flow (CSS `data-chat-anchor-key` rules) and renders a notice row with an
 *     optional "original input" comparison block,
 *  4. two preference toggles under Settings → General (original-input
 *     comparison row, fresh-start editing) backed by localStorage.
 *
 * Operations reach the Host through the same-origin route
 * `/api/plugins/simple-chat-edit/*` registered by the Host half.
 */
import { Component, createElement, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
const codeKeyOf = (sessionId) => String(sessionId ?? '')
// Sidebar "one name per conversation": the display label is the session's single
// canonical code (never a second name for the same conversation). These two
// primitives are the client-side half of that rule; the host half is the
// `badgeMap` / `titleMap` ops in lib/index.js.
const dedupeCodeText = (text) => String(text ?? '')
const oneCodePerSession = (entries) => new Map((Array.isArray(entries) ? entries : []).map((entry, index) => [`${entry?.sessionId ?? index}`, entry]))
import { AUDIT_CONTEXT_KIND, auditContextDefinition, carrierShadowedSeqs, carrierTargetSeq, isCarrierMarkerEvent, shadowedSeqsOfAudit, spanRangeOf } from './marker-carrier.js'
import { isCompactCheckpointSource as isCompactCheckpoint, isReplacementSurfaceEvent } from './version-index.js'
import { CSS, STYLE_ID } from './client-css.js'
import { buildZip } from './zip-store.js'
import { en, isReopenBlocked, opFailureText, rollbackFailureText, zh } from './client-i18n.js'
import { configStore } from './client-config.js'

// The i18n surface stays part of this module's public exports even though the
// dictionaries now live in lib/client-i18n.js (published per-file byte limit).
export { en, isReopenBlocked, opFailureText, rollbackFailureText, zh }


export const name = 'dsh-simple-chat-edit'
// ⚠️ List ONLY client services that **actually exist on the new base**. The old name
//    `conversationEvents` (served by the removed `@deepseek-ai/dsh-client-runtime`) is
//    **gone** — keeping a non-existent service name in inject makes this plugin never
//    ready, failing the entire renderer boot (measured; the official community-market
//    self-check also defines "still requesting that old runtime" as an **instant error**).
//    The read side looks up `uiConversation → conversationEvents` defensively inside apply.
export const inject = ['slots', 'locale']

const NS = 'simple-chat-edit'
const ROUTE_BASE = '/api/plugins/simple-chat-edit'
/** Retired route prefix, kept ONLY as a 404 fallback so a pre-rename Host still serves us. */
const LEGACY_ROUTE_BASE = '/api/plugins/retrace'
const MARKER_PREFIX = 'retrace'
/**
 * Every marker-id prefix this build can recognise. `MARKER_PREFIX` is the
 * prefix NEW markers are written with; the rest are LEGACY prefixes produced
 * by earlier plugin names (dsh-message-editor). RENAME RULE: when the plugin
 * changes its identity again, keep the old prefix in this list (and in
 * LEGACY_MARKER_PREFIXES) so markers written under the previous name keep
 * rendering — recognition must never be broken by a rename.
 */
const MARKER_PREFIXES = [MARKER_PREFIX, 'message-editor']
/**
 * Legacy prefixes whose markers are treated as annotations only: the notice
 * and the "original input" reference render, but their shadowed ranges are
 * NEVER hidden. Rationale: a marker written by an older plugin name may not
 * match this build's edit semantics; hiding content based on it would
 * silently re-hide conversations the user already sees. Renames must ADD the
 * retired prefix here (soft-compat: renamed-era markers become annotations,
 * so a rename can never hide previously visible content).
 */
const LEGACY_MARKER_PREFIXES = ['message-editor']
/** Recognise any marker id this build can interpret, current or legacy. */
function isMarkerId(id) {
  return typeof id === 'string' && MARKER_PREFIXES.some((p) => id.startsWith(`${p}-`))
}
/** Whether a marker id was written under a legacy (renamed-away) prefix. */
function isLegacyMarkerId(id) {
  return typeof id === 'string' && LEGACY_MARKER_PREFIXES.some((p) => id.startsWith(`${p}-`))
}

// zh/en dictionaries + operation-failure copy: ./client-i18n.js (split out for
// the published per-file byte limit; imported and re-exported at the top).
// Preferences (storage, bounds, migration, cross-tab sync): ./client-config.js.

// ---------------------------------------------------------------------------
// Durable-surface helpers (mirror of @deepseek-ai/dsh-session/surface).
// ---------------------------------------------------------------------------
// Surface detection (whether an event is a replacement surface event) no longer keeps its own
// vocabulary here: it uses `isReplacementSurfaceEvent` from lib/version-index.js (its 5-type
// vocabulary is checked type-by-type against the kernel's `SURFACE_EVENT_TYPES`; see
// test/session-v4-vocab.test.js). The old local 3-type table missed system/developer replaces.

/**
 * "Cancel marker" (undo delete, 0.4.124) detection — does **NOT require surfaceOp replace**.
 *
 * Why the `isReplacementSurfaceEvent`/`isCarrierMarkerEvent` rules cannot be reused:
 *  · a cancel marker is a **single-segment append** (`surfaceOp:'append'`), not the 2nd segment
 *    of a two-segment structure;
 *  · more importantly the **read side must survive the pipeline**: the official event pipeline
 *    may strip/truncate top-level provenance (same phenomenon registered in marker-carrier.js);
 *    a surfaceOp-shaped rule would leave **no node** once stripped ⇒ the hide would never be
 *    cancelled (the marker-never-entered-snapshot failure path hide-miss catches since 0.4.123).
 * Hence the rule = `user/message` + this plugin's marker id + `data.op === 'unhide'`
 * (writer shape: the UNHIDE_* constants in lib/host-core.js; own id prefix, restore not reused).
 */
function isUnhideMarkerEvent(event) {
  return event?.type === 'user/message'
    && event.data?.op === 'unhide'
    // The prefix must be an **unhide segment** (not "any marker id"): data carrying op:'unhide'
    // on `retrace-recall-x` does NOT count as a cancel marker — otherwise one corrupted/forged
    // row could cancel someone else's hide.
    && markerOpFromId(String(event.data?.id ?? '')) === 'unhide'
}

/**
 * The target a cancel marker points at (**lenient on the read side**): `cancels` as a number =
 * the carrier seq of the cancelled marker; a string = marker id (the writer takes the seq, see
 * host-core; ids are accepted too, so hand-repaired logs stay valid); the normalized
 * `{seqs, ids}` shape from `start()` is also accepted (node data carries that shape).
 * @returns {{seqs:number[], ids:string[]}}
 */
function cancelsOf(event) {
  const raw = event?.data?.cancels
  if (Number.isSafeInteger(raw) && raw >= 0) return { seqs: [raw], ids: [] }
  if (typeof raw === 'string' && raw.length > 0) return { seqs: [], ids: [raw] }
  const list = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === 'object' ? [...(raw.seqs ?? []), ...(raw.ids ?? [])] : [])
  const seqs = []
  const ids = []
  for (const item of list) {
    if (Number.isSafeInteger(item) && item >= 0) seqs.push(item)
    else if (typeof item === 'string' && item.length > 0) ids.push(item)
  }
  return { seqs, ids }
}

// ---------------------------------------------------------------------------
// Wire call
// ---------------------------------------------------------------------------
// The published client calls the same-origin HTTP route registered by the Host
// half (`/api/plugins/simple-chat-edit/*`). The generated dynamic entries were removed in
// this hard fork, so the HTTP route is the only transport.
let wire = null

/**
 * Canonical session badge cache — the ONLY source for the client's **synchronous render path**.
 *
 * Why the client cannot compute it itself: the client side only has the FNV fallback module
 * `badge.js`, and those values are **not the same** as the host's canonical codes (table +
 * resolver) — banner via FNV vs read-point view via the host op would show two codes for the
 * same session. This map is filled once by the host op `badgeMap`; on a miss it returns the
 * empty string (the caller shows a placeholder) and **never falls back to FNV**.
 */
const badgeBySession = new Map()
/**
 * Dedupe key = normalized uuid (single implementation, shared with
 * `lib/identity/dedupe.js#codeKeyOf`): the `session-<uuid>` and bare-uuid forms of the same
 * session fold into the same key.
 */
const badgeKeyOf = (id) => codeKeyOf(id)
/** Sidebar injection-layer rescan hook (unwired = no-op). See the wiring site and the side-effect call sites in apply. */
let refreshSidebarBadges = () => {}
function rememberBadge(sessionId, badge) {
  if (typeof badge !== 'string' || badge === '') return
  const key = badgeKeyOf(sessionId)
  if (key === '') return
  badgeBySession.set(key, badge)
}
function canonicalBadgeOf(sessionId) {
  const hit = badgeBySession.get(badgeKeyOf(sessionId))
  return typeof hit === 'string' ? hit : ''
}

/**
 * Fetch under the current route prefix, falling back to the retired `retrace`
 * prefix on 404 so a pre-rename Host (which only serves `/api/plugins/retrace`)
 * still answers. A genuine unknown-op 404 on a current Host simply retries the
 * retired prefix once and surfaces the same error.
 */
function pluginRouteFetch(suffix, init) {
  return fetch(`${ROUTE_BASE}${suffix}`, init).then((res) => {
    if (res.status !== 404) return res
    return fetch(`${LEGACY_ROUTE_BASE}${suffix}`, init)
  })
}

function callOp(op, payload) {
  if (typeof wire === 'function') return wire(op, payload)
  return pluginRouteFetch(`/${op}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...simpleChatEditConfigHeaders() },
    body: JSON.stringify(payload),
  }).then((res) => {
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`)
    return res.json()
  })
}

/** The localStorage plugin config, carried to the Host on every request
 * (: the host honors it per request and does not persist it). The NEW header is
 * primary; the retired `x-retrace-config` is still sent so a pre-rename Host
 * (which reads only that name) keeps receiving the config during the transition. */
function simpleChatEditConfigHeaders() {
  const { versioning, git, retentionLimit, summary } = getConfig()
  const body = JSON.stringify({ versioning, git, retentionLimit, summary })
  return { 'x-simple-chat-edit-config': body, 'x-retrace-config': body }
}

// ---------------------------------------------------------------------------
// Pause the in-flight turn before deleting
// ---------------------------------------------------------------------------
/**
 * Current state (survey findings, each with `file:line`): host-core already `ensureIdle`s
 * (`agent.cancel({kind:'user'})` + `await agent.whenIdle()`, see lib/host-core.js → :215-233)
 * BEFORE writing the delete marker, but the client used to fire recall **directly**:
 *   ① confirming while running gave no "pausing" feedback in the UI (the dialog closed first,
 *      leaving only a greyed-out chip);
 *   ② `ensureIdle` only checks `agent.status === 'running'`; it does not block queued turns
 *      (pending in the inbox), background jobs, or unclosed rounds (four-rule definition in
 *      lib/close-guard.js).
 * So the client adds a **pre-pause**: read the host truth → if running, call the **official
 * stop entry** and wait for it to really stop (bounded timeout) → then send recall. Any form
 * of pause failure **never blocks the delete** (host-side recall ensureIdles again itself),
 * but is always recorded: console.warn + clientReport host log + (failure/timeout) UI copy.
 * This function **never rejects**.
 *
 * Official stop entry (measured from source; the only client-side path sharing the "stop
 * button"'s origin):
 *   ctx.get('sessions').binding(sessionId).session.cancel()
 *   → dsh-api-session-controller/lib/types/client/sessions/session.js
 *     `remote.session.cancel({sessionId})`
 *   → host dsh-api-session-controller/lib/index.js
 *     `agent.cancel({ kind: 'user' }, { keepInbox: true })`
 *   The same entry is used by the official stop button: dsh-client-ui-conversation/lib/client.js
 *   (delegating at :3666-3669). Note it only returns "accepted" and **does not wait for the
 *   settle** ⇒ we must re-check runningState ourselves until running=false or timeout.
 */
const RECALL_PAUSE_DEFAULTS = Object.freeze({ timeoutMs: 6000, pollMs: 200 })
/** Injection point (wired by apply at real runtime; tests inject probe/interrupt/… via __setRecallPauseDeps). */
let recallPauseDeps = null
export function __setRecallPauseDeps(deps) { recallPauseDeps = deps ?? null }

/** Error → single-line readable text (logs/notices only, never thrown). */
function pauseErrorText(error) {
  if (error === null || error === undefined) return 'unknown'
  if (typeof error === 'string') return error.slice(0, 200)
  const code = typeof error.code === 'string' && error.code !== '' ? `${error.code}: ` : ''
  const message = typeof error.message === 'string' && error.message !== '' ? error.message : String(error)
  return `${code}${message}`.slice(0, 200)
}

/**
 * Read the running truth: the two `callOp` channels return **envelopes** (`{ok, value}`: raw
 * from the harness wire, or HTTP `res.json()`); tests/host may also feed the bare `{running}`
 * body ⇒ both shapes are accepted.
 */
function runningFlagOf(payload) {
  const value = payload && typeof payload === 'object' && 'value' in payload ? payload.value : payload
  return value?.running === true
}

/**
 * Pause a session's in-flight turn. **Never rejects** (fail-soft: any failure is just a status).
 * @param {string} sessionId
 * @param {object} [overrides] - override the injected dependencies (probe/interrupt/sleep/now/timeoutMs/pollMs).
 * @returns {Promise<{status:'idle'|'paused'|'failed'|'unavailable'|'timeout'|'unknown', detail:string}>}
 */
async function pauseRunningTurn(sessionId, overrides = {}) {
  const deps = { ...RECALL_PAUSE_DEFAULTS, ...(recallPauseDeps ?? {}), ...(overrides ?? {}) }
  const probe = typeof deps.probe === 'function' ? deps.probe : () => callOp('runningState', { sessionId })
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const timeoutMs = Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : RECALL_PAUSE_DEFAULTS.timeoutMs
  const pollMs = Number.isFinite(deps.pollMs) && deps.pollMs >= 0 ? deps.pollMs : RECALL_PAUSE_DEFAULTS.pollMs
  // ① Running? A failed running-state read / envelope error = **unknown** ⇒ don't guess and
  //    don't stop either (conservative: never interrupt a session we couldn't confirm is
  //    running); leave it to host-side recall's own ensureIdle; just log one line.
  let state = null
  try { state = await probe() } catch (error) { return { status: 'unknown', detail: pauseErrorText(error) } }
  if (state && state.ok === false) return { status: 'unknown', detail: pauseErrorText(state.error) }
  if (!runningFlagOf(state)) return { status: 'idle', detail: '' }
  // ② Interrupt: not wired (host has no client session surface) = unavailable ⇒ record it and delete anyway.
  if (typeof deps.interrupt !== 'function') return { status: 'unavailable', detail: '' }
  try {
    const fired = await deps.interrupt(sessionId)
    if (fired && fired.ok === false) return { status: 'failed', detail: pauseErrorText(fired.error) }
  } catch (error) {
    return { status: 'failed', detail: pauseErrorText(error) }
  }
  // ③ Wait a bounded time for the settle (cancel only returns "accepted"). A failed re-check ≠ stopped: keep waiting until timeout.
  const deadline = now() + timeoutMs
  let polls = 0
  while (now() < deadline && polls < 200) {
    polls += 1
    await sleep(pollMs)
    try {
      const after = await probe()
      if (after && after.ok !== false && !runningFlagOf(after)) return { status: 'paused', detail: '' }
    } catch { /* re-check failed: keep waiting (deadline is the backstop, never hang forever) */ }
  }
  return { status: 'timeout', detail: '' }
}

/** UI copy key for the pause outcome (missing key = success or no notice needed). */
const RECALL_PAUSE_NOTICE = {
  failed: 'action.recallPauseFailed',
  unavailable: 'action.recallPauseFailed',
  timeout: 'action.recallPauseTimeout',
}

/**
 * Pause failure/timeout/unavailable/unknown must **never be silent**: renderer console.warn +
 * `clientReport` (the client's only channel into the host log; `lib/http.js` prints `source`
 * verbatim) — the same dual outlet as reportBadgeFailure. Diagnostics never throw back into
 * the click path.
 */
function reportRecallPause(sessionId, outcome) {
  const line = `recall-pause ${outcome.status} session=${String(sessionId)} ${outcome.detail || ''}`.trim()
  console.warn(`[dsh-simple-chat-edit] ${line}`)
  try {
    const sent = callOp('clientReport', { id: name, source: line.slice(0, 200) })
    if (sent && typeof sent.catch === 'function') sent.catch(() => { /* log only */ })
  } catch { /* diagnostics must never break the click path */ }
}

// ---------------------------------------------------------------------------
// Plugin preferences (storage-backed, reactive)
// ---------------------------------------------------------------------------
// The store itself (bounds, migration, write-then-refresh, cross-tab sync) lives
// in ./client-config.js so it can be unit-tested with a fake storage.

function getConfig() {
  return configStore.get()
}
function setConfig(patch) {
  return configStore.set(patch)
}
function subscribeConfig(listener) {
  return configStore.subscribe(listener)
}
function useConfig() {
  const [, force] = useState(0)
  useEffect(() => subscribeConfig(() => force((x) => x + 1)), [])
  return getConfig()
}

/** resendMessageId -> the exact text that edit replaced (most recent, host-authoritative). */
const editReferences = new Map()

// ---------------------------------------------------------------------------
// Conversation node definitions
// ---------------------------------------------------------------------------
function chatNodeLike(context, kind, anchorSeq, data) {
  return {
    key: context.key,
    kind,
    id: context.id,
    target: 'chat',
    anchorSeq,
    // [Verified against official source]: `location` landing on turn/step ⇒ folded into a
    //   ProcessGroup by TurnGroups (hidden when folded) ⇒ uniformly use a **non-turn/step**
    //   location (the equivalent fallback of the official contextLocation(), `{kind:'unresolved'}`):
    //   `rootEntries` makes nodes with `readPosition(...).turn === undefined` **always top-level flow entries** ⇒ never grouped, never hidden
    location: { kind: 'unresolved' },   // 2026-09-28 fallback: matches[0]-first made nodes vanish ⇒ restored the original priority (diagnostics kept)
    visibility: 'visible',
    data,
  }
}

/**
 * "Session operability" rule (since 0.4.131): is this session view a **subagent/sub-session**?
 *
 * Measured evidence (both rules come from the official data plane; no DOM guessing, no internal
 * identity tables):
 *  ① **The official code decides exactly this way** (the only "this is a subagent session" rule
 *     in ui-subagent):
 *     `@deepseek-ai/dsh-client-ui-subagent` `lib/client.js`
 *       `if (useSessions((state) => state.byId[sessionId]?.origin === "subagent")) return null;`
 *     — used to hide the "Open subagent directory" action. Data plane = the client session-list
 *     snapshot, written by
 *     `dsh-api-session-controller/lib/types/client/sessions/service.js`
 *     (`origin: 'subagent'`; another write site `:555-556` also sets `parentId`/`origin`);
 *     and that row **always exists** once a session is retained:
 *     `.../sessions/service.js`
 *     (`if (this.list.getSnapshot().byId[id] === undefined && this.manager.subagentAddress(id) !== undefined) this.projectList()`),
 *     and `resolveTarget` has already done `this.addresses.set(id, address)` before retain
 *     (`.../sessions/manager.js`).
 *  ② The `subagent` field on the client session snapshot (produced by the official `buildSnapshot`:
 *     `.../sessions/session.js`, `subagent: this.address === undefined ? null : {...}`),
 *     official read: `dsh-client-ui-subagent` `lib/client.js`
 *     (`useSession((session) => session.subagent?.address)`) and `:930`
 *     (`const subagent = owner.session?.subagent`).
 *
 * Counter-examples (must NOT be misjudged): a normal session has `origin` absent and
 * `session.subagent === null` (the official code always gives null when there is no address)
 * ⇒ return false. **Only look at the two official fields `origin`/`subagent`**; deliberately
 * do **NOT look** at `parentId`/`parentSession` — a forked normal session also carries parent
 * lineage, and using it as the subagent rule would wrongly hide the main session's edit entries.
 * Missing standard props (old host / direct unit-test calls) ⇒ return false (keep existing
 * behavior, never hide by mistake).
 *
 * @param {{sessionId?:string, useSessions?:Function, useSession?:Function}} view
 * @returns {boolean} true = subagent session (general entries do not appear)
 */
export function isSubagentSessionView({ sessionId, useSessions, useSession } = {}) {
  const id = typeof sessionId === 'string' && sessionId !== '' ? sessionId : ''
  if (id === '') return false
  try {
    if (typeof useSessions === 'function') {
      const row = useSessions((state) => state?.byId?.[id])
      if (row?.origin === 'subagent') return true
    }
  } catch { /* unrecognized service/snapshot shape: don't judge (keep existing behavior) */ }
  try {
    if (typeof useSession === 'function') {
      const subagent = useSession((session) => session?.subagent)
      if (subagent !== undefined && subagent !== null) return true
    }
  } catch { /* same as above */ }
  return false
}

/** One small action row per user-sent message (edit / delete). */
const userActionsDefinition = {
  kind: 'simple-chat-edit-actions',
  target: 'chat',
  match: (event) => (
    event.type === 'user/message'
    // Under rc.2 a plain append may **no longer explicitly** carry surfaceOp:'append' ⇒ treat
    // undefined as append too
    && (event.surfaceOp === 'append' || event.surfaceOp === undefined)
    // Also accept **goal-injected rounds** (source.kind='goal', 177 measured instances, same
    // id/content shape)
    && (event.data.source?.kind === 'user' || event.data.source?.kind === 'goal')

      ? { id: String(event.data.id), role: 'start' }
      : null
  ),
  start: (_context, match) => {
    const event = match.event
    return {
      seq: event.seq,
      time: event.time,
      messageId: String(event.data.id),
      content: event.data.content,
    }
  },
  update: (context) => context.state,
  buildViewNode: (context) => {
    if (context.state === undefined) return null
    // Fallback (2nd): measured anchorSeq=…5 **still invisible** ⇒ the renderer drops decimal
    // anchors under rc.2 (or lands them somewhere invisible) ⇒ restored whole seq (at least
    // "visible inside the command group")
    // Fallback (3rd): the anchor was a "position guess" — switched to **analyze first, change
    // second** ⇒ went back to the known-visible whole seq first
    // [Per official source]: the fold-group rule `anchorSeq >= processStartSeq(= the first user
    //   message seq of that round)` ⇒ a self-built kind gets folded into the turn-process group
    //   (command block). The officially shipped fix is **anchorSeq = seq - .1**
    //   (dsh-client-ui-goal/lib/client.js, catalog key:'command-input') ⇒ escapes the fold group,
    //   lands above/next to the message.
    // Root cause:
    //   official `processMember = !allowlist.has(kind) && **anchorSeq >= processSpec.processStartSeq**(= the first user message seq of that round) && …`
    //   official `processHidden = foldable && processMember && !processOpen` ⇒ **in an already-folded round, member rows are entirely hidden**
    //   ⇒ our kind is not on the allowlist and the anchor = that user message's seq (**exactly equal** to processStartSeq) ⇒ every round counts its row as a member row
    //   ⇒ only the latest round that is "still in progress, not folded" shows the buttons — matching the field symptom **word for word**.
    //   The officially shipped escape recipe (dsh-client-ui-goal's command-input): **anchorSeq = seq - .1** (strictly less than processStartSeq)
    //   ⇒ processMember=false ⇒ visible even in folded rounds; combined with location={kind:'unresolved'} (top-level entry) ⇒ lands above the bubble.
    // Correct fix (per official rules + field counter-example):
    //   ★ Key correction: `processStartSeq = **turn/start.seq**` (earlier than the user/message seq! in the field turn/start=0, user=2)
    //     ⇒ my `userSeq - 0.1` is **still a processMember** ⇒ still hidden inside folded rounds (the main cause of "some messages have no buttons").
    //   ★ Correct combination: ① `location = {kind:'unresolved'}` (non turn/step) ⇒ no `nodeTurn()` ⇒ `processWindowReady=false`
    //        ⇒ **processMember always false** ⇒ never hidden by the fold group (anchor-independent)
    //     ② anchor at `seq + 0.1` (**ordered after the bubble**) ⇒ satisfies the "attached to the message, below it" display requirement
    const node = chatNodeLike(context, 'user-actions', context.state.seq, context.state)
    // [Correct fix · per official source]:
    //   · The **only trigger** for fold-group/hiding is `readPosition(...).turn !== undefined` (i.e. location lands on turn/step)
    //     ⇒ `TurnGroups.rebuild` puts non-INDEPENDENT turn/step nodes into pending ⇒ composes a ProcessGroup ⇒ processHidden when folded
    //   · **`location = {kind:'session'}` ⇒ always an independent root entry** (chat:10857-10868 rootEntries), **never grouped, never hidden**
    //   · Ordering = (anchorSeq, rank, originalAnchor, key.localeCompare) (chat:8205-8213)
    //     ⇒ take `anchorSeq = that user message's seq` (= the user node's own anchor) ⇒ side by side with the user node, ordered by key comparison:
    //       ours = `15:simple-chat-edit-actions…`, user = `13:input-message…` ⇒ `'5' > '3'` ⇒ **right after the user bubble, before the work disclosure row** ✅
    //   (this is the "attached to the message"; and it **does not touch the official user rendering**, no takeover risk)
    return node
    // One-shot diagnostic (same field session, later): rc.2 grouped our row into the "command
    // group" (only visible when expanded) ⇒ see the **actual values** of location/anchorSeq
    // before re-grouping (evidence before change).
    try {
      const g = globalThis
      if (g.__dshSimpleChatEditLocDiag !== true) {
        g.__dshSimpleChatEditLocDiag = true
        const brief = (x) => { try { return JSON.stringify(x ?? null).slice(0, 60) } catch { return '?' } }
        callOp('clientReport', { id: 'loc-diag', source: `simple-chat-edit-actions 归组诊断: anchorSeq=${String(node.anchorSeq)}｜node.location=${brief(node.location)}｜start.location=${brief(context.start?.location)}｜match[0].location=${brief(context.matches?.[0]?.location)}｜turn=${brief(context.start?.turn ?? context.turn)}｜step=${brief(context.start?.step ?? context.step)}`.slice(0, 180) })
      }
    } catch { /* diagnostic failure must not affect rendering */ }
    return node
  },
}

function markerOpFromId(id) {
  for (const p of MARKER_PREFIXES) {
    // The cancel marker (0.4.124 undo delete) must be checked **before** the other ops: it hangs
    // on the same `retrace-` prefix, and the prefix rule is `startsWith(`${p}-unhide-`)` ⇒ it
    // cannot collide with recall/edit/…. The host-side counterpart of this rule, same wording:
    // markerOpOfMarkerId in lib/host-core.js (each side keeps its own copy; test/unhide.test.js
    // pins them equal).
    if (id.startsWith(`${p}-unhide-`)) return 'unhide'
    if (id.startsWith(`${p}-recall-`)) return 'recall'
    if (id.startsWith(`${p}-edit-`)) return 'edit'
    if (id.startsWith(`${p}-regenerate-`)) return 'regenerate'
    // Rollback marker (rollback execute writes `retrace-restore-*`). Previously unrecognized ⇒
    // fell through to 'edit', so the UI showed a rollback as "This message was edited and resent".
    if (id.startsWith(`${p}-restore-`)) return 'restore'
    // Delete marker: written by the host's DELETE_OP in lib/host-core.js, same wording as MARKER_OP_SEGMENTS.
    if (id.startsWith(`${p}-delete-`)) return 'delete'
    // Carrier of a reply rewrite: it **is** that round's original prompt (verbatim), so
    // recallMarkerDefinition below excludes it from marker nodes — it must display as a plain
    // user message.
    if (id.startsWith(`${p}-reply-rewrite-`)) return 'reply-rewrite'

  }
  return 'edit'
}

/**
 * Anchor node for one finalized assistant reply.
 *
 * DSH cannot replace an `assistant/message` in place (a surface replace must
 * list every shadowed node in `sourceEventSeqs`, and that event type may not
 * carry them), so a reply rewrite is a **turn rewrite**: the host re-carries
 * the turn's original prompt as a `user/message` carrier (which shadows the old
 * reply and every step of that turn) and then appends the edited reply. Nothing
 * here is display-level — this node only hosts the editor while it is open.
 */
const assistantEditDefinition = {
  kind: 'assistant-edit',
  target: 'chat',
  match: (event) => {
    if (event.type !== 'assistant/message') return null
    if (event.surfaceOp !== 'append' && event.surfaceOp !== undefined) return null
    const id = event.data?.message?.id
    // Marker carriers (recall/edit/regenerate/delete) are not replies.
    if (typeof id !== 'string' || id.length === 0 || isMarkerId(id)) return null
    return { id: `reply:${id}`, role: 'start' }
  },
  start: (_context, match) => {
    const event = match.event
    return {
      seq: event.seq,
      messageId: String(event.data.message.id),
      blocks: event.data.message.content,
    }
  },
  update: (context) => context.state,
  buildViewNode: (context) => (
    context.state === undefined
      ? null
      : chatNodeLike(context, 'assistant-edit', context.state.seq, context.state)
  ),
}

/**
 * The recall/edit/regenerate marker node. Renders a notice row and injects CSS
 * that hides every shadowed message row (they stay in the durable log as an
 * audit trail but disappear from the flow, so view and model context agree).
 * Legacy-prefix markers (written under a renamed-away plugin name) render as
 * annotations only: their shadowed ranges are never hidden, so a rename can
 * never make previously visible content disappear.
 */
const recallMarkerDefinition = {
  kind: 'recall-marker',
  target: 'chat',
  match: (event) => {
    // The cancel marker (undo delete, 0.4.124) is checked **first**: it is a single-segment
    // `surfaceOp:'append'` (not a replace) ⇒ it must not sit behind the
    // `isReplacementSurfaceEvent` gate below, or the cancel marker would never get a node and
    // the restored display would not persist (see the isUnhideMarkerEvent comment).
    if (isUnhideMarkerEvent(event)) {
      return { id: `marker:${String(event.data.id)}`, role: 'start' }
    }
    if (!isReplacementSurfaceEvent(event)) return null
    if (event.type === 'assistant/message') {
      const id = event.data?.message?.id
      if (!isMarkerId(id)) return null
      return { id: `marker:${id}`, role: 'start' }
    }
    // Second segment of the two-segment structure: user/message + replace + our marker id
    // (rule from lib/marker-carrier.js; the client does not keep a second copy).
    // Reply-rewrite carrier exception: its content **is** that round's **original prompt**
    // (verbatim) and the whole round was reloaded by the host ⇒ it must display like a plain
    // user message, not as a "deleted" notice row.
    // (The shadowed old reply and that round's steps are already off the model surface; no
    // re-hiding is needed here.)
    if (isCarrierMarkerEvent(event) && markerOpFromId(String(event.data?.id ?? '')) !== 'reply-rewrite') {
      return { id: `marker:${String(event.data.id)}`, role: 'start' }
    }
    // Compaction checkpoints are user/message replaces with the official
    // `plugin: compact` source. They are NOT our markers, but their shadow
    // range tells us which messages were compacted away — used ONLY to hide
    // the edit/recall entries for those messages (compacted rows are handled
    // by the engine itself, so the checkpoint marker renders nothing and
    // never injects hide rules).
    if (event.type === 'user/message' && isCompactCheckpoint(event.data?.source)) {
      return { id: `marker:compact:${event.seq}`, role: 'start' }
    }
    return null
  },
  start: (_context, match, reader) => {
    const event = match.event
    const compact = event.type === 'user/message' && isCompactCheckpoint(event.data?.source)
    // Carrier in two shapes: the old shape keeps the id in data.message.id, the two-segment
    // structure in data.id.
    const id = compact ? '' : String(event.data?.message?.id ?? event.data?.id ?? '')
    const legacy = !compact && isLegacyMarkerId(id)
    const unhide = !compact && event.data?.op === 'unhide'
    // The shadowed-seq extraction converges on marker-carrier (the first item of the
    // two-segment structure's top-level array is the audit seq and must be cut off). When
    // top-level provenance is stripped/truncated by the event pipeline, the client **can only**
    // take adjacent context by kind (reader has no "fetch any event by seq" interface) ⇒ fall
    // back to the 1st-segment audit context, then run the same rule (the range is adopted only
    // when it equals the carrier value by value; otherwise treat it as someone else's audit
    // segment).
    const fromProvenance = carrierShadowedSeqs(event)
    const audit = typeof reader?.previous === 'function' ? reader.previous(AUDIT_CONTEXT_KIND) : undefined
    const fromAudit = shadowedSeqsOfAudit(audit?.state, event)
    // A cancel marker **shadows no nodes** (it has no range; even if the top level was stripped,
    // never fall back to the audit context — that is another marker's audit segment, and using
    // it as the "shadowed set" would hide content out of thin air).
    const shadowed = (legacy || unhide) ? [] : (fromProvenance.length > 0 ? fromProvenance : fromAudit)
    return {
      seq: event.seq,
      time: event.time,
      // marker id: a cancel marker's target may be written as an id (lenient read side) ⇒ the
      // node must be able to reach the id.
      // ⚠️ Field name is `markerId`, not `id`: state becomes node.data, and `id` is a generic
      // field the framework matching/dedup may read (a marker node's identity is carried by
      // `match.id`), so don't occupy it.
      markerId: id,
      op: compact ? 'compaction' : markerOpFromId(id),
      legacy,
      compact,
      // The cancel marker's target (seq or id; see cancelsOf).
      cancels: unhide ? cancelsOf(event) : null,
      // Legacy/compact markers never hide: their shadowed range is kept for
      // the action-row suppression check (useShadowed) but empty for legacy
      // so no row is hidden and no action row is suppressed for legacy
      // markers (rename must never make visible content disappear).
      shadowedSeqs: shadowed,
      // ── Provenance ledger for the shadowed sequence (0.4.124-fix) ────────────────
      // The hide keys and the notice's count are both resolved on the hide-plan side from this
      // same ledger (see `shadowedSeqsFor` in client.js), so record "everything resolution
      // needs" on the node instead of letting the plan guess again:
      //  · `auditSeq`          — the seq of the paired audit segment (`compaction/prune`);
      //    null when unobtainable. The client has **no** "fetch any event by seq" interface
      //    (uiConversation.events only registers; audit segments are log-only and produce no
      //    view node) ⇒ this seq can only be read here from the `AUDIT_CONTEXT_KIND` context,
      //    and the plan side reports truthfully whether the paired audit is reachable.
      //  · `auditShadowedSeqs` — the audit segment's own `data.shadowedSeqs` (an official
      //    legitimate member). Stored separately from `shadowedSeqs`: the latter is "the tier
      //    actually used" (provenance first), the former is "the paired audit's raw wording" —
      //    when top-level provenance is stripped it is the only source that is not `slice(1)`.
      //  · `shadowedRange`     — the `surfaceOp` strict range (spanRangeOf: v0/v3 dual shapes,
      //    exactly 3 keys); used ONLY as the **last-resort fallback** (expand consecutive
      //    integers when neither ① nor ② yielded a set).
      auditSeq: Number.isSafeInteger(audit?.startSeq)
        ? audit.startSeq
        : (Number.isSafeInteger(audit?.matches?.[0]?.event?.seq) ? audit.matches[0].event.seq : null),
      auditShadowedSeqs: fromAudit,
      shadowedRange: spanRangeOf(event.surfaceOp),
      // Business provenance is now derived from the range start (editor.targetSeq is no longer
      // persisted); the old shape still reads editor. Same implementation as the host side:
      // carrierTargetSeq in lib/marker-carrier.js (v0/v3 dual shapes + key-count/op validation
      // all live there; the client no longer keeps a second extractor).
      targetSeq: carrierTargetSeq(event),
      // The original text is no longer stored with the carrier (the read side derives it on
      // demand) ⇒ empty here in the new shape: the edit "original input" row is served by the
      // in-session editReferences map instead; cross-session lookups go through the restore
      // view (expand to refill verbatim).
      text: event.data?.editor?.text,
    }
  },
  update: (context) => context.state,
  buildViewNode: (context) => {
    if (context.state === undefined) return null
    return chatNodeLike(context, 'recall-marker', context.state.seq, context.state)
  },
}

/**
 * Test entry: the client marker definition itself (the third `start` argument = the
 * conversation reader; test cases reproduce the read-side path "top-level provenance stripped
 * ⇒ fall back to the audit context" with it).
 */


// ---------------------------------------------------------------------------
// Shared selector helpers
// ---------------------------------------------------------------------------
function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** Image blocks of a user message content array, for re-sending them on an edit. */
function recallImageBlocks(content) {
  if (!Array.isArray(content)) return []
  return content.filter(
    (block) => block && block.type === 'image' && block.attachment && typeof block.attachment === 'object',
  )
}

/** The durable seq of the finalized assistant message with `messageId`. */
function useMessageSeq(useChat, messageId) {
  return useChat((snapshot) => {
    for (const node of snapshot.nodes.values()) {
      if (node.kind === 'assistant-step' && node.data?.finalNode?.messageId === messageId) {
        return node.data.finalNode.seq
      }
    }
    return undefined
  })
}

/**
 * Safety guard: a SINGLE marker that would hide more than this share of the
 * conversation's rows is refused (the marker renders as a notice only, and an
 * explicit hint explains why). Ordinary recalls/edits shadow a few rows and
 * always hide — the guard only ever trips on whole-surface operations such as
 * "edit, start a fresh conversation". History must never silently vanish.
 *
 * Note (0.4.3 regression, fixed): the previous UNION-wide guard degraded EVERY
 * marker (including fresh recalls) once the session's markers collectively
 * covered >40% of the rows — recall/edit silently stopped hiding. The guard is
 * per-marker again; a stacked-edit session still hides each replaced round,
 * and a visible hint reports how much history is hidden in total.
 */
const SHADOW_SAFETY_RATIO = 0.4

/**
 * Short-session exemption threshold (the client-side half of problem B;
 * 09-01: deleting/editing 2-4 messages in a small session is already >40% and gets misjudged
 * as a "large-range operation", degrading to no hiding.
 * Same origin as the host-side ROLLBACK_MIN_SURFACE=20 (surface nodes): the short-session
 * exemption only applies proportionally in large sessions. 20 rows ≈ 10 rounds ≈ 20 messages;
 * ordinary deletes/edits are far below this.
 */
const SHADOW_MIN_ROWS_FOR_RATIO = 20

/** 40% degradation check (short-session exemption version): judge by ratio only when the row count is large enough. */
function shadowDegraded(keys, rowCount) {
  return keys !== null && rowCount > SHADOW_MIN_ROWS_FOR_RATIO && keys.length / rowCount > SHADOW_SAFETY_RATIO
}

/**
 * Integer-seq filter (the single entry wording for the shadow list: bad values are dropped
 * uniformly; NaN/strings never enter the Set).
 * @returns {number[]}
 */
function intSeqsOf(value) {
  return Array.isArray(value) ? value.filter((seq) => Number.isSafeInteger(seq)) : []
}

/** Whether any node in the snapshot anchors at `seq` (diagnostics: when "the set arrived but there is no row", is it a window problem or a shape problem). */
function nodeAtSeqIn(nodes, seq) {
  for (const node of nodes.values()) {
    if (node.kind === 'recall-marker') continue
    if (node.anchorSeq === seq) return node
    if (node.data?.seq === seq) return node
  }
  return undefined
}

/**
 * One marker's **shadowed sequence + provenance** (0.4.124-fix). The hide keys and the notice's
 * count both consume this return value ⇒ the two are **same-source**; `hidePlanOf` calls it
 * exactly once.
 *
 * Priority (each lands in a branch below):
 *  ① `marker.data.shadowedSeqs` — the read side's already-normalized result (inside marker
 *     `start()`, either `carrierShadowedSeqs` (top-level provenance, audit lead-in item cut
 *     off) or `shadowedSeqsOfAudit` (adjacent audit context)). Used when non-empty; behavior
 *     for old carrier shapes is byte-for-byte unchanged.
 *  ② **Paired audit event** — the audit segment seq and its `data.shadowedSeqs` are recorded on
 *     the node by marker `start()` (`auditSeq`/`auditShadowedSeqs`, see the comments there: the
 *     client has no fetch-any-event-by-seq interface, and audit segments produce no view node).
 *     Here we **first search nodes by seq** for that audit event (in case the host/another
 *     plugin built a view node for it); when not found, use the context copy recorded on the
 *     node — both are **the same event**, not a "guess".
 *     ⛔ Do NOT use `sourceEventSeqs.slice(1)`: when the top-level array is truncated (missing
 *     the range start) that is incomplete (pinned by case 4 in test/carrier-reader.test.js).
 *  ③ Expand `shadowedRange` (the `surfaceOp` strict range) into consecutive integers — the last
 *     resort. Semantically consistent with the official surface: every surface node inside the
 *     range was swapped out by this replace (rows inside overlapping ranges are owned by earlier
 *     markers; keys go into the same Set — duplicates are harmless). Here `labelCount` uses the
 *     **actually hit row count**, never passing the range length off as "message count".
 *
 * ⛔ Legacy-prefix markers never hide (a rename never changes visible content) ⇒ return the
 * empty set directly.
 *
 * @returns {{seqs:number[], source:'marker-data'|'paired-audit'|'surface-op'|'legacy'|'none',
 *   auditSeq:number|null, auditSeqsAvailable:boolean, auditNodeAvailable:boolean,
 *   range:boolean, labelCount:number|null}}
 */
function shadowedSeqsFor(marker, nodes) {
  const data = marker?.data ?? {}
  // ⛔ Legacy exemption: same rule as the component layer's `legacy ? null` (short-circuit
  //    here first, so ③ doesn't expand old markers' ranges into hide keys either — that is
  //    exactly the "content vanishes after a rename" failure mode).
  if (data.legacy === true) {
    return { seqs: [], source: 'legacy', auditSeq: null, auditSeqsAvailable: false, auditNodeAvailable: false, range: false, labelCount: 0 }
  }
  const auditSeq = Number.isSafeInteger(data.auditSeq) ? data.auditSeq : null
  // ① Normalized shadow list (two-segment carrier / old-shape data.shadowedSeqs)
  const normalized = intSeqsOf(data.shadowedSeqs)
  if (normalized.length > 0) {
    return { seqs: normalized, source: 'marker-data', auditSeq, auditSeqsAvailable: false, auditNodeAvailable: false, range: false, labelCount: normalized.length }
  }
  // Whether the paired audit event is findable in nodes by seq (diagnostics; on the current base
  // audit segments are log-only and produce no view node ⇒ usually false; **that is not an
  // error**, see the comments in start()). Only scan when ① came up empty; the normal path
  // (① hit) skips this O(nodes) scan.
  const auditNode = auditSeq === null ? undefined : nodeAtSeqIn(nodes, auditSeq)
  const auditNodeAvailable = auditNode !== undefined
  // ② Paired audit event: first look for its view node by seq, then fall back to the audit
  //    context copy recorded on the node (`auditShadowedSeqs`) — two reachable forms of the same
  //    event; neither is a guess.
  const fromNode = intSeqsOf(auditNode?.data?.shadowedSeqs)
  if (fromNode.length > 0) {
    return { seqs: fromNode, source: 'paired-audit', auditSeq, auditSeqsAvailable: true, auditNodeAvailable, range: false, labelCount: fromNode.length }
  }
  const fromContext = intSeqsOf(data.auditShadowedSeqs)
  if (fromContext.length > 0) {
    return { seqs: fromContext, source: 'paired-audit', auditSeq, auditSeqsAvailable: true, auditNodeAvailable, range: false, labelCount: fromContext.length }
  }
  // ③ surfaceOp range expansion (last resort; by now the paired audit yielded no list ⇒ auditSeqsAvailable=false)
  const range = data.shadowedRange
  if (range && Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end) && range.end >= range.start) {
    const seqs = []
    for (let seq = range.start; seq <= range.end; seq += 1) seqs.push(seq)
    return { seqs, source: 'surface-op', auditSeq, auditSeqsAvailable: false, auditNodeAvailable, range: true, labelCount: null }
  }
  // All three tiers came up empty (e.g. top level stripped + audit context unreachable + no range) ⇒ empty set, reported truthfully.
  return { seqs: [], source: 'none', auditSeq, auditSeqsAvailable: false, auditNodeAvailable, range: false, labelCount: 0 }
}

/**
 * The Turn a chat node belongs to — read from the host's OWN location index
 * (`location.turn.turn`; `@deepseek-ai/dsh-client-ui-chat/lib/client.js`
 * `locationCoordinates`) — the very object whose `.end.data.reason` the official
 * turn-process row renders from. `data.turn` carries the same number on the
 * turn-scoped states (turn-process / assistant-step / turn-tail) and is the
 * fallback when `location` is absent.
 * @returns {number|null} null = the node has no Turn affinity (session rows).
 */
function turnOfChatNode(node) {
  const located = node?.location?.turn?.turn
  if (Number.isSafeInteger(located)) return located
  const declared = node?.data?.turn
  return Number.isSafeInteger(declared) ? declared : null
}

/**
 * Chat-node kinds that are NOT a Turn's content: the official `lastContent()`
 * skips exactly these two when it answers "what is this Turn's last content
 * row" (`@deepseek-ai/dsh-client-ui-chat/lib/client.js`) — keep this rule
 * on the same definition of "content" instead of inventing a second one.
 */
const TURN_NON_CONTENT_KINDS = new Set(['turn-process', 'turn-tail'])

/**
 * Chat-node kinds contributed by THIS plugin — the three definitions registered
 * at the bottom of this file (`simple-chat-edit-actions` / `simple-chat-edit-reference` /
 * `recall-marker`). None of them is content of a Turn, whatever `location` the
 * host hands them (today: `{kind:'unresolved'}`).
 *
 * ⚠️ Declared **separately** from `PLUGIN_PSEUDO_KINDS`: the latter feeds the **denominator** of
 * the 40% shadow-ratio check; touching it would change that check (out of scope for this defect).
 */
const PLUGIN_OWNED_KINDS = new Set(['simple-chat-edit-actions', 'simple-chat-edit-reference', 'recall-marker'])

/**
 * Every chat-node key that should disappear when `shadowedSeqs` are recalled:
 * the shadowed message rows themselves, plus the per-turn action row (copy /
 * feedback / branch) when its finalized assistant reply is among them.
 *
 * 0.4.127 — per-turn rows (turn-process) also produce keys here. The reported field case
 * (display-layer residue): after deleting an **aborted round**, the chat still shows "Stopped"
 * plus the thin line under it. The cause: that row is not anchored by a surface node:
 *   · the official `turnProcessDefinition.buildViewNode` uses
 *     `anchorSeq = data.controlAnchorSeq + CHAT_SYNTHETIC_SEQ_OFFSETS.processControl`
 *     (`dsh-client-ui-chat/lib/client.js`; offset = **-0.1**, same file :7119-7125),
 *     and `controlAnchorSeq` comes from `processEvidence()` (9918-9931) — assistant/attempt /
 *     tool/call / llm/retry are events that **produce no surface node**; when no evidence is
 *     available it falls back to `turn.start.seq` (`processSpec`, :9959) ⇒ the synthetic anchor
 *     is **never** in `shadowedSeqs` (the surface-node list) ⇒ when a whole round's content is
 *     shadowed, this row stays as residue, rendered as "Stopped" by
 *     `turn.end.data.reason.kind === 'aborted'` (6169) with a bottom border
 *     (6130's `IfZI0W_root{border-bottom:.5px solid …}`).
 * Rule (minimal collateral): the round **has content rows**, and those content rows are
 * **all** shadowed ⇒ hide the header along with them. Unshadowed rounds, or rounds only partly
 * shadowed, are left alone (see the negative cases in test/client-turn-process-hide.test.js).
 * Keys go into the same Set ⇒ CSS injection / "Restore display" cancellation / the 40%
 * shadow-ratio check all reuse the existing pipeline (after undoing a delete the row returns
 * together with its content); no new mechanism is added.
 *
 * @returns {{keys:string[], rowKeys:string[]}|null} null = not a single key produced.
 *   `keys` is the full set (including per-turn headers; feeds CSS); `rowKeys` holds only rows
 *   hit by shadowed seqs (feeds the 40% shadow-ratio check and the "N messages deleted" count,
 *   see hidePlanOf).
 */
/**
 * Shared coverage pass: every chat-node key whose effective seq satisfies
 * `isCovered(seq)`. The seq each row is matched on:
 *   · turn-tail  → the finalized step's `closing.finalNode.seq`
 *   · tool-call  → the settled result's surface seq (`data.root.seq`; the
 *     tool/call event seq is log-only and never a surface seq)
 *   · everything else → `anchorSeq`, mapped back from HALF seqs to the
 *     integer seq (pseudo rows anchor at `seq - 0.5` to order before their
 *     message; otherwise the reference survives the message it belongs to).
 * Plus the per-turn-header rule above (a turn-process header is hidden only
 * when every content row of its turn is covered).
 *
 * @returns {{keys:string[], rowKeys:string[]}|null} null = not a single key produced.
 */
function rowKeysCoveredBy(nodes, isCovered) {
  const keys = []
  const rowKeys = []
  const processKeys = new Set()
  // Ledger for per-turn rows and their in-turn content rows (the "whole round shadowed" check
  // only needs these two counts).
  const processNodes = []
  const turnRows = new Map()
  for (const node of nodes.values()) {
    if (node.kind === 'recall-marker') continue
    let covered = false
    if (node.kind === 'turn-tail') {
      // `closing` is the finalized assistant-step *data*; the message seq
      // lives on its `finalNode` (matching how the app reads `closing.finalNode.seq`).
      const closingSeq = node.data?.closing?.finalNode?.seq
      covered = typeof closingSeq === 'number' && isCovered(closingSeq)
    } else if (node.kind === 'tool-call') {
      const resultSeq = node.data?.root?.seq
      covered = typeof resultSeq === 'number' && isCovered(resultSeq)
    } else if (typeof node.anchorSeq === 'number') {
      const anchored = node.anchorSeq % 1 === 0 ? node.anchorSeq : Math.ceil(node.anchorSeq)
      covered = isCovered(anchored)
    }
    if (covered) {
      keys.push(node.key)
      // Per-turn header keys do **NOT** go into rowKeys (it is not a row hit by some seq; see
      // the hidePlanOf comment).
      if (node.kind === 'turn-process') processKeys.add(node.key)
      else rowKeys.push(node.key)
    }
    // ── In-turn content-row ledger (counts only "content rows that really render") ──────────
    if (TURN_NON_CONTENT_KINDS.has(node.kind)) {
      if (node.kind === 'turn-process') processNodes.push(node)
      continue
    }
    if (PLUGIN_OWNED_KINDS.has(node.kind)) continue
    // Official visibility rule (`isVisibleChatNode`, :7650 requires `visibility === 'visible'`).
    // Here we only exclude when **explicitly** marked `hidden`: hand-written/third-party nodes
    // missing the field count as "will render" — the check leans to the safe side: better to
    // under-hide one header than to hide the header of a round that still has visible content.
    if (node.visibility === 'hidden') continue
    if (typeof node.anchorSeq !== 'number') continue
    const turn = turnOfChatNode(node)
    if (turn === null) continue
    const entry = turnRows.get(turn) ?? { rows: 0, hiddenRows: 0 }
    entry.rows += 1
    if (covered) entry.hiddenRows += 1
    turnRows.set(turn, entry)
  }
  for (const node of processNodes) {
    const turn = turnOfChatNode(node)
    if (turn === null) continue
    const entry = turnRows.get(turn)
    if (entry === undefined || entry.rows === 0) continue
    if (entry.hiddenRows !== entry.rows) continue
    if (processKeys.has(node.key) || rowKeys.includes(node.key)) continue
    keys.push(node.key)
    processKeys.add(node.key)
  }
  if (keys.length === 0) return null
  return { keys, rowKeys }
}

function hiddenKeysFor(shadowedSeqs, nodes) {
  if (!Array.isArray(shadowedSeqs) || shadowedSeqs.length === 0) return null
  const hidden = new Set(shadowedSeqs)
  return rowKeysCoveredBy(nodes, (seq) => hidden.has(seq))
}

/**
 * Branch-view cutoff: hide every row whose effective seq is AFTER the fork
 * marker's seq — the later branch's rounds. Same coverage rules as the shadow
 * hide (`rowKeysCoveredBy`), so turn headers, tool rows and half-seq pseudo
 * rows all fold consistently. Deliberately NOT subject to the 40% shadow
 * guard: hiding the later branch IS the intent of a branch view.
 */
function cutoffKeysFor(cutoffSeq, nodes) {
  if (typeof cutoffSeq !== 'number') return null
  return rowKeysCoveredBy(nodes, (seq) => seq > cutoffSeq)
}

/**
 * Hide plan (0.4.3 → per-marker): one snapshot pass computes every marker's
 * hidden keys and applies the safety guard to each marker INDEPENDENTLY. A
 * single normal recall/edit hides its replaced round (a few rows ≪ the
 * threshold); only a marker that would hide most of the history by itself
 * (e.g. "start a fresh conversation") degrades to notice-only. The plan also
 * reports the collective ratio so the UI can hint when stacked edits hide a
 * large share of the conversation.
 */
const EMPTY_HIDE_PLAN = Object.freeze({
  hiddenFor: () => null,
  planFor: () => null,
  unionRatio: 0,
  rowCount: 0,
  firstMarkerKey: null,
  // Diagnostic fields — distinguish "no marker in the snapshot" (markerCount=0) from
  //   "marker.key mismatch" (markerCount>0 but planKeys lacks that key).
  markerCount: 0,
  planKeys: [],
  // Verdict result for "should hide but didn't" (consumers read it and report; see
  //   judgeAndReportHideMiss). An empty plan is always an empty array — consumers no longer check `markers.length===0`.
  missDetails: [],
  // Number of cancelled markers (diagnostic; cancel markers undo the hide effect and don't count toward union/hiddenRowKeys).
  cancelledCount: 0,
  // No live marker ⇒ nothing is hidden, whatever the nodes are.
  isSeqHidden: () => false,
})

/**
 * Plugin pseudo-node kinds never represent a real conversation row; they must
 * not count toward the safety-ratio denominator (0.4.x review: counting them
 * diluted the 40% guard to ~55-68% of real rows).
 */
const PLUGIN_PSEUDO_KINDS = new Set(['user-actions', 'simple-chat-edit-reference', 'recall-marker', 'assistant-edit'])

/** Count only REAL conversation rows (excludes the plugin's pseudo nodes). */
function realRowCount(nodes) {
  let count = 0
  for (const node of nodes.values()) {
    if (typeof node.anchorSeq === 'number' && !PLUGIN_PSEUDO_KINDS.has(node.kind)) count += 1
  }
  return count
}

/**
 * The five attribute selectors that hide one chat row by its key, shared by
 * every hide injector (marker hide rules, editor bubble hide, branch-view
 * cutoff). `null`/empty ⇒ no CSS (callers decide what "nothing to hide" means).
 */
function hideRulesCss(keys) {
  if (!Array.isArray(keys) || keys.length === 0) return null
  return keys.map((key) => {
    const k = JSON.stringify(key)
    return `[data-chat-anchor-key=${k}],[data-chat-flow-key=${k}],[data-chat-node-key=${k}],[data-chat-anchor-key^=${JSON.stringify('[' + k)}],[data-chat-group-key*=${k}]{display:none!important}`
  }).join('')
}

// Module-level memo: the conversation snapshot reference is stable between
// events, so the hide plan (O(nodes) per pass) is computed once per snapshot
// and shared by every marker row AND every `useSeqHidden` row — same object
// reference → no re-render storm (0.4.x review: each marker row recomputed the
// whole table every snapshot).
let hidePlanCacheSnapshot = null
let hidePlanCacheValue = null
let hidePlanCacheEpoch = 0
// Branch-view cache keys: the plan depends on WHICH session's branch view is
// active (its cutoff marker lifts that marker's own hide + adds the cutoff).
let hidePlanCacheSession = null
let hidePlanCacheBranch = -1

/**
 * Markers whose carrier the host already neutralized on disk ("true restore" /
 * undo-delete). The host has no session-reload API: its in-memory event list
 * still carries the old replacement, so the plan would keep hiding the row even
 * though the file no longer shadows anything. This ledger (persisted, so a page
 * reload does not resurrect the hidden row) cancels those markers client-side.
 * Marker ids are globally unique, so entries never leak across sessions.
 */
const NEUTRALIZED_LEDGER_KEY = 'dsh-simple-chat-edit:neutralized'
let neutralizedMarkerIds = null
let hidePlanEpoch = 0
const ledgerListeners = new Set()

function subscribeLedger(listener) {
  ledgerListeners.add(listener)
  return () => ledgerListeners.delete(listener)
}

function ledgerVersion() {
  return hidePlanEpoch
}

/** Re-render the hide-plan consumers when the neutralized ledger changes. */
function useLedgerVersion() {
  return useSyncExternalStore(subscribeLedger, ledgerVersion, ledgerVersion)
}

function neutralizedLedger() {
  if (neutralizedMarkerIds !== null) return neutralizedMarkerIds
  neutralizedMarkerIds = new Set()
  try {
    const raw = localStorage.getItem(NEUTRALIZED_LEDGER_KEY)
    if (raw) {
      const list = JSON.parse(raw)
      if (Array.isArray(list)) for (const id of list) if (typeof id === 'string' && id !== '') neutralizedMarkerIds.add(id)
    }
  } catch {}
  return neutralizedMarkerIds
}

function markMarkerNeutralized(markerId) {
  if (typeof markerId !== 'string' || markerId === '') return
  const ledger = neutralizedLedger()
  if (ledger.has(markerId)) return
  ledger.add(markerId)
  hidePlanEpoch += 1
  for (const listener of [...ledgerListeners]) {
    try { listener() } catch {}
  }
  try {
    // Keep the ledger bounded: marker ids are small, 500 covers any realistic
    // session history; oldest first out.
    const list = [...ledger].slice(-500)
    neutralizedMarkerIds = new Set(list)
    localStorage.setItem(NEUTRALIZED_LEDGER_KEY, JSON.stringify(list))
  } catch {}
}

/**
 * Build (or reuse) the per-snapshot hide plan.
 *
 * `isSeqHidden(seq)` answers the SAME question the old per-row `rowHiddenByKey`
 * scan did — "the first non-marker node anchored at `seq` is hidden by some
 * non-degraded marker" (degraded markers hide nothing; compact markers never
 * enter `markers`) — but from this ONE plan. Routing `useSeqHidden` through the
 * plan removes the O(rows × markers × nodes) rescan that ran for every row on
 * every snapshot (measured before this: 500 rows/5 markers ≈ 6 ms,
 * 2000/20 ≈ 346 ms, 3000/30 ≈ 1.6 s per pass; the hook path only became live
 * once the action rows actually rendered).
 */
function hidePlanOf(snapshot, sessionId) {
  if (hidePlanCacheSnapshot === snapshot && hidePlanCacheEpoch === hidePlanEpoch
    && hidePlanCacheSession === sessionId && hidePlanCacheBranch === branchEpoch) return hidePlanCacheValue
  const nodes = snapshot.nodes
  const rowCount = realRowCount(nodes)
  const markers = []
  // Cancel markers (undo delete, 0.4.124) are collected first: **all hide keys** of the markers
  //   their `cancels` point to must be subtracted from this plan (hiddenRowKeys / union / that marker's keys).
  const cancelledSeqs = new Set()
  const cancelledIds = new Set()
  for (const node of nodes.values()) {
    if (node.kind !== 'recall-marker' || node.data?.op !== 'unhide') continue
    const targets = cancelsOf({ data: node.data })
    for (const seq of targets.seqs) cancelledSeqs.add(seq)
    for (const id of targets.ids) cancelledIds.add(id)
  }
  for (const node of nodes.values()) {
    if (node.kind !== 'recall-marker' || node.data?.compact) continue
    // Cancel markers themselves **hide nothing** (single-segment append traces) ⇒ keep them out of markers:
    // otherwise they pollute firstMarkerKey / planKeys (diagnostics) and make "no keys" look like a hide-miss.
    if (node.data?.op === 'unhide') continue
    markers.push(node)
  }
  if (markers.length === 0) {
    hidePlanCacheSnapshot = snapshot
    hidePlanCacheEpoch = hidePlanEpoch
    hidePlanCacheSession = sessionId ?? null
    hidePlanCacheBranch = branchEpoch
    hidePlanCacheValue = EMPTY_HIDE_PLAN
    return hidePlanCacheValue
  }
  // Branch view: this session's viewed branch decides which marker is the
  // CUTOFF fork (see `branchViewFor`). Computed once per plan.
  const branch = branchViewFor(snapshot, sessionId)
  const plans = new Map()
  const union = new Set()
  const hiddenRowKeys = new Set()
  // Evidence for "should hide but didn't" (consumers report it; verdict moved here from RecallMarkerRow).
  const missDetails = []
  let cancelledCount = 0
  for (const marker of markers) {
    // ── Branch-view cutoff fork (checked FIRST, before the cancelled test) ──
    // While a non-latest branch is viewed, the fork marker that CREATED the next
    // version (edits[index]) is neutralized for hiding: the viewed round returns
    // to the flow, and every row after the fork is hidden by the cutoff instead.
    // Deliberately placed before `cancelled`: a cancelled/neutralized fork marker
    // must still cut the later branch, otherwise the viewed branch would show
    // BOTH sides of the fork. The cutoff's row keys feed hiddenRowKeys (so action
    // rows of cut messages are suppressed) but NOT `union` (the union ratio feeds
    // the "large-range conversation" hint about MARKER hides, not branch views).
    if (branch !== null && branch.cutoffKey === marker.key) {
      const cutoffKeys = cutoffKeysFor(marker.data?.seq, nodes)
      plans.set(marker.key, {
        keys: null,
        degraded: false,
        cancelled: false,
        seqCount: 0,
        seqSource: 'branch-view',
        labelCount: null,
        branchCutoffKeys: cutoffKeys?.keys ?? [],
        branchCutoffRowKeys: cutoffKeys?.rowKeys ?? [],
      })
      for (const key of cutoffKeys?.rowKeys ?? []) hiddenRowKeys.add(key)
      continue
    }
    const cancelled = cancelledSeqs.has(marker.data?.seq)
      || (typeof marker.data?.markerId === 'string' && cancelledIds.has(marker.data.markerId))
      || (typeof marker.data?.markerId === 'string' && neutralizedLedger().has(marker.data.markerId))
    if (cancelled) {
      // Cancelled: keys stays null ⇒ the component layer injects no hide rules; union/hiddenRowKeys exclude it too.
      // Only record `cancelled: true` so the notice row shows "Restore display" (component reads planFor().cancelled).
      cancelledCount += 1
      plans.set(marker.key, { keys: null, degraded: false, cancelled: true, seqCount: 0, seqSource: 'cancelled', labelCount: null })
      continue
    }
    // 0.4.124-fix: shadowed sequence resolved by priority (①②③, see `shadowedSeqsFor`); no longer reads the
    // single field `marker.data.shadowedSeqs` — hide keys and the notice count both come from this one result.
    const resolved = shadowedSeqsFor(marker, nodes)
    // `keys`   = all keys to hide (incl. per-turn headers) ⇒ feed CSS injection and hiddenRowKeys;
    // `rowKeys`= only row keys hit by **shadowed seqs** ⇒ only these feed the 40% shadow-ratio check and ③'s count,
    //   so adding per-turn header keys leaves that check and the "N messages deleted" count **byte-for-byte unchanged**
    //   (the fold gate's current stance is "don't touch it"; see the comment next to PLUGIN_OWNED_KINDS).
    const resolvedKeys = hiddenKeysFor(resolved.seqs, nodes)
    const keys = resolvedKeys === null ? null : resolvedKeys.keys
    const rowKeys = resolvedKeys === null ? null : resolvedKeys.rowKeys
    // count ("N messages deleted") and hide keys share **one source**: ① official shadow-list length; ③ range fallback uses
    //   the actually-hit row count (don't pass off range length as a message count) ⇒ null = use the generic copy without a number.
    const labelCount = resolved.source === 'surface-op'
      ? (rowKeys === null ? 0 : rowKeys.length)
      : resolved.labelCount
    const degraded = shadowDegraded(rowKeys, rowCount)
    plans.set(marker.key, {
      keys,
      degraded,
      // Diagnostic/copy shared fields (the component layer reads them to compute the label; test assertions read them too).
      seqCount: resolved.seqs.length,
      seqSource: resolved.source,
      labelCount,
    })   // 2026-09-29 (measured conclusion): **keep keys**,
      //   only record the degraded flag — the component decides per op whether to degrade (previously this was set to null directly ⇒ the component layer could never get keys ⇒ the fix was void)
    if (keys !== null) {
      // union/hiddenRowKeys only use **rows hit by shadowed seqs** (rowKeys): per-turn headers are a
      //   function of those rows; counting them into the union only shifts the "large-range conversation" hint's threshold reading, adds no real information.
      for (const key of rowKeys) union.add(key)
      // Degraded markers hide nothing, so only live keys enter the row lookup.
      // **Degraded markers' keys must also enter hiddenRowKeys** —
  //   otherwise `isSeqHidden` stays false ⇒ even action rows aren't suppressed (pairs with the half at :982; both are required).
  for (const key of rowKeys) hiddenRowKeys.add(key)
    }
    // ── Should hide but didn't ────────────────────────────────
    // The original rule lived inside the RecallMarkerRow component ⇒ when `markers.length === 0` the component doesn't render at all,
    // and that failure path **never gets logged**. The verdict moved here: as long as anyone consumes the hide plan (hidePlanOf's
    // memo guarantees one computation per snapshot), this will necessarily be seen.
    // The rule is verbatim identical to the component's original: non-legacy, non-fold (folds allow 40% degradation), yet has no keys at all.
    try {
      const op = marker.data?.op
      const miss = marker.data?.legacy !== true && op !== 'fold'
        && (keys === null || keys.length === 0)
      if (miss) {
        // `why` = honest cause judgment (0.4.124-fix): each of the three resolution tiers must explain its own failure mode; don't just leave
        // "no-hidden-keys" — the production incident was exactly "the set was obtained, but the rows were outside the window" (see the node-ledger comment),
        // a completely different failure from "the set was never obtained at all".
        const why = resolved.source === 'none'
          ? (resolved.auditSeq !== null && !resolved.auditSeqsAvailable ? 'audit-unreachable' : 'no-shadowed-set')
          : (resolved.seqs.length === 0 ? 'no-shadowed-set' : 'shadowed-seqs-not-in-window')
        missDetails.push({
          key: String(marker.key),
          reason: 'no-hidden-keys',
          why,
          op: String(op ?? ''),
          seq: Number.isFinite(marker.data?.seq) ? marker.data.seq : null,
          seqCount: resolved.seqs.length,
          seqSource: resolved.source,
          auditSeq: resolved.auditSeq,
          // Whether the paired audit event can be found by seq among the snapshot's nodes; not finding it isn't an error
          // (audit segments are log-only and produce no view node), but it must still be **reported honestly** — no silence.
          auditNodeAvailable: resolved.auditNodeAvailable,
          auditSeqsAvailable: resolved.auditSeqsAvailable,
          range: resolved.range,
          degraded,
          markerCount: markers.length,
          rowCount,
        })
      }
    } catch { /* diagnostics must never interrupt plan computation */ }
  }
  // `useSeqHidden` resolves the row key as the FIRST non-marker node at the seq.
  const seqToKey = new Map()
  for (const node of nodes.values()) {
    if (node.kind === 'recall-marker') continue
    if (typeof node.anchorSeq === 'number' && !seqToKey.has(node.anchorSeq)) seqToKey.set(node.anchorSeq, node.key)
  }
  hidePlanCacheSnapshot = snapshot
  hidePlanCacheEpoch = hidePlanEpoch
  hidePlanCacheSession = sessionId ?? null
  hidePlanCacheBranch = branchEpoch
  hidePlanCacheValue = {
    planFor: (key) => plans.get(key) ?? null,
    hiddenFor: (key) => plans.get(key)?.keys ?? null,
    unionRatio: rowCount > 0 ? union.size / rowCount : 0,
    rowCount,
    firstMarkerKey: markers[0].key,
    // Diagnostic (same as the EMPTY_HIDE_PLAN comment) — how many markers were actually seen and which keys are in the table.
    markerCount: markers.length,
    planKeys: [...plans.keys()],
    missDetails,
    cancelledCount,
    isSeqHidden: (seq) => {
      if (seq === undefined || seq === null) return false
      const key = seqToKey.get(seq)
      return key !== undefined && hiddenRowKeys.has(key)
    },
  }
  return hidePlanCacheValue
}

function useMarkerHidePlan(useChat, sessionId) {
  useLedgerVersion()
  useBranchVersion()
  return useChat((snapshot) => hidePlanOf(snapshot, sessionId))
}

/**
 * True when the chat row for surface `seq` is hidden right now. Reads the
 * per-snapshot plan (see `hidePlanOf`) instead of rescanning the node map per
 * row × marker, so it is O(1) per row once the plan exists for the snapshot.
 */
function useSeqHidden(useChat, sessionId, seq) {
  useLedgerVersion()
  useBranchVersion()
  return useChat((snapshot) => hidePlanOf(snapshot, sessionId).isSeqHidden(seq))
}

/**
 * True when `seq` was shadowed by ANY recall/edit/regenerate/compaction
 * marker — the OPERATION-FEASIBILITY dimension, distinct from visual hiding:
 * a shadowed message can never be edited/recalled again (the host rejects it
 * with target-shadowed), so its action entries must be hidden even when the
 * row itself stays visible (guard-degraded or compacted).
 */
function useShadowed(useChat, seq) {
  useLedgerVersion()
  return useChat((snapshot) => {
    if (seq === undefined || seq === null) return false
    for (const node of snapshot.nodes.values()) {
      // Include compact markers: compacted messages are also un-editable.
      // A marker the host neutralized on disk no longer shadows anything.
      if (typeof node.data?.markerId === 'string' && neutralizedLedger().has(node.data.markerId)) continue
      if (node.kind === 'recall-marker' && Array.isArray(node.data?.shadowedSeqs)
        && node.data.shadowedSeqs.includes(seq)) {
        return true
      }
    }
    return false
  })
}

/**
 * "Should hide but didn't" — **consumer-side** verdict + reporting (0.4.124, structural fix).
 *
 * Why the move (positioning from an independent audit): the original rule lived inside the `RecallMarkerRow`
 * component body, and `hidePlanOf` takes `EMPTY_HIDE_PLAN` when `markers.length === 0`, so the component
 * **doesn't render at all** ⇒ the most likely failure path (marker never entered the client snapshot: event
 * stripped by the pipeline / not in window) **never gets logged**; and with only `console.warn`, the host log
 * has 0 hits ⇒ can't be located after the fact.
 *
 * Now both exits fire:
 *   ① renderer `console.warn` (visible to a human on the spot);
 *   ② `callOp('clientReport', …)` ← the **only** channel for the client half into the host log
 *      (lib/http.js's clientReport branch prints `source` verbatim).
 *
 * Two rule classes (zero noise on the normal path: if neither hits, nothing is logged):
 *   ① `plan.missDetails` — the plan **has** markers but produced no hide keys (non-legacy/non-fold);
 *      the verdict is already computed in hidePlanOf (the consumer side only reads).
 *   ② **expectation ledger** — the blind spot where `markers.length === 0`: after a delete/edit/regenerate
 *      **succeeds**, register one expectation that "targetSeq should have been hidden"; if the consumer side
 *      still can't see that row hidden after the grace period, the marker never entered the snapshot ⇒
 *      report `marker-not-in-snapshot`.
 *      Grace period + report-once-only (dedup) = the normal event-driven path emits no noise.
 */

/** Grace period for the expectation ledger: the host append → client snapshot push is usually millisecond-level; still absent after 5s = anomaly. */
const HIDE_MISS_GRACE_MS = 5000

/** sessionId → Map(targetSeq, {op, at}). Registered after a delete/edit/regenerate succeeds (see expectHiddenRows). */
const hideExpectations = new Map()
/** Rule keys already reported (dedup: `plan.missDetails` by marker key, expectations by session|op|seq). */
const hideMissReported = new Set()

/**
 * Register one "N rows should have been hidden" expectation (when the op succeeded and its return value indeed reported the shadowed-node count).
 * @param {string} sessionId
 * @param {string} op
 * @param {number} targetSeq - the target message's seq (delete/edit = target message; regenerate = the resent reply)
 * @param {number} shadowed - the number of shadowed nodes returned by the host (`> 0` counts as "should have hidden")
 */
function expectHiddenRows(sessionId, op, targetSeq, shadowed) {
  try {
    if (!(Number(shadowed) > 0)) return
    if (!Number.isSafeInteger(targetSeq) || targetSeq < 0) return
    const sid = String(sessionId ?? '')
    if (sid === '') return
    let bySeq = hideExpectations.get(sid)
    if (!bySeq) { bySeq = new Map(); hideExpectations.set(sid, bySeq) }
    bySeq.set(targetSeq, { op: String(op ?? ''), at: Date.now() })
  } catch { /* the diagnostic ledger must never interrupt the caller */ }
}

/** Two exits (warn + clientReport); `key` dedup ⇒ the same rule is reported only once. */
function reportHideMiss(key, detail) {
  if (hideMissReported.has(key)) return
  hideMissReported.add(key)
  const line = `hide-miss:${detail?.reason ?? 'unknown'} ${JSON.stringify(detail ?? {})}`.slice(0, 480)
  try { console.warn(`[dsh-simple-chat-edit] ${line}`) } catch { /* a warning must never interrupt rendering */ }
  try {
    const sent = callOp('clientReport', { id: name, source: line.slice(0, 200) })
    if (sent && typeof sent.catch === 'function') sent.catch(() => { /* log only */ })
  } catch { /* a report failure never affects the business path */ }
}

/**
 * Consume the hide plan and report "should hide but didn't". **Called by consumer-side components** (no early
 * return may precede useChat; UserActionsRow / AssistantActions both call it before their early exits).
 *
 * The verdict only reads the snapshot; both exits are **idempotent** (reporting dedups by key; ledger entries are
 * cleared only once) ⇒ the same snapshot consumed by multiple rows/multiple times still leaves only one log line;
 * zero side effects on the normal path.
 * @param {Function} useChat - the chat snapshot selector injected by the host
 * @param {string} sessionId
 */
function useHideMissReport(useChat, sessionId) {
  // ① Miss already computed in the plan (markers present but no keys).
  useChat((snapshot) => {
    try {
      const plan = hidePlanOf(snapshot, sessionId)
      for (const detail of plan.missDetails ?? []) {
        reportHideMiss(`plan:${detail.key}`, { reason: 'no-hidden-keys', ...detail })
      }
    } catch { /* diagnostics must never interrupt rendering */ }
    return null
  })
  // ② Expectation ledger (covers the `markers.length === 0` blind spot: marker never entered the snapshot).
  useChat((snapshot) => {
    try {
      const bySeq = hideExpectations.get(String(sessionId ?? ''))
      if (!bySeq || bySeq.size === 0) return null
      const plan = hidePlanOf(snapshot, sessionId)
      const now = Date.now()
      for (const [targetSeq, expectation] of [...bySeq.entries()]) {
        // Hidden ⇒ expectation fulfilled, clear the ledger entry (normal path: completely no log).
        if (plan.isSeqHidden(targetSeq)) { bySeq.delete(targetSeq); continue }
        // Target row not in this snapshot (not loaded / windowed out) ⇒ can't judge; don't misreport, don't clear the ledger (wait for it to arrive).
        if (!snapshotHasSeq(snapshot, targetSeq)) continue
        if (now - expectation.at < HIDE_MISS_GRACE_MS) continue
        bySeq.delete(targetSeq)
        reportHideMiss(`expect:${sessionId}|${expectation.op}|${targetSeq}`, {
          reason: 'marker-not-in-snapshot',
          sessionId: String(sessionId ?? ''),
          op: expectation.op,
          targetSeq,
          waitedMs: now - expectation.at,
          markerCount: plan.markerCount,
          rowCount: plan.rowCount,
        })
      }
    } catch { /* diagnostics must never interrupt rendering (expectation-ledger exit: a failed blind-spot report just means no report) */ }
    return null
  })
}

/** Whether a real conversation row anchored at that seq exists in the snapshot (the boundary between "can't judge" and "not hidden"). */
function snapshotHasSeq(snapshot, seq) {
  for (const node of snapshot?.nodes?.values?.() ?? []) {
    if (node.kind === 'recall-marker') continue
    if (node.anchorSeq === seq) return true
  }
  return false
}

/**
 * The chat-node map for a `conversation.view` entry, read through the host's
 * `useChat` standard prop.
 *
 * The view components call this UNCONDITIONALLY — the `useChat` call is never
 * written inside a ternary in a component body, so the component's own hook
 * sequence does not depend on whether the prop is present. `useChat` is part of
 * the `conversation.view` standard kit on both measured host generations; a
 * host that does not supply it yields `undefined` (jumps then report
 * `no-node-source`) instead of crashing the view.
 */
const NO_CHAT_SELECTOR = () => undefined
function useChatNodes(useChat) {
  const read = typeof useChat === 'function' ? useChat : NO_CHAT_SELECTOR
  return read((snapshot) => snapshot?.nodes)
}
/** The display order of the live chat surface (for the "current path" block). */
function useChatOrder(useChat) {
  const read = typeof useChat === 'function' ? useChat : NO_CHAT_SELECTOR
  return read((snapshot) => snapshot?.order)
}

/**
 * R22 — the anchor seq of the LAST live node (the newest message on the current
 * path). The quiet rows' action is PURE naviation to this seq: no rollback call,
 * no scope selector, nothing destructive. `null` when the surface is empty (the
 * button is then a no-op instead of a broken jump).
 */
function latestSeqOf(nodes, order) {
  if (!(nodes instanceof Map)) return null
  const keys = Array.isArray(order) ? order : [...nodes.keys()]
  for (let i = keys.length - 1; i >= 0; i -= 1) {
    const node = nodes.get(keys[i])
    if (node && typeof node.anchorSeq === 'number') return node.anchorSeq
  }
  return null
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

/** "Delete" / "Regenerate" strip inside a finalized assistant reply's IconActions row. */
// ---------------------------------------------------------------------------
// Message actions — delete + reply editing (hard-fork additions).
//
// DSH renders a user message's action row as [timestamp][copy][slot
// `conversation.chat.user-actions`][branch], and an assistant reply's as [slot
// `conversation.chat.assistant-actions`][usage]. Both rows are revealed on
// hover by core CSS, so entries registered in those slots inherit the native
// cadence; a descendant carrying `data-action-ongoing` keeps a hover-only row
// visible while it runs.
//
// Editors and dialogs cannot live inside the action row: the row is faded with
// `opacity`, and `position:fixed` descendants of a faded ancestor inherit the
// fade. So the inline editors render from the plugin's own chat nodes and the
// delete confirmation renders from the frame-wide `shell.overlay` slot.
// ---------------------------------------------------------------------------

const MSG_UI = new Map()
const MSG_UI_LISTENERS = new Set()

const msgUiKey = (sessionId, seq) => `${String(sessionId ?? '')}\u0000${String(seq ?? '')}`

function msgUiOf(sessionId, seq) {
  return MSG_UI.get(msgUiKey(sessionId, seq)) ?? null
}

function patchMsgUi(sessionId, seq, patch) {
  const key = msgUiKey(sessionId, seq)
  const next = { ...(MSG_UI.get(key) ?? {}), ...patch }
  MSG_UI.set(key, next)
  for (const listener of MSG_UI_LISTENERS) {
    try { listener() } catch { /* a listener must never break the row */ }
  }
  return next
}

/** Subscribe a component to the per-message UI store (editing / ring / dialog). */
function useMsgUi(sessionId, seq) {
  const [, bump] = useState(0)
  useEffect(() => {
    const listener = () => bump((n) => n + 1)
    MSG_UI_LISTENERS.add(listener)
    return () => { MSG_UI_LISTENERS.delete(listener) }
  }, [])
  return [msgUiOf(sessionId, seq), (patch) => patchMsgUi(sessionId, seq, patch)]
}

// ---------------------------------------------------------------------------
// Branch views (version-ring conversation switching).
//
// The version ring used to be a text preview: picking an older version only
// rendered that version's text under the message. It now switches the whole
// conversation view to that edit branch: the fork marker that created the
// NEXT version is LIFTED (the viewed round returns to the flow) and a cutoff
// hides every row after the fork (the later branch). While a non-latest
// branch is viewed the conversation is read-only: message actions are
// disabled, the composer seat is locked and a frame-wide banner offers
// "Back to latest".
//
// Store shape: sessionId → { rootSeq, index, total } — raw, unvalidated.
// Consumers validate against the live snapshot through `branchViewFor`,
// which degrades a stale entry (root gone / index out of range after new
// edits / already at the latest version) to the normal latest-branch view.
// ---------------------------------------------------------------------------

const BRANCH_VIEWS = new Map()
const BRANCH_LISTENERS = new Set()
let branchEpoch = 0

function branchViewOf(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  return BRANCH_VIEWS.get(sessionId) ?? null
}

/** Set (or clear, with null) the branch view of one session; notifies subscribers. */
function setBranchView(sessionId, view) {
  if (typeof sessionId !== 'string' || sessionId === '') return
  const previous = BRANCH_VIEWS.get(sessionId) ?? null
  if (view === null) {
    if (previous === null) return
    BRANCH_VIEWS.delete(sessionId)
  } else {
    const next = { rootSeq: view.rootSeq, index: view.index, total: view.total }
    if (previous !== null
      && previous.rootSeq === next.rootSeq && previous.index === next.index && previous.total === next.total) return
    BRANCH_VIEWS.set(sessionId, next)
  }
  branchEpoch += 1
  for (const listener of [...BRANCH_LISTENERS]) {
    try { listener() } catch { /* a listener must never break the row */ }
  }
}

/** Subscribe a component to branch-view changes (any session). */
function useBranchVersion() {
  const [, bump] = useState(0)
  useEffect(() => {
    const listener = () => bump((n) => n + 1)
    BRANCH_LISTENERS.add(listener)
    return () => { BRANCH_LISTENERS.delete(listener) }
  }, [])
  return branchEpoch
}

/** The raw branch-view entry of one session (re-renders on change). */
function useBranchView(sessionId) {
  useBranchVersion()
  return branchViewOf(sessionId)
}

// Mounted-session registry: which session's chat rows are mounted RIGHT NOW.
// Inactive conversation tabs unmount (the host renders the view with
// `{only: activeViewId}`), so every mounted UserActionsRow belongs to the
// displayed session. BranchGuard uses this to target the banner + composer
// lock at the displayed conversation only — a branch view of a background
// session must not lock another session's composer.
const MOUNTED_SESSIONS = new Map()
const MOUNT_LISTENERS = new Set()
let mountEpoch = 0

function notifyMountChange() {
  mountEpoch += 1
  for (const listener of [...MOUNT_LISTENERS]) {
    try { listener() } catch { /* a listener must never break the row */ }
  }
}

/** Register this component's session as displayed while it stays mounted. */
function useMountedSession(sessionId) {
  useEffect(() => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    MOUNTED_SESSIONS.set(sessionId, (MOUNTED_SESSIONS.get(sessionId) ?? 0) + 1)
    notifyMountChange()
    return () => {
      const next = (MOUNTED_SESSIONS.get(sessionId) ?? 1) - 1
      if (next <= 0) MOUNTED_SESSIONS.delete(sessionId)
      else MOUNTED_SESSIONS.set(sessionId, next)
      notifyMountChange()
    }
  }, [sessionId])
}

/** The session whose chat is displayed: prefer one with an active branch view. */
function displayedBranchSession() {
  for (const [sessionId, count] of MOUNTED_SESSIONS) {
    if (count > 0 && branchViewOf(sessionId) !== null) return sessionId
  }
  for (const [sessionId, count] of MOUNTED_SESSIONS) {
    if (count > 0) return sessionId
  }
  return null
}

/** Subscribe to branch-view AND mounted-session changes (BranchGuard). */
function useBranchGuardState() {
  const [, bump] = useState(0)
  useEffect(() => {
    const listener = () => bump((n) => n + 1)
    BRANCH_LISTENERS.add(listener)
    MOUNT_LISTENERS.add(listener)
    return () => {
      BRANCH_LISTENERS.delete(listener)
      MOUNT_LISTENERS.delete(listener)
    }
  }, [])
  return branchEpoch + mountEpoch
}

/** Resolve a durable user message id to its chat node (seq + content). */
function useUserMessage(useChat, messageId) {
  const snapshot = useChat((s) => s)
  return useMemo(() => {
    if (!snapshot || messageId === undefined || messageId === null) return null
    const wanted = String(messageId)
    for (const node of snapshot.nodes.values()) {
      if (node.kind !== 'user') continue
      if (node.data?.messageId === undefined || String(node.data.messageId) !== wanted) continue
      return { seq: node.data.seq, content: node.data.content }
    }
    return null
  }, [snapshot, messageId])
}

/** Resolve a durable assistant message id to its finalized chat node. */
function useAssistantMessage(useChat, messageId) {
  const snapshot = useChat((s) => s)
  return useMemo(() => {
    if (!snapshot || messageId === undefined || messageId === null) return null
    const wanted = String(messageId)
    for (const node of snapshot.nodes.values()) {
      if (node.kind !== 'assistant-step') continue
      const final = node.data?.finalNode
      if (!final || final.messageId === undefined || String(final.messageId) !== wanted) continue
      const blocks = turnBlocksOf(snapshot, node.data?.turn)
      return {
        seq: final.seq,
        blocks: blocks.length > 0 ? blocks : (final.blocks ?? []),
        nodeKey: node.key,
        turn: node.data?.turn,
      }
    }
    return null
  }, [snapshot, messageId])
}

/** Every assistant-step node of one turn, ordered by step. */
function turnStepNodes(snapshot, turn) {
  const list = []
  if (!snapshot || turn === undefined || turn === null) return list
  for (const node of snapshot.nodes.values()) {
    if (node?.kind === 'assistant-step' && node.data?.turn === turn) list.push(node)
  }
  list.sort((a, b) => (Number(a.data?.step) || 0) - (Number(b.data?.step) || 0))
  return list
}

/**
 * All blocks of one turn in render order — every step's reasoning, text and tool
 * calls. A single `assistant/message` only carries the blocks of its own step
 * (usually one reasoning + one text), so listing that message alone would hide
 * every tool call and every earlier thought of the turn.
 */
function turnBlocksOf(snapshot, turn) {
  const blocks = []
  for (const node of turnStepNodes(snapshot, turn)) {
    const list = Array.isArray(node.data?.blocks) ? node.data.blocks : []
    for (const block of list) blocks.push(block)
  }
  return blocks
}

/** The official assistant-step node for one surface seq (used to hide it). */
function assistantNodeOf(snapshot, seq) {
  if (!snapshot || typeof seq !== 'number') return null
  for (const node of snapshot.nodes.values()) {
    if (node.kind === 'assistant-step' && node.data?.finalNode?.seq === seq) return node
  }
  return null
}

/** Call identity of a `tool-call` flow node (running call or settled result). */
function toolCallOfNode(node) {
  const root = node?.data?.root
  if (!root || typeof root !== 'object') return null
  const call = root.call && typeof root.call === 'object' ? root.call : root
  const callId = call.callId ?? call.id
  if (typeof callId !== 'string' || callId.length === 0) return null
  return { callId, name: typeof call.name === 'string' ? call.name : '', argsRaw: call.argsRaw ?? call.args }
}

/** One-line argument preview for a tool row (never throws). */
function argsPreviewOf(raw) {
  try {
    const text = typeof raw === 'string' ? raw : raw === undefined || raw === null ? '' : JSON.stringify(raw)
    if (typeof text !== 'string') return ''
    const flat = text.replace(/\s+/g, ' ').trim()
    if (flat.length === 0) return ''
    return flat.length > 96 ? `${flat.slice(0, 96)}…` : flat
  } catch {
    return ''
  }
}

/**
 * Every element of one finalized assistant reply, in render order.
 *
 * Prose and images live in the message content; a tool call is a *separate*
 * `tool-call` flow row (`node.data.root`, settled result or running call), and
 * the assistant block only carries its `callId` — that id is the bridge.
 *
 * @returns {Array<{index:number, kind:string, text?:string, callId?:string,
 *   name?:string, preview?:string, rowKey?:string|null, attachment?:object, raw?:object}>}
 */
function replyElementsOf(blocks, snapshot) {
  const list = Array.isArray(blocks) ? blocks : []
  const toolRows = new Map()
  if (snapshot && snapshot.nodes && typeof snapshot.nodes.values === 'function') {
    for (const node of snapshot.nodes.values()) {
      if (node?.kind !== 'tool-call') continue
      const call = toolCallOfNode(node)
      if (call === null) continue
      toolRows.set(call.callId, {
        key: typeof node.key === 'string' ? node.key : null,
        name: call.name,
        preview: argsPreviewOf(call.argsRaw),
      })
    }
  }
  const elements = []
  for (let index = 0; index < list.length; index += 1) {
    const block = list[index]
    const kind = typeof block?.kind === 'string' ? block.kind : 'other'
    if (kind === 'tool-call') {
      const callId = typeof block.callId === 'string' ? block.callId : ''
      const row = callId.length > 0 ? toolRows.get(callId) : undefined
      elements.push({
        index,
        kind: 'tool-call',
        callId,
        name: row?.name || (typeof block.name === 'string' ? block.name : ''),
        preview: row?.preview ?? argsPreviewOf(block.argsRaw),
        rowKey: row?.key ?? null,
      })
      continue
    }
    elements.push({
      index,
      kind,
      text: kind === 'text' || kind === 'reasoning' ? String(block?.text ?? '') : '',
      attachment: kind === 'image' ? block?.attachment : undefined,
      raw: kind === 'other' ? (block?.block ?? block) : undefined,
    })
  }
  return elements
}

/**
 * Image URL injection surface: the host's `uiConversation.imageUrl` resolves an attachment
 * into a renderable blob/data URL (used by the image previews on the edit and reply-rewrite
 * surfaces). Not injected ⇒ returns null and the preview degrades to placeholder copy.
 */
let attachmentImageUrl = null
function setAttachmentImageUrl(fn) {
  attachmentImageUrl = typeof fn === 'function' ? fn : null
}

/** Image URL of one attachment through the host's conversation service. */
function attachmentUrlOf(sessionId, attachment) {
  try {
    if (typeof attachmentImageUrl !== 'function') return null
    const url = attachmentImageUrl(sessionId, attachment)
    return typeof url === 'string' && url.length > 0 ? url : null
  } catch {
    return null
  }
}

/** Hide one official chat row (bubble or reply) without touching its content. */
function hideRowStyle(key, id) {
  if (typeof key !== 'string' || key.length === 0) return null
  const k = JSON.stringify(key)
  const css = `[data-chat-anchor-key=${k}],[data-chat-flow-key=${k}],[data-chat-node-key=${k}],[data-chat-anchor-key^=${JSON.stringify('[' + k)}],[data-chat-group-key*=${k}]{display:none!important}`
  return createElement('style', { id, dangerouslySetInnerHTML: { __html: css } })
}

const pencilGlyph = () => createElement('svg', {
  width: 14,
  height: 14,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
}, createElement('path', { d: 'M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z' }))

const trashGlyph = () => createElement('svg', {
  width: 14,
  height: 14,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
}, [
  createElement('path', { key: 'lid', d: 'M3 6h18' }),
  createElement('path', { key: 'body', d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' }),
  createElement('path', { key: 'stem', d: 'M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2' }),
  createElement('path', { key: 'left', d: 'M10 11v6' }),
  createElement('path', { key: 'right', d: 'M14 11v6' }),
])

/** One glyph button in the native action row (same metrics as the core ones). */
function iconAction(key, glyph, label, onClick, disabled, ongoing) {
  const props = {
    key,
    type: 'button',
    className: 'dsh-rt-icon',
    title: label,
    'aria-label': label,
    disabled: disabled === true,
    onClick,
  }
  if (ongoing === true) props['data-action-ongoing'] = ''
  return createElement('button', props, glyph)
}

/** Action row inside a finalized assistant reply: regenerate / edit / delete. */
function AssistantActions({ messageId, sessionId, useChat, t, useSessions, useSession }) {
  const message = useAssistantMessage(useChat, messageId)
  const seq = message?.seq
  const hidden = useSeqHidden(useChat, sessionId, seq)
  const shadowed = useShadowed(useChat, seq)
  useHideMissReport(useChat, sessionId)
  const subagentView = isSubagentSessionView({ sessionId, useSessions, useSession })
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(null)
  const [ui, patchUi] = useMsgUi(sessionId, seq)
  // Read-only while a non-latest branch is viewed: regenerate / rewrite /
  // delete would mutate the live conversation this view deliberately froze.
  const readOnly = branchViewFor(useChat((s) => s), sessionId) !== null

  if (hidden || shadowed || seq === undefined || subagentView) return null

  const run = (op) => {
    if (busy || readOnly) return
    setBusy(true)
    setFailure(null)
    callOp(op, { sessionId, messageId }).then((result) => {
      setBusy(false)
      if (result?.ok !== true) {
        setFailure(opFailureText(result?.error?.code, result?.error?.message || 'Operation failed; please try again', t))
        return
      }
      expectHiddenRows(sessionId, op, result.value?.seq, result.value?.shadowed)
    }, (error) => {
      setBusy(false)
      setFailure(error?.message ?? t('error.generic'))
    })
  }

  const ongoing = busy || ui?.confirm === 'delete' || ui?.replyEditing === true || readOnly
  return createElement('span', { className: 'dsh-rt-strip' }, [
    iconAction('regenerate', '↻', t('action.regenerate'), () => run('regenerate'), busy || readOnly, ongoing),
    iconAction('editReply', pencilGlyph(), t('action.editReplyAria'), () => patchUi({ replyEditing: true }), busy || readOnly, ongoing),
    iconAction('delete', trashGlyph(), t('action.deleteAria'), () => patchUi({ confirm: 'delete' }), busy || readOnly, ongoing),
    failure !== null ? createElement('span', { key: 'error', className: 'dsh-rt-error', role: 'status' }, failure) : null,
  ])
}

/** Action row inside a durable user message: edit / version ring / delete. */
function UserMessageActions({ messageId, sessionId, useChat, t }) {
  const message = useUserMessage(useChat, messageId)
  const seq = message?.seq
  const hidden = useSeqHidden(useChat, sessionId, seq)
  const shadowed = useShadowed(useChat, seq)
  useHideMissReport(useChat, sessionId)
  const snapshot = useChat((s) => s)
  const lineage = useMemo(
    () => (typeof seq === 'number' ? computeLineage(snapshot, seq) : { versions: [], edits: [] }),
    [snapshot, seq],
  )
  const [ui, patchUi] = useMsgUi(sessionId, seq)
  // Branch view: the ring switches the CONVERSATION view, not a text preview.
  const branch = branchViewFor(snapshot, sessionId)
  const readOnly = branch !== null
  const versions = lineage.versions
  const rootSeq = versions.length > 0 ? versions[0].seq : null
  const ringIndex = (branch !== null && rootSeq !== null && branch.rootSeq === rootSeq) ? branch.index : versions.length - 1
  // The viewed version's own row must keep rendering (its shadow marker is the
  // cutoff, neutralized for hiding) so its ring stays reachable.
  const viewingThis = readOnly && branch.viewedSeq === seq

  if (seq === undefined || message === null) return null
  if ((hidden || shadowed) && !viewingThis) return null

  const ongoing = ui?.editing === true || ui?.confirm === 'delete' || readOnly
  const goPrevVersion = () => {
    if (rootSeq === null || ringIndex <= 0) return
    setBranchView(sessionId, { rootSeq, index: ringIndex - 1, total: versions.length })
  }
  const goNextVersion = () => {
    if (rootSeq === null || ringIndex >= versions.length - 1) return
    const next = ringIndex + 1
    // Stepping onto the latest version returns to the normal read-write view.
    if (next >= versions.length - 1) setBranchView(sessionId, null)
    else setBranchView(sessionId, { rootSeq, index: next, total: versions.length })
  }
  const children = [
    iconAction(
      'edit',
      pencilGlyph(),
      t('action.editAria'),
      (event) => patchUi({
        editing: true,
        draft: textOf(message.content),
        // Isomorphic with the legacy pencil: measure the bubble before opening; the editor surface replicates the real rendered geometry.
        // Pass this message's text and official node keys so the bubble is attributed to this message first (never a neighbouring short bubble).
        bubbleSurface: measureBubbleSurface(findBubbleForTrigger(event?.currentTarget, textOf(message.content), collectBubbleKeys(snapshot, seq))),
      }),
      readOnly,
      ongoing,
    ),
  ]
  if (versions.length > 1) {
    children.push(createElement('span', { key: 'ring', className: 'dsh-rt-ring' }, [
      createElement('button', {
        key: 'prev',
        type: 'button',
        className: 'dsh-rt-ring-btn',
        title: t('ring.prev'),
        'aria-label': t('ring.prev'),
        disabled: ringIndex <= 0,
        onClick: goPrevVersion,
      }, '‹'),
      createElement('span', {
        key: 'count',
        className: 'dsh-rt-ring-count',
        title: t('ring.label', { current: ringIndex + 1, total: versions.length }),
        'aria-label': t('ring.label', { current: ringIndex + 1, total: versions.length }),
      }, `${ringIndex + 1}/${versions.length}`),
      createElement('button', {
        key: 'next',
        type: 'button',
        className: 'dsh-rt-ring-btn',
        title: t('ring.next'),
        'aria-label': t('ring.next'),
        disabled: ringIndex >= versions.length - 1,
        onClick: goNextVersion,
      }, '›'),
    ]))
  }
  children.push(iconAction('delete', trashGlyph(), t('action.deleteAria'), () => patchUi({ confirm: 'delete' }), readOnly, ongoing))
  return createElement('span', { className: 'dsh-rt-strip' }, children)
}

/** Confirmation for a delete (reversible later via Edit History "Undo delete"). */
function DeleteDialog({ t, busy, failure, onCancel, onDelete }) {
  return createElement('div', { className: 'dsh-rt-dialog-scrim', role: 'dialog', 'aria-modal': true }, createElement('div', { className: 'dsh-rt-dialog' }, [
    createElement('div', { key: 'title', className: 'dsh-rt-dialog-title' }, t('delete.title')),
    createElement('div', { key: 'body', className: 'dsh-rt-dialog-body' }, t('delete.body')),
    createElement('div', { key: 'hint', className: 'dsh-rt-dialog-hint' }, t('delete.fromHereHint')),
    failure !== null ? createElement('div', { key: 'error', className: 'dsh-rt-error', role: 'status' }, failure) : null,
    createElement('div', { key: 'actions', className: 'dsh-rt-dialog-actions' }, [
      createElement('button', { key: 'cancel', type: 'button', className: 'dsh-rt-dialog-btn', disabled: busy, onClick: onCancel }, t('action.cancel')),
      createElement('button', { key: 'single', type: 'button', className: 'dsh-rt-dialog-btn dsh-rt-dialog-btn-danger', disabled: busy, onClick: () => onDelete('single') }, t('delete.onlyThis')),
      createElement('button', { key: 'from', type: 'button', className: 'dsh-rt-dialog-btn dsh-rt-dialog-btn-danger', disabled: busy, onClick: () => onDelete('from') }, t('delete.fromHere')),
    ]),
  ]))
}

/**
 * Second confirmation for an edit that would shadow a large part of the
 * conversation (host returns `rollback-guide` + `needsConfirm`). The count is
 * the exact number of messages the user is about to lose from the view.
 */
function LargeEditDialog({ t, busy, failure, shadowed, onCancel, onConfirm }) {
  return createElement('div', { className: 'dsh-rt-dialog-scrim', role: 'dialog', 'aria-modal': true }, createElement('div', { className: 'dsh-rt-dialog' }, [
    createElement('div', { key: 'title', className: 'dsh-rt-dialog-title' }, t('edit.largeTitle')),
    createElement('div', { key: 'body', className: 'dsh-rt-dialog-body' }, t('edit.largeBody', { n: shadowed })),
    createElement('div', { key: 'hint', className: 'dsh-rt-dialog-hint' }, t('edit.largeHint')),
    failure !== null ? createElement('div', { key: 'error', className: 'dsh-rt-error', role: 'status' }, failure) : null,
    createElement('div', { key: 'actions', className: 'dsh-rt-dialog-actions' }, [
      createElement('button', { key: 'cancel', type: 'button', className: 'dsh-rt-dialog-btn', disabled: busy, onClick: onCancel }, t('action.cancel')),
      createElement('button', { key: 'confirm', type: 'button', className: 'dsh-rt-dialog-btn dsh-rt-dialog-btn-danger', disabled: busy, onClick: onConfirm }, t('edit.largeConfirm')),
    ]),
  ]))
}

/**
 * Frame-wide dialog host. Registered in `shell.overlay` because the action row
 * fades its whole subtree (opacity) — a dialog rendered there would be
 * invisible, and a scroll container would clip a fixed layer anyway.
 */
/**
 * Third confirmation: the edit/rewrite is legal for the surface, but the
 * history that stays behind already exceeds the model window (host returns
 * `capacity-guard` + `needsConfirm`). Sending it will most likely be rejected
 * upstream, so the user decides explicitly instead of getting a raw 400.
 */
function CapacityDialog({ t, busy, failure, tokens, window, onCancel, onConfirm }) {
  return createElement('div', { className: 'dsh-rt-dialog-scrim', role: 'dialog', 'aria-modal': true }, createElement('div', { className: 'dsh-rt-dialog' }, [
    createElement('div', { key: 'title', className: 'dsh-rt-dialog-title' }, t('edit.capacityTitle')),
    createElement('div', { key: 'body', className: 'dsh-rt-dialog-body' }, t('edit.capacityBody', { tokens, window })),
    createElement('div', { key: 'hint', className: 'dsh-rt-dialog-hint' }, t('edit.capacityHint')),
    failure !== null ? createElement('div', { key: 'error', className: 'dsh-rt-error', role: 'status' }, failure) : null,
    createElement('div', { key: 'actions', className: 'dsh-rt-dialog-actions' }, [
      createElement('button', { key: 'cancel', type: 'button', className: 'dsh-rt-dialog-btn', disabled: busy, onClick: onCancel }, t('action.cancel')),
      createElement('button', { key: 'confirm', type: 'button', className: 'dsh-rt-dialog-btn dsh-rt-dialog-btn-danger', disabled: busy, onClick: onConfirm }, t('edit.capacityConfirm')),
    ]),
  ]))
}

/**
 * Read-only branch-view banner + composer lock. Registered in `shell.overlay`
 * for the same reason as MessageDialogOverlay: the action row fades its
 * subtree with `opacity`, so a frame-wide notice must live above it.
 *
 * Target session: the displayed one (mounted rows registry) — prefer a session
 * that has an ACTIVE branch view, else the displayed session (which then has no
 * view and renders nothing). The composer lock (`data-dsh-rt-branch-readonly`
 * on <html>) applies only while the target session actually has a branch view,
 * so a background session's dormant entry never locks the visible composer.
 */
function BranchGuard({ t }) {
  useBranchGuardState()
  const sessionId = displayedBranchSession()
  const view = branchViewOf(sessionId)
  useEffect(() => {
    if (view === null) return undefined
    try { document.documentElement.setAttribute('data-dsh-rt-branch-readonly', '1') } catch { /* SSR-less host: never throws in practice */ }
    // `pointer-events:none` blocks clicks but not the keyboard: if focus is
    // still inside the composer seat, Enter would submit. Blur it out.
    try {
      const active = document.activeElement
      if (active && typeof active.closest === 'function' && active.closest('[data-composer-seat]')) active.blur()
    } catch { /* best-effort */ }
    return () => {
      try { document.documentElement.removeAttribute('data-dsh-rt-branch-readonly') } catch { /* ditto */ }
    }
  }, [view])
  if (view === null) return null
  return createElement('div', { className: 'dsh-rt-branch-banner', role: 'status' }, [
    createElement('span', { key: 'text', className: 'dsh-rt-branch-text' }, t('branch.readonly')),
    createElement('button', {
      key: 'back',
      type: 'button',
      className: 'dsh-rt-branch-back',
      title: t('branch.backToLatest'),
      onClick: () => setBranchView(sessionId, null),
    }, t('branch.backToLatest')),
  ])
}

function MessageDialogOverlay({ t }) {
  const [, bump] = useState(0)
  useEffect(() => {
    const listener = () => bump((n) => n + 1)
    MSG_UI_LISTENERS.add(listener)
    return () => { MSG_UI_LISTENERS.delete(listener) }
  }, [])

  let pending = null
  for (const [key, state] of MSG_UI) {
    const confirm = state?.confirm
    if (confirm === 'delete' || confirm === 'large' || confirm === 'capacity') { pending = { key, state }; break }
  }
  if (pending === null) return null

  const parts = pending.key.split('\u0000')
  const sessionId = parts[0]
  const seq = Number(parts[1])
  const state = pending.state
  const close = () => patchMsgUi(sessionId, seq, { confirm: null, confirmBusy: false, confirmFailure: null })

  if (state.confirm === 'large') {
    // The large-shadow confirmation can come from two entry points: message edit (editAndResend) and
    // reply rewrite (rewriteReply). After confirming, **replay that request as-is**, only adding
    // confirmLargeSpan — so the dialog just remembers op + args and never repeats the business judgment.
    const confirmOp = state.confirmOp === 'rewriteReply' ? 'rewriteReply' : 'editAndResend'
    const confirmArgs = confirmOp === 'rewriteReply'
      ? { ...(state.confirmArgs ?? {}), confirmLargeSpan: true }
      : {
        sessionId,
        messageId: state.confirmMessageId,
        text: state.confirmText ?? '',
        confirmLargeSpan: true,
      }
    const confirmLarge = () => {
      if (state.confirmBusy === true) return
      patchMsgUi(sessionId, seq, { confirmBusy: true, confirmFailure: null })
      callOp(confirmOp, confirmArgs).then((result) => {
        if (result?.ok !== true) {
          patchMsgUi(sessionId, seq, {
            confirmBusy: false,
            confirmFailure: opFailureText(result?.error?.code, result?.error?.message ?? null, t) ?? t('edit.largeFailed'),
          })
          return
        }
        expectHiddenRows(sessionId, confirmOp, result.value?.seq, result.value?.shadowed)
        patchMsgUi(sessionId, seq, {
          confirm: null,
          confirmBusy: false,
          confirmFailure: null,
          editing: false,
          replyEditing: false,
        })
      }, (error) => {
        patchMsgUi(sessionId, seq, { confirmBusy: false, confirmFailure: error?.message ?? t('edit.largeFailed') })
      })
    }
    return createPortal(createElement(LargeEditDialog, {
      t,
      busy: state.confirmBusy === true,
      failure: state.confirmFailure ?? null,
      shadowed: Number(state.confirmShadowed) || 0,
      onCancel: close,
      onConfirm: confirmLarge,
    }), document.body)
  }

  if (state.confirm === 'capacity') {
    // Same "replay as-is" mechanism: after confirming, only confirmCapacity is added; the business judgment stays on the Host.
    const capacityOp = state.confirmOp === 'rewriteReply' ? 'rewriteReply' : 'editAndResend'
    const capacityArgs = capacityOp === 'rewriteReply'
      ? { ...(state.confirmArgs ?? {}), confirmCapacity: true }
      : {
        sessionId,
        messageId: state.confirmMessageId,
        text: state.confirmText ?? '',
        confirmCapacity: true,
      }
    const confirmCapacity = () => {
      if (state.confirmBusy === true) return
      patchMsgUi(sessionId, seq, { confirmBusy: true, confirmFailure: null })
      callOp(capacityOp, capacityArgs).then((result) => {
        if (result?.ok !== true) {
          patchMsgUi(sessionId, seq, {
            confirmBusy: false,
            confirmFailure: opFailureText(result?.error?.code, result?.error?.message ?? null, t) ?? t('edit.capacityFailed'),
          })
          return
        }
        expectHiddenRows(sessionId, capacityOp, result.value?.seq, result.value?.shadowed)
        patchMsgUi(sessionId, seq, {
          confirm: null,
          confirmBusy: false,
          confirmFailure: null,
          editing: false,
          replyEditing: false,
        })
      }, (error) => {
        patchMsgUi(sessionId, seq, { confirmBusy: false, confirmFailure: error?.message ?? t('edit.capacityFailed') })
      })
    }
    return createPortal(createElement(CapacityDialog, {
      t,
      busy: state.confirmBusy === true,
      failure: state.confirmFailure ?? null,
      tokens: Number(state.confirmTokens) || 0,
      window: Number(state.confirmWindow) || 0,
      onCancel: close,
      onConfirm: confirmCapacity,
    }), document.body)
  }

  const remove = (scope) => {
    if (state.confirmBusy === true) return
    patchMsgUi(sessionId, seq, { confirmBusy: true, confirmFailure: null })
    // `from` is already confirmed by this dialog (it states that everything
    // after the message goes too), so the Host's large-span guard is satisfied
    // explicitly instead of raising a second confirmation.
    callOp('deleteMessage', { sessionId, seq, scope, confirmLargeSpan: scope === 'from' }).then((result) => {
      if (result?.ok !== true) {
        patchMsgUi(sessionId, seq, {
          confirmBusy: false,
          confirmFailure: opFailureText(result?.error?.code, result?.error?.message ?? null, t) ?? t('delete.failed'),
        })
        return
      }
      expectHiddenRows(sessionId, 'delete', result.value?.seq, result.value?.shadowed)
      close()
    }, (error) => {
      patchMsgUi(sessionId, seq, { confirmBusy: false, confirmFailure: error?.message ?? t('delete.failed') })
    })
  }
  // Portal to <body>: the overlay slot lives inside the Chat panel, whose
  // ancestors establish a containing block for fixed layers, so a dialog drawn
  // there is neither viewport-centred nor dimmed. A body portal is the only way
  // to get a true modal.
  return createPortal(createElement(DeleteDialog, {
    t,
    busy: state.confirmBusy === true,
    failure: state.confirmFailure ?? null,
    onCancel: close,
    onDelete: remove,
  }), document.body)
}

/**
 * Element-by-element editor for one assistant reply.
 *
 * Every element of the reply is listed — reasoning, text, tool calls, images —
 * and each one carries a keep checkbox, so anything can be removed from the
 * displayed reply. Only prose is editable; a tool call, image or unknown block
 * is shown read-only. The header toggles the whole list at once.
 */
function ReplyEditor({ t, sessionId, seq, blocks, snapshot, onClose, patchUi }) {
  const elements = useMemo(() => replyElementsOf(blocks, snapshot), [blocks, snapshot])
  const [kept, setKept] = useState(() => elements.map(() => true))
  const [drafts, setDrafts] = useState(() => elements.map((element) => element.text ?? ''))
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(null)

  const allKept = kept.every((flag) => flag !== false)

  // Save = **real rewrite**: the host replaces the whole turn with "original prompt + rewritten reply"; the old reply and every step of that turn leave the model surface together. Only items are sent here (keep/rewrite + original block index); the host adjudicates structural validity.
  const submit = (items) => {
    if (busy) return
    // `blockCount` lets the host reject "a reply changed after the editor opened": if the projected blocks and the message.content in the log differ in length, keeping by index would keep the wrong blocks.
    const args = { sessionId, seq, items, blockCount: Array.isArray(blocks) ? blocks.length : 0 }
    setBusy(true)
    setFailure(null)
    callOp('rewriteReply', args).then((result) => {
      setBusy(false)
      if (result?.ok === true) {
        expectHiddenRows(sessionId, 'rewriteReply', result.value?.seq, result.value?.shadowed)
        onClose()
        return
      }
      const error = result?.error ?? {}
      // Large shadowing (would delete many messages along with it) ⇒ go through the same "confirmation" dialog instead of a red error message.
      if (error.code === 'rollback-guide' && error.needsConfirm === true) {
        patchUi({
          confirm: 'large',
          confirmOp: 'rewriteReply',
          confirmArgs: args,
          confirmShadowed: Number(error.shadowed) || 0,
          confirmBusy: false,
          confirmFailure: null,
        })
        return
      }
      // Capacity pre-check: the history this rewrite leaves behind already exceeds the model window ⇒ let the user see it clearly before deciding.
      if (error.code === 'capacity-guard' && error.needsConfirm === true) {
        patchUi({
          confirm: 'capacity',
          confirmOp: 'rewriteReply',
          confirmArgs: args,
          confirmTokens: Number(error.tokens) || 0,
          confirmWindow: Number(error.window) || 0,
          confirmBusy: false,
          confirmFailure: null,
        })
        return
      }
      setFailure(opFailureText(error.code, error.message ?? null, t) ?? t('replyEdit.failed'))
    }, (error) => {
      setBusy(false)
      setFailure(error?.message ?? t('replyEdit.failed'))
    })
  }

  const save = () => {
    if (busy) return
    const items = []
    elements.forEach((element, position) => {
      if (kept[position] === false) return
      if (element.kind === 'text' || element.kind === 'reasoning') {
        const text = drafts[position] ?? ''
        if (text.trim().length === 0) return
        items.push({ kind: 'text', index: element.index, text })
        return
      }
      items.push({ kind: 'keep', index: element.index })
    })
    if (items.length === 0) {
      setFailure(t('replyEdit.empty'))
      return
    }
    submit(items)
  }

  const rows = elements.map((element, position) => {
    const keep = kept[position] !== false
    let label = t('replyEdit.other')
    if (element.kind === 'reasoning') label = t('replyEdit.reasoning')
    else if (element.kind === 'text') label = t('replyEdit.text')
    else if (element.kind === 'tool-call') label = element.name.length > 0 ? `${t('replyEdit.toolCall')} · ${element.name}` : t('replyEdit.toolCall')
    else if (element.kind === 'image') label = t('replyEdit.image')

    const head = createElement('div', { key: 'head', className: 'dsh-rt-reply-element-head' }, [
      createElement('span', { key: 'label', className: 'dsh-rt-reply-element-label' }, label),
      createElement('span', { key: 'leader', className: 'dsh-rt-reply-leader', 'aria-hidden': true }),
      createElement('input', {
        key: 'keep',
        type: 'checkbox',
        className: 'dsh-rt-reply-check',
        checked: keep,
        title: t('replyEdit.keepHint'),
        'aria-label': `${t('replyEdit.keepHint')} ${label}`,
        onChange: (event) => {
          const value = event.target.checked
          setKept((prev) => prev.map((flag, i) => (i === position ? value : flag)))
        },
      }),
    ])

    let body = null
    if (element.kind === 'text' || element.kind === 'reasoning') {
      body = createElement('textarea', {
        key: 'input',
        className: 'dsh-rt-reply-textarea',
        value: drafts[position] ?? '',
        rows: 4,
        'data-keep': keep ? '1' : '0',
        onChange: (event) => {
          const value = event.target.value
          setDrafts((prev) => prev.map((text, i) => (i === position ? value : text)))
        },
      })
    } else if (element.kind === 'image') {
      const url = attachmentUrlOf(sessionId, element.attachment)
      body = url === null
        ? createElement('div', { key: 'preview', className: 'dsh-rt-reply-preview' }, t('replyEdit.image'))
        : createElement('img', { key: 'preview', className: 'dsh-rt-reply-thumb', src: url, alt: '' })
    } else {
      const preview = element.kind === 'tool-call' ? (element.preview.length > 0 ? element.preview : t('replyEdit.toolCall')) : t('replyEdit.other')
      body = createElement('div', { key: 'preview', className: 'dsh-rt-reply-preview', 'data-keep': keep ? '1' : '0' }, preview)
    }

    return createElement('div', {
      key: `element-${position}`,
      className: 'dsh-rt-reply-element',
      'data-keep': keep ? '1' : '0',
    }, [head, body])
  })

  return createElement('div', { className: 'dsh-rt-reply-editor' }, [
    createElement('div', { key: 'head', className: 'dsh-rt-reply-editor-head' }, [
      createElement('div', { key: 'title', className: 'dsh-rt-reply-editor-title' }, t('replyEdit.title')),
      createElement('button', {
        key: 'toggle',
        type: 'button',
        className: 'dsh-rt-reply-toggle',
        disabled: busy || elements.length === 0,
        onClick: () => setKept(elements.map(() => !allKept)),
      }, allKept ? t('replyEdit.unselectAll') : t('replyEdit.selectAll')),
    ]),
    createElement('div', { key: 'body', className: 'dsh-rt-reply-editor-body' }, t('replyEdit.body')),
    createElement('div', { key: 'blocks', className: 'dsh-rt-reply-blocks' }, rows),
    failure !== null ? createElement('div', { key: 'error', className: 'dsh-rt-error', role: 'status' }, failure) : null,
    createElement('div', { key: 'actions', className: 'dsh-rt-reply-editor-actions' }, [
      createElement('button', { key: 'cancel', type: 'button', className: 'dsh-rt-dialog-btn', disabled: busy, onClick: onClose }, t('action.cancel')),
      createElement('button', { key: 'save', type: 'button', className: 'dsh-rt-dialog-btn dsh-rt-dialog-btn-primary', disabled: busy, onClick: save }, t('replyEdit.save')),
    ]),
  ])
}

/**
 * Hosts the reply editor for one finalized assistant reply.
 *
 * The rewrite itself is a real surface change (the host re-carries the turn and
 * appends the edited reply), so this node owns **no** rendered state of its own:
 * it draws the editor while `ui.replyEditing` is set and hides the official row
 * underneath it, and renders nothing at all otherwise.
 */
function AssistantEditNode({ node, sessionId, useChat, t }) {
  const seq = node.data?.seq
  const snapshot = useChat((s) => s)
  const [ui, patchUi] = useMsgUi(sessionId, seq)
  const assistantNode = useMemo(() => assistantNodeOf(snapshot, seq), [snapshot, seq])

  if (ui?.replyEditing !== true) return null

  const turn = assistantNode?.data?.turn
  const turnBlocks = useMemo(() => turnBlocksOf(snapshot, turn), [snapshot, turn])
  const blocks = turnBlocks.length > 0
    ? turnBlocks
    : (assistantNode?.data?.finalNode?.blocks ?? node.data?.blocks ?? [])
  // Editing the whole turn ⇒ every step row of this turn (thinking/tools/reply) is hidden first; the editor owns the turn exclusively.
  const stepNodes = turnStepNodes(snapshot, turn)
  const hides = stepNodes.length > 0
    ? stepNodes.map((stepNode) => hideRowStyle(stepNode.key, `dsh-rt-assistant-hide-${seq}-${stepNode.data?.step ?? 0}`))
    : [hideRowStyle(assistantNode?.key ?? null, `dsh-rt-assistant-hide-${seq}`)]
  return createElement('div', { className: 'dsh-rt-edited-reply' }, [
    ...hides,
    createElement(ReplyEditor, {
      key: 'editor',
      t,
      sessionId,
      seq,
      blocks,
      snapshot,
      patchUi,
      onClose: () => patchUi({ replyEditing: false }),
    }),
  ])
}

/**
 * **Inline alignment parameters** for the user-message action row (read-only measurement;
 * never writes DOM, never touches the official layout).
 *
 * The official user-message action row (`[timestamp][copy]`) lives inside the **previous** flow
 * node; this row is the independent flow node right after it. Merging them visually into one row
 * needs two measurements:
 *   · `deltaY` — the vertical shift that puts this row on the official row's baseline
 *     (official row top − this row top);
 *   · `officialMarginRight` — the width the official row shifts left to make room (this row's
 *     width + 8px gap), yielding the right-side slot ⇒ visual order `[timestamp][copy][resend][delete]`.
 * Official row not found / not measurable (old host, non-browser environment) ⇒ degrade to
 * `{ deltaY: 0, officialMarginRight: '', official: null }` (the caller keeps the natural document
 * flow: right-aligned on the line right below the official row, no transform, official styles untouched).
 *
 * @param {object|null} ourRow this row's root element
 * @returns {{deltaY:number, officialMarginRight:string, official:object|null}}
 */
export function inlineActionsPlacement(ourRow) {
  const FALLBACK = { deltaY: 0, officialMarginRight: '', official: null }
  try {
    if (!ourRow || typeof ourRow.getBoundingClientRect !== 'function') return FALLBACK
    const flow = typeof ourRow.closest === 'function' ? ourRow.closest('[data-chat-flow-kind]') : null
    const prev = flow === null || flow === undefined ? null : flow.previousElementSibling
    const official = prev && typeof prev.querySelector === 'function' ? prev.querySelector('[data-clock]') : null
    if (!official || typeof official.getBoundingClientRect !== 'function') return FALLBACK
    const ourRect = ourRow.getBoundingClientRect()
    const officialRect = official.getBoundingClientRect()
    const deltaY = officialRect.top - ourRect.top
    const width = ourRect.width
    if (!Number.isFinite(deltaY) || !Number.isFinite(width)) return FALLBACK
    return {
      deltaY: Math.round(deltaY),
      officialMarginRight: `${Math.max(0, Math.round(width + 8))}px`,
      official,
    }
  } catch {
    return FALLBACK
  }
}

/** "Edit" / "Delete" action row under one user message; delete echoes into the composer. */
/**
 * Walk the edit lineage of a user message: the original text plus each re-send
 * produced by an `edit` marker. Returns versions oldest->newest so the ring can
 * show `< i/m >` and switch the conversation view between branches.
 *
 * Marker `text` is empty for new-shape markers (the original is no longer carried
 * in the marker), so version text comes from the plugin's own `user-actions`
 * nodes (which still hold the message content in the snapshot).
 *
 * The chain is walked in BOTH directions from `seq`: backwards through the
 * markers whose resend IS the cursor (ancestors), then forwards through the
 * markers the cursor targets (descendants). Together the two walks make the
 * result independent of where `seq` sits in the chain — `branchViewFor`
 * re-derives the FULL chain from the OLDEST seq (`versions[0].seq`), which only
 * works because of the forward walk.
 *
 * `edits[j]` is the marker that turned `versions[j]` into `versions[j+1]`
 * (null when the link cannot be resolved). `branchViewFor` uses it to find the
 * CUTOFF fork of a viewed branch.
 */
function computeLineage(snapshot, seq) {
  if (!snapshot || !snapshot.nodes || typeof seq !== 'number') return { versions: [], edits: [] }
  const textBySeq = new Map()
  const edits = []
  for (const node of snapshot.nodes.values()) {
    if (node.kind === 'user-actions' && typeof node.data?.seq === 'number') {
      textBySeq.set(node.data.seq, textOf(node.data.content))
    } else if (node.kind === 'recall-marker' && node.data && node.data.op === 'edit' && !node.data.compact && !node.data.legacy) {
      const ts = node.data.targetSeq
      if (typeof ts === 'number') edits.push({ seq: node.data.seq, targetSeq: ts, key: node.key })
    }
  }
  if (!textBySeq.has(seq)) return { versions: [], edits: [] }
  // The version chain only accepts "this edit's own resend": the user message directly following each
  // edit marker is its new version. The old wording "take the nearest edit marker before the current
  // seq" also counted unrelated edits into every following message ⇒ the counter got a phantom +1
  // (especially visible when reloading history after a fork: the shadowed original message is still in
  // the snapshot, so any message after an edited position picks up a ghost version).
  const ordered = [...textBySeq.keys()].sort((a, b) => a - b)
  const resendOf = new Map()
  for (const marker of edits) {
    const next = ordered.find((s) => s > marker.seq)
    if (next !== undefined) resendOf.set(marker.seq, next)
  }
  const chain = [seq]
  const seen = new Set([seq])
  let cursor = seq
  for (let guard = 0; guard < 500; guard += 1) {
    let best = null
    for (const marker of edits) {
      if (resendOf.get(marker.seq) === cursor && !seen.has(marker.targetSeq) && textBySeq.has(marker.targetSeq)) {
        if (best === null || marker.seq > best.seq) best = marker
      }
    }
    if (best === null) break
    chain.push(best.targetSeq)
    seen.add(best.targetSeq)
    cursor = best.targetSeq
  }
  chain.reverse()
  // Forward walk: extend past the newest version toward messages that EDITED it.
  // `seen` already holds every ancestor, so this only ever appends newer seqs.
  cursor = chain[chain.length - 1]
  for (let guard = 0; guard < 500; guard += 1) {
    let best = null
    for (const marker of edits) {
      if (marker.targetSeq !== cursor) continue
      const resend = resendOf.get(marker.seq)
      if (resend === undefined || seen.has(resend) || !textBySeq.has(resend)) continue
      if (best === null || marker.seq > best.seq) best = marker
    }
    if (best === null) break
    const resend = resendOf.get(best.seq)
    chain.push(resend)
    seen.add(resend)
    cursor = resend
  }
  // Link each adjacent pair to the edit marker that produced it (cutoff lookup).
  const chainEdits = []
  for (let j = 0; j < chain.length - 1; j += 1) {
    let found = null
    for (const marker of edits) {
      if (marker.targetSeq !== chain[j]) continue
      if (resendOf.get(marker.seq) !== chain[j + 1]) continue
      if (found === null || marker.seq > found.seq) found = marker
    }
    chainEdits.push(found)
  }
  return { versions: chain.map((s) => ({ seq: s, text: textBySeq.get(s) ?? '' })), edits: chainEdits }
}

/**
 * Resolve this session's ACTIVE branch view against the live snapshot.
 *
 * The store entry ({rootSeq, index, total}) is raw user intent; this is the
 * validated projection every consumer reads. A stale entry (root message gone
 * from the snapshot, index out of range after new edits, or already pointing at
 * the latest version) degrades to `null` = the normal read-write latest view.
 *
 * @returns {null | {
 *   rootSeq: number, index: number, total: number,
 *   viewedSeq: number,
 *   cutoffKey: string | null, cutoffSeq: number | null,
 * }} `cutoffKey`/`cutoffSeq` identify the fork marker whose own hide is LIFTED
 *   (the viewed round returns to the flow) and whose position starts the CSS
 *   cutoff hiding the later branch (`hidePlanOf`).
 */
function branchViewFor(snapshot, sessionId) {
  const entry = branchViewOf(sessionId)
  if (entry === null) return null
  const rootSeq = entry.rootSeq
  if (typeof rootSeq !== 'number') return null
  const lineage = computeLineage(snapshot, rootSeq)
  const versions = lineage.versions
  // Stale: the root message left the snapshot (compaction, session switch,
  // reloaded history without it) ⇒ drop back to the latest view.
  if (versions.length === 0 || versions[0].seq !== rootSeq) return null
  const index = Math.max(0, Math.min(entry.index, versions.length - 1))
  // Viewing the latest version IS the normal read-write view.
  if (index >= versions.length - 1) return null
  const cutoff = lineage.edits[index] ?? null
  if (cutoff === null || cutoff === undefined) return null
  return {
    rootSeq,
    index,
    total: versions.length,
    viewedSeq: versions[index].seq,
    cutoffKey: typeof cutoff.key === 'string' ? cutoff.key : null,
    cutoffSeq: typeof cutoff.seq === 'number' ? cutoff.seq : null,
  }
}

/**
 * Anchor keys of the official (non-plugin) nodes at this message's anchorSeq,
 * so the bubble can be hidden while the inline editor replaces it.
 */
function collectBubbleKeys(snapshot, seq) {
  if (!snapshot || !snapshot.nodes || typeof seq !== 'number') return []
  const keys = []
  for (const node of snapshot.nodes.values()) {
    if (node.anchorSeq === seq && typeof node.key === 'string' && !PLUGIN_PSEUDO_KINDS.has(node.kind)) keys.push(node.key)
  }
  return keys
}

/**
 * dsh-simple-chat-edit: the per-message action row. Upstream's text "Edit" /
 * "Recall" chips are gone. In their place is the anthropic/chatgpt-style icon UI:
 *   - a pencil glyphicon that opens the inline editor (the editor replaces the
 *     bubble while editing);
 *   - a version ring `< n/m >` that cycles through this message's edit-lineage
 *     versions (the original text plus each re-send) and previews each version.
 * The user-side recall chip is intentionally dropped (upstream already removed
 * the assistant-side recall entry).
 */
/**
 * Inline editor for one durable user message.
 *
 * The action row itself lives in the native `conversation.chat.user-actions`
 * slot (see `UserMessageActions`); this node only renders what cannot live
 * inside that faded row: the editor that replaces the bubble, the version
 * preview and the transient status lines.
 */

const useIsoLayoutEffect = typeof window !== 'undefined' && typeof document !== 'undefined' ? useLayoutEffect : useEffect

const EDITOR_MIN_ROWS = 4
const EDITOR_DEFAULT_LINE_HEIGHT = 22
const EDITOR_MAX_AUTO_HEIGHT_PX = 420
const EDITOR_MAX_AUTO_VIEWPORT_RATIO = 0.55

/**
 * Compute the target pixel height and vertical overflow policy for the inline
 * edit textarea:
 *   - guaranteed comfort floor of >= 4 lines (follows host font-size scaling);
 *   - auto-grows with `scrollHeight` (or `initialContentHeight` before layout)
 *     up to a viewport-bounded cap (`min(420px, 55vh)`, at least 8 lines),
 *     scrolling internally above that cap;
 *   - once the user drags the native `resize: vertical` handle (`manualHeight`),
 *     their chosen height is respected across subsequent keystrokes.
 */
export function computeEditorTextareaLayout({
  scrollHeight = 0,
  lineHeight = EDITOR_DEFAULT_LINE_HEIGHT,
  initialContentHeight = 0,
  viewportHeight = 0,
  manualHeight = null,
} = {}) {
  const lh = Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : EDITOR_DEFAULT_LINE_HEIGHT
  const minHeight = Math.ceil(lh * EDITOR_MIN_ROWS)
  const vpCap = Number.isFinite(viewportHeight) && viewportHeight > 0
    ? Math.round(viewportHeight * EDITOR_MAX_AUTO_VIEWPORT_RATIO)
    : EDITOR_MAX_AUTO_HEIGHT_PX
  const maxAutoHeight = Math.max(minHeight * 2, Math.min(EDITOR_MAX_AUTO_HEIGHT_PX, vpCap))
  const measured = Number.isFinite(scrollHeight) && scrollHeight > 0 ? Math.ceil(scrollHeight) : 0
  const fallbackContent = Number.isFinite(initialContentHeight) && initialContentHeight > 0
    ? Math.ceil(initialContentHeight)
    : 0
  const needed = measured > 0 ? measured : fallbackContent

  if (Number.isFinite(manualHeight) && manualHeight > 0) {
    const height = Math.max(minHeight, Math.round(manualHeight))
    return {
      height,
      minHeight,
      maxAutoHeight,
      overflowY: needed > height + 1 ? 'auto' : 'hidden',
    }
  }

  const height = Math.min(maxAutoHeight, Math.max(minHeight, needed))
  return {
    height,
    minHeight,
    maxAutoHeight,
    overflowY: needed > maxAutoHeight + 1 ? 'auto' : 'hidden',
  }
}

/**
 * Locate the enclosing conversation scrollport so `scrollTop` can be anchored
 * synchronously across textarea auto-grow measurements (prevents scroll drift).
 */
function findEditorScrollContainer(el) {
  try {
    if (!el) return null
    if (typeof el.closest === 'function') {
      const hostScroller = el.closest('[data-conversation-scroll]')
      if (hostScroller) return hostScroller
    }
    const view = el.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null)
    let cur = el.parentElement ?? null
    while (cur) {
      const oy = view?.getComputedStyle ? view.getComputedStyle(cur).overflowY : ''
      if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && cur.scrollHeight > cur.clientHeight) {
        return cur
      }
      cur = cur.parentElement ?? null
    }
    return null
  } catch {
    return null
  }
}

/**
 * The inline edit textarea.
 *
 * Comfort floor (>= 4 lines) + auto-grow up to a viewport cap + native
 * `resize: vertical` support, without triggering conversation scroll drift:
 *   - outer `.dsh-rt-editor` wraps this textarea + the Cancel/Send button bar
 *     naturally (`height: auto`), so button chrome never eats into text rows;
 *   - height updates run inside `useLayoutEffect` before paint while locking
 *     the host scrollport's `scrollTop` / top-edge anchor in the same frame;
 *   - if the user manually resizes the textarea handle, that manual height is
 *     remembered and preserved while typing.
 */
function EditTextarea({ value, onChange, onKeyDown, className, autoFocus, initialContentHeight, lineHeight, ...rest }) {
  const ref = useRef(null)
  const appliedHeightRef = useRef(null)
  const manualHeightRef = useRef(null)

  const captureManualResize = (el) => {
    if (!el || appliedHeightRef.current === null) return false
    const inlineHeight = Number.parseFloat(el.style?.height)
    if (Number.isFinite(inlineHeight) && Math.abs(inlineHeight - appliedHeightRef.current) > 2) {
      manualHeightRef.current = inlineHeight
      appliedHeightRef.current = inlineHeight
      return true
    }
    return false
  }

  const syncHeight = () => {
    const el = ref.current
    if (!el || !el.style) return
    captureManualResize(el)

    const view = el.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null)
    const cs = view?.getComputedStyle ? view.getComputedStyle(el) : null
    const parsedLh = Number.parseFloat(cs?.lineHeight)
    const effectiveLh = Number.isFinite(parsedLh) && parsedLh > 0 ? parsedLh : lineHeight
    const viewportHeight = Number(view?.innerHeight) || 0

    const scroller = findEditorScrollContainer(el)
    const prevScrollTop = scroller ? scroller.scrollTop : null
    const prevTop = scroller && typeof el.getBoundingClientRect === 'function'
      ? el.getBoundingClientRect().top
      : null

    el.style.height = '0px'
    const measuredScrollHeight = Number(el.scrollHeight) || 0
    const layout = computeEditorTextareaLayout({
      scrollHeight: measuredScrollHeight,
      lineHeight: effectiveLh,
      initialContentHeight,
      viewportHeight,
      manualHeight: manualHeightRef.current,
    })
    el.style.height = `${layout.height}px`
    el.style.overflowY = layout.overflowY
    appliedHeightRef.current = layout.height

    if (scroller && prevScrollTop !== null) {
      const nextTop = prevTop !== null && typeof el.getBoundingClientRect === 'function'
        ? el.getBoundingClientRect().top
        : null
      if (prevTop !== null && nextTop !== null && Math.abs(nextTop - prevTop) > 0.5) {
        scroller.scrollTop = prevScrollTop + (nextTop - prevTop)
      } else if (scroller.scrollTop !== prevScrollTop) {
        scroller.scrollTop = prevScrollTop
      }
    }
  }

  useIsoLayoutEffect(() => {
    syncHeight()
  }, [value, initialContentHeight, lineHeight])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const onResize = () => syncHeight()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [initialContentHeight, lineHeight])

  useEffect(() => {
    const el = ref.current
    if (!el || autoFocus !== true) return
    // Focus WITHOUT scrolling the chat: a plain focus() (what React's
    // autoFocus does) scrolls the edited row into view — in a long conversation
    // that can jump to the very top, which then triggers the host's history
    // paging and a large scroll correction on the first keypress.
    try {
      el.focus({ preventScroll: true })
    } catch {
      el.focus()
    }
  }, [autoFocus])

  const onReleaseResize = () => {
    const el = ref.current
    if (!el || !el.style) return
    if (captureManualResize(el)) {
      const sh = Number(el.scrollHeight) || 0
      el.style.overflowY = sh > (manualHeightRef.current ?? 0) + 1 ? 'auto' : 'hidden'
    }
  }

  return createElement('textarea', {
    ...rest,
    ref,
    value,
    onChange,
    onKeyDown,
    onPointerUp: onReleaseResize,
    onMouseUp: onReleaseResize,
    className,
    rows: EDITOR_MIN_ROWS,
  })
}

/**
 * Match typography, padding, border, corner radius and background between the editor surface
 * and the original bubble (`[data-message-bubble]`): measured **before opening the editor**
 * (editing hides the original bubble via display:none) and stored in this message's UI state.
 * Also records the bubble's inner `contentHeight` and computed `lineHeight` so `EditTextarea`
 * can size accurately without subtracting button-bar chrome from the text area.
 *
 * @param {Element|null} bubble the original bubble element (`[data-message-bubble]`)
 * @returns {{width:string,height:string,contentHeight:number,lineHeight:number,padding:string,border:string,borderRadius:string,font:string,background:string}|null}
 */
export function measureBubbleSurface(bubble) {
  try {
    if (!bubble || typeof bubble.getBoundingClientRect !== 'function') return null
    const rect = bubble.getBoundingClientRect()
    if (!rect || !(rect.width > 0)) return null
    const cs = bubble.ownerDocument?.defaultView?.getComputedStyle
      ? bubble.ownerDocument.defaultView.getComputedStyle(bubble)
      : window.getComputedStyle(bubble)
    const px = (v) => (v && v !== 'auto' ? v : '')
    const num = (v) => {
      const n = Number.parseFloat(v)
      return Number.isFinite(n) ? n : 0
    }
    const verticalInset = num(cs.paddingTop) + num(cs.paddingBottom) + num(cs.borderTopWidth) + num(cs.borderBottomWidth)
    const contentHeight = Math.max(0, Math.round(rect.height - verticalInset))
    const parsedLh = num(cs.lineHeight)
    const parsedFs = num(cs.fontSize)
    const lineHeight = parsedLh > 0
      ? parsedLh
      : (parsedFs > 0 ? Math.round(parsedFs * 1.57) : EDITOR_DEFAULT_LINE_HEIGHT)
    const bg = cs.backgroundColor
    const solid = !!bg && bg !== 'transparent' && !/rgba\([^)]*0\s*\)$/.test(bg)
    return {
      width: `${Math.round(rect.width)}px`,
      height: `${Math.round(rect.height)}px`,
      contentHeight,
      lineHeight,
      padding: [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft].map(px).join(' '),
      border: `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`,
      borderRadius: px(cs.borderTopLeftRadius),
      font: `${cs.fontWeight} ${cs.fontSize}/${cs.lineHeight} ${cs.fontFamily}`,
      background: solid
        ? `color-mix(in srgb, ${bg} 88%, var(--dsw-alias-label-primary, #808080))`
        : 'var(--dsw-alias-interactive-bg-hover-solid, var(--dsw-alias-bg-elevated))',
    }
  } catch {
    return null
  }
}

/**
 * Find the `[data-message-bubble]` belonging to the user message being edited:
 *   1. Exact node-key lookup (`bubbleKeys` from `collectBubbleKeys(snapshot, seq)`):
 *      finds the official host row for this `seq`. If that row is mounted and has
 *      no `[data-message-bubble]` (e.g. attachment-only message), returns `null`
 *      immediately instead of misattributing a preceding short bubble.
 *   2. Enclosing host chat-node / bubble container of the trigger button (the
 *      native `conversation.chat.user-actions` pencil lives inside the same user
 *      message row as `[data-message-bubble]`, even when `@mention` chips or
 *      quote blocks alter `textContent`).
 *   3. Legacy fallback: normalized text-prefix match, then nearest preceding
 *      bubble in document order.
 */
export function findBubbleForTrigger(el, expectedText, bubbleKeys) {
  try {
    const doc = el?.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
    if (!doc) return null
    if (el && typeof el.closest === 'function') {
      const own = el.closest('[data-message-bubble]')
      if (own) return own
    }
    if (Array.isArray(bubbleKeys) && bubbleKeys.length > 0 && typeof doc.querySelector === 'function') {
      for (const key of bubbleKeys) {
        if (typeof key !== 'string' || key === '') continue
        const k = JSON.stringify(key)
        const hostRow = doc.querySelector(
          `[data-chat-node-key=${k}],[data-chat-flow-key=${k}],[data-chat-anchor-key=${k}]`,
        )
        if (!hostRow) continue
        const hit = (typeof hostRow.matches === 'function' && hostRow.matches('[data-message-bubble]'))
          ? hostRow
          : hostRow.querySelector?.('[data-message-bubble]') ?? null
        if (hit) {
          const r = typeof hit.getBoundingClientRect === 'function' ? hit.getBoundingClientRect() : null
          if (!r || r.width > 0) return hit
        }
        const rowRect = typeof hostRow.getBoundingClientRect === 'function' ? hostRow.getBoundingClientRect() : null
        if (rowRect && (rowRect.width > 0 || rowRect.height > 0)) return null
      }
    }
    if (el && typeof el.closest === 'function') {
      const hostNode = el.closest('[data-chat-node-key],[data-chat-flow-key],[data-chat-anchor-key]')
      if (hostNode && !hostNode.querySelector?.('.dsh-rt-user-row')) {
        const scoped = hostNode.querySelector?.('[data-message-bubble]') ?? null
        if (scoped) {
          const r = typeof scoped.getBoundingClientRect === 'function' ? scoped.getBoundingClientRect() : null
          if (!r || r.width > 0) return scoped
        }
      }
    }
    if (!el || typeof el.compareDocumentPosition !== 'function') return null
    const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim()
    const want = norm(expectedText).slice(0, 28)
    if (want) {
      const tRect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
      let textBest = null
      let bestDy = Infinity
      for (const b of doc.querySelectorAll('[data-message-bubble]')) {
        if (!norm(b.textContent).startsWith(want)) continue
        const r = typeof b.getBoundingClientRect === 'function' ? b.getBoundingClientRect() : null
        if (!r || !(r.width > 0)) continue
        if (!tRect) { if (!textBest) textBest = b; continue }
        const dy = Math.abs((r.top + r.bottom) / 2 - (tRect.top + tRect.bottom) / 2)
        if (dy < bestDy) { bestDy = dy; textBest = b }
      }
      if (textBest) return textBest
    }
    let best = null
    for (const b of doc.querySelectorAll('[data-message-bubble]')) {
      if (el.compareDocumentPosition(b) & 2) best = b
    }
    return best
  } catch {
    return null
  }
}

function UserActionsRow({ node, sessionId, useChat, inputActions, t, useSessions, useSession }) {
  const { seq, messageId, content } = node.data
  const hidden = useSeqHidden(useChat, sessionId, seq)
  const shadowed = useShadowed(useChat, seq)
  useHideMissReport(useChat, sessionId)
  const subagentView = isSubagentSessionView({ sessionId, useSessions, useSession })
  const config = useConfig()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(null)
  const [reopenBlocked, setReopenBlocked] = useState(false)
  const [pausing, setPausing] = useState(false)
  const [pauseNotice, setPauseNotice] = useState(null)
  const busyRef = useRef(false)
  const snapshot = useChat((s) => s)
  const [ui, patchUi] = useMsgUi(sessionId, seq)
  const editing = ui?.editing === true
  const rowRef = useRef(null)
  // Editor surface geometry: the pencil's onClick measures the bubble before opening the editor
  // and writes it into this message's UI store (both the native-slot pencil and this row's legacy
  // pencil write here); null ⇒ static CSS approximation.
  const bubbleSurface = (ui?.bubbleSurface && typeof ui.bubbleSurface === 'object') ? ui.bubbleSurface : null
  const draft = typeof ui?.draft === 'string' ? ui.draft : ''
  const lineage = useMemo(() => computeLineage(snapshot, seq), [snapshot, seq])
  const versions = lineage.versions
  // ── Branch view (version-ring conversation switching) ─────────────────────
  // The ring switches the whole conversation view to a branch: this session's
  // entry is validated against the live snapshot; while a non-latest branch is
  // viewed the conversation is READ-ONLY (actions disabled, composer locked by
  // BranchGuard, banner on top). `viewingThis` keeps the viewed version's own
  // row mounted (its shadow marker is the neutralized cutoff) so its ring — and
  // with it navigation back/forward — stays reachable.
  const branch = branchViewFor(snapshot, sessionId)
  const readOnly = branch !== null
  const rootSeq = versions.length > 0 ? versions[0].seq : null
  const ringIndex = (branch !== null && rootSeq !== null && branch.rootSeq === rootSeq) ? branch.index : versions.length - 1
  const viewingThis = readOnly && branch.viewedSeq === seq
  // Keep this session registered as displayed while the row is mounted
  // (BranchGuard targets the banner + composer lock at the displayed session).
  useMountedSession(sessionId)
  // Stale-entry cleanup: the entry outlived its lineage (root compacted away,
  // chain shortened by a neutralized marker, or already at the latest version)
  // ⇒ drop it so the normal read-write view comes back. Runs in every mounted
  // row of the session; setBranchView(null) is idempotent.
  useEffect(() => {
    if (branchViewOf(sessionId) === null) return
    if (branch === null) setBranchView(sessionId, null)
  }, [snapshot, sessionId, branch])
  const bubbleHideKeys = useMemo(
    () => (editing ? collectBubbleKeys(snapshot, seq) : []),
    [snapshot, seq, editing],
  )

  if (subagentView) return null
  if ((hidden || shadowed) && !viewingThis) return null

  const setDraft = (value) => patchUi({ draft: value })
  const openEditor = (event) => {
    // Measuring the bubble must happen before the editing state takes effect (editing hides the
    // original bubble): locate the bubble this trigger belongs to, and after measuring write it
    // into the store together with the editing state, so the editor surface and the trigger share one bubble.
    const trigger = event?.currentTarget ?? rowRef.current
    patchUi({
      editing: true,
      draft: textOf(content),
      bubbleSurface: measureBubbleSurface(findBubbleForTrigger(trigger, textOf(content), collectBubbleKeys(snapshot, seq))),
    })
    setFailure(null)
    setReopenBlocked(false)
  }
  const closeEditor = () => {
    patchUi({ editing: false, bubbleSurface: null })
    setFailure(null)
    setReopenBlocked(false)
  }

  const settle = (result, op, extra = {}) => {
    setBusy(false)
    if (!result || result.ok !== true) {
      const code = result?.error?.code
      // Large-edit guard: the Host refuses to shadow a big slice of the
      // conversation until the user has seen how many messages it removes.
      // Show the confirmation instead of an error string.
      if (code === 'rollback-guide' && result?.error?.needsConfirm === true) {
        setFailure(null)
        setReopenBlocked(false)
        patchUi({
          confirm: 'large',
          confirmShadowed: Number(result.error.shadowed) || 0,
          confirmText: typeof extra?.text === 'string' ? extra.text : draft,
          confirmMessageId: messageId,
          confirmBusy: false,
          confirmFailure: null,
        })
        return
      }
      // Capacity pre-check: the history this edit leaves behind exceeds the model window ⇒ confirm first, then decide whether to force-send.
      if (code === 'capacity-guard' && result?.error?.needsConfirm === true) {
        setFailure(null)
        setReopenBlocked(false)
        patchUi({
          confirm: 'capacity',
          confirmTokens: Number(result.error.tokens) || 0,
          confirmWindow: Number(result.error.window) || 0,
          confirmText: typeof extra?.text === 'string' ? extra.text : draft,
          confirmMessageId: messageId,
          confirmBusy: false,
          confirmFailure: null,
        })
        return
      }
      setFailure(opFailureText(code, result?.error?.message ?? null, t))
      setReopenBlocked(op === 'editAndResend' && extra.roundOnly !== true && isReopenBlocked(code))
      return
    }
    setReopenBlocked(false)
    if (result.value?.markerT1Broken === true) setFailure(t('marker.t1Broken'))
    expectHiddenRows(sessionId, op, result.value?.seq, result.value?.shadowed)
    if (op !== 'editAndResend') return

    if (result.value?.resendMessageId && result.value?.originalText !== undefined) {
      editReferences.set(result.value.resendMessageId, result.value.originalText)
    }
    patchUi({ editing: false })
  }

  const run = (op, extra = {}) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setFailure(null)
    setReopenBlocked(false)
    // Edit-resend hands the original message's image blocks to the host too: new message = new text + original attachments
    // (the old implementation sent text only, leaving images in the composer for the user to resend manually).
    const payload = op === 'editAndResend'
      ? { sessionId, messageId, images: recallImageBlocks(content), ...extra }
      : { sessionId, messageId, ...extra }
    callOp(op, payload).then((result) => {
      busyRef.current = false
      settle(result, op, extra)
    }, (error) => {
      busyRef.current = false
      setBusy(false)
      setFailure(error?.message ?? t('error.generic'))
    })
  }

  const submitEdit = () => {
    const text = draft
    // Always pause the running turn before submitting an edit (mandated behavior).
    // The previous conversation branch is stopped; the version ring provides read-only
    // access to view previous branches.
    setPausing(true)
    setPauseNotice(null)
    pauseRunningTurn(sessionId).then((outcome) => {
      setPausing(false)
      const noticeKey = RECALL_PAUSE_NOTICE[outcome.status]
      if (noticeKey) setPauseNotice(t(noticeKey))
      if (outcome.status !== 'idle' && outcome.status !== 'paused') reportRecallPause(sessionId, outcome)
      run('editAndResend', { text })
    }, (error) => {
      setPausing(false)
      reportRecallPause(sessionId, { status: 'failed', detail: pauseErrorText(error) })
      run('editAndResend', { text })
    })
  }

  const bubbleHideCss = hideRulesCss(bubbleHideKeys)

  // Expand the editor horizontally to the full available user-bubble column width
  // (matching `.userStack`'s max-width axis in `.dsh-rt-editor`), so editing a 2-word
  // message isn't cramped into a 208px box; if the measured bubble was even wider,
  // allow at least its measured width. Vertical height is NOT pinned on the outer
  // container: `.dsh-rt-editor` wraps `EditTextarea` + the 10px gap + the 32px
  // Cancel/Send button bar naturally, so button chrome never steals text rows and
  // native `resize: vertical` on the textarea expands the card cleanly.
  const bubbleSurfaceWidth = Number.parseFloat(bubbleSurface?.width)
  const editorMaxWidth = Number.isFinite(bubbleSurfaceWidth) && bubbleSurfaceWidth > 0
    ? `max(min(calc(var(--dsh-chat-content-width, 748px) * .702), 82%), ${Math.round(bubbleSurfaceWidth)}px)`
    : undefined
  const editorSurfaceStyle = bubbleSurface === null ? null : {
    width: '100%',
    minWidth: '208px',
    maxWidth: editorMaxWidth,
    boxSizing: 'border-box',
    padding: bubbleSurface.padding,
    border: bubbleSurface.border,
    borderRadius: bubbleSurface.borderRadius || undefined,
    font: bubbleSurface.font,
    background: bubbleSurface.background,
  }
  const editor = (editing && !readOnly) ? createElement('div', {
    key: 'editor',
    className: 'dsh-rt-editor',
    style: editorSurfaceStyle ?? undefined,
  }, [
    createElement(EditTextarea, {
      key: 'textarea',
      className: 'dsh-rt-textarea',
      'aria-label': t('action.editAria'),
      value: draft,
      autoFocus: true,
      initialContentHeight: bubbleSurface?.contentHeight,
      lineHeight: bubbleSurface?.lineHeight,
      onChange: (event) => setDraft(event.target.value),
      onKeyDown: (event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          closeEditor()
          return
        }
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault()
          if (!busy && !pausing && draft.trim().length > 0) submitEdit()
        }
      },
    }),
    createElement('div', { key: 'buttons', className: 'dsh-rt-editor-buttons' }, [
      createElement('button', {
        key: 'cancel',
        type: 'button',
        className: 'dsh-rt-editor-cancel',
        disabled: busy || pausing,
        onClick: closeEditor,
      }, t('action.cancel')),
      reopenBlocked ? null : createElement('button', {
        key: 'send',
        type: 'button',
        className: 'dsh-rt-editor-send',
        title: t('action.sendFromHereHint'),
        disabled: busy || pausing || draft.trim().length === 0,
        onClick: submitEdit,
      }, t('action.send')),
    ]),
  ]) : null

  const status = [
    pausing ? createElement('div', { key: 'pausing', className: 'dsh-rt-pause-note', role: 'status' }, t('action.recallPausing')) : null,
    pauseNotice !== null ? createElement('div', { key: 'pause', className: 'dsh-rt-pause-note', role: 'status' }, pauseNotice) : null,
  ]

  const failureRow = failure === null ? null : createElement('div', { key: 'failure', className: 'dsh-rt-error', role: 'status' }, [
    createElement('span', { key: 'text', className: 'dsh-rt-error-text' }, failure),
    reopenBlocked ? createElement('div', { key: 'fallback', className: 'dsh-rt-error-fallback' }, [
      createElement('span', { key: 'why', className: 'dsh-rt-error-why' }, t('action.reopenBlocked')),
      createElement('button', {
        key: 'send',
        type: 'button',
        className: 'dsh-rt-editor-send dsh-rt-fallback-send',
        title: t('action.sendOnlyThisHint'),
        disabled: busy || pausing || draft.trim().length === 0,
        onClick: () => run('editAndResend', { text: draft, roundOnly: true }),
      }, t('action.sendOnlyThis')),
    ]) : null,
  ])

  // Legacy messages carry no `messageId`, so the core action row never offers the
  // `conversation.chat.user-actions` slot for them. Draw the same pencil / version
  // ring / trash cluster in our own row so the controls exist for every message.
  const legacyOngoing = editing || ui?.confirm === 'delete' || readOnly
  const goPrevVersion = () => {
    if (rootSeq === null || ringIndex <= 0) return
    setBranchView(sessionId, { rootSeq, index: ringIndex - 1, total: versions.length })
  }
  const goNextVersion = () => {
    if (rootSeq === null || ringIndex >= versions.length - 1) return
    const next = ringIndex + 1
    // Stepping onto the latest version returns to the normal read-write view.
    if (next >= versions.length - 1) setBranchView(sessionId, null)
    else setBranchView(sessionId, { rootSeq, index: next, total: versions.length })
  }
  const legacyStrip = messageId ? null : createElement('span', { key: 'legacy', className: 'dsh-rt-strip' }, [
    iconAction('edit', pencilGlyph(), t('action.editAria'), openEditor, readOnly, legacyOngoing),
    versions.length > 1 ? createElement('span', { key: 'ring', className: 'dsh-rt-ring' }, [
      createElement('button', {
        key: 'prev',
        type: 'button',
        className: 'dsh-rt-ring-btn',
        title: t('ring.prev'),
        'aria-label': t('ring.prev'),
        disabled: ringIndex <= 0,
        onClick: goPrevVersion,
      }, '‹'),
      createElement('span', {
        key: 'count',
        className: 'dsh-rt-ring-count',
        title: t('ring.label', { current: ringIndex + 1, total: versions.length }),
        'aria-label': t('ring.label', { current: ringIndex + 1, total: versions.length }),
      }, `${ringIndex + 1}/${versions.length}`),
      createElement('button', {
        key: 'next',
        type: 'button',
        className: 'dsh-rt-ring-btn',
        title: t('ring.next'),
        'aria-label': t('ring.next'),
        disabled: ringIndex >= versions.length - 1,
        onClick: goNextVersion,
      }, '›'),
    ]) : null,
    iconAction('delete', trashGlyph(), t('action.deleteAria'), () => patchUi({ confirm: 'delete' }), readOnly, legacyOngoing),
  ])

  const children = [
    legacyStrip,
    bubbleHideCss === null ? null : createElement('style', {
      key: 'bubble-hide',
      id: `dsh-rt-bubble-hide-${seq}`,
      dangerouslySetInnerHTML: { __html: bubbleHideCss },
    }),
    editor,
    ...status,
    failureRow,
  ].filter((child) => child !== null)

  if (children.length === 0) return null
  return createElement('div', { className: 'dsh-rt-user-row', ref: rowRef }, children)
}



/**
 * dsh-simple-chat-edit: a PURE hide-injection node. It renders nothing visible —
 * no notice row, no "Restore display" / "True restore" buttons, no dismiss. Its
 * only job is to inject the CSS that hides the shadowed rows, so an edit/recall
 * reads as if the conversation truly started from the fork point (transparent
 * fork). The visible marker UI of upstream dsh-retrace is intentionally gone.
 */
function RecallMarkerRow({ node, sessionId, useChat }) {
  const { op, legacy, compact } = node.data
  // Rules of Hooks: every hook runs UNCONDITIONALLY, before any early return.
  const hidePlan = useMarkerHidePlan(useChat, sessionId)
  // Compaction checkpoints render nothing here: their only role is feeding
  // useShadowed so compacted messages lose their edit/recall entries.
  if (compact) return null
  const plan = hidePlan.planFor(node.key)
  // ── Branch-view cutoff fork ─────────────────────────────────
  // While a non-latest branch is viewed, the hide plan NEUTRALIZED this
  // marker's own hide (the viewed round returns to the flow). Instead inject
  // the cutoff: every row after the fork (the later branch) is hidden, so the
  // view reads as "the conversation at this branch point".
  if (plan?.seqSource === 'branch-view') {
    const cutoffKeys = plan.branchCutoffKeys ?? []
    if (cutoffKeys.length === 0) return null
    return createElement('style', {
      id: `dsh-rt-marker-hide-${node.key}`,
      dangerouslySetInnerHTML: { __html: hideRulesCss(cutoffKeys) },
    })
  }
  // The 40% shadow-ratio check only applies to auto-fold — when the user explicitly deletes/edits/regenerates, shadowing IS the intent.
  const degradeAllowed = op === 'fold'
  const hiddenKeys = legacy ? null
    : ((plan?.degraded === true && degradeAllowed) ? null : (plan?.keys ?? null))
  // Cancelled (via a marker cancel) ⇒ no hide rules injected anymore.
  const cancelled = plan?.cancelled === true
  const liveHiddenKeys = cancelled ? null : hiddenKeys
  if (liveHiddenKeys === null || liveHiddenKeys.length === 0) return null
  return createElement('style', {
    id: `dsh-rt-marker-hide-${node.key}`,
    dangerouslySetInnerHTML: { __html: hideRulesCss(liveHiddenKeys) + '[data-dsh-rt-hidden]{display:none!important}' },
  })
}

/** Plugin page (Plugins → dsh-simple-chat-edit): the three live preference toggles. */
function OptionsRow({ t }) {
  const config = useConfig()
  const toggle = (key) => (event) => setConfig({ [key]: event.target.checked })
  const optionRow = (key, labelKey, descKey) => createElement('label', { key, className: 'dsh-rt-option' }, [
    createElement('input', { type: 'checkbox', checked: config[key], onChange: toggle(key) }),
    createElement('span', { className: 'dsh-rt-option-text' }, [
      createElement('span', { className: 'dsh-rt-option-label' }, t(labelKey)),
      createElement('span', { className: 'dsh-rt-option-desc' }, t(descKey)),
    ]),
  ])
  // Rendered on the plugin's own page (Plugins → this plugin), which already
  // shows the title and description, so the group heading is not repeated.
  return createElement('div', { className: 'dsh-rt-options' }, [
    // The `stopOnEdit` setting has been removed — stopping the ongoing chat on edit
    //   is now mandated (not optional). The version ring provides read-only access
    //   to view previous conversation branches.
    // The `editFromScratch` toggle has been removed — editing's primary meaning is always "reopen
    //   from this message"; "text only (keep what follows)" is a fallback action that appears only
    //   after reopening is refused by the guard, not a preference setting.
    //   Following the existing `hideShadowed` treatment: the CONFIG_DEFAULTS field stays, the pre-v3
    //   migration logic stays, and the check never reads that field (the editor's main button sends
    //   only `text`; only the degraded send carries `roundOnly: true`).
    // The `hideShadowed` toggle has been removed — delete/edit/regenerate always hide;
  //   it is no longer configurable, so no optionRow is rendered here.
    optionRow('versioning', 'options.versioning', 'options.versioningDesc'),
    optionRow('git', 'options.git', 'options.gitDesc')
  ])
}

// Styles (STYLE_ID/CSS): ./client-css.js (split out for the published per-file
// byte limit; imported at the top).

const JUMP_PAGE_BUDGET = 24

/**
 * Switch to a conversation view tab programmatically.
 *
 * The official API offers no setView to third-party views: `actions` is only
 * injected to entries that declare a `store`, and the chat store is private to
 * ui-conversation — so `actions?.setView?.(...)` silently no-ops for plugins
 * (0.4.2 relied on it; verified against the renderer source). The
 * only programmatic path is clicking the tab-bar button — the same path a user
 * click takes. Tab buttons render in registration order (priority, then
 * order): chat=0, trajectory=10, simple-chat-edit=20. A view with an
 * earlier order would shift the indices; verified on the real harness before
 * relying on the positions.
 */
function switchToViewTab(viewId) {
  const ORDER = { chat: 0, trajectory: 1, 'simple-chat-edit': 2 }
  const index = ORDER[viewId]
  if (index === undefined) {
    console.warn(`[dsh-simple-chat-edit] no tab order registered for "${viewId}"`)
    return
  }
  // Only VISIBLE tablists count — hidden tabbars (settings etc.) must not
  // shift the index (0.4.x review: a document-wide query could click the
  // wrong control). The conversation view's tab bar is the visible one.
  const buttons = [...document.querySelectorAll('[role="tablist"]')]
    .filter((tablist) => tablist.getBoundingClientRect().width > 0)
    .flatMap((tablist) => [...tablist.querySelectorAll('[role="tab"]')])
  const button = buttons[index]
  if (!button) {
    console.warn(`[dsh-simple-chat-edit] tab "${viewId}" (index ${index}) not found in the conversation tab bar`)
    return
  }
  button.click()
}

/** Count chat nodes regardless of store shape (Map or iterator-only). */
function nodeCountOf(nodes) {
  if (!nodes) return 0
  if (typeof nodes.size === 'number') return nodes.size
  return [...nodes.values()].length
}

/** rAF poll for an element that appears after a view switch + render pass. */
function waitForElement(selector, frames) {
  return new Promise((resolve) => {
    let remaining = frames
    const probe = () => {
      const el = document.querySelector(selector)
      if (el !== null) return resolve(el)
      if (remaining-- <= 0) return resolve(null)
      requestAnimationFrame(probe)
    }
    requestAnimationFrame(probe)
  })
}

/** One-shot highlight for the jumped-to row (removes itself). */
function flashKey(key) {
  const id = `dsh-rt-jump-${key.replace(/[^a-z0-9]/gi, '-')}`
  if (document.querySelector(`style[data-plugin-css="${id}"]`)) return
  const tag = document.createElement('style')
  tag.dataset.pluginCss = id
  tag.textContent = `[data-chat-anchor-key=${JSON.stringify(key)}],[data-chat-flow-key=${JSON.stringify(key)}],[data-chat-node-key=${JSON.stringify(key)}],[data-chat-anchor-key^=${JSON.stringify('[' + JSON.stringify(key))}]{animation:dsh-rt-flash 1.6s ease-out 2}@keyframes dsh-rt-flash{0%,100%{background:transparent}30%,70%{background:var(--dsw-alias-state-business-primary)}55%{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 30%,transparent)}}`
  document.head.appendChild(tag)
  setTimeout(() => tag.remove(), 3400)
}

/**
 * The chat-node key whose anchor is `seq` (or null). `nodes` is the host chat
 * snapshot's node Map (`useChat((s) => s.nodes)`) — the only sanctioned source
 * for the `data-chat-anchor-key` mapping.
 */
function keyOfSeqIn(nodes, seq, nearest = false) {
  if (!nodes || typeof nodes.values !== 'function') return null
  let bestKey = null
  let bestSeq = -Infinity
  for (const node of nodes.values()) {
    if (!node || typeof node.anchorSeq !== 'number') continue
    if (node.anchorSeq === seq) return node.key
    if (nearest && node.anchorSeq <= seq && node.anchorSeq > bestSeq) {
      bestSeq = node.anchorSeq
      bestKey = node.key
    }
  }
  return bestKey
}

/**
 * Resolve the chat anchor key for `seq`, paging the session window as needed.
 *
 * Node access is INJECTED (`readNodes`) because the node list lives in the
 * host's `useChat` snapshot and `useChat` is a React hook: it cannot be called
 * from this plain async function, and the client Session controller's
 * `getSnapshot()` carries no chat nodes at all (verified against
 * `@deepseek-ai/dsh-api-session-controller`: `lib/types/client/sessions/
 * session.js` returns `{sessionId, queue, running, hasMore, …}` with no
 * `chat`/`nodes`). The previous code walked `getSnapshot()` -> `.chat` ->
 * `.nodes` on that snapshot (neither member exists), so every jump silently
 * no-opped.
 *
 * Paging uses the host's official jump loader `store.loadThrough(seq)`
 * ("Jump loader: page backwards until the window covers seq", session.js)
 * when present, falling back to one-page `store.loadOlder()`.
 *
 * Deliberately free of React/DOM so the resolution logic is unit-testable.
 *
 * @returns {Promise<{key: string|null, reason: string, pages: number}>}
 */
async function resolveAnchorKey({ anchorSeq, store, readNodes, budget = 24, settle }) {
  if (typeof anchorSeq !== 'number') return { key: null, reason: 'bad-seq', pages: 0 }
  if (typeof readNodes !== 'function') return { key: null, reason: 'no-node-source', pages: 0 }
  const nodesOf = () => {
    try {
      return readNodes() ?? null
    } catch {
      return null
    }
  }
  let key = keyOfSeqIn(nodesOf(), anchorSeq)
  if (key !== null) return { key, reason: 'already-loaded', pages: 0 }
  const canThrough = typeof store?.loadThrough === 'function'
  const canOlder = typeof store?.loadOlder === 'function'
  if (!canThrough && !canOlder) return { key: null, reason: 'no-load-api', pages: 0 }
  let pages = 0
  if (canThrough) {
    // A loader that throws must still reach the diagnosable path, never an
    // unhandled rejection out of jumpToAnchor.
    try {
      await store.loadThrough(anchorSeq)
    } catch {
      return { key: null, reason: 'load-failed', pages }
    }
    pages += 1
    if (typeof settle === 'function') await settle()
    key = keyOfSeqIn(nodesOf(), anchorSeq, true)
    if (key !== null) return { key, reason: 'load-through', pages }
  }
  // One-page fallback for hosts without the jump loader; bounded by `budget`.
  while (key === null && canOlder && pages < budget && store.hasMore !== false) {
    const before = nodeCountOf(nodesOf())
    try {
      await store.loadOlder()
    } catch {
      return { key: null, reason: 'load-failed', pages }
    }
    pages += 1
    if (typeof settle === 'function') await settle()
    if (nodeCountOf(nodesOf()) === before) break // empty page: stop, do not spin
    key = keyOfSeqIn(nodesOf(), anchorSeq)
  }
  if (key === null) key = keyOfSeqIn(nodesOf(), anchorSeq, true)
  return key === null
    ? { key: null, reason: 'seq-not-in-window', pages }
    : { key, reason: 'paged', pages }
}

/**
 * A jump that cannot complete must NOT be silent: emit one structured renderer
 * warning plus one host-log line through the existing `clientReport` channel
 * (the client half's only route into the host log — `lib/http.js` prints
 * `source` verbatim). Diagnostics never throw into the click path.
 */
function reportJumpUnavailable(reason, detail = {}) {
  const context = `reason=${reason} seq=${String(detail.anchorSeq)} pages=${Number(detail.pages) || 0}`
    + ` nodeSource=${detail.hasNodeSource === false ? 'missing' : 'present'}`
    + (detail.key ? ` key=${detail.key}` : '')
  console.warn(`[dsh-simple-chat-edit] jump to anchor unavailable (${context})`)
  try {
    const sent = callOp('clientReport', { id: name, source: `jump-unavailable:${reason}` })
    if (sent && typeof sent.catch === 'function') sent.catch(() => { /* log only */ })
  } catch { /* diagnostics must never break the click path */ }
}

/**
 * Failures to write the session identity / batch pin must be reported **explicitly** (pre-release audit §B).
 *
 * Silently swallowing errors is the common shape of this family of problems ("the cold list has
 * neither session identity nor name"): the user sees "nothing happened", and the host log has
 * 0 hits — nothing to locate.
 *
 * Both exits fire: ① the renderer's `console.warn` (visible to a human on the spot); ② `clientReport`
 * (the only channel from the client side into the host log; `lib/http.js` prints `source` verbatim).
 * Diagnostics only record — they never throw back into the caller's path.
 */
function reportBadgeFailure(op, detail) {
  const message = detail instanceof Error ? detail.message : String(detail ?? 'unknown')
  console.warn(`[dsh-simple-chat-edit] ${op} failed: ${message}`)
  try {
    const sent = callOp('clientReport', { id: name, source: `${op}-failed: ${message}`.slice(0, 200) })
    if (sent && typeof sent.catch === 'function') sent.catch(() => { /* log only */ })
  } catch { /* diagnostics must never break the caller */ }
}


/**
 * Cold-start batch pin of session identity titles (pre-release audit §B ①).
 *
 * Why the client initiates it: the host's `bootPin(0)` at startup only covers sessions
 * "already resident at that moment" (a 20×30s window); sessions that become resident later /
 * were not resident then never get a chance — the user sees "no session identity and no name
 * in the list". The client makes one catch-up request at plugin load (idempotent: the host
 * skips sessions that already carry a session identity).
 *
 * Failure handling: never silent — every failure calls reportBadgeFailure and retries with
 * backoff (the host route may not be ready yet); after retries are exhausted it keeps the last
 * report and stops.
 *
 * @returns {() => void} cancels pending retries (call at plugin unload)
 */
// public build: batch title-write bootstrap removed
/**
 * Shared jump (checkpoint view): resolve the anchor key FIRST, then
 * switch to the chat tab and scroll the rendered row into view.
 *
 * ORDER IS LOAD-BEARING: `readNodes` is the CALLING view's `useChat` ref, and
 * the host renders one conversation view at a time
 * (`renderSlot('conversation.view', …, { only: active.id })`), so a tab switch
 * UNMOUNTS this view and freezes that ref. Resolving first keeps the `useChat`
 * subscription alive while the store pages the window; paging itself is
 * session-level (`store`) and does not need the chat view mounted. Resolving
 * after the switch only ever worked when the target was already loaded — the
 * paging path (`loadThrough`) always saw the frozen map.
 *
 * Failure semantics — TWO different cases, NOT one rule:
 *  - key UNRESOLVED (`no-node-source` / `no-load-api` / `load-failed` /
 *    `seq-not-in-window`): we never switched tabs, so the user STAYS on the
 *    current view. Switching would unmount it without being able to show the
 *    target — the only effect would be losing context.
 *  - key RESOLVED but the row did not render within the frame budget
 *    (`row-not-rendered`): the tab HAS been switched, so the user is ALREADY on
 *    the chat view; only the scroll/highlight is missing. We report it and stay
 *    there: the target is in the loaded window, and the plugin has no reliable
 *    programmatic way back (see `switchToViewTab`), so switching back would
 *    just hide the loaded target.
 *
 * `readNodes` is supplied by the calling view component from its `useChat`
 * standard prop — a React hook cannot be called here.
 */
async function jumpToAnchor(store, anchorSeq, readNodes) {
  const { key, reason, pages } = await resolveAnchorKey({
    anchorSeq,
    store,
    readNodes,
    budget: JUMP_PAGE_BUDGET,
    // Let the node source re-render (React commit) before reading it again.
    settle: () => new Promise((resolve) => { setTimeout(resolve, 60) }),
  })
  if (key === null) {
    reportJumpUnavailable(reason, {
      anchorSeq,
      pages,
      hasNodeSource: typeof readNodes === 'function',
    })
    return
  }
  // Key known: switch to the chat view (this unmounts the calling view), then
  // poll for its rendered row.
  switchToViewTab('chat')
  const el = await waitForElement(`[data-chat-anchor-key=${JSON.stringify(key)}],[data-chat-flow-key=${JSON.stringify(key)}],[data-chat-node-key=${JSON.stringify(key)}],[data-chat-anchor-key^=${JSON.stringify('[' + JSON.stringify(key))}]`, 90)
  if (el === null) {
    // The tab was already switched (above): the user is on the chat view, only
    // the scroll/highlight is missing. Report it — do not pretend the jump
    // stayed on the original view.
    reportJumpUnavailable('row-not-rendered', { anchorSeq, pages, key })
    return
  }
  el.scrollIntoView({ behavior: 'smooth', block: 'center' })
  flashKey(key)
}

/**
 * Bound a windowed list to the available height.
 *
 * The conversation view area is a flex chain whose middle (`viewArea`,
 * `flex:1 0 auto; min-height:auto`) grows to CONTENT — a virtualized list's
 * tall spacer (N × rowHeight) inflates the whole view to the full list height,
 * so the list never scrolls and the window slice never moves (verified on the
 * real harness the official trajectory view avoids this because
 * its virtualized content contributes no tall spacer). Measuring the list
 * height against the viewport and setting it explicitly caps the spacer's
 * contribution — the view then collapses back to the bounded height.
 */
function bindListHeight(listEl) {
  if (!listEl) return () => {}
  const measure = () => {
    const top = listEl.getBoundingClientRect().top
    const height = Math.max(120, window.innerHeight - top - 16)
    if (Math.abs(listEl.clientHeight - height) > 4) {
      // The list is a flex item (flex:1 → flex-basis:0%); a plain height is
      // ignored by the flex layout, so pin it with flex:none.
      listEl.style.flex = 'none'
      listEl.style.height = `${height}px`
    }
  }
  measure()
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
  ro?.observe(document.body)
  window.addEventListener('resize', measure)
  return () => {
    ro?.disconnect()
    window.removeEventListener('resize', measure)
  }
}

function ensureStyle() {
  if (typeof document === 'undefined') return () => {}
  if (document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`)) return () => {}
  const tag = document.createElement('style')
  tag.dataset.plugin = 'dsh-simple-chat-edit'
  tag.dataset.pluginCss = STYLE_ID
  tag.textContent = CSS
  document.head.appendChild(tag)
  return () => {
    tag.remove()
  }
}

// ---------------------------------------------------------------------------
// P1 — Version timeline (header action + floating panel)
// ---------------------------------------------------------------------------
// Data sources, per : the live `session/projection` push frames
// arrive through the `useProjection` standard kit when present (zero polling);
// the HTTP `/versions` route is the fallback (opened on demand + manual
// refresh). Detail reads are lazy `GET /event`; rollback runs
// `POST /rollback/preview` → confirm → `POST /rollback`; the git banner uses
// `GET /git/status` and `POST /git/init`. The list window is a zero-dependency
// fixed-row virtualizer (uniform rows) — @tanstack/react-virtual was evaluated
// but bundling it (~15 KiB) for a list this size is not worth it.

/** Every kind `classifyBoundaryKind` can emit (lib/version-index.js). */
const BOUNDARY_KINDS = new Set(['recall', 'delete', 'edit', 'regenerate', 'restore', 'compaction', 'replace'])

function kindLabel(kind, t) {
  return t(`timeline.kind.${kind}`) || kind
}

/**
 * One plain-language line explaining why a boundary happened and what it did —
 * the row's self-description when the record carries no marker text. Falls back
 * to `replace` for any unexpected kind so the row never shows a bare i18n key.
 */
function whyLabel(kind, t) {
  return t(`timeline.why.${BOUNDARY_KINDS.has(kind) ? kind : 'replace'}`)
}

function timeLabel(ms) {
  const date = new Date(ms)
  return `${date.getMonth() + 1}-${date.getDate()} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function timelineGet(path) {
  return pluginRouteFetch(path, { headers: simpleChatEditConfigHeaders() }).then((res) => {
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`)
    return res.json()
  })
}

/** Format the artifact-count badge. Returns null when `what.artifacts` is absent
 * (the line must then NOT render at all — never `0/0/0`). */
/** Whether a digest carries an artifact line at all (missing ⇒ never 0/0/0). */
function hasArtifacts(artifacts) {
  return artifacts !== undefined && artifacts !== null && typeof artifacts === 'object'
}

function artifactsLabel(artifacts, t) {
  if (!hasArtifacts(artifacts)) return null
  return t('timeline.files', {
    created: artifacts.created ?? 0,
    modified: artifacts.modified ?? 0,
    deleted: artifacts.deleted ?? 0,
  })
}

/** Role wording from the user's point of view (used in rows; the old `what.role.*` stays for elsewhere and existing tests). */
/** Round (human-readable): only integers ≥1 count; 0/missing both return null. */
function roundOf(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

const ROLE2_LABEL_KEYS = { user: 'what.role2.user', assistant: 'what.role2.assistant', tool: 'what.role2.tool' }
function roleLabel2(role, t) {
  return t(ROLE2_LABEL_KEYS[role] ?? 'what.role2.unknown')
}


/**
 * The boundary digests ("what did this boundary change") + optional LLM
 * summaries. They are NOT in the projection wire: `what` lives in the plugin's
 * OWN artifact, so the client fetches it once per view open and merges by
 * boundarySeq (`GET /summaries` — a pure read, no LLM call ever happens here).
 * A missing/failed read degrades to `null` (rows fall back to the plain counts).
 */
function fetchBoundaryDigests(sessionId) {
  return timelineGet(`/summaries?sessionId=${encodeURIComponent(sessionId)}`)
    .then((body) => (body && body.ok === true && body.value ? body.value : null))
    .catch(() => null)
}

/** boundarySeq → digest record Map (empty Map when the read returned nothing). */
function indexDigests(value) {
  const records = Array.isArray(value?.records) ? value.records : []
  return new Map(records.map((record) => [record.boundarySeq, record]))
}

/**
 * Normalize the server outline forest (`value.tree`, lib/boundary-tree.js) into a
 * Map. The server already decided nesting with EXACT set membership; the client
 * only follows `parent`/`children` links and never infers from numeric ranges.
 * `null` when the field is absent (old artifacts) ⇒ the caller renders flat.
 */
function indexTree(value) {
  const raw = value?.tree
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const map = new Map()
  for (const [key, node] of Object.entries(raw)) {
    const seq = Number(key)
    if (!Number.isSafeInteger(seq) || node === null || typeof node !== 'object') continue
    map.set(seq, {
      parent: Number.isSafeInteger(node.parent) ? node.parent : null,
      children: Array.isArray(node.children) ? node.children.filter((child) => Number.isSafeInteger(child)) : [],
      discardedCount: Number.isSafeInteger(node.discardedCount) ? node.discardedCount : null,
    })
  }
  return map.size > 0 ? map : null
}

/** Nesting levels that get their own colour (L1..L3); deeper folds to a hint. */
const TREE_MAX_LEVEL = 3

/**
 * How many levels a node has been granted (deep-level fix).
 *
 * The tree stops at `TREE_MAX_LEVEL` levels; a node below the cap shows a
 * clickable "N more levels" entry instead of a dead end. `true` is the legacy
 * "opened one level" value (rows already used a boolean Map).
 */
function budgetOf(value, fallback = 0) {
  if (value === true) return 1
  if (value === false) return 0
  if (Number.isInteger(value)) return value > 0 ? value : 0
  return fallback
}

/**
 * Compact row height: exactly TWO text lines (action · time · counts + one content line).
 * Must stay in sync with the three row heights in the stylesheet
 * (`.dsh-rt-version` / `.dsh-rt-tree-toggle` / `.dsh-rt-fallback`).
 */
const ROW_H = 60
/** One extra detail line revealed by the row-level › entry. */
const DETAIL_H = 18
/**
 * Content lines shown WITHOUT expanding (reading order): ② "now:" and ③
 * "previously:". Both must be readable in the compact row — an entry whose
 * anchor is hidden behind a click is exactly what the reader complained about.
 * Everything past these goes into the expandable detail block.
 */
const SHOWN_CONTENT_LINES = 2

/** One indent step per granted depth level (user decision the step
 * follows how deep the user has opened, it does NOT stop at the 3rd level —
 * a deep chain must not look flat again). */
const INDENT_PX = 14
/** Sanity cap only (a 9-level chain = 126px); effectively "no cap" in practice. */
const INDENT_MAX_LEVEL = 12
/**
 * Viewport-height estimate for the floating collapse bar (same value as the `scrollTop + 640`
 * in the virtual window: that 640 is pinned in the source by the render-freeze regression
 * test — we do not reference it again here, only keep the same order of magnitude).
 * Only affects the "does the expanded layer span the viewport" check; not part of any row height/offsets.
 */
const LIST_VIEWPORT_H = 640

/**
 * Left padding of one row: `granted depth × 14px`.
 * NOTE: indentation is DEPTH, colour is CLASS — they are deliberately separate
 * (`levelClassOf` keeps three colours so a deep chain does not turn into a
 * rainbow).
 */
function indentOf(level) {
  const depth = Number.isFinite(level) && level > 0 ? Math.floor(level) : 0
  return `${Math.min(depth, INDENT_MAX_LEVEL) * INDENT_PX}px`
}

/**
 * The export checkbox at the row head (checkpoint mode): permanently visible, placed at the
 * far left — after the old "width handle" (the per-level guide bar `│`) was removed, the
 * checkbox took its place; centered both vertically and horizontally, matching the old handle's
 * `align-self:center`.
 */
function rowSelectBox(record, selectable, selected, onSelect, t) {
  if (!selectable) return null
  return createElement('span', { key: 'select', className: 'dsh-rt-row-select' }, [
    createElement('input', {
      type: 'checkbox',
      className: 'dsh-rt-select-box',
      title: t('restore.export'),
      'aria-label': t('restore.export'),
      checked: selected === true,
      onChange: () => onSelect(record?.versionId),
    }),
  ])
}

/**
 * The colour class of one row: L1/L2/L3 keep their own colour and everything
 * deeper REUSES L3 (`TREE_MAX_LEVEL` is a colour cap, not an indent cap).
 */
function levelClassOf(level) {
  const depth = Number.isFinite(level) && level >= 1 ? Math.floor(level) : 0
  return depth === 0 ? '' : ` dsh-rt-level-${Math.min(depth, TREE_MAX_LEVEL)}`
}

/**
 * THE height of one display row — the ONLY place a row height is decided.
 *
 * Every `kind` has an explicit finite budget and an unknown kind falls back to
 * `ROW_H`, so no future row kind can ever produce `undefined`/`NaN` here.
 * white-screen regression: a non-finite height made the prefix-sum
 * offsets NaN and the window search inconsistent; the row model and the row
 * renderer now BOTH call this function, so they cannot drift apart either.
 *
 * The compact row reserves one line per shown content line (② / ③) and one more
 * per detail line while the row is open, so nothing is ever clipped.
 *
 * @param {{kind?:string, detailOpen?:boolean, detailCount?:number, contentCount?:number}} row
 * @returns {number} a finite pixel height
 */
function rowHeightOf(row) {
  if (row?.kind === 'row') {
    const content = Number.isFinite(row.contentCount) && row.contentCount > 0 ? Math.floor(row.contentCount) : 1
    const shown = Math.min(SHOWN_CONTENT_LINES, content)
    const base = ROW_H + Math.max(0, shown - 1) * DETAIL_H
    if (row.detailOpen !== true) return base
    // Priority source for the detail split: the row model and the row renderer share **one implementation** (detailSplitOf).
    // The full-text scroll box (boxH) replaces the "truncated quote (old/more)" rows ⇒ their height is counted separately.
    if (Number.isFinite(row.detailKept) || Number.isFinite(row.detailBoxH)) {
      const kept = Number.isFinite(row.detailKept) && row.detailKept > 0 ? Math.floor(row.detailKept) : 0
      const box = Number.isFinite(row.detailBoxH) && row.detailBoxH > 0 ? Math.floor(row.detailBoxH) : 0
      // Extra height from the compact row rendering whole lines (wrappable) when expanded, reserved together with the detail rows and the full-text box.
      const extra = Number.isFinite(row.detailExtraH) && row.detailExtraH > 0 ? Math.floor(row.detailExtraH) : 0
      return base + kept * DETAIL_H + box + extra
    }
    const detail = Number.isFinite(row.detailCount) && row.detailCount > 0 ? Math.floor(row.detailCount) : 0
    return base + detail * DETAIL_H
  }
  // collapsed / expanded / depth / fallback / unknown → exactly one compact row.
  return ROW_H
}

// ── Expanded-state full text (GET /boundaryFull, see lib/versioning.js → boundaryFullText) ──
/** Height cap of the expanded scroll box (px): beyond it the box scrolls inside instead of growing the row. */
const DETAIL_MAX_H = 288
/** Rough width of one line inside the box (chars): line-count estimation and box height share this one implementation. */
const FULL_TEXT_COLS = 40
/** Height (px) of the "previously:" label row at the top of the full-text box. */
const FULL_BOX_LABEL_H = 16
/** Full-text box padding + border (box-sizing:border-box ⇒ the reserved height must include it, or the last line gets clipped). */
const FULL_BOX_PAD_H = 12
/** Truncation width for long lines in rows (the old VersionRow-private CLIP, promoted to module level ⇒ row model and renderer share one implementation — the root fix for "reserved height does not match content" accidents). */
const CLIP = 120
/** Conservative char threshold for the expand entry: CSS single-line ellipsis is ~60 chars at common widths; past 40 chars it is worth offering "›". */
const OPEN_HINT_CLIP = 40
function clippedLine(line) {
  if (!line) return line
  let changed = false
  const out = { ...line }
  if (typeof out.text === 'string' && out.text.length > CLIP) {
    out.text = `${out.text.slice(0, CLIP)}…`
    changed = true
  }
  if (out.entry && typeof out.entry.excerpt === 'string' && out.entry.excerpt.length > CLIP) {
    out.entry = { ...out.entry, excerpt: `${out.entry.excerpt.slice(0, CLIP)}…` }
    changed = true
  }
  return changed ? out : line
}

/** Whether a full-text payload is usable (a box only makes sense when it has content). */
function useFullText(full) {
  return full !== null && full !== undefined && Array.isArray(full.replaced) && full.replaced.length > 0
}

/** Estimated height of the scroll box (px): derives line count from text volume and hard line breaks, capped at DETAIL_MAX_H (beyond = scroll inside the box). */
function fullDetailHeightOf(full) {
  if (!useFullText(full)) return null
  // The label row takes height too: estimating from the body text alone ⇒ the box ends up shorter than the content and the last line gets clipped by the box edge (field feedback).
  let h = FULL_BOX_LABEL_H + FULL_BOX_PAD_H
  for (const entry of full.replaced) {
    const text = typeof entry.text === 'string' ? entry.text : ''
    const role = typeof entry.role === 'string' ? entry.role : ''
    // The role name renders on the same line as the body (margin-right:6px); fold it into the length when estimating width.
    const chars = text.length + role.length + 2
    const hard = text.split('\n').length
    const wrapped = Math.max(0, chars - hard * FULL_TEXT_COLS)
    h += Math.max(1, hard + Math.ceil(wrapped / FULL_TEXT_COLS)) * DETAIL_H
  }
  return Math.min(h, DETAIL_MAX_H)
}

/**
 * The **complete** text of one quote line (untruncated): `now`/`new`/`summary`/`text` take
 * `text`, `old` takes `entry.excerpt`, label-type rows (`recall-removed`/`more`) have no body ⇒ empty string.
 * The expanded-state wrap-height estimate and the "is it worth offering ›" check share this one standard.
 */
function quoteTextOf(line) {
  if (!line) return ''
  if (typeof line.text === 'string') return line.text
  if (line.entry && typeof line.entry.excerpt === 'string') return line.entry.excerpt
  return ''
}

/** Visual line count of one text line estimated by FULL_TEXT_COLS (same standard as fullDetailHeightOf). */
function wrappedLineCount(text) {
  const value = typeof text === 'string' ? text : ''
  if (value === '') return 1
  const hard = value.split('\n').length
  const wrapped = Math.max(0, value.length - hard * FULL_TEXT_COLS)
  return Math.max(1, hard + Math.ceil(wrapped / FULL_TEXT_COLS))
}

/**
 * Extra height from the compact row rendering **whole** lines when expanded (no more CSS single-line ellipsis).
 * When the full-text box takes over `old`/`more`, the compact row stays truncated ⇒ no extra height reserved.
 */
function compactExtraHeightOf(contentLines, boxH) {
  if (boxH !== null) return 0
  let extra = 0
  for (const line of contentLines.slice(0, SHOWN_CONTENT_LINES)) {
    extra += (wrappedLineCount(quoteTextOf(line)) - 1) * DETAIL_H
  }
  return extra
}

/**
 * The **single source** for the detail split: the row model (buildDisplayRows) and the row renderer
 * (VersionRow) both call it, so reserved height and actual rendering can never disagree again (the
 * lesson of the "60px clipped the content" accident).
 * When the full text is loaded (boxH≠null), the "truncated quote lines" (old/more, including their
 * full: clones) are replaced wholesale by one scroll box.
 * @param {object[]} contentLines - the full line list from whatLineList
 * @param {object|null} full - the boundaryFull payload (pass null when not loaded)
 * @param {boolean} [open=true] - the collapsed state reserves no detail height
 * @returns {{kept:number, boxH:number|null, extraH:number}}
 */
function detailSplitOf(contentLines, full, open = true) {
  if (open !== true) return { kept: 0, boxH: null, extraH: 0 }
  const boxH = useFullText(full) ? fullDetailHeightOf(full) : null
  const keep = (line) => boxH === null || (line.kind !== 'old' && line.kind !== 'more')
  const rest = contentLines.slice(SHOWN_CONTENT_LINES)
  // When expanded the compact row renders whole lines ⇒ no more `full:` clones (otherwise the same text would appear twice).
  const kept = rest.filter(keep).length
  const extraH = compactExtraHeightOf(contentLines, boxH)
  return { kept, boxH, extraH }
}

/**
 * Build the outline display list from the ordered boundary records plus the
 * server forest. Rows are `{kind: 'row'|'fallback'|'collapsed'|'depth', …}`.
 *
 * - `tree === null` ⇒ every row is a level-0 current-path row (flat).
 * - A node with children collapses to "N more changes in this entry"; expanding shows ONE level.
 *   Level > 3 folds to an "N more levels" hint.
 * - Nested rows never render "Continued" (those paths have no continuation).
 * - R20: a QUIET change (`digest.quiet === true`, the server's explicit marker)
 *   takes NO main-timeline row at all. It still keeps the outline skeleton
 *   (children stay reachable through the collapsed hint) because dropping the
 *   node would break the tree (server tree is byte-identical to the baseline
 *   only when the quiet scaffolding row exists). The quiet changes themselves
 *   are listed in the bottom collapsed "Simple changes" block.
 * - A boundary with no digest content renders as a plain-text `fallback` row
 *   (never blank): `quiet === true` is not the same as "no what".
 * Nesting is NEVER inferred by the client (no numeric ranges) — only the
 * server's `parent`/`children` links are followed.
 */
function buildDisplayRows({ versions, digests, tree, expanded, detailOpen = null, t = null, collapseQuiet = true, fullOf = null }) {
  const list = Array.isArray(versions) ? versions : []
  // `t` is only used to detect the artifact line; a key-echo fallback keeps the
  // row model callable from tests (the LINE COUNT is translation-independent).
  const tr = typeof t === 'function' ? t : (key) => key
  const digestOf = (seq) => (digests instanceof Map ? digests.get(seq) : undefined)
  // R20: quiet = the server's EXPLICIT structural marker (`quiet:true`): the four
  // summary gates all failed AND the artifact counts are a definite 0/0/0. A
  // missing digest is NOT quiet (it is an unreadable/old boundary and must stay
  // visible as a plain-text row).
  const isQuiet = (seq) => digestOf(seq)?.quiet === true
  const nodeOf = (seq) => (tree instanceof Map ? tree.get(seq) : undefined)
  const childrenOf = (seq) => nodeOf(seq)?.children ?? []
  const isNested = (seq) => { const node = nodeOf(seq); return node !== undefined && node.parent !== null }
  const depthBelow = (seq, seen = new Set()) => {
    if (seen.has(seq)) return 0
    seen.add(seq)
    const kids = childrenOf(seq)
    return kids.length === 0 ? 0 : 1 + Math.max(...kids.map((kid) => depthBelow(kid, seen)))
  }
  const descendants = (seq, seen = new Set()) => {
    if (seen.has(seq)) return 0
    seen.add(seq)
    return childrenOf(seq).reduce((sum, kid) => sum + 1 + descendants(kid, seen), 0)
  }
  // Defense (same reason as the flatten above): only attach under the parent when the **parent
  // boundary is loaded**; a broken parent chain (paging/filtering/host replacement) ⇒ the node
  // becomes its own root: don't let "ancestors not on this page" swallow the whole subtree.
  const anchoredToLoadedParent = (seq, seen = new Set()) => {
    const node = nodeOf(seq)
    if (node === undefined || node.parent === null) return false
    if (seen.has(seq) || seen.size > 4096) return true // cycle/too deep: treat as attached, let the upper layer bail out
    seen.add(seq)
    if (!bySeq.has(node.parent)) return false // parent boundary not loaded ⇒ cannot attach
    return true
  }
  // `expanded` values are the per-node DEPTH BUDGET (levels opened below that
  // node; `true` is the legacy one-level form). DEFAULT: COLLAPSED for every node
  // — nothing auto-expands, the user clicks whichever row/chip they want to open
  // (user decision "we should default to collapsed — the user clicks to expand").
  // An explicit `false` (user collapsed it) and any positive number behave the
  // same way as before; per-node budgets still drive the "N more levels" entries.
  const grantedOf = (seq) => budgetOf(expanded instanceof Map ? expanded.get(seq) : undefined)
  const isExpanded = (seq) => grantedOf(seq) >= 1
  // A node may show its children when either the base allowance covers this
  // level, or the user has granted this node enough levels (one per click).
  const canOpen = (seq, level) => level < TREE_MAX_LEVEL + grantedOf(seq)
  const bySeq = new Map(list.map((record) => [record.boundarySeq, record]))
  const rows = []
  // EVERY row goes through here ⇒ every row carries a finite `height`.
  const push = (row) => { row.height = rowHeightOf(row); rows.push(row) }
  const emitNode = (seq, level) => {
    const record = bySeq.get(seq)
    if (record === undefined) return
    const kids = childrenOf(seq)
    // P1 (2026-11-12 real-machine feedback "only 4 rows rendered" — second root cause): R20's
    // "Simple changes" fold pulls the **quiet records** out of the main list (on the real machine
    // 57 of 66 checkpoints are quiet ⇒ only 4 rows left, while the top still says "40 shown").
    // The checkpoint list exists to "pick one to roll back to, one by one"; quiet records are
    // also **roll-back-able checkpoints** ⇒ this list turns folding off (collapseQuiet=false),
    // quiet records become rows as usual, previewable/rollback-able; the timeline (full outline)
    // keeps the R20 fold.
    if (isQuiet(seq) && collapseQuiet) {
      // R20: no main-timeline row. Keep the skeleton so nested content stays
      // reachable (the quiet node is a real node in the server forest).
      if (kids.length > 0) {
        if (!canOpen(seq, level)) {
          push({
            kind: 'depth', seq, level, granted: grantedOf(seq),
            remaining: depthBelow(seq), count: descendants(seq),
            // one click = exactly one more level, even for a node far below the cap
            next: Math.max(grantedOf(seq) + 1, level - TREE_MAX_LEVEL + 1),
          })
        } else if (isExpanded(seq)) {
          // Repeated/meaningless input (quiet records) must indent one level under whichever
          // parent they hang from, even when they are siblings of each other:
          // child rows land at level + 1 (previously level ⇒ aligned with the parent, hierarchy invisible).
          emitCollapseChips(seq, level + 1, kids)
        }
        else push({ kind: 'collapsed', seq, level: level + 1, granted: grantedOf(seq), remaining: depthBelow(seq), count: descendants(seq) })
      }
      return
    }
    const digest = digestOf(seq)
    const fallback = digest === undefined || digest === null || digest.what === undefined || digest.what === null
    // Compact two-line row. The detail block is one click away; its height is
    // reserved from the SAME line list the renderer walks (`whatLineList`), so
    // `overflow:hidden` can never eat content.
    const compactionBoundary = record.kind === 'compaction' || digest?.what?.op === 'compaction'
    const digestLines = fallback
      ? null
      : whatLineList(digest.what, summaryTextOf(digest), {
          suppressContinue: level > 0,
          artifacts: artifactsLabel(digest.what?.artifacts, tr),
          compaction: compactionBoundary,
          now: digest.now ?? record.now ?? null,
          kind: record.kind,
        }).lines
    const contentCount = (fallback || digestLines === null) ? 1 : Math.max(1, digestLines.length)
    const detailCount = fallback ? 0 : Math.max(0, contentCount - SHOWN_CONTENT_LINES)
    // The expanded state is decided by **the user's click**, no longer premised on "there is a
    // third line": a one-line quote may merely be CSS single-line-ellipsized (within 120 chars) —
    // such rows must also be clickable to see the full text (field feedback).
    const open = detailOpen instanceof Map && detailOpen.get(seq) === true
    // Expanded-state full text (lazy-loaded; not loaded / read failed ⇒ null, the row keeps the
    // summary's truncated form — an honest fallback).
    // The split and the row renderer share one implementation (detailSplitOf); reserved height and
    // rendered result cannot disagree.
    const full = typeof fullOf === 'function' ? fullOf(seq) : null
    const split = open && digestLines !== null && digestLines.length > 0 ? detailSplitOf(digestLines, full) : null
    push({
      kind: fallback ? 'fallback' : 'row',
      record,
      digest,
      level,
      current: !isNested(seq),
      discardedCount: nodeOf(seq)?.discardedCount ?? null,
      // Round (human-readable): from the summary/derived record; null when unavailable ⇒ the whole row-head segment is omitted
      turn: roundOf(digest?.turn) ?? roundOf(record.turn),
      // "now:" comes from the read side (storage/derived records both fill it in); null when absent
      now: digest?.now ?? record.now ?? null,
      granted: grantedOf(seq),
      contentCount,
      detailCount,
      detailOpen: open,
      detailKept: split === null ? 0 : split.kept,
      detailBoxH: split === null ? null : split.boxH,
      detailExtraH: split === null ? 0 : split.extraH,
    })
    if (kids.length === 0) return
    if (!canOpen(seq, level)) {
      push({
        kind: 'depth', seq, level, granted: grantedOf(seq),
        remaining: depthBelow(seq), count: descendants(seq),
        next: Math.max(grantedOf(seq) + 1, level - TREE_MAX_LEVEL + 1),
      })
      return
    }
    if (!isExpanded(seq)) {
      push({ kind: 'collapsed', seq, level: level + 1, granted: grantedOf(seq), remaining: depthBelow(seq), count: descendants(seq) })
      return
    }
    // Real-machine feedback: after expanding, the original entry is replaced by children ⇒ "expandable but not collapsible".
    // Third-round feedback: the collapse entry must exist in three places — one each at the **head + tail**
    // (the floating one lives in the view, see `collapseHintOf` / `CollapseHint`), otherwise the user
    // has to scroll to the bottom to collapse.
    emitCollapseChips(seq, level + 1, kids)
  }
  const emitGroup = (seqs, level) => { for (const seq of seqs) emitNode(seq, level) }
  /**
   * The two collapse entries of an expanded layer: **head** (below the parent row, above the child
   * rows) + **tail** (after the child rows).
   * User wording: "the collapse button should exist at the head, floating inside the expanded
   * layer, and at the tail — otherwise you have to reach the bottom to collapse it". Both are the
   * same action (`onToggle(seq)`), only the position differs;
   * the third place (floating inside the expanded layer) lives in the view layer, see `collapseHintOf` / `CollapseHint`.
   */
  const emitCollapseChips = (seq, chipLevel, kids) => {
    const label = hintLabelOf(seq)
    const chip = (position) => push({
      kind: 'expanded', seq, level: chipLevel, granted: grantedOf(seq),
      count: descendants(seq), position, hintLabel: label,
    })
    chip('head')
    emitGroup(kids, chipLevel)
    chip('tail')
  }
  /** Which record the floating collapse bar names: prefer "Round N" (only when the log has it), else the action name. */
  const hintLabelOf = (seq) => {
    const turn = roundOf(digestOf(seq)?.turn) ?? roundOf(bySeq.get(seq)?.turn)
    return turn === null ? kindLabel(bySeq.get(seq)?.kind, tr) : tr('timeline.round', { n: turn })
  }
  emitGroup(list.map((record) => record.boundarySeq).filter((seq) => !anchoredToLoadedParent(seq)), 0)
  return rows
}

/**
 * First row index still visible at `scrollTop` (two rows of slack above).
 * Row heights are no longer uniform (an expanded row is taller), so the window
 * is found from the prefix-sum offsets instead of `scrollTop / ROW_H`.
 */
/**
 * Which record the floating collapse bar inside an expanded layer names (pure function; not part of row heights/offsets).
 *
 * User wording: the collapse entry must exist in all three places (head / floating inside the
 * expanded layer / tail), otherwise the user has to scroll to the bottom to collapse it. The
 * head/tail two are **rows** (see `emitCollapseChips`);
 * the third is an overlay: when a record's expanded layer **spans the whole viewport** (the head
 * one is already above the viewport, the tail one still below), the user can see child rows but
 * cannot reach any collapse entry ⇒ offer a floating entry.
 *
 * Returns the deepest record (the user is usually looking at the innermost one); null when none,
 * and never raw coordinates like `#seq`.
 *
 * @param {{rows:object[], offsets:number[], scrollTop:number, viewportHeight:number}} input
 * @returns {{seq:number, level:number, label:string}|null}
 */
function collapseHintOf({ rows, offsets, scrollTop, viewportHeight }) {
  if (!Array.isArray(rows) || !Array.isArray(offsets)) return null
  if (!Number.isFinite(scrollTop) || !Number.isFinite(viewportHeight)) return null
  const bottom = scrollTop + Math.max(0, viewportHeight)
  let best = null
  for (let head = 0; head < rows.length; head += 1) {
    const row = rows[head]
    if (row?.kind !== 'expanded' || row.position !== 'head') continue
    let tail = -1
    for (let i = head + 1; i < rows.length; i += 1) {
      if (rows[i]?.kind === 'expanded' && rows[i].seq === row.seq && rows[i].position === 'tail') { tail = i; break }
    }
    if (tail < 0) continue
    const headBottom = (Number.isFinite(offsets[head]) ? offsets[head] : 0) + (row.height ?? ROW_H)
    const tailTop = Number.isFinite(offsets[tail]) ? offsets[tail] : 0
    if (headBottom > scrollTop) continue      // the head one is still in the viewport ⇒ reachable
    if (tailTop < bottom) continue            // the tail one has entered the viewport ⇒ reachable
    if (best === null || row.level > best.level) {
      best = { seq: row.seq, level: row.level, label: String(row.hintLabel ?? '') }
    }
  }
  return best
}

function visibleFrom(rows, offsets, scrollTop) {
  // Binary search (offsets are sorted): first row whose bottom edge is below
  // `scrollTop`. Keeps the regression fixed — never a per-row scan.
  let lo = 0
  let hi = rows.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (offsets[mid] + (rows[mid].height ?? ROW_H) <= scrollTop) lo = mid + 1
    else hi = mid
  }
  return Math.max(0, lo - 2)
}

/**
 * Clamp a computed row index into `[0, length]`.
 * Second line of defence: the window search is exact, but any future
 * change that lets a non-finite height in must not be able to render a
 * non-existent row. `NaN`/negative → 0, beyond the end → `length`.
 */
function clampIndex(value, length) {
  // NaN / undefined / non-numbers → 0; +Infinity → length (the end of the list).
  if (typeof value !== 'number' || Number.isNaN(value)) return 0
  return Math.min(Math.max(value, 0), length)
}

/** One past the last row whose top edge is above `bottom` (two rows of slack). */
function visibleTo(rows, offsets, bottom) {
  let lo = 0
  let hi = rows.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (offsets[mid] < bottom) lo = mid + 1
    else hi = mid
  }
  return Math.min(rows.length, lo + 2)
}

/**
 * Scroll anchoring (real-machine feedback: "scroll position jumps after collapsing").
 *
 * A toggle changes the total row height by `delta` (negative when collapsing).
 * Rows BELOW the toggle shift by `delta`; when the toggle sits ABOVE the
 * viewport that shift would move the content under the viewport (a jump), so
 * `scrollTop` is moved by the same delta. A change entirely BELOW the viewport
 * needs no compensation — the browser only clamps the bottom edge.
 */
function anchoredScrollTop({ scrollTop, anchorOffset, delta }) {
  if (!Number.isFinite(delta) || delta === 0) return scrollTop
  if (!(anchorOffset < scrollTop)) return scrollTop
  return Math.max(0, scrollTop + delta)
}

/**
 * R24 \u2014 split the quiet changes into CONSECUTIVE runs. "Consecutive" means
 * adjacent in the timeline: a non-quiet boundary between two quiet ones starts a
 * new run (the measured data has 30 runs / 18 of length 1, so merging by
 * adjacency is the real shape — merging every quiet record regardless of
 * position would claim a continuity that is not there).
 * Only runs of \u22652 are merged into one expandable line; a run of 1 stays a
 * single visible row (never merged away).
 */
function quietRunsOf(versions, digests) {
  const list = Array.isArray(versions) ? versions : []
  const digestOf = (seq) => (digests instanceof Map ? digests.get(seq) : undefined)
  const runs = []
  let run = []
  for (const record of list) {
    // 0.4.148: preimage rows (negative placeholder seq) do not join quiet grouping (they are not checkpoints).
    if (!record || record.preimage === true) continue
    if (!Number.isSafeInteger(record.boundarySeq) || record.boundarySeq < 0) continue
    if (digestOf(record.boundarySeq)?.quiet === true) {
      run.push(record)
    } else if (run.length > 0) {
      runs.push(run)
      run = []
    }
  }
  if (run.length > 0) runs.push(run)
  return runs
}

/**
 * P1 — Version timeline as an official conversation view tab (,
 * 0.4.2 trajectory-leverage): rendered in the `conversation.view` slot (a tab
 * next to Chat/Trajectory). The versions data channel stays plugin-owned — the live
 * `session/projection` push frames arrive through
 * `useProjection('simple-chat-edit/versions')` when present (zero polling), with the
 * HTTP `/versions` route as fallback — because versions are DERIVED data the
 * official event stream does not carry. The view shell, view switching,
 * paging and the trajectory handoff reuse the official mechanisms.
 */
/**
 * Export ONE restore entry as a STORE-method zip (pure, testable):
 *   manifest.json (always) + original.md (conversation text, when known)
 *   + every affected file at its relative path (bytes preserved; deleted
 *     entries only appear in the manifest, no file is fabricated).
 * Read-only: building the archive never calls a rollback op.
 */
const base64ToBytes = (value) => {
  if (typeof atob === 'function') {
    const binary = atob(String(value))
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return bytes
  }
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(String(value), 'base64'))
  throw new Error('base64 decoder unavailable')
}

export function buildRestoreArchive(payload) {
  const manifest = payload?.manifest ?? {}
  const files = Array.isArray(payload?.files) ? payload.files : []
  const entries = [{ path: 'manifest.json', bytes: new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`) }]
  const original = typeof payload?.originalText === 'string' ? payload.originalText : ''
  if (original !== '') entries.push({ path: 'original.md', bytes: new TextEncoder().encode(original) })
  for (const file of files) {
    if (!file || file.deleted === true || typeof file.path !== 'string' || typeof file.base64 !== 'string') continue
    entries.push({ path: file.path, bytes: base64ToBytes(file.base64) })
  }
  return {
    filename: typeof payload?.filename === 'string' && payload.filename !== '' ? payload.filename : 'simple-chat-edit-export.zip',
    bytes: buildZip(entries),
    entries: entries.map((entry) => entry.path),
  }
}

/** Browser-only download helper for binary archives; absent DOM ⇒ explicit no-op. */
/**
 * Checkpoint search / kind filter (pure function): filter by round (number) or keyword
 * (kind name / original text / version id);
 * `kind === 'all'` does not filter by kind. Returns a new array preserving the original order.
 */
export function filterRestoreEntries(entries, { query = '', kind = 'all', t = null } = {}) {
  const list = Array.isArray(entries) ? entries : []
  const text = String(query ?? '').trim()
  const kindFilter = String(kind ?? 'all')
  const tr = typeof t === 'function' ? t : (key) => key
  return list.filter((entry) => {
    const entryKind = entry?.kind ?? ''
    if (kindFilter !== 'all' && entryKind !== kindFilter) return false
    if (text === '') return true
    const turn = Number.isSafeInteger(entry?.turn) ? String(entry.turn) : ''
    if (/^\d+$/.test(text)) return turn !== '' && turn === text
    const haystack = `${turn}\n${entry?.markerText ?? ''}\n${entry?.versionId ?? ''}\n${kindLabel(entryKind, tr)}\n${entry?.preimage === true ? 'preimage' : ''}`.toLowerCase()
    return haystack.includes(text.toLowerCase())
  })
}

/**
 * The checkpoint "skeleton": group flat rows by **round** (edits/deletes/restores of the
 * same round nest under one round row), expanded one level by default (`closed` only
 * records explicitly collapsed rounds); rows missing a round stay in place.
 * Row `level` is uniformly +1 (branch indent colour comes from the caller's `row.branchLevel`).
 */
export function groupRestoreRowsByTurn(rows, { closed = new Set(), t = null } = {}) {
  const list = Array.isArray(rows) ? rows : []
  const groups = new Map()
  const order = []
  for (const row of list) {
    const turn = roundOf(row?.record?.turn) ?? roundOf(row?.turn)
    if (turn === null) continue
    if (!groups.has(turn)) { groups.set(turn, []); order.push(turn) }
    groups.get(turn).push(row)
  }
  const out = []
  const emitted = new Set()
  for (const row of list) {
    const turn = roundOf(row?.record?.turn) ?? roundOf(row?.turn)
    if (turn === null) { out.push(row); continue }
    if (emitted.has(turn)) continue
    emitted.add(turn)
    const members = groups.get(turn) ?? []
    const open = !(closed instanceof Set) || !closed.has(turn)
    out.push({
      kind: 'turn-group',
      turn,
      count: members.length,
      open,
      level: 0,
      height: 28,
      jumpSeq: members[0]?.record?.boundarySeq ?? members[0]?.seq ?? null,
      group: true,
    })
    if (!open) continue
    for (const member of members) out.push({ ...member, level: (Number.isInteger(member.level) ? member.level : 0) + 1 })
  }
  return out
}

/**
 * Multi-select export (pure function, read-only): pack several `restoreExport` payloads
 * into one zip.
 * - `manifest.json`: format/mode/exportFormat/count/entries (no internal generation
 *   mechanism);
 * - each entry: `entries/<n>-<versionId>/original.md` or `data.json` (by format),
 *   plus that entry's file bytes (base64-decoded, placed as-is in the same directory).
 * Never calls any rollback. Format json ⇒ data.json (structured original text + file list);
 * md ⇒ original.md.
 */
export function buildRestoreArchiveMulti(items, { format = 'json', filename = '' } = {}) {
  const list = Array.isArray(items) ? items.filter((item) => item && typeof item === 'object') : []
  const exportFormat = format === 'md' ? 'md' : 'json'
  const zipEntries = []
  const manifestEntries = []
  const encoder = new TextEncoder()
  list.forEach((item, index) => {
    const payload = item.payload ?? item
    const manifest = payload?.manifest ?? {}
    const versionId = String(item.versionId ?? manifest.versionId ?? `entry-${index + 1}`)
    const dir = `entries/${String(index + 1).padStart(3, '0')}-${versionId}`
    const originalText = typeof payload?.originalText === 'string' ? payload.originalText : ''
    const filePaths = []
    const files = Array.isArray(payload?.files) ? payload.files : []
    for (const file of files) {
      if (!file || file.deleted === true || typeof file.path !== 'string' || typeof file.base64 !== 'string') continue
      const rel = file.path.replace(/^\/+/, '')
      if (rel === '') continue
      zipEntries.push({ path: `${dir}/files/${rel}`, bytes: base64ToBytes(file.base64) })
      filePaths.push(rel)
    }
    if (exportFormat === 'md') {
      if (originalText !== '') zipEntries.push({ path: `${dir}/original.md`, bytes: encoder.encode(originalText) })
    } else {
      const data = {
        format: 'dsh-simple-chat-edit/restore-export-entry@1',
        versionId,
        kind: manifest.kind ?? item.kind ?? null,
        turn: Number.isSafeInteger(manifest.turn) ? manifest.turn : null,
        createdAt: manifest.createdAt ?? null,
        originalText,
        files: filePaths,
      }
      zipEntries.push({ path: `${dir}/data.json`, bytes: encoder.encode(`${JSON.stringify(data, null, 2)}\n`) })
    }
    manifestEntries.push({ versionId, files: filePaths, dir })
  })
  const manifest = {
    format: 'dsh-simple-chat-edit/restore-export@2',
    mode: 'multi',
    exportFormat,
    count: manifestEntries.length,
    entries: manifestEntries,
  }
  const entries = [
    { path: 'manifest.json', bytes: encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`) },
    ...zipEntries,
  ]
  return {
    filename: typeof filename === 'string' && filename !== '' ? filename : `simple-chat-edit-export-${manifestEntries.length}-${exportFormat}.zip`,
    bytes: buildZip(entries),
    entries: entries.map((entry) => entry.path),
    manifest,
  }
}

function downloadBytesFile(filename, bytes) {
  try {
    if (typeof Blob === 'undefined' || typeof document === 'undefined' || typeof URL === 'undefined'
      || typeof URL.createObjectURL !== 'function' || typeof document.createElement !== 'function') return false
    const blob = new Blob([bytes], { type: 'application/zip' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    anchor.rel = 'noopener'
    document.body?.appendChild?.(anchor)
    anchor.click?.()
    anchor.remove?.()
    if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url)
    return true
  } catch { return false }
}


/** One preview modal for BOTH sources (risk note + per-file actions + stale). */
/** Readable form of a byte count (audit stats / export output). */
function bytesLabel(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

/** Timestamp (event `time` may be an ISO string or epoch) → local HH:MM:SS; bad values returned as-is. */
function clockOf(time) {
  if (typeof time === 'number' && Number.isFinite(time)) return new Date(time).toLocaleTimeString()
  if (typeof time === 'string' && time !== '') {
    const date = new Date(time)
    if (!Number.isNaN(date.getTime())) return date.toLocaleTimeString()
    return time
  }
  return ''
}

/**
 * "Audit" modal: read-only tool-archaeology surface inside Manage Edits (replaces the deleted retrace CLI).
 *   · index   → stats grid + command distribution
 *   · query   → command regex search (results can expand output)
 *   · extract → tool outputs packed into a zip (manifest.json + outputs/*.txt)
 * Stats fetched once; search/export each request the host on demand, no full-log cache on the client.
 */
function AuditDialog({ sessionId, t, onClose }) {
  const [stats, setStats] = useState(null)
  const [error, setError] = useState(null)
  const [pattern, setPattern] = useState('')
  const [search, setSearch] = useState(null)
  const [openOutputs, setOpenOutputs] = useState(() => new Set())
  const [minSize, setMinSize] = useState('50')
  const [exportState, setExportState] = useState(null)

  useEffect(() => {
    let alive = true
    callOp('auditStats', { sessionId }).then((envelope) => {
      if (!alive) return
      if (!envelope || envelope.ok !== true) throw new Error(envelope?.error?.message ?? 'auditStats failed')
      setStats(envelope.value?.stats ?? null)
    }).catch((cause) => { if (alive) setError(cause?.message ?? String(cause)) })
    return () => { alive = false }
  }, [sessionId])

  const runSearch = () => {
    setSearch({ loading: true, rows: [], total: 0, matched: 0, truncated: false })
    callOp('searchToolCalls', { sessionId, pattern, limit: 100 }).then((envelope) => {
      if (!envelope || envelope.ok !== true) throw new Error(envelope?.error?.message ?? 'searchToolCalls failed')
      const value = envelope.value ?? {}
      setSearch({
        loading: false,
        rows: Array.isArray(value.rows) ? value.rows : [],
        total: Number(value.total) || 0,
        matched: Number(value.matched) || 0,
        truncated: value.truncated === true,
      })
    }).catch((cause) => setSearch({ loading: false, error: cause?.message ?? String(cause), rows: [], total: 0, matched: 0 }))
  }

  const runExport = () => {
    setExportState({ loading: true })
    callOp('exportToolOutputs', { sessionId, pattern, minSize: Number(minSize) || 0 }).then((envelope) => {
      if (!envelope || envelope.ok !== true) throw new Error(envelope?.error?.message ?? 'exportToolOutputs failed')
      const value = envelope.value ?? {}
      const rows = Array.isArray(value.rows) ? value.rows : []
      if (rows.length === 0) {
        setExportState({ done: true, count: 0, bytes: 0, truncated: 0, empty: true })
        return
      }
      const encoder = new TextEncoder()
      const safe = (text) => String(text).replace(/[^\w.-]+/g, '_').slice(0, 48)
      const entries = rows.map((row, index) => ({
        path: `outputs/${String(index + 1).padStart(3, '0')}-${safe(row.name || 'tool')}-${safe(row.callId)}.txt`,
        bytes: encoder.encode(`${row.command ? `# command: ${row.command}\n` : ''}# tool: ${row.name || ''}\n# call: ${row.callId}\n# seq: ${row.seq}\n\n${row.text ?? ''}\n`),
      }))
      const manifest = {
        format: 'dsh-simple-chat-edit/tool-outputs@1',
        sessionId,
        pattern,
        minSize: Number(minSize) || 0,
        count: rows.length,
        truncated: Number(value.truncated) || 0,
        total: Number(value.total) || 0,
        matched: Number(value.matched) || 0,
        exportedAt: new Date().toISOString(),
        outputs: rows.map((row, index) => ({ path: entries[index].path, callId: row.callId, name: row.name, command: row.command, size: row.size, seq: row.seq })),
      }
      entries.push({ path: 'manifest.json', bytes: encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`) })
      const bytes = buildZip(entries)
      const idPart = String(sessionId).replace(/^session-/, '').slice(0, 8) || 'unknown'
      const ok = downloadBytesFile(`simple-chat-edit-tool-outputs-${idPart}.zip`, bytes)
      const sum = rows.reduce((total, row) => total + (Number(row.size) || 0), 0)
      setExportState({ done: true, count: rows.length, bytes: sum, truncated: Number(value.truncated) || 0, saved: ok })
    }).catch((cause) => setExportState({ error: cause?.message ?? String(cause) }))
  }

  const toggleOutput = (callId) => setOpenOutputs((prev) => {
    const next = new Set(prev)
    if (next.has(callId)) next.delete(callId)
    else next.add(callId)
    return next
  })

  const statCells = stats === null ? [] : [
    ['audit.stats.calls', stats.calls],
    ['audit.stats.results', stats.results],
    ['audit.stats.paired', stats.paired],
    ['audit.stats.orphans', stats.orphans],
    ['audit.stats.pairingRate', `${Math.round((Number(stats.pairingRate) || 0) * 100)}%`],
    ['audit.stats.outputBytes', bytesLabel(stats.outputBytes)],
    ['audit.stats.commands', stats.commands?.distinct ?? 0],
  ]

  return createElement(ModalFrame, { wide: true }, [
    createElement('div', { key: 'head', className: 'dsh-rt-modal-head' }, [
      createElement('span', { key: 'title', className: 'dsh-rt-modal-title' }, t('audit.title')),
      createElement('button', { key: 'close', type: 'button', className: 'dsh-rt-chip dsh-rt-modal-close', onClick: onClose }, t('audit.close')),
    ]),
    createElement('div', { key: 'body', className: 'dsh-rt-audit-body' }, [
      error !== null && createElement('div', { key: 'error', className: 'dsh-rt-error' }, t('audit.failed', { message: error })),
      stats === null && error === null && createElement('div', { key: 'loading', className: 'dsh-rt-audit-note' }, t('audit.loading')),
      stats !== null && createElement('div', { key: 'stats', className: 'dsh-rt-audit-stats' }, statCells.map(([labelKey, value]) =>
        createElement('div', { key: labelKey, className: 'dsh-rt-stat' }, [
          createElement('span', { key: 'value', className: 'dsh-rt-stat-value' }, String(value)),
          createElement('span', { key: 'label', className: 'dsh-rt-stat-label' }, t(labelKey)),
        ]))),
      stats !== null && Array.isArray(stats.commands?.top) && stats.commands.top.length > 0 && createElement('div', { key: 'top', className: 'dsh-rt-audit-section' }, [
        createElement('div', { key: 'title', className: 'dsh-rt-audit-section-title' }, t('audit.topTitle')),
        ...stats.commands.top.map((row, index) => createElement('div', { key: `cmd-${index}`, className: 'dsh-rt-command-row' }, [
          createElement('span', { key: 'text', className: 'dsh-rt-command-text', title: row.command }, row.command === '(no-command)' ? t('audit.commandNone') : row.command),
          createElement('span', { key: 'count', className: 'dsh-rt-command-count' }, `×${row.count}`),
        ])),
      ]),

      createElement('div', { key: 'search', className: 'dsh-rt-audit-section' }, [
        createElement('div', { key: 'title', className: 'dsh-rt-audit-section-title' }, t('audit.searchTitle')),
        createElement('div', { key: 'actions', className: 'dsh-rt-audit-actions' }, [
          createElement('input', {
            key: 'pattern',
            type: 'search',
            className: 'dsh-rt-search',
            value: pattern,
            placeholder: t('audit.searchPlaceholder'),
            'aria-label': t('audit.searchPlaceholder'),
            onChange: (event) => setPattern(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter') runSearch() },
          }),
          createElement('button', {
            key: 'run',
            type: 'button',
            className: 'dsh-rt-chip',
            disabled: search?.loading === true,
            onClick: runSearch,
          }, search?.loading === true ? t('audit.searching') : t('audit.search')),
        ]),
        search?.error !== undefined && createElement('div', { key: 'search-error', className: 'dsh-rt-error' }, t('audit.failed', { message: search.error })),
        search !== null && search.loading !== true && search.error === undefined && createElement('div', { key: 'search-total', className: 'dsh-rt-audit-note' },
          t('audit.searchTotal', { matched: search.matched, total: search.total })),
        search !== null && search.loading !== true && search.error === undefined && search.rows.length === 0 && createElement('div', { key: 'search-empty', className: 'dsh-rt-audit-note' }, t('audit.searchEmpty')),
        search !== null && search.rows.length > 0 && createElement('div', { key: 'calls', className: 'dsh-rt-call-list' }, search.rows.map((row) =>
          createElement('div', { key: row.callId, className: 'dsh-rt-call' }, [
            createElement('div', { key: 'head', className: 'dsh-rt-call-head' }, [
              createElement('span', { key: 'name', className: 'dsh-rt-call-name' }, row.name || 'tool'),
              createElement('span', { key: 'command', className: 'dsh-rt-call-command', title: row.command }, row.command === '' ? t('audit.commandNone') : row.command),
              createElement('span', { key: 'size', className: 'dsh-rt-call-size' }, row.hasOutput ? bytesLabel(row.outputBytes) : t('audit.noOutput')),
            ]),
            row.hasOutput && openOutputs.has(row.callId) !== true && row.outputPreview !== '' && createElement('div', { key: 'preview', className: 'dsh-rt-call-preview' }, row.outputPreview),
            row.hasOutput && openOutputs.has(row.callId) === true && createElement('pre', { key: 'output', className: 'dsh-rt-call-output' },
              `${row.output ?? row.outputPreview}${row.outputTruncated === true ? '\n…（已截断）' : ''}`),
            row.hasOutput && createElement('button', {
              key: 'toggle',
              type: 'button',
              className: 'dsh-rt-chip dsh-rt-call-toggle',
              onClick: () => toggleOutput(row.callId),
            }, openOutputs.has(row.callId) === true ? t('audit.collapse') : t('audit.expand')),
          ]))),
      ]),

      createElement('div', { key: 'export', className: 'dsh-rt-audit-section' }, [
        createElement('div', { key: 'title', className: 'dsh-rt-audit-section-title' }, t('audit.exportTitle')),
        createElement('div', { key: 'actions', className: 'dsh-rt-audit-actions' }, [
          createElement('label', { key: 'min', className: 'dsh-rt-audit-note' }, t('audit.minSize')),
          createElement('input', {
            key: 'min-input',
            type: 'number',
            min: 0,
            className: 'dsh-rt-filter dsh-rt-min-size',
            value: minSize,
            'aria-label': t('audit.minSize'),
            onChange: (event) => setMinSize(event.target.value),
          }),
          createElement('button', {
            key: 'run',
            type: 'button',
            className: 'dsh-rt-chip',
            disabled: exportState?.loading === true,
            onClick: runExport,
          }, exportState?.loading === true ? t('audit.exporting') : t('audit.export')),
        ]),
        exportState?.error !== undefined && createElement('div', { key: 'export-error', className: 'dsh-rt-error' }, t('audit.failed', { message: exportState.error })),
        exportState?.empty === true && createElement('div', { key: 'export-empty', className: 'dsh-rt-audit-note' }, t('audit.exportEmpty')),
        exportState?.done === true && exportState.empty !== true && createElement('div', { key: 'export-done', className: 'dsh-rt-audit-note' },
          t('audit.exported', { count: exportState.count, bytes: exportState.bytes })
          + (exportState.truncated > 0 ? t('audit.exportTruncated', { count: exportState.truncated }) : '')),
      ]),
    ]),
  ])
}

/**
 * "Files" modal: per-file version timeline + line-level diff from in-session write/edit replays
 * (replaces the CLI's file-history / file-diff). Files in the left column, versions and diff on the right;
 * the last two versions are selected by default, any two versions can be compared.
 */
function FilesDialog({ sessionId, t, onClose }) {
  const [files, setFiles] = useState(null)
  const [error, setError] = useState(null)
  const [path, setPath] = useState('')
  const [baseSeq, setBaseSeq] = useState(null)
  const [compareSeq, setCompareSeq] = useState(null)
  const [diff, setDiff] = useState(null)
  const [diffError, setDiffError] = useState(null)

  useEffect(() => {
    let alive = true
    callOp('fileHistory', { sessionId }).then((envelope) => {
      if (!alive) return
      if (!envelope || envelope.ok !== true) throw new Error(envelope?.error?.message ?? 'fileHistory failed')
      const list = Array.isArray(envelope.value?.files) ? envelope.value.files : []
      setFiles(list)
      if (list.length > 0) setPath(list[0].path)
    }).catch((cause) => { if (alive) setError(cause?.message ?? String(cause)) })
    return () => { alive = false }
  }, [sessionId])

  const versions = Array.isArray(files) ? (files.find((file) => file.path === path)?.versions ?? []) : []

  useEffect(() => {
    if (versions.length === 0) { setBaseSeq(null); setCompareSeq(null); return }
    if (versions.length === 1) { setBaseSeq(null); setCompareSeq(versions[0].seq); return }
    setBaseSeq(versions[versions.length - 2].seq)
    setCompareSeq(versions[versions.length - 1].seq)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, files])

  useEffect(() => {
    if (path === '' || !Number.isSafeInteger(baseSeq) || !Number.isSafeInteger(compareSeq) || baseSeq === compareSeq) {
      setDiff(null)
      setDiffError(null)
      return undefined
    }
    let alive = true
    setDiff(null)
    setDiffError(null)
    callOp('fileDiff', { sessionId, path, fromSeq: baseSeq, toSeq: compareSeq }).then((envelope) => {
      if (!alive) return
      if (!envelope || envelope.ok !== true) throw new Error(envelope?.error?.message ?? 'fileDiff failed')
      const value = envelope.value
      if (value?.ok !== true) throw new Error(value?.error?.message ?? 'fileDiff failed')
      setDiff(value)
    }).catch((cause) => { if (alive) setDiffError(cause?.message ?? String(cause)) })
    return () => { alive = false }
  }, [sessionId, path, baseSeq, compareSeq])

  const indexOfSeq = (seq) => versions.findIndex((version) => version.seq === seq)
  const diffLines = Array.isArray(diff?.lines) ? diff.lines : []
  const shownLines = diffLines.slice(0, 800)

  return createElement(ModalFrame, { wide: true }, [
    createElement('div', { key: 'head', className: 'dsh-rt-modal-head' }, [
      createElement('span', { key: 'title', className: 'dsh-rt-modal-title' }, t('files.title')),
      createElement('button', { key: 'close', type: 'button', className: 'dsh-rt-chip dsh-rt-modal-close', onClick: onClose }, t('files.close')),
    ]),
    error !== null && createElement('div', { key: 'error', className: 'dsh-rt-error' }, t('files.failed', { message: error })),
    files === null && error === null && createElement('div', { key: 'loading', className: 'dsh-rt-audit-note' }, t('files.loading')),
    files !== null && files.length === 0 && createElement('div', { key: 'empty', className: 'dsh-rt-audit-note' }, t('files.empty')),
    files !== null && files.length > 0 && createElement('div', { key: 'body', className: 'dsh-rt-files-body' }, [
      createElement('div', { key: 'list', className: 'dsh-rt-files-list' }, files.map((file) =>
        createElement('button', {
          key: file.path,
          type: 'button',
          className: 'dsh-rt-file-item',
          'data-active': file.path === path ? '1' : '0',
          title: file.path,
          onClick: () => setPath(file.path),
        }, [
          createElement('span', { key: 'path', className: 'dsh-rt-file-path' }, file.path),
          createElement('span', { key: 'meta', className: 'dsh-rt-file-meta' }, t('files.versions', { count: file.versions.length })),
        ]))),
      createElement('div', { key: 'main', className: 'dsh-rt-files-main' }, [
        createElement('div', { key: 'versions', className: 'dsh-rt-version-list' }, [
          versions.length > 0 && createElement('div', { key: 'head', className: 'dsh-rt-version-head' }, [
            createElement('span', { key: 'base' }, t('files.base')),
            createElement('span', { key: 'compare' }, t('files.compare')),
            createElement('span', { key: 'version' }, t('files.versionColumn')),
            createElement('span', { key: 'meta' }, t('files.sizeColumn')),
          ]),
          ...versions.map((version) =>
          createElement('div', { key: version.seq, className: 'dsh-rt-version-pick' }, [
            createElement('input', {
              key: 'base',
              type: 'radio',
              className: 'dsh-rt-version-radio',
              name: `simple-chat-edit-base-${path}`,
              checked: baseSeq === version.seq,
              'aria-label': `${t('files.base')} v${indexOfSeq(version.seq) + 1}`,
              onChange: () => setBaseSeq(version.seq),
            }),
            createElement('input', {
              key: 'compare',
              type: 'radio',
              className: 'dsh-rt-version-radio',
              name: `simple-chat-edit-compare-${path}`,
              checked: compareSeq === version.seq,
              'aria-label': `${t('files.compare')} v${indexOfSeq(version.seq) + 1}`,
              onChange: () => setCompareSeq(version.seq),
            }),
            createElement('span', { key: 'label', className: 'dsh-rt-version-label' },
              `v${indexOfSeq(version.seq) + 1} · ${version.kind}`),
            createElement('span', { key: 'meta', className: 'dsh-rt-version-meta' },
              `${version.size} chars · ${clockOf(version.time)}`),
          ]))]),
        versions.length === 1 && createElement('div', { key: 'single', className: 'dsh-rt-audit-note' }, t('files.singleVersion')),
        versions.length > 1 && baseSeq === null && createElement('div', { key: 'pick', className: 'dsh-rt-audit-note' }, t('files.selectTwo')),
        diffError !== null && createElement('div', { key: 'diff-error', className: 'dsh-rt-error' }, t('files.diffFailed', { message: diffError })),
        diff !== null && createElement('div', { key: 'diff-wrap', className: 'dsh-rt-audit-section' }, [
          createElement('div', { key: 'summary', className: 'dsh-rt-diff-summary' }, [
            createElement('span', { key: 'title', className: 'dsh-rt-audit-section-title' },
              t('files.diffTitle', { from: `v${indexOfSeq(diff.from.seq) + 1}`, to: `v${indexOfSeq(diff.to.seq) + 1}` })),
            createElement('span', { key: 'add', className: 'dsh-rt-diff-add' }, t('files.added', { count: diff.added })),
            createElement('span', { key: 'del', className: 'dsh-rt-diff-del' }, t('files.removed', { count: diff.removed })),
            diffLines.length === 0 && createElement('span', { key: 'same' }, t('files.same')),
          ]),
          createElement('div', { key: 'diff', className: 'dsh-rt-diff' }, shownLines.map((line, index) =>
            createElement('div', { key: index, className: 'dsh-rt-diff-line', 'data-op': line.op }, [
              createElement('span', { key: 'sign', className: 'dsh-rt-diff-sign' }, line.op === 'add' ? '+' : (line.op === 'del' ? '−' : ' ')),
              createElement('span', { key: 'text' }, line.text),
            ]))),
          diffLines.length > shownLines.length && createElement('div', { key: 'truncated', className: 'dsh-rt-audit-note' }, t('files.truncated')),
        ]),
      ]),
    ]),
  ])
}

/* ------------------------------------------------- tree-branch graph (view) -- */
/* Node-graph restyle of the SAME boundary forest the virtualized list renders
   (reference: the message-edit plugin's Versions graph — dot-grid canvas, tidy
   leaf-slot layout, bezier edges, blue current-path glow). The graph builders
   are PURE and exported so unit tests can assert them without a host. */

const TREE_CARD_W = 176
const TREE_CARD_H = 64
const TREE_SLOT_X = 206
const TREE_SLOT_Y = 132
const TREE_MIN_SCALE = 0.3
const TREE_MAX_SCALE = 1.8
const TREE_DEFAULT_VIEW = { x: 60, y: 42, scale: 1 }
const TREE_CLICK_SLOP_PX = 4

/** Glyph per boundary kind inside the card icon square; anything else = turn bubble. */
const TREE_ICON_BY_KIND = {
  edit: '\u270e',
  delete: '\ud83d\uddd1',
  recall: '\u21a9',
  regenerate: '\u21bb',
  restore: '\u27f2',
  compaction: '\u2261',
  preimage: '\u25a3',
}

function treeIconFor(kind) {
  return typeof kind === 'string' && TREE_ICON_BY_KIND[kind] !== undefined ? TREE_ICON_BY_KIND[kind] : '\ud83d\udcac'
}

function treeNodeTime(record, digest) {
  const at = digest?.what?.at
  if (Number.isFinite(at)) return at
  if (Number.isFinite(record?.createdAt)) return record.createdAt
  return 0
}

/**
 * One node's content lines — the SAME digest line list the list rows render
 * (whatLineList over the digest; markerText / why-label fallback when there is
 * no digest), so the graph never disagrees with the list about a boundary's text.
 */
function treeContentLines(record, digest, t) {
  const tr = typeof t === 'function' ? t : (key) => key
  const what = digest?.what
  const hasWhat = what !== null && what !== undefined
  const compaction = record.kind === 'compaction' || what?.op === 'compaction'
  const lines = hasWhat
    ? whatLineList(what, summaryTextOf(digest), {
        suppressContinue: false,
        artifacts: artifactsLabel(what?.artifacts, tr),
        compaction,
        now: digest?.now ?? record.now ?? null,
        kind: record.kind,
      }).lines
    : []
  if (lines.length > 0) return lines
  return [{
    kind: 'text',
    key: 'text',
    text: record.markerText
      ? (record.markerText.length > CLIP ? `${record.markerText.slice(0, CLIP)}…` : record.markerText)
      : whyLabel(record.kind, tr),
  }]
}

/** Plain-text preview of ONE whatLineList line (card subtitle; the list renders the same lines as JSX). */
function treeLinePreviewText(line, t) {
  if (!line) return ''
  const tr = typeof t === 'function' ? t : (key) => key
  switch (line.kind) {
    case 'now':
    case 'now-same':
    case 'new':
    case 'summary':
    case 'text':
    case 'files':
      return typeof line.text === 'string' ? line.text : ''
    case 'old':
      return typeof line.entry?.excerpt === 'string' ? line.entry.excerpt : ''
    case 'recall-removed':
      return tr('what.recallRemoved', { count: line.count })
    case 'compacted':
      return tr('what.compacted', { count: line.count })
    case 'more':
      return tr('what.more', { count: line.count })
    case 'now-none':
      return line.reason === 'recall' ? tr('what.noNewRecall') : tr('what.noNewMissing')
    default:
      return ''
  }
}

/**
 * Node graph for TreeCanvas: one node per loaded boundary record (host
 * `replace` records skipped — the same filter the list applies), edges from
 * `tree` parent→children, orphan / unloaded-parent nodes become roots.
 * Current path = the newest loaded chain walked up to its root (mirrors the
 * reference onCurrentPath: live session's latest turn → parent chain).
 */
export function buildTreeGraph({ records, tree, digests } = {}) {
  const list = Array.isArray(records) ? records : []
  const bySeq = new Map()
  for (const record of list) {
    if (record === null || record === undefined) continue
    // File-change checkpoints are restore targets, not chat-history nodes.
    if (record.kind === 'replace' || record.preimage === true || record.kind === 'preimage' || record.kind === 'file') continue
    const seq = record.boundarySeq
    if (!Number.isSafeInteger(seq) || bySeq.has(seq)) continue
    bySeq.set(seq, record)
  }
  // Duck-typed, NOT `instanceof Map`: the bundle may receive maps created in
  // another realm (vm tests, structuredClone, worker boundaries).
  const hasTree = !!tree && typeof tree.get === 'function'
  const hasDigests = !!digests && typeof digests.get === 'function'
  const nodes = []
  for (const [seq, record] of bySeq) {
    const node = hasTree ? tree.get(seq) : undefined
    const nested = node !== undefined && node.parent !== null
    // Defense (same reason as the row model): attach only under a LOADED parent;
    // a broken parent chain (paging / filtering) makes the node its own root.
    const parentId = nested && bySeq.has(node.parent) ? node.parent : null
    const digest = hasDigests ? digests.get(seq) : undefined
    nodes.push({
      id: `s${seq}`,
      seq,
      record,
      digest,
      parentId,
      nested,
      // The list's marker: a node is "current" when it is not nested under a parent.
      current: !nested,
      onCurrentPath: false,
      deleted: record.kind === 'delete' || record.kind === 'recall',
      time: treeNodeTime(record, digest),
      turn: roundOf(digest?.turn) ?? roundOf(record.turn),
    })
  }
  // Runs even without tree links (flat fallback): the live node is its own path.
  if (nodes.length > 0) {
    let live = nodes[0]
    for (const n of nodes) {
      if (n.time > live.time || (n.time === live.time && n.seq > live.seq)) live = n
    }
    const byId = new Map(nodes.map((n) => [n.id, n]))
    const seen = new Set()
    let cursor = live
    while (cursor !== null && cursor !== undefined && !seen.has(cursor.id)) {
      seen.add(cursor.id)
      cursor.onCurrentPath = true
      cursor = cursor.parentId === null ? null : byId.get(`s${cursor.parentId}`) ?? null
    }
  }
  // True lineage only. Independent boundaries are FOREST ROOTS and sit side by
  // side; the old artificial conversation-order spine chained unrelated roots
  // into one long trunk and misrepresented concurrent edits as sequential
  // descendants (and edits on the same branch as a single linear history).
  for (const cur of nodes) {
    cur.layoutParentId = cur.parentId
    cur.spineFrom = null
  }
  return { nodes, bySeq, hasTree }
}

/**
 * Tidy tree layout: leaves claim successive horizontal slots, parents center
 * over their children, siblings ordered by time then id (same contract as the
 * reference layoutTurnTree). Returns positions, bezier edges and fit bounds.
 */
export function layoutTreeGraph(nodes) {
  const list = Array.isArray(nodes) ? nodes : []
  const byId = new Map(list.map((n) => [n.id, n]))
  // Place by layoutParentId (true fork parent). Independent roots lay out as
  // sibling columns; there is no synthetic conversation-order spine.
  const children = new Map()
  const roots = []
  for (const n of list) {
    const lp = n.layoutParentId
    if (lp !== null && lp !== undefined && byId.has(`s${lp}`)) {
      if (!children.has(lp)) children.set(lp, [])
      children.get(lp).push(n)
    } else {
      roots.push(n)
    }
  }
  const cmp = (a, b) => ((a.time || 0) - (b.time || 0)) || String(a.id).localeCompare(String(b.id))
  for (const kids of children.values()) kids.sort(cmp)
  roots.sort(cmp)
  const pos = new Map()
  let cursor = 0
  const walk = (n, depth, seen) => {
    if (seen.has(n.id)) {
      // Cycle guard: a looping parent chain must not recurse forever.
      pos.set(n.id, { x: cursor * TREE_SLOT_X, y: depth * TREE_SLOT_Y })
      cursor += 1
      return
    }
    seen.add(n.id)
    const kids = children.get(n.seq) ?? []
    if (kids.length === 0) {
      pos.set(n.id, { x: cursor * TREE_SLOT_X, y: depth * TREE_SLOT_Y })
      cursor += 1
      return
    }
    let lo = Infinity
    let hi = -Infinity
    for (const kid of kids) {
      walk(kid, depth + 1, seen)
      const p = pos.get(kid.id)
      if (p.x < lo) lo = p.x
      if (p.x > hi) hi = p.x
    }
    pos.set(n.id, { x: (lo + hi) / 2, y: depth * TREE_SLOT_Y })
  }
  for (const root of roots) walk(root, 0, new Set())
  // Defensive: a node unreachable from any root (a layout cycle disconnected from
  // the roots — e.g. a future regression in the spine) must STILL get a position,
  // or it silently vanishes from the canvas. Walk any unpositioned node as a seed;
  // walk's seen-set cycle guard guarantees termination.
  for (const n of list) {
    if (!pos.has(n.id)) walk(n, 0, new Set())
  }
  // Edges: true fork lineage only (blue when on the current path).
  const edges = []
  for (const n of list) {
    if (n.parentId !== null && n.parentId !== undefined && byId.has(`s${n.parentId}`)) {
      edges.push({ from: `s${n.parentId}`, to: n.id, onPath: n.onCurrentPath === true, kind: 'parent' })
    }
    if (n.spineFrom && byId.has(n.spineFrom)) {
      edges.push({ from: n.spineFrom, to: n.id, onPath: false, kind: 'spine' })
    }
  }
  let lo = Infinity
  let hi = -Infinity
  let bot = 0
  for (const n of list) {
    const p = pos.get(n.id)
    if (!p) continue
    if (p.x - TREE_CARD_W / 2 < lo) lo = p.x - TREE_CARD_W / 2
    if (p.x + TREE_CARD_W / 2 > hi) hi = p.x + TREE_CARD_W / 2
    if (p.y > bot) bot = p.y
  }
  if (!Number.isFinite(lo)) { lo = 0; hi = 0 }
  return { pos, edges, byId, nodes: list, bounds: { lo, hi, bot: Math.max(100, bot + 90) } }
}

/** Vertical bezier between a parent's bottom edge and a child's top edge. */
export function treeEdgePath(x1, y1, x2, y2) {
  const dy = Math.max(26, (y2 - y1) * 0.5)
  return `M${x1} ${y1} C${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`
}

/**
 * Detail popover for the selected graph node: EVERY per-row action of the list
 * re-exposed through the view's own handlers (feature parity requirement):
 * jump to the message, preview/rollback, undo-delete, export, lazy full text.
 */
/** One conversational chat bubble for the node detail thread. */
function chatBubbleElement({ key, role, text, tag, variant }) {
  const isUser = role === 'user'
  return createElement('div', {
    key,
    className: `dsh-rt-bubble dsh-rt-bubble-${variant}${isUser ? ' dsh-rt-bubble-user' : ''}`,
  }, [
    tag !== null && tag !== undefined && tag !== ''
      ? createElement('span', { key: 'tag', className: 'dsh-rt-bubble-tag' }, tag)
      : null,
    createElement('div', { key: 'text', className: 'dsh-rt-bubble-text' }, text),
  ].filter(Boolean))
}

/**
 * Conversational A/B thread for the node detail panel: the replaced (before)
 * messages as dimmed bubbles, an "edited here" divider, then the replacement
 * (after) as an accent bubble. Falls back to a single bubble for markers with
 * no replaced/new content. Reading order top→bottom mirrors a chat thread.
 */
function treeThreadBubbles(record, digest, full, loading, t) {
  const before = Array.isArray(full?.replaced) ? full.replaced : []
  const fullNew = typeof full?.newText === 'string' ? full.newText.trim() : ''
  const newExcerpt = typeof digest?.what?.new?.excerpt === 'string' ? digest.what.new.excerpt.trim() : ''
  const afterRole = typeof full?.newRole === 'string' && full.newRole !== ''
    ? full.newRole
    : (record.kind === 'edit' ? 'user' : 'assistant')
  // After text: the full replacement text when loaded, else the digest excerpt;
  // otherwise a per-kind state note so the After section is ALWAYS rendered.
  let after = fullNew || newExcerpt
  if (!after) after = (record.kind === 'delete' || record.kind === 'recall') ? t('tree.afterGone') : whyLabel(record.kind, t)
  const out = []
  if (before.length > 0) {
    out.push(createElement('div', { key: 'th-before', className: 'dsh-rt-thread-label' }, t('tree.threadBefore')))
    for (const entry of before) {
      out.push(chatBubbleElement({ key: `tb-${entry.seq}`, role: entry.role, text: entry.text, tag: roleLabel2(entry.role, t), variant: 'before' }))
    }
    out.push(createElement('div', { key: 'th-divider', className: 'dsh-rt-thread-divider' }, [
      createElement('span', { key: 'l', className: 'dsh-rt-thread-divider-line' }),
      createElement('span', { key: 'tag', className: 'dsh-rt-thread-divider-tag' }, t('tree.edited')),
      createElement('span', { key: 'l2', className: 'dsh-rt-thread-divider-line' }),
    ]))
  }
  // The After section is unconditional so every node reads as a before/after.
  out.push(createElement('div', { key: 'th-after', className: 'dsh-rt-thread-label dsh-rt-thread-label-after' }, t('tree.threadAfter')))
  out.push(chatBubbleElement({
    key: 'ta-after',
    role: afterRole,
    text: after,
    tag: kindLabel(record.kind, t),
    variant: (fullNew || newExcerpt) ? 'after' : 'after-none',
  }))
  if (loading && before.length === 0) {
    out.unshift(createElement('div', { key: 'th-loading', className: 'dsh-rt-full-loading' }, t('timeline.loading')))
  }
  return out
}

function TreeDetailPanel({ node, t, onPreview, onRevertDelete, onExport, onJumpNode, onLoadFullText, fullTextOf, fullTextLoading, onClose }) {
  const record = node.record
  const digest = node.digest
  const timeText = timeLabel(treeNodeTime(record, digest))
  const seq = record.boundarySeq
  const full = fullTextOf(seq)
  const loading = fullTextLoading(seq)
  // Auto-load full text when the panel opens for a new node (issue: remove the
  // "Load full text" button; always show full text). The effect re-fires when
  // the selected node changes; loadFullText guards against duplicate requests.
  useEffect(() => {
    if (full === null || full === undefined) onLoadFullText(seq)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seq])
  const title = roundOf(node.turn) === null
    ? kindLabel(record.kind, t)
    : `${kindLabel(record.kind, t)} · ${t('timeline.round', { n: roundOf(node.turn) })}`
  return createElement('aside', { className: 'dsh-rt-tree-detail', role: 'dialog', 'aria-label': t('tree.detailTitle') }, [
    createElement('div', { key: 'head', className: 'dsh-rt-tree-detail-head' }, [
      createElement('span', { key: 'icon', className: 'dsh-rt-tree-icon', 'aria-hidden': true }, treeIconFor(record.kind)),
      createElement('span', { key: 'title', className: 'dsh-rt-tree-detail-title' }, title),
      createElement('span', { key: 'time', className: 'dsh-rt-tree-detail-time' }, timeText),
      createElement('button', {
        key: 'close',
        type: 'button',
        className: 'dsh-rt-tree-detail-close',
        title: t('tree.close'),
        'aria-label': t('tree.close'),
        onClick: onClose,
      }, '\u00d7'),
    ]),
    createElement('div', { key: 'body', className: 'dsh-rt-tree-detail-body dsh-rt-thread-body' },
      treeThreadBubbles(record, digest, full, loading, t)),
    createElement('div', { key: 'actions', className: 'dsh-rt-tree-detail-actions' }, [
      createElement('button', {
        key: 'jump',
        type: 'button',
        className: 'dsh-rt-chip',
        title: t('timeline.jump'),
        onClick: () => onJumpNode(record, digest),
      }, t('timeline.jump')),
      createElement('button', {
        key: 'rollback',
        type: 'button',
        className: 'dsh-rt-chip dsh-rt-chip-danger',
        title: t('restore.rollback'),
        onClick: () => onPreview(record),
      }, t('restore.rollback')),
      record.kind === 'delete' || record.kind === 'recall'
        ? createElement('button', {
            key: 'revert',
            type: 'button',
            className: 'dsh-rt-chip',
            title: t('revert.chipHint'),
            onClick: () => onRevertDelete(record),
          }, t('revert.chip'))
        : null,
      createElement('button', {
        key: 'export',
        type: 'button',
        className: 'dsh-rt-chip',
        title: t('restore.export'),
        onClick: () => onExport(record),
      }, t('restore.export')),
    ].filter(Boolean)),
  ])
}

/**
 * TreeCanvas: the Manage Edits view's PRIMARY structure surface. Pannable
 * dot-grid canvas of node cards (kind icon + title + 2-line digest preview +
 * time), bezier edges with a blue current-path glow, floating fit/reset tools;
 * clicking a node opens the detail panel above. Pan/zoom are plain transforms
 * (no spring); wheel zooms around the cursor; drag pans the world.
 */
function TreeCanvas({ records, tree, digests, t, onPreview = () => {}, onRevertDelete = () => {}, onExport = () => {}, onJumpNode = () => {}, onLoadFullText = () => {}, fullTextOf = () => null, fullTextLoading = () => false }) {
  const graphRef = useRef(null)
  const worldRef = useRef(null)
  const viewRef = useRef({ ...TREE_DEFAULT_VIEW })
  const dragRef = useRef(null)
  const [panning, setPanning] = useState(false)
  const [selectedSeq, setSelectedSeq] = useState(null)
  const graph = useMemo(() => buildTreeGraph({ records, tree, digests }), [records, tree, digests])
  const layout = useMemo(() => layoutTreeGraph(graph.nodes), [graph])
  const layoutKey = useMemo(
    () => layout.nodes.map((n) => `${n.id}:${n.parentId}:${n.onCurrentPath ? 1 : 0}`).join('|'),
    [layout],
  )

  const applyView = () => {
    const world = worldRef.current
    if (world === null) return
    const v = viewRef.current
    world.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.scale})`
  }
  const fitView = () => {
    const el = graphRef.current
    if (el === null) return
    const w = el.clientWidth || 800
    const h = el.clientHeight || 480
    const { lo, hi, bot } = layout.bounds
    const span = Math.max(1, hi - lo)
    const scale = Math.min(TREE_MAX_SCALE, Math.max(TREE_MIN_SCALE, Math.min(1, (w - 70) / span, (h - 70) / bot)))
    viewRef.current = {
      x: (w - span * scale) / 2 - lo * scale,
      y: Math.max(30, (h - bot * scale) / 2),
      scale,
    }
    applyView()
  }

  // Refit whenever the graph shape changes (page loaded, refresh, filter).
  useEffect(() => {
    fitView()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutKey])

  // Wheel zoom around the cursor (non-passive: the page itself must not scroll).
  useEffect(() => {
    const el = graphRef.current
    if (el === null) return undefined
    const onWheel = (event) => {
      // Issue: scrolling over the node detail pop-up zoomed the canvas instead of
      // scrolling the pop-up. The panel is a descendant of this canvas, so its wheel
      // events bubble up here; let any wheel that originates inside the panel fall
      // through to the panel's own `overflow-y:auto` scroll (no preventDefault).
      const target = event.target
      if (target instanceof Element && target.closest('.dsh-rt-tree-detail')) return
      event.preventDefault()
      const v = viewRef.current
      const next = Math.min(TREE_MAX_SCALE, Math.max(TREE_MIN_SCALE, v.scale * Math.exp(-event.deltaY * 0.0013)))
      const f = next / v.scale
      const rect = el.getBoundingClientRect()
      const mx = event.clientX - rect.left
      const my = event.clientY - rect.top
      v.x = mx - (mx - v.x) * f
      v.y = my - (my - v.y) * f
      v.scale = next
      applyView()
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutKey])

  const onPointerDown = (event) => {
    const target = event.target
    // The node detail panel is a descendant of the pannable canvas; a press that
    // originates inside it must select/scroll text, NOT start a pan (which would
    // also flip the grab cursor and swallow the drag-select).
    if (target instanceof Element && target.closest('.dsh-rt-tree-detail')) return
    const card = target instanceof Element ? target.closest('.dsh-rt-tree-card') : null
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: viewRef.current.x,
      originY: viewRef.current.y,
      moved: false,
      cardId: card === null || card === undefined ? null : card.getAttribute('data-id'),
    }
    setPanning(true)
  }
  const onPointerMove = (event) => {
    const d = dragRef.current
    if (d === null || d.pointerId !== event.pointerId) return
    const dx = event.clientX - d.startX
    const dy = event.clientY - d.startY
    if (!d.moved && Math.hypot(dx, dy) > TREE_CLICK_SLOP_PX) d.moved = true
    if (d.moved) {
      viewRef.current.x = d.originX + dx
      viewRef.current.y = d.originY + dy
      applyView()
    }
  }
  const endDrag = (event) => {
    const d = dragRef.current
    if (d === null) return
    if (event.pointerId !== undefined && d.pointerId !== event.pointerId) return
    dragRef.current = null
    setPanning(false)
    if (!d.moved && d.cardId !== null) {
      const id = d.cardId
      setSelectedSeq((prev) => (prev === id ? null : id))
    }
  }
  const cancelDrag = () => {
    dragRef.current = null
    setPanning(false)
  }

  const selected = selectedSeq === null ? null : layout.nodes.find((n) => n.id === selectedSeq) ?? null

  return createElement('div', {
    ref: graphRef,
    className: 'dsh-rt-tree-canvas',
    'data-panning': panning === true ? '' : undefined,
    onPointerDown,
    onPointerMove,
    onPointerUp: endDrag,
    onPointerLeave: cancelDrag,
    onPointerCancel: cancelDrag,
  }, [
    createElement('div', { key: 'world', ref: worldRef, className: 'dsh-rt-tree-world' }, [
      createElement('svg', { key: 'edges', className: 'dsh-rt-tree-edges', width: 1, height: 1, 'aria-hidden': true },
        layout.edges.map((edge) => {
          const a = layout.pos.get(edge.from)
          const b = layout.pos.get(edge.to)
          if (a === undefined || b === undefined) return null
          return createElement('path', {
            key: `${edge.from}>${edge.to}`,
            className: 'dsh-rt-tree-edge',
            'data-path': edge.onPath === true ? '' : undefined,
            d: treeEdgePath(a.x, a.y + TREE_CARD_H, b.x, b.y),
          })
        }).filter(Boolean)),
      ...layout.nodes.map((n) => {
        const p = layout.pos.get(n.id)
        if (p === undefined) return null
        const record = n.record
        const lines = treeContentLines(record, n.digest, t)
        const preview = lines
          .slice(0, SHOWN_CONTENT_LINES)
          .map((line) => treeLinePreviewText(clippedLine(line), t))
          .filter((text) => text !== '')
          .join(' · ')
        const timeText = timeLabel(treeNodeTime(record, n.digest))
        const subtitle = [preview, timeText].filter((part) => part !== '').join(' · ')
        const title = roundOf(n.turn) === null
          ? kindLabel(record.kind, t)
          : `${kindLabel(record.kind, t)} · ${t('timeline.round', { n: roundOf(n.turn) })}`
        return createElement('button', {
          key: n.id,
          type: 'button',
          className: 'dsh-rt-tree-card',
          'data-id': n.id,
          'data-path': n.onCurrentPath === true ? '' : undefined,
          'data-deleted': n.deleted === true ? '' : undefined,
          'data-selected': selectedSeq === n.id ? '' : undefined,
          style: { transform: `translate(${p.x - TREE_CARD_W / 2}px, ${p.y}px)` },
          title: subtitle === '' ? title : `${title}\n${subtitle}`,
          'aria-pressed': selectedSeq === n.id === true,
          onClick: (event) => {
            // Keyboard activation (click detail === 0); mouse clicks are handled on pointerup.
            if (event.detail !== 0) return
            setSelectedSeq((prev) => (prev === n.id ? null : n.id))
          },
        }, [
          createElement('span', { key: 'icon', className: 'dsh-rt-tree-icon', 'aria-hidden': true }, treeIconFor(record.kind)),
          createElement('span', { key: 'main', className: 'dsh-rt-tree-main' }, [
            createElement('span', { key: 'title', className: 'dsh-rt-tree-title' }, title),
            createElement('span', { key: 'sub', className: 'dsh-rt-tree-sub' }, subtitle),
          ]),
        ])
      }),
    ]),
    createElement('div', { key: 'tools', className: 'dsh-rt-tree-tools' }, [
      createElement('button', {
        key: 'fit',
        type: 'button',
        className: 'dsh-rt-tree-tool',
        title: t('tree.fit'),
        'aria-label': t('tree.fit'),
        onClick: fitView,
      }, '\u2295'),
      createElement('button', {
        key: 'reset',
        type: 'button',
        className: 'dsh-rt-tree-tool',
        title: t('tree.reset'),
        'aria-label': t('tree.reset'),
        onClick: () => { viewRef.current = { ...TREE_DEFAULT_VIEW }; applyView() },
      }, '\u21bb'),
    ]),
    createElement('div', { key: 'hint', className: 'dsh-rt-tree-hint' }, t('tree.hint')),
    layout.nodes.length === 0
      ? createElement('div', { key: 'empty', className: 'dsh-rt-tree-empty' }, t('tree.empty'))
      : null,
    selected === null ? null : createElement(TreeDetailPanel, {
      key: 'detail',
      node: selected,
      t,
      onPreview,
      onRevertDelete,
      onExport,
      onJumpNode,
      onLoadFullText,
      fullTextOf,
      fullTextLoading,
      onClose: () => setSelectedSeq(null),
    }),
  ])
}function SimpleChatEditView({ sessionId, useChat, useProjection, t, actions, store }) {
  const [versions, setVersions] = useState(null)
  // Host-side surface replacements filtered out of the list (count only).
  const [hostReplacements, setHostReplacements] = useState(0)
  // Structure surface: 'tree' = node-graph canvas (primary), 'list' = the
  // virtualized row list (feature-parity fallback, one toggle away).
  const [structureView, setStructureView] = useState('tree')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  // git status tri-state (0.4.135 feature ② "one-click git init" empty-check pass-through):
  //   undefined = /git/status answer not received yet (config.git=false / request failed) ⇒ git row not rendered;
  //   null      = answer received and `value:null` (non-repo) ⇒ **render the init button** (previously eaten by the
  //               `git !== null` render gate —— giving no entry exactly in the non-repo scenario to fix, feature ②'s real defect);
  //   {…}       = repo status; has headHash ⇒ repo row, no headHash ⇒ init button.
  const [git, setGit] = useState(undefined)
  const [gitBusy, setGitBusy] = useState(false)
  // Expanded-state full text (GET /boundaryFull): one boundary's full text lazy-loads only when its row is
  // opened, held for life after one request; a failed read keeps the summary form (no retry, no error toast ⇒ the row itself already states the truncation honestly).
  const [fullTexts, setFullTexts] = useState(new Map())
  const [fullTextPending, setFullTextPending] = useState(new Set())
  const fullTextReqRef = useRef(new Set())
  const loadFullText = (seq) => {
    if (!Number.isSafeInteger(seq)) return
    if (fullTexts.has(seq) || fullTextReqRef.current.has(seq)) return
    fullTextReqRef.current.add(seq)
    setFullTextPending((prev) => { const next = new Set(prev); next.add(seq); return next })
    timelineGet(`/boundaryFull?sessionId=${encodeURIComponent(sessionId)}&seq=${seq}`)
      .then((body) => (body && body.ok === true && body.value ? body.value : null))
      .then((value) => {
        setFullTextPending((prev) => { const next = new Set(prev); next.delete(seq); return next })
        if (value === null || value === undefined || !Array.isArray(value.replaced)) return
        setFullTexts((prev) => {
          const next = new Map(prev)
          next.set(seq, value)
          return next
        })
      })
      .catch(() => {
        setFullTextPending((prev) => { const next = new Set(prev); next.delete(seq); return next })
      })
  }
  const [preview, setPreview] = useState(null)
  const [previewScope, setPreviewScope] = useState('both')
  // Semantic session badge: empty by default, fetched async from the host badge table (workspace + sequence-number semantics).
  // No FNV fallback display — that rule produces a semantic code, not a random hash.
  const [badge, setBadge] = useState('')
  const [rollbackBusy, setRollbackBusy] = useState(false)
  const [scrollTop, setScrollTop] = useState(0)
  const [doctor, setDoctor] = useState(null)
  // issue #7: past versions wrote a "[session badge]" prefix into titles ⇒ give a **manual cleanup** entry here (renames titles only,
  // never touches session content). State machine: null | {busy} | {done:{scanned,restored,skipped,failed}} | {error}
  const [titleClean, setTitleClean] = useState(null)
  // boundarySeq → boundary digest record (`what` + optional `summary`). Not in
  // the projection wire; fetched once per open and refreshed with the list.
  const [digests, setDigests] = useState(null)
  // Server outline forest (`value.tree`) — null when absent (flat fallback).
  const [tree, setTree] = useState(null)
  // Explicit expand toggles: seq → bool (outline nesting).
  const [expanded, setExpanded] = useState(null)
  // "Simple changes" block defaults collapsed (not persisted).
  const [quietOpen, setQuietOpen] = useState(false)
  // R24: expanded ≥2-runs inside the quiet block (`quiet:<seq>` → bool).
  const [openRuns, setOpenRuns] = useState(null)
  // Row-level detail (`boundarySeq` → bool): reveals the extra content lines.
  const [detailOpen, setDetailOpen] = useState(null)
  // Unified restore list (checkpoints + checkpoint preimages): server merges and sorts (round/time) + paging.
  const [restorePage, setRestorePage] = useState({ loading: true, error: null, entries: null, total: 0, hasMore: false, limit: 20, unavailable: false })
  // Checkpoint skeleton/search/multi-select export: round groups expanded one level by default; search only affects loaded pages.
  const [restoreQuery, setRestoreQuery] = useState('')
  const [restoreKind, setRestoreKind] = useState('all')
  const [closedTurns, setClosedTurns] = useState(() => new Set())
  const [selectedIds, setSelectedIds] = useState(() => new Set())
  const [exportFormat, setExportFormat] = useState('json')
  // Manage Edits audit / file-version modals (replace the deleted CLI's index/query/extract/file-history/file-diff).
  const [auditOpen, setAuditOpen] = useState(false)
  const [filesOpen, setFilesOpen] = useState(false)

  // Live push-frame path (projection standard kit) — falls back to HTTP.
  // The host registers this unit under `simple-chat-edit/versions`; a pre-rename
  // Host still uses `retrace/versions`, so a miss falls through to the HTTP
  // /versions fallback (see the mount effect below).
  const projected = typeof useProjection === 'function' ? useProjection('simple-chat-edit/versions') : undefined

  // Chat node source for jumps: `useChat` is a `conversation.view` standard prop
  // (host contract; the host's own chat view reads `useChat((s) => s.nodes)`).
  // The ref keeps the LATEST nodes readable from the click handler; because it
  // only updates on render, jumpToAnchor must resolve the key BEFORE the tab
  // switch unmounts this view.
  const chatNodes = useChatNodes(useChat)
  const chatNodesRef = useRef(chatNodes)
  chatNodesRef.current = chatNodes
  const chatOrder = useChatOrder(useChat)

  useEffect(() => {
    if (projected && Array.isArray(projected.versions)) setVersions(projected.versions)
    if (Number.isSafeInteger(projected?.hostReplacementCount)) setHostReplacements(projected.hostReplacementCount)
  }, [projected])

  // Issue: hide the host chat composer while the Manage Edits view is active.
  // Set a data attribute on <html> so scoped CSS can hide [data-composer-seat];
  // removed on unmount so the composer reappears when switching away.
  useEffect(() => {
    try { document.documentElement.setAttribute('data-dsh-rt-manage-edits', '1') } catch { /* SSR-less host */ }
    return () => {
      try { document.documentElement.removeAttribute('data-dsh-rt-manage-edits') } catch { /* best-effort */ }
    }
  }, [])

  const refresh = () => {
    setLoading(true)
    setError(null)
    refreshDigests()
    timelineGet(`/versions?sessionId=${encodeURIComponent(sessionId)}`)
      .then((result) => {
        if (!result || result.ok !== true) throw new Error(result?.error?.message ?? 'versions failed')
        setVersions(result.value?.versions ?? [])
        if (Number.isSafeInteger(result.value?.hostReplacementCount)) setHostReplacements(result.value.hostReplacementCount)
      })
      .catch((cause) => setError(cause?.message ?? 'timeline error'))
      .finally(() => setLoading(false))
  }

  /** Fetch the boundary digests (`what`) + any stored summaries for this session. */
  const refreshDigests = () => {
    fetchBoundaryDigests(sessionId).then((value) => {
      setDigests(indexDigests(value))
      setTree(indexTree(value))
      if (Number.isSafeInteger(value?.hostReplacementCount)) setHostReplacements(value.hostReplacementCount)
    })
  }

  const refreshGit = () => {
    if (getConfig().git !== true) return
    timelineGet(`/git/status?sessionId=${encodeURIComponent(sessionId)}`)
      // `value:null` (non-repo) and "no answer received" must be distinguished: the former gets the init entry, the latter never guesses state
      // (avoids wrongly guiding init inside a repo; server-side guardrail ① also rejects, but the UI should not mislead first).
      .then((result) => setGit(result?.ok === true ? (result.value ?? null) : undefined))
      .catch(() => setGit(undefined))
  }

  // Mount-time load: projection push frames arrive live when the host mounts
  // the registry; HTTP is the on-demand fallback for minimal compositions.
  //
  // ⚠️ Real-machine empty-list failure: the fallback rule used to be `projected === undefined` — it only covered
  // "**no projection at all**". When the host registered the projection unit but this frame's view lacks `versions` (cold start /
  // first frame not ready / registry present but data not folded out yet), `projected` **has a value** while `versions`
  // reads empty ⇒ neither used, nor **HTTP fallback taken** ⇒ the restore list forever shows "no restore points yet",
  // and without error (silent degradation). Rule changed to "**fall back whenever the versions array cannot be read**".
  useEffect(() => {
    if (!projected || !Array.isArray(projected.versions)) refresh()
    refreshGit()
    // The digest/summary read is independent of the versions source (projection
    // or HTTP) and must run even when push frames are live.
    refreshDigests()
    // Compression pre-check: flag turn-null markers that would break /compact.
    timelineGet(`/doctor?sessionId=${encodeURIComponent(sessionId)}`)
      .then((result) => setDoctor(result?.ok === true ? result.value : null))
      .catch(() => setDoctor(null))
    // Session binding id — **read-only read**: no renaming, no title writes,
    // no session-content changes (issue #7 external stance). Read failures are not silent (host log).
    // Semantic session badge: host badge table first (workspace + sequence number); sessions missing from
    // the table are resolved by the host resolver as "pinned + appended", no more FNV fallback.
    callOp('sessionBadge', { sessionId }).then((result) => {
      if (result && result.ok === true && typeof result.value?.badge === 'string') {
        setBadge(result.value.badge)
        rememberBadge(sessionId, result.value.badge)
        // Code just arrived ⇒ rescan the sidebar once (at cold start badgeMap may not have arrived, rows carry no badge).
        refreshSidebarBadges()
      } else {
        reportBadgeFailure('sessionBadge', result?.error?.message ?? 'response has no badge')
      }
    }).catch((cause) => reportBadgeFailure('sessionBadge', cause))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ---- Unified restore list (checkpoints + checkpoint preimages) ----
  // restoreList unavailable (old host / test stub) ⇒ entries=null, fall back to the original versions list.
  // 0.4.148 (P2 fix, took the "true offset paging" route):
  //   old implementation always `offset:0` + `limit+20`, server clamps limit≤100 ⇒ past 100 entries
  //   "load more" forever requests the same page and hasMore stays true (button never dies). Now appending by true
  //   offset: each time offset = entries shown, limit = 20, until hasMore=false.
  //   Chosen over "raise the cap to 500": a higher cap only moves the unreachable point back, cannot cover arbitrary
  //   scale; offset paging reaches any count, and server-side mergeRestoreEntries already supports it.
  const loadRestore = ({ offset = 0, limit = 20, append = false } = {}) => {
    setRestorePage((prev) => ({ ...prev, loading: true, error: null, limit, offset }))
    callOp('restoreList', { sessionId, offset, limit }).then((envelope) => {
      const value = envelope?.value
      if (!envelope || envelope.ok !== true || !Array.isArray(value?.entries)) {
        // Old host (no restoreList) ⇒ explicit "too old" notice; never a silent
        // partial list. Other failures keep their readable error.
        const missing = envelope?.ok === false && envelope?.error?.code === 'unknown-op'
        setRestorePage({
          loading: false,
          error: missing ? null : (envelope?.ok === false ? String(envelope?.error?.message ?? 'restoreList failed') : null),
          entries: null, total: 0, hasMore: false, limit, offset, unavailable: missing,
        })
        return
      }
      setRestorePage((prev) => {
        const entries = append ? [...(Array.isArray(prev.entries) ? prev.entries : []), ...value.entries] : value.entries
        return {
          loading: false,
          error: null,
          entries,
          total: Number.isSafeInteger(value.total) ? value.total : entries.length,
          hasMore: value.hasMore === true,
          limit,
          offset,
          unavailable: false,
        }
      })
    }).catch((cause) => {
      const text = String(cause?.message ?? cause)
      const missing = /\b404\b/.test(text)
      setRestorePage((prev) => ({ ...prev, loading: false, entries: null, error: missing ? null : text, unavailable: missing }))
    })
  }
  useEffect(() => {
    loadRestore({ offset: 0, limit: 20 })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  const staleOf = (envelope) => {
    const code = envelope?.error?.code ?? 'internal'
    const staleCodes = ['preview-expired', 'file-conflict', 'version-invalid']
    return { code, error: envelope?.error?.message ?? String(code), stale: staleCodes.includes(code) }
  }
  // Checkpoint errors use the existing readable copy (error.rollbackPreview / error.rollback); checkpoint rows use raw-code copy.
  const previewErrorText = (mode, cause) => (mode === 'readpoint'
    ? rollbackFailureText('error.rollbackPreview', typeof cause === 'string' ? cause : cause?.message ?? String(cause), t)
    : String(cause?.message ?? cause))

  /**
   * Export save-as: packs only this entry's content (zip: manifest.json + file preimages / original.md).
   * Export is read-only: never calls rollback, never touches the workspace. Checkpoint preimages are read by the host (read-only op);
   * on failure it degrades to a manifest-only archive and says so explicitly.
   */
  const exportRestoreEntry = (record) => {
    const fallback = {
      filename: `simple-chat-edit-${record.preimage === true ? 'checkpoint' : 'readpoint'}-${record.turn ?? 'x'}-${record.versionId}.zip`,
      manifest: {
        format: 'dsh-simple-chat-edit/restore-export@1',
        source: record.preimage === true ? 'checkpoint' : 'readpoint',
        versionId: record.versionId,
        kind: record.kind,
        turn: Number.isSafeInteger(record.turn) ? record.turn : null,
        createdAt: record.createdAt ?? null,
        files: [],
        note: 'host export unavailable; manifest only',
      },
      files: [],
      originalText: record.markerText ?? '',
    }
    const download = (payload) => {
      const archive = buildRestoreArchive(payload)
      downloadBytesFile(archive.filename, archive.bytes)
    }
    callOp('restoreExport', { sessionId, versionId: record.versionId }).then((envelope) => {
      download(envelope?.ok === true && envelope.value ? envelope.value : fallback)
    }).catch(() => download(fallback))
  }

  /** Multi-select export (read-only): fetch each entry's export payload → merge into one zip (manifest + original text/file bytes). */
  const exportSelected = () => {
    if (selectedEntries.length === 0) return
    const fallbackFor = (record) => ({
      manifest: {
        format: 'dsh-simple-chat-edit/restore-export@1',
        source: record.preimage === true ? 'checkpoint' : 'readpoint',
        versionId: record.versionId,
        kind: record.kind,
        turn: Number.isSafeInteger(record.turn) ? record.turn : null,
        createdAt: record.createdAt ?? null,
        files: [],
        note: 'host export unavailable; manifest only',
      },
      files: [],
      originalText: record.markerText ?? '',
    })
    Promise.all(selectedEntries.map((record) => callOp('restoreExport', { sessionId, versionId: record.versionId })
      .then((envelope) => (envelope?.ok === true && envelope.value ? envelope.value : fallbackFor(record)))
      .catch(() => fallbackFor(record)))).then((payloads) => {
      const archive = buildRestoreArchiveMulti(payloads.map((payload, index) => ({ payload, versionId: selectedEntries[index]?.versionId })), { format: exportFormat })
      downloadBytesFile(archive.filename, archive.bytes)
    }).catch((cause) => {
      reportBadgeFailure('restoreExport', `多选导出失败: ${cause?.message ?? cause}`)
    })
  }

  // Jump: switch to the chat tab (tab-bar click — `actions?.setView?.()` is a
  // silent no-op for store-less third-party views), page up via the session
  // store's official `loadThrough(seq)` until the anchor seq is loaded, then
  // scroll the chat row into view. Node lookup rides the `useChat` standard
  // prop (the client Session controller's snapshot has no chat nodes).
  // The whole flow runs here because the view switch unmounts this view.
  const jump = (boundarySeq) => jumpToAnchor(store, boundarySeq, () => chatNodesRef.current)
  // "Jump" goes to **the message this record currently corresponds to** (② "now:"); when the read side gives no
  // counterpart it falls back to the original boundary seq (pure navigation, no semantic change, no new entry).
  const jumpRow = (row) => jump(jumpTargetOf(row))

  const requestPreview = (record, options = {}) => {
    // Quiet changes touched no artifacts: their rollback is CONTEXT ONLY.
    const contextOnly = options.contextOnly === true
    const scope = contextOnly ? 'context' : 'both'
    setPreviewScope(scope)
    setPreview({ record, versionId: record.versionId, kind: record.kind, boundarySeq: record.boundarySeq, contextOnly, data: null, error: null, stale: false })
    callOp('rollback/preview', { sessionId, versionId: record.versionId, scope }).then((result) => {
      setPreview((prev) => {
        if (!prev || prev.versionId !== record.versionId) return prev
        if (result?.ok !== true) {
          const code = result?.error?.code ?? 'internal'
          const stale = ['preview-expired', 'file-conflict', 'version-invalid'].includes(code)
          return { ...prev, data: null, error: stale ? null : rollbackFailureText('error.rollbackPreview', result?.error?.message ?? null, t), stale }
        }
        const hasFiles = result.value?.hasFilePreimage !== false
        const pending = result.value?.pending === true
        if (!hasFiles || pending) setPreviewScope('context')
        return { ...prev, data: result.value, error: null, stale: false, hasFilePreimage: hasFiles, pending }
      })
    }).catch((cause) => {
      // A rejected callOp (non-2xx / transport failure) used to be **completely swallowed** — the preview
      // stayed on "Loading…" forever, the confirm key stayed disabled forever, and the host logged nothing. Now it is written into
      // the same error slot (keeping the original cause), so the UI can show a readable reason.
      setPreview((prev) => prev && prev.versionId === record.versionId
        ? { ...prev, data: null, error: rollbackFailureText('error.rollbackPreview', cause, t) }
        : prev)
    })
  }

  const confirmRollback = () => {
    if (!preview) return
    setRollbackBusy(true)
    const payload = {
      sessionId,
      versionId: preview.versionId,
      scope: previewScope,
      ...(typeof preview.data?.previewToken === 'string' ? { previewToken: preview.data.previewToken } : {}),
    }
    callOp('rollback', payload).then((result) => {
      setRollbackBusy(false)
      if (!result || result.ok !== true) {
        const code = result?.error?.code ?? 'internal'
        const stale = ['preview-expired', 'file-conflict', 'version-invalid'].includes(code)
        setPreview((prev) => (prev
          ? { ...prev, data: stale ? prev.data : prev.data, error: stale ? null : rollbackFailureText('error.rollback', result?.error?.message ?? null, t), stale }
          : prev))
        return
      }
      setPreview(null)
      // Same as above: fall back when versions cannot be read, not only when "there is no projection at all".
      if (!projected || !Array.isArray(projected.versions)) refresh()
      if (Array.isArray(restorePage.entries)) loadRestore({ offset: 0, limit: Math.max(20, restorePage.entries.length) })
      refreshGit()
    }).catch((cause) => {
      // Failure must **reset busy**: otherwise the confirm key stays disabled and the preview freezes on "Rolling back…".
      setRollbackBusy(false)
      setPreview((prev) => prev && { ...prev, error: rollbackFailureText('error.rollback', cause, t) })
    })
  }

  // ── Undo delete: delete/rollback-type checkpoints put the removed content back via unshadow ──
  // The host has no hot-reload interface (the success payload carries reloadRequired/reread): the dialog must state
  // "visible only after reopening the session" and never pretend it takes effect immediately.
  const [revertDel, setRevertDel] = useState(null)
  const requestRevertDelete = (record) => {
    if (record === null || record === undefined) return
    setRevertDel({ record, phase: 'confirm', error: null, result: null })
  }
  const confirmRevertDelete = () => {
    if (revertDel === null || revertDel.phase !== 'confirm') return
    setRevertDel((prev) => (prev ? { ...prev, phase: 'busy', error: null } : prev))
    callOp('unshadow', { sessionId, markerSeq: revertDel.record.boundarySeq }).then((result) => {
      if (!result || result.ok !== true) {
        const code = result?.error?.code ?? 'internal'
        const hostMsg = typeof result?.error?.message === 'string' && result.error.message !== '' ? result.error.message : null
        const text = hostMsg ?? opFailureText(code, null, t) ?? t('revert.failed')
        setRevertDel((prev) => (prev ? { ...prev, phase: 'confirm', error: text } : prev))
        return
      }
      setRevertDel((prev) => (prev ? { ...prev, phase: 'done', result: result.value ?? {} } : prev))
      // The on-disk shadow is neutralized, but the host's in-memory old replacement event remains ⇒ the hide plan still hides this row.
      // Record it in the client ledger (persisted) so "undo delete" puts the content back in the UI right away.
      markMarkerNeutralized(result.value?.markerId)
      // One success changes the log and the checkpoint list: do a re-read round, same as after a rollback.
      if (!projected || !Array.isArray(projected.versions)) refresh()
    }).catch((cause) => {
      setRevertDel((prev) => (prev
        ? { ...prev, phase: 'confirm', error: opFailureText('network', null, t) ?? String(cause?.message ?? cause) }
        : prev))
    })
  }

  /**
   * issue #7: clean the plugin prefixes past versions wrote into session titles (both ASCII `[id]` and full-width `【id】` supported;
   * the server side only goes through the official `sessionTitle.rename`, **never writes session logs/messages**; titles without a prefix are skipped as-is ⇒
   * idempotent: click again and restored=0).
   * Failures must be **visible** (both ok:false and network exceptions land in the error state), no silent fallback.
   */
  const cleanTitles = () => {
    if (!window.confirm(t('title.cleanConfirm'))) return
    setTitleClean({ busy: true })
    callOp('restoreSessionTitles', {}).then((result) => {
      if (!result || result.ok !== true) {
        const code = result?.error?.code ?? 'internal'
        setTitleClean({ error: opFailureText(code, result?.error?.message ?? null, t) })
        return
      }
      const value = result.value ?? {}
      const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0)
      setTitleClean({ done: {
        scanned: count(value.scanned),
        restored: count(value.restored),
        skipped: count(value.skipped),
        failed: count(value.failed),
        // Non-resident sessions: the official rename needs the session object ⇒ open that session and click once more to clean
        pending: count(value.pending),
      } })
    }).catch((cause) => {
      // Network/HTTP failures are equally visible (state is replaced wholesale ⇒ the button stays clickable, no permanent disable left behind)
      setTitleClean({ error: opFailureText('internal', String(cause?.message ?? cause), t) })
    })
  }

  const initGit = () => {
    if (!window.confirm(t('timeline.gitInitConfirm'))) return
    setGitBusy(true)
    callOp('git/init', { sessionId }).then((result) => {
      setGitBusy(false)
      refreshGit()
    }).catch(() => {
      // Failure must reset busy (otherwise the button stays disabled forever); re-fetch state (server-side guardrail ① may have rejected init).
      setGitBusy(false)
      refreshGit()
    })
  }

  // ---- windowed list (zero-dep) ----
  // Belt-and-braces: the server already filters host-side surface replacements
  // out of `/versions` (viewVersionIndex). An older cached wire could still
  // carry them, and they are NOT the user's changes, so never render them.
  // Unified list: restoreList entries (host-merged/sorted/paged) when available;
  // otherwise the old versions list — the page keeps working on hosts without
  // the op (and on the old test stubs).
  const unifiedList = Array.isArray(restorePage.entries)
    ? restorePage.entries.map((entry, index) => (entry?.source === 'checkpoint'
      ? {
          versionId: entry.versionId,
          boundarySeq: -(index + 1),
          createdAt: entry.createdAt,
          kind: 'preimage',
          markerText: '',
          messageCount: entry.messageCount ?? 0,
          turn: Number.isSafeInteger(entry.turn) ? entry.turn : null,
          fileCount: entry.fileCount ?? 0,
          hasFilePreimage: entry.hasFilePreimage === true,
          filesUnavailable: entry.filesUnavailable === true,
          pending: entry.pending === true,
          warnings: Array.isArray(entry.warnings) ? entry.warnings : [],
          preimage: true,
          jumpSeq: entry.boundarySeq,
        }
      : { ...entry, preimage: false }))
    : null
  const list = unifiedList ?? (versions ?? []).filter((record) => record?.kind !== 'replace')
  // Outline display list (flat when `tree` is absent; nested per the server forest).
  // Rows are COMPACT (ROW_H = two lines); an open detail block adds DETAIL_H per line.
  // ── P1 root cause (2026-11-12 real-machine feedback "only 4 rendered")─────────────────────────────
  // `tree` (outline forest, lib/boundary-tree.js) is computed for the **whole session**: parent(C) = the boundary
  // covering C. The checkpoint list is a **paginated** list (20/page), each page carries only part of the boundaries ⇒ most rows' parent
  // falls **outside the loaded pages**, and `buildDisplayRows` only starts emitting from `!isNested` roots
  // (`lib/client.js:3448`) ⇒ those rows are neither rendered nor reachable by any chip ⇒ silently lost
  // (real machine: total 64, loaded 40, actually only 4 rendered).
  // The checkpoint list is a list to "view one by one / roll back one by one", not a hierarchy outline ⇒ when paging **do not apply the forest** (flatten),
  // row count = loaded count = the top "shown"; hierarchy is kept only on the full-history outline (versions in full).
  const restoreMode = Array.isArray(restorePage.entries)
  const outlineTree = restoreMode ? null : tree
  // Search/kind filter: acts on the checkpoint list only (loaded pages); the timeline outline stays complete.
  const displayList = restoreMode
    ? filterRestoreEntries(list, { query: restoreQuery, kind: restoreKind, t })
    : list
  // Checkpoint list: no forest + no quiet folding ⇒ every loaded checkpoint occupies one row (rollback-able),
  // strictly matching the top "shown"; the timeline (full outline) keeps the original behavior.
  // Tree canvas is chat-history only: file-change checkpoints/restore entries
  // stay in the unified list below, never as conversation branches.
  const treeRecords = displayList.filter((entry) => entry && entry.preimage !== true && entry.kind !== 'preimage' && entry.kind !== 'file' && entry.kind !== 'replace')
  const flatRows = buildDisplayRows({
    versions: displayList, digests, tree: outlineTree, expanded, detailOpen, t, collapseQuiet: !restoreMode, fullOf: (seq) => fullTexts.get(seq) ?? null,
  })
  // Skeleton: checkpoints grouped by round (expanded one level by default; `closedTurns` records explicitly collapsed rounds).
  const rows = restoreMode ? groupRestoreRowsByTurn(flatRows, { closed: closedTurns, t }) : flatRows
  // 0.4.148: the top total uses the host's total (not the current page length); "shown" is this page's row count.
  const totalCount = Array.isArray(restorePage.entries)
    ? (Number.isSafeInteger(restorePage.total) ? restorePage.total : list.length)
    : list.length
  const shownCount = displayList.length
  // Branch indent coloring: when the parent boundary is loaded, take its tree depth (checkpoint flat mode has an empty tree ⇒ all 0).
  const branchLevelOf = (record) => {
    if (!(tree instanceof Map) || !record) return 0
    let level = 0
    let cursor = Number.isSafeInteger(record.boundarySeq) ? tree.get(record.boundarySeq) : null
    while (cursor && cursor.parent !== null && level < 3) { level += 1; cursor = tree.get(cursor.parent) ?? null }
    return level
  }
  const toggleTurnGroup = (turn) => setClosedTurns((prev) => {
    const next = new Set(prev)
    if (next.has(turn)) next.delete(turn); else next.add(turn)
    return next
  })
  const toggleSelect = (versionId) => setSelectedIds((prev) => {
    const next = new Set(prev)
    if (typeof versionId !== 'string' || versionId === '') return next
    if (next.has(versionId)) next.delete(versionId); else next.add(versionId)
    return next
  })
  const selectedEntries = Array.isArray(restorePage.entries)
    ? restorePage.entries.filter((entry) => selectedIds instanceof Set && selectedIds.has(entry?.versionId))
    : []
  // Render-freeze fix: slice with a start index, render computes top from the index (the old `list.indexOf`
  // was O(N²)). Row heights are no longer constant (expanded-detail rows are taller) ⇒ top hangs off the prefix sum,
  // still rendering only visible rows.
  const offsets = new Array(rows.length)
  let totalHeight = 0
  for (let i = 0; i < rows.length; i += 1) {
    offsets[i] = totalHeight
    totalHeight += rows[i].height ?? ROW_H
  }
  // The second line of defense against the white-screen failure. The **root fix** lives in
  // `rowHeightOf` + the row model's single `push` (every kind has a definite finite height — see that failure's
  // reproduction report: the real root cause was an unbound variable inside the state updater), so in theory this can never be hit;
  // sanitization + clamping stay only to guard against someone later bypassing `push` and inserting rows directly.
  for (let i = 0; i < offsets.length; i++) {
    if (!Number.isFinite(offsets[i])) offsets[i] = i * ROW_H
  }
  const visibleStart = clampIndex(visibleFrom(rows, offsets, scrollTop), rows.length)
  const visibleEnd = Math.max(visibleStart, clampIndex(visibleTo(rows, offsets, scrollTop + 640), rows.length))
  const visible = rows.slice(visibleStart, visibleEnd)
  const collapseHint = collapseHintOf({ rows, offsets, scrollTop, viewportHeight: LIST_VIEWPORT_H })
  const rowKey = (row) => row.record?.versionId ?? (row.kind === 'turn-group' ? `turn:${row.turn}` : `${row.kind}:${row.seq}`)
  // Scroll anchoring: capture where the toggled row sits BEFORE the height change
  // and compensate afterwards (only when that row is above the viewport).
  const listRef = useRef(null)
  const anchorRef = useRef(null)
  const toggleWithAnchor = (row, apply) => {
    const index = row === null || row === undefined ? -1 : rows.findIndex((candidate) => rowKey(candidate) === rowKey(row))
    anchorRef.current = { offset: index >= 0 ? offsets[index] : 0, scrollTop, totalBefore: totalHeight }
    apply()
  }
  const toggle = (key) => {
    // BIND the row: the updater below runs during the NEXT RENDER (React invokes
    // state updaters in the render phase), so referencing an unbound name here
    // threw a ReferenceError inside render and took the whole host GUI down
    // (white-screen regression).
    const target = rows.find((row) => row.seq === key || row.record?.boundarySeq === key) ?? null
    toggleWithAnchor(target, () => setExpanded((prev) => {
      const next = new Map(prev instanceof Map ? prev : [])
      // Default is COLLAPSED, so "open" ⇒ 1 and "close" ⇒ `false` (an explicit
      // collapse, kept distinct from the default in the state).
      const open = target !== null && budgetOf(target.granted, 0) > 0
      next.set(key, open ? false : 1)
      return next
    }))
  }
  // Deep records: one click on "N more levels" raises this record's depth budget to the next level
  // already computed by the row model (exactly one level released per click; not "open everything at once"). Collapse uses the same toggle (→ 0).
  const deepen = (seq, next) => toggleWithAnchor(
    rows.find((row) => row.seq === seq) ?? null,
    () => setExpanded((prev) => {
      const map = new Map(prev instanceof Map ? prev : [])
      map.set(seq, Number.isInteger(next) && next > 0 ? next : budgetOf(map.get(seq)) + 1)
      return map
    }),
  )
  const toggleDetail = (seq) => {
    // Opening details ⇒ first lazy-load that boundary's full text (open-only; already loaded sends no more requests).
    if (!(detailOpen instanceof Map && detailOpen.get(seq) === true)) loadFullText(seq)
    toggleWithAnchor(
      rows.find((row) => row.record?.boundarySeq === seq) ?? null,
      () => setDetailOpen((prev) => {
        const next = new Map(prev instanceof Map ? prev : [])
        next.set(seq, next.get(seq) !== true)
        return next
      }),
    )
  }
  useEffect(() => {
    const anchor = anchorRef.current
    anchorRef.current = null
    if (anchor === null) return
    const next = anchoredScrollTop({ scrollTop: anchor.scrollTop, anchorOffset: anchor.offset, delta: totalHeight - anchor.totalBefore })
    if (next === anchor.scrollTop) return
    setScrollTop(next)
    if (listRef.current) listRef.current.scrollTop = next
  }, [totalHeight])
  // Always drop the anchor after the render settles: a toggle that changes NO
  // height (e.g. expanding a node whose children emit no row) must not leave a
  // stale anchor behind for the next toggle.
  useEffect(() => { anchorRef.current = null })
  // R20/R24: the quiet changes, grouped into consecutive runs (≥2 folds into one
  // expandable line inside the bottom block).
  // 0.4.148: the bottom block always counts from **full** data; never pass a paginated page off as the full set.
  // Full = the projection/HTTP versions; fall back to the current page only when those cannot be had.
  const fullVersions = Array.isArray(versions) && versions.length > 0 ? versions : list
  // In checkpoint mode quiet records already occupy list rows ⇒ the bottom "Simple changes" block no longer lists them twice
  // (otherwise the same change appears in two places, and that block only lists non-rollback-able ones). Timeline mode stays as is.
  const quietRuns = restoreMode ? [] : quietRunsOf(fullVersions, digests)
  const toggleRun = (key) => setOpenRuns((prev) => {
    const next = new Map(prev instanceof Map ? prev : [])
    next.set(key, next.get(key) !== true)
    return next
  })
  // R22: the quiet rows' action is pure navigation to the newest live message.
  const jumpLatest = () => {
    const seq = latestSeqOf(chatNodesRef.current, chatOrder)
    if (typeof seq === 'number') jump(seq)
  }

  // Same view-area height trap as the fork list (see bindListHeight).
  useEffect(() => {
    if (list.length === 0) return undefined
    return bindListHeight(document.querySelector('.dsh-rt-view .dsh-rt-timeline-list'))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list.length])

  return createElement('div', { className: 'dsh-rt-view' }, [
    createElement('div', { key: 'head', className: 'dsh-rt-timeline-head' }, [
      createElement('span', { key: 'title', className: 'dsh-rt-timeline-title' }, t('timeline.title')),
      // Session nameplate: every surface shows the session badge uniformly, for communicating tasks.
      // The badge is fetched async: before the fetch `badge === ''`, then **the whole block is not rendered** — drawing
      // empty brackets `[]` alone would become an unexplainable "graphic" beside the title (field feedback).
      typeof badge === 'string' && badge !== ''
        ? createElement('code', { key: 'badge', className: 'dsh-rt-fork-badge-code', title: t('badge.hint') }, `[${badge}]`)
        : null,
      // Structure-view toggle (Tree / List): the tree canvas is primary, the
      // virtualized list stays reachable so nothing is lost by restyling.
      createElement('div', {
        key: 'view-toggle',
        className: 'dsh-rt-tree-switch',
        role: 'group',
        'aria-label': t('tree.viewToggle'),
      }, [
        createElement('button', {
          key: 'tree',
          type: 'button',
          className: structureView === 'tree' ? 'dsh-rt-tree-switch-btn dsh-rt-tree-switch-on' : 'dsh-rt-tree-switch-btn',
          'aria-pressed': structureView === 'tree',
          onClick: () => setStructureView('tree'),
        }, t('tree.view')),
        createElement('button', {
          key: 'list',
          type: 'button',
          className: structureView === 'list' ? 'dsh-rt-tree-switch-btn dsh-rt-tree-switch-on' : 'dsh-rt-tree-switch-btn',
          'aria-pressed': structureView === 'list',
          onClick: () => setStructureView('list'),
        }, t('tree.list')),
      ]),
      // issue #7: old-title-prefix cleanup — the entry sits in the page-head tool area (left of Audit) per field request;
      // the label is shortened to "Clean"; result/failure shown in place (long text truncated, hover for the full text).
      createElement('span', { key: 'title-clean', className: 'dsh-rt-title-clean' }, [
        createElement('button', {
          key: 'clean',
          type: 'button',
          className: 'dsh-rt-chip dsh-rt-title-clean-btn',
          disabled: titleClean?.busy === true,
          onClick: cleanTitles,
          title: t('title.cleanHint'),
        }, titleClean?.busy === true ? t('title.cleaning') : t('title.clean')),
        titleClean?.done !== undefined && createElement('span', {
          key: 'result',
          className: 'dsh-rt-title-clean-result',
          title: t('title.cleanDone', {
            scanned: titleClean.done.scanned,
            restored: titleClean.done.restored,
            skipped: titleClean.done.skipped,
          })
            + (titleClean.done.failed > 0 ? t('title.cleanFailedCount', { failed: titleClean.done.failed }) : '')
            + (titleClean.done.pending > 0 ? t('title.cleanPending', { pending: titleClean.done.pending }) : ''),
        },
        t('title.cleanDone', {
          scanned: titleClean.done.scanned,
          restored: titleClean.done.restored,
          skipped: titleClean.done.skipped,
        })
          + (titleClean.done.failed > 0 ? t('title.cleanFailedCount', { failed: titleClean.done.failed }) : '')
          + (titleClean.done.pending > 0 ? t('title.cleanPending', { pending: titleClean.done.pending }) : '')),
        titleClean?.error !== undefined && createElement('span', {
          key: 'error',
          className: 'dsh-rt-error dsh-rt-title-clean-error',
          title: t('title.cleanError', { message: titleClean.error }),
        }, t('title.cleanError', { message: titleClean.error })),
      ]),
      createElement('button', {
        key: 'audit',
        type: 'button',
        className: 'dsh-rt-chip',
        onClick: () => setAuditOpen(true),
        title: t('audit.title'),
      }, t('audit.open')),
      createElement('button', {
        key: 'files',
        type: 'button',
        className: 'dsh-rt-chip',
        onClick: () => setFilesOpen(true),
        title: t('files.title'),
      }, t('files.open')),
      createElement('button', {
        key: 'refresh',
        type: 'button',
        className: 'dsh-rt-chip',
        onClick: refresh,
      }, t('timeline.refresh')),
    ]),

    // Concept explanation: one standing sentence stating clearly "what a version is + what you can do with it" (shown in the empty state too).
    // Page-head note (fixed, never lost to virtual scrolling): what this is + how many in total + ordering hint
    createElement('div', { key: 'intro', className: 'dsh-rt-view-intro' }, [
      createElement('span', { key: 'what', className: 'dsh-rt-intro-what' }, t('timeline.intro', { total: totalCount, shown: shownCount })),
      createElement('span', { key: 'order', className: 'dsh-rt-intro-order' },
        t(Array.isArray(restorePage.entries) ? 'restore.orderHint' : 'timeline.orderHint')),
    ]),

    // Checkpoint toolbar: search (round/keyword) + kind filter + multi-select export (read-only).
    restoreMode && createElement('div', { key: 'restore-tools', className: 'dsh-rt-restore-tools' }, [
      createElement('input', {
        key: 'search',
        type: 'search',
        className: 'dsh-rt-search',
        value: restoreQuery,
        placeholder: t('restore.searchPlaceholder'),
        'aria-label': t('restore.searchPlaceholder'),
        onChange: (event) => setRestoreQuery(event.target.value),
      }),
      createElement('select', {
        key: 'kind',
        className: 'dsh-rt-filter',
        value: restoreKind,
        'aria-label': t('restore.kindAll'),
        onChange: (event) => setRestoreKind(event.target.value),
      }, [
        createElement('option', { key: 'all', value: 'all' }, t('restore.kindAll')),
        ...['edit', 'recall', 'delete', 'regenerate', 'restore', 'compaction'].map((kind) => createElement('option', { key: kind, value: kind }, kindLabel(kind, t))),

      ].filter(Boolean)),
      createElement('span', { key: 'count', className: 'dsh-rt-filter-count' }, `${displayList.length}/${list.length}`),
      createElement('button', {
        key: 'select-all',
        type: 'button',
        className: 'dsh-rt-chip',
        onClick: () => setSelectedIds((prev) => {
          const next = new Set(prev)
          const visibleIds = displayList.map((entry) => entry?.versionId).filter((id) => typeof id === 'string')
          const allSelected = visibleIds.length > 0 && visibleIds.every((id) => next.has(id))
          for (const id of visibleIds) { if (allSelected) next.delete(id); else next.add(id) }
          return next
        }),
      }, t('restore.selectAll')),
      createElement('select', {
        key: 'format',
        className: 'dsh-rt-filter',
        value: exportFormat,
        'aria-label': t('restore.export'),
        onChange: (event) => setExportFormat(event.target.value === 'md' ? 'md' : 'json'),
      }, [
        createElement('option', { key: 'json', value: 'json' }, 'JSON'),
        createElement('option', { key: 'md', value: 'md' }, 'Markdown'),
      ]),
      createElement('button', {
        key: 'export-selected',
        type: 'button',
        className: 'dsh-rt-chip dsh-rt-chip-danger',
        disabled: selectedEntries.length === 0,
        onClick: exportSelected,
      }, t('restore.exportSelected', { count: selectedEntries.length })),
    ]),

    restorePage.unavailable === true && createElement('div', { key: 'host-old', className: 'dsh-rt-error dsh-rt-host-old' }, t('restore.hostTooOld')),

    doctor && doctor.enabled && doctor.markerCount > 0 && createElement('div', { key: 'doctor', className: 'dsh-rt-timeline-git dsh-rt-doctor' }, [
      createElement('span', { key: 'text', className: 'dsh-rt-timeline-git-text' }, t('timeline.doctorWarn', { count: doctor.markerCount })),
    ]),

    // Render gate (0.4.135 feature ② empty-check pass-through): render this row as soon as the /git/status answer arrives
    // (including `value:null` = non-repo); no headHash ⇒ one-click init button; no answer received
    // (config.git=false / request failed) ⇒ don't render the whole row.
    git !== undefined && createElement('div', { key: 'git', className: 'dsh-rt-timeline-git' }, [
      git && git.headHash
        ? [
            createElement('span', { key: 'r', className: 'dsh-rt-timeline-git-text' }, `${t('timeline.gitRepo')} · ${t('timeline.gitHead', { hash: git.headHash.slice(0, 8) })}${git.dirty ? ` · ${t('timeline.gitDirty')}` : ''}`),
          ]
        : createElement('button', {
            key: 'init',
            type: 'button',
            className: 'dsh-rt-chip',
            disabled: gitBusy,
            onClick: initGit,
            title: t('timeline.gitInitDesc'),
          }, t('timeline.gitInit')),
    ]),

    // Host-side surface replacements are filtered out of the list; say how many
    // instead of hiding them silently (and never mix them with user changes).
    hostReplacements > 0 && createElement('div', { key: 'hostnote', className: 'dsh-rt-host-note' }, t('host.replacements', { count: hostReplacements })),

    error !== null && createElement('div', { key: 'error', className: 'dsh-rt-error' }, error),
    loading && createElement('div', { key: 'loading', className: 'dsh-rt-timeline-empty' }, t('timeline.loading')),
    !loading && list.length === 0 && createElement('div', { key: 'empty', className: 'dsh-rt-timeline-empty' }, t('timeline.empty')),
    // Search empty state (checkpoint mode, loaded but empty after filtering).
    !loading && restoreMode && list.length > 0 && displayList.length === 0 && createElement('div', { key: 'empty-filtered', className: 'dsh-rt-timeline-empty dsh-rt-empty-filtered' }, t('restore.emptyFiltered')),

    // Tree canvas = PRIMARY structure view; the virtualized list stays one
    // toggle away (structureView !== 'tree') so every list feature survives.
    structureView === 'tree' && !loading && list.length > 0 && createElement(SimpleChatEditTreeCanvas, {
      key: 'tree',
      records: treeRecords,
      tree: tree,
      digests,
      t,
      onPreview: (record) => requestPreview(record),
      onRevertDelete: (record) => requestRevertDelete(record),
      onExport: (record) => exportRestoreEntry(record),
      onJumpNode: (record, digest) => jump(jumpTargetOf({ now: digest?.now ?? record?.now ?? null, record })),
      onLoadFullText: (seq) => loadFullText(seq),
      fullTextOf: (seq) => fullTexts.get(seq) ?? null,
      fullTextLoading: (seq) => fullTextPending.has(seq),
    }),
    structureView !== 'tree' && rows.length > 0 && createElement('div', {
      key: 'list',
      ref: listRef,
      className: 'dsh-rt-timeline-list',
      onScroll: (event) => setScrollTop(event.target.scrollTop),
    }, [
      // Floating collapse bar: sticky + height:0 ⇒ out of flow, scrollHeight unchanged (no need to scroll to the bottom)
      createElement(CollapseHint, {
        key: 'collapse-hint',
        hint: collapseHint,
        t,
        onToggle: (seq) => toggle(seq),
      }),
      createElement('div', { key: 'spacer', style: { height: `${totalHeight}px`, position: 'relative' } }, [
        visible.map((row, i) => createElement(CheckpointRow, {
          key: rowKey(row),
          row,
          t,
          top: offsets[visibleStart + i],
          onToggle: toggle,
          onToggleDepth: deepen,
          onToggleDetail: toggleDetail,
          fullText: row.record === undefined ? null : fullTexts.get(row.record.boundarySeq) ?? null,
          onRevertDelete: row.record === undefined ? () => {} : () => requestRevertDelete(row.record),
          onPreview: row.record === undefined
            ? () => {}
            : () => requestPreview(row.record),
          onJump: row.record === undefined
            ? () => {}
            : () => (row.record.preimage === true ? jump(row.record.jumpSeq) : jumpRow(row)),
          onExport: row.record === undefined ? () => {} : () => exportRestoreEntry(row.record),
          onToggleGroup: toggleTurnGroup,
          selectable: restoreMode && row.record !== undefined,
          selected: row.record !== undefined && selectedIds instanceof Set && selectedIds.has(row.record.versionId),
          onSelect: toggleSelect,
          branchLevel: branchLevelOf(row.record),
        })),
      ]),
    ]),

    // Paging: first screen 20 entries; "load more" asks the host for another page (limit grows, server merges by round/time).
    restorePage.hasMore === true && createElement('div', { key: 'more', className: 'dsh-rt-ck-more' }, [
      createElement('button', {
        key: 'load',
        type: 'button',
        className: 'dsh-rt-chip',
        disabled: restorePage.loading === true,
        onClick: () => loadRestore({ offset: Array.isArray(restorePage.entries) ? restorePage.entries.length : 0, limit: 20, append: true }),
      }, restorePage.loading === true ? t('timeline.loading') : t('restore.loadMore')),
    ]),

    // Bottom "Simple changes" block (R20 collapsed by default).
    createElement(QuietBlock, {
      key: 'quiet',
      t,
      runs: quietRuns,
      open: quietOpen,
      onToggle: () => setQuietOpen((open) => !open),
      openRuns,
      onToggleRun: toggleRun,
      onJumpLatest: jumpLatest,
    }),

    auditOpen && createElement(AuditDialog, {
      key: 'audit-dialog',
      sessionId,
      t,
      onClose: () => setAuditOpen(false),
    }),

    filesOpen && createElement(FilesDialog, {
      key: 'files-dialog',
      sessionId,
      t,
      onClose: () => setFilesOpen(false),
    }),

    preview && createElement(PreviewBox, {
      key: 'preview',
      preview,
      scope: previewScope,
      setScope: setPreviewScope,
      busy: rollbackBusy,
      hasFilePreimage: preview.hasFilePreimage !== false,
      pending: preview.pending === true,
      stale: preview.stale === true,
      t,
      onRepreview: () => requestPreview(preview.record),
      onConfirm: confirmRollback,
      onCancel: () => setPreview(null),
    }),

    revertDel !== null && createElement(RevertDeleteBox, {
      key: 'revert-delete',
      state: revertDel,
      t,
      onConfirm: confirmRevertDelete,
      onCancel: () => setRevertDel(null),
    }),
  ])
}

/**
 * Dispatch one display row to the right renderer.
 *
 * Level colours (host alias tokens → both themes give their own values):
 *   L1 `--dsw-alias-label-secondary` (slate grey-blue) · L2
 *   `--dsw-alias-state-warning-primary` (amber) · L3
 *   `--dsw-alias-state-info-primary` (teal) · current path
 *   `--dsw-alias-state-success-primary` (green).
 *
 * Quiet changes never reach this dispatcher (R20: they have no main-timeline
 * row); its `fallback` branch covers boundaries with no digest content.
 */
/**
 * The target of ONE row's "Jump": the message the entry corresponds to TODAY
 * (② "now:", from the read side) when known, else the boundary seq itself.
 * Pure so the model can be asserted without mounting the view.
 */
function jumpTargetOf(row) {
  const nowSeq = row?.now?.seq
  return Number.isSafeInteger(nowSeq) ? nowSeq : row?.record?.boundarySeq
}

function CheckpointRow({ row, t, top, onToggle, onToggleDepth, onToggleDetail, onPreview, onJump, onExport, onToggleGroup = () => {}, selectable = false, selected = false, onSelect = () => {}, onRevertDelete = () => {}, fullText = null }) {
  const level = Number.isInteger(row.level) ? row.level : 0
  const levelClass = levelClassOf(level)
  const currentClass = row.current ? ' dsh-rt-current' : ''
  const branchDepth = Number.isInteger(row.branchLevel) && row.branchLevel > 0 ? Math.min(row.branchLevel, 3) : 0
  const branchClass = branchDepth > 0 ? ` dsh-rt-branch dsh-rt-branch-${branchDepth}` : ''
  const style = { top: `${top}px`, paddingLeft: indentOf(level + branchDepth) }
  if (row.kind === 'turn-group') {
    // Round skeleton: several changes of the same round nest under one round row (expanded one level by default; click the title to collapse).
    return createElement('div', { className: 'dsh-rt-turn-group', style: { top: `${top}px` } }, [
      createElement('button', {
        key: 'toggle',
        type: 'button',
        className: 'dsh-rt-turn-head',
        'aria-expanded': row.open === true,
        onClick: () => onToggleGroup(row.turn),
      }, `${row.open === true ? '\u25be' : '\u25b8'} ${t('restore.groupTurn', { turn: row.turn, count: row.count })}`),
    ])
  }
  if (row.kind === 'collapsed') {
    return createElement('div', { className: `dsh-rt-tree-toggle${levelClass}${currentClass}`, style }, [
      createElement('button', { type: 'button', className: 'dsh-rt-chip dsh-rt-tree-btn', onClick: () => onToggle(row.seq) },
        `\u2514\u2500 \u25b8 ${t('tree.changes', { count: Math.max(1, row.count) })}`),
    ])
  }
  if (row.kind === 'expanded') {
    return createElement('div', { className: `dsh-rt-tree-toggle${levelClass}${currentClass}`, style }, [
      createElement('button', { type: 'button', className: 'dsh-rt-chip dsh-rt-tree-btn', onClick: () => onToggle(row.seq) },
        `\u2514\u2500 \u25be ${t('tree.collapse')}`),
    ])
  }
  if (row.kind === 'depth') {
    // NOT a dead end any more: clicking grants this node one more level.
    return createElement('div', { className: `dsh-rt-tree-toggle dsh-rt-tree-depth${levelClass}${currentClass}`, style }, [
      createElement('button', {
        type: 'button',
        className: 'dsh-rt-chip dsh-rt-tree-btn',
        title: t('tree.deepen'),
        onClick: () => onToggleDepth(row.seq, row.next),
      }, `\u2514\u2500 \u25b8 ${t('tree.moreLevels', { count: Math.max(1, row.remaining) })}`),
    ])
  }
  if (row.kind === 'fallback') {
    // No digest content for this boundary (old artifact, or the artifact read
    // failed): plain text, NEVER a blank/placeholder row. Quiet changes never
    // reach here — they have no main-timeline row at all (R20).
    const plainTurn = roundOf(row.record?.turn)
    const plainFiles = row.record?.hasFilePreimage === true || (row.record?.preimage === true && (row.record?.fileCount ?? 0) > 0)
    return createElement('div', { className: `dsh-rt-version dsh-rt-plain${levelClass}${currentClass}${branchClass}`, style }, [
      rowSelectBox(row.record, selectable, selected, onSelect, t),
      createElement('div', { key: 'body', className: 'dsh-rt-version-body' }, [
        createElement('div', { key: 'line1', className: 'dsh-rt-version-line' }, [
          createElement('span', { key: 'kind', className: 'dsh-rt-version-kind-label' }, kindLabel(row.record.kind, t)),
          plainTurn === null
            ? null
            : [line1Separator('sep-round'), createElement('span', { key: 'round', className: 'dsh-rt-version-round' }, t('timeline.round', { n: plainTurn }))],
          createElement('span', { key: 'time', className: 'dsh-rt-version-time' }, timeLabel(row.record.createdAt)),
          createElement('span', { key: 'note', className: 'dsh-rt-plain-note' },
            row.record.preimage === true
              ? t('restore.preimageLine', { count: row.record.fileCount ?? 0 })
              : t('timeline.messages', { count: row.record.messageCount })),
          row.record.pending === true
            ? createElement('span', { key: 'pending', className: 'dsh-rt-pending', title: t('restore.pendingHint') }, t('checkpoint.pending'))
            : null,
          plainFiles
            ? createElement('span', { key: 'files', className: 'dsh-rt-file-mark', title: t('restore.fileMarkHint') }, t('restore.fileMark'))
            : null,
        ]),
      ]),
      createElement('span', { key: 'actions', className: 'dsh-rt-version-actions' }, [
        // Rows no longer carry a "back to session" entry (pure navigation, repeating it per row is pointless);
        // the rollback entry stays visible.
        (row.record.kind === 'delete' || row.record.kind === 'recall')
          ? createElement('button', { key: 'revert', type: 'button', className: 'dsh-rt-chip', title: t('revert.chipHint'), onClick: onRevertDelete }, t('revert.chip'))
          : null,
        createElement('button', { key: 'restore', type: 'button', className: 'dsh-rt-chip dsh-rt-chip-danger', onClick: onPreview }, t('restore.rollback')),
        createElement('button', { key: 'export', type: 'button', className: 'dsh-rt-chip', onClick: onExport }, t('restore.export')),
      ]),
    ])
  }
  return createElement(VersionRow, {
    record: row.record,
    t,
    top,
    level,
    current: row.current === true,
    nested: level > 0,
    branchLevel: row.branchLevel ?? 0,
    selectable,
    selected,
    onSelect,
    what: row.digest?.what ?? null,
    summary: row.digest?.summary,
    summaryCalled: row.digest?.called === true,
    discardedCount: row.discardedCount,
    turn: row.turn,
    now: row.now ?? null,
    detailOpen: row.detailOpen === true,
    onToggleDetail,
    fullText,
    onRevertDelete,
    onPreview,
    onJump,
    onExport,
  })
}
/**
 * R21/R22 \u2014 ONE quiet/simple change inside the bottom block.
 *
 * PLAIN TEXT ONLY: no discarded-quote block, no "Summary" element, no artifact
 * line, and NO "artifacts only" rollback. Its single action is PURE NAVIGATION
 * to the newest live message (R22) \u2014 it never calls `callOp('rollback')`.
 */
/**
 * The floating collapse entry inside the expanded layer (the view layer's third place, see `collapseHintOf`).
 *
 * It is an **overlay**: absolutely positioned, outside row heights/prefix sums (virtualization rides on offsets; any element
 * entering the flow would repeat the white-screen disaster). Renders null when `hint === null`.
 */
function CollapseHint({ hint, t, onToggle }) {
  if (hint === null || hint === undefined) return null
  return createElement('div', { className: 'dsh-rt-collapse-hint' }, [
    createElement('button', {
      key: 'collapse',
      type: 'button',
      className: 'dsh-rt-chip dsh-rt-collapse-hint-btn',
      title: t('timeline.collapseHintTitle'),
      'aria-label': t('timeline.collapseHintTitle'),
      onClick: () => onToggle(hint.seq),
    }, t('timeline.collapseHint', { label: hint.label })),
  ])
}

function QuietRow({ record, t, onJumpLatest }) {
  return createElement('div', { className: 'dsh-rt-quiet-row' }, [
    createElement('span', { key: 'text', className: 'dsh-rt-plain-text' },
      `${kindLabel(record.kind, t)} \u00b7 ${timeLabel(record.createdAt)}${t('quiet.note')}`),
    createElement('button', { key: 'jump-latest', type: 'button', className: 'dsh-rt-chip', onClick: onJumpLatest }, t('quiet.jumpLatest')),
  ])
}

/**
 * R24 \u2014 a run of \u22652 CONSECUTIVE quiet changes collapsed into ONE plain-text
 * line. It is expandable (`\u25b8 Show`): the individual changes are still reachable,
 * they are only folded. Runs of length 1 never use this component.
 */
function QuietRunRow({ t, run, open, onToggleRun, onJumpLatest }) {
  return createElement('div', { className: 'dsh-rt-quiet-run' }, [
    createElement('div', { key: 'head', className: 'dsh-rt-quiet-run-head' }, [
      createElement('span', { key: 'text', className: 'dsh-rt-plain-text' },
        `${t('quiet.merged', { count: run.length })}${t('quiet.note')}`),
      createElement('button', { key: 'toggle', type: 'button', className: 'dsh-rt-chip dsh-rt-quiet-btn', 'aria-expanded': open === true, onClick: onToggleRun }, t('quiet.expand')),
    ]),
    open === true && createElement('div', { key: 'items', className: 'dsh-rt-quiet-run-list' }, run.map((record) => createElement(QuietRow, {
      key: record.versionId,
      record,
      t,
      onJumpLatest,
    }))),
  ])
}

/**
 * R20 \u2014 the bottom block collecting the quiet/simple changes so they never take
 * a main-timeline row. COLLAPSED by default (not persisted). Expanding the block
 * shows the changes one by one (R24: consecutive runs of \u22652 fold into one
 * expandable line; a lone change is listed directly).
 */
function QuietBlock({ t, runs, open, onToggle, openRuns, onToggleRun, onJumpLatest }) {
  const items = Array.isArray(runs) ? runs : []
  const total = items.reduce((sum, run) => sum + run.length, 0)
  if (total === 0) return null
  const expanded = openRuns instanceof Map ? openRuns : new Map()
  return createElement('div', { className: 'dsh-rt-quiet-block' }, [
    createElement('button', { key: 'head', type: 'button', className: 'dsh-rt-quiet-head', 'aria-expanded': open === true, onClick: onToggle },
      `${open === true ? '\u25be' : '\u25b8'} ${t('quiet.blockTitle', { count: total })}${t('quiet.note')}`),
    open === true && createElement('div', { key: 'list', className: 'dsh-rt-quiet-list' }, items.map((run) => (run.length >= 2
      ? createElement(QuietRunRow, {
          key: `quiet:${run[0].boundarySeq}`,
          t,
          run,
          open: expanded.get(`quiet:${run[0].boundarySeq}`) === true,
          onToggleRun: () => onToggleRun(`quiet:${run[0].boundarySeq}`),
          onJumpLatest,
        })
      : createElement(QuietRow, { key: run[0].versionId, record: run[0], t, onJumpLatest })))),
  ])
}

/**
 * One checkpoint row (uniform height for the windowed list).
 *
 * Readability contract: the row must say WHAT CHANGED, not just when/counts.
 * `what` (the boundary digest, fetched from the plugin artifact) supplies the
 * verbatim old excerpt; `summary` is the OPTIONAL LLM paraphrase and is a
 * SEPARATE element (never merged with the verbatim quote). `what.artifacts`
 * absent ⇒ the artifact line does not render at all (never 0/0/0).
 * Nested rows (level > 0, dead heads) suppress "Continued" — those paths have none.
 */
/**
 * One checkpoint row — COMPACT TWO LINES by default, details on demand.
 *
 * Default (60px, the user's "not too tall by default"):
 *   line 1  action (in plain words) · time · N discarded
 *   line 2  ONE content line: the first readable quote, else the compacted
 *           notice / "M more" / the artifact line, else the plain why line
 *
 * The remaining quotes, the "Summary" summary, the continuation and the artifact
 * detail are NOT dropped — they are one click away behind the ▸ Details chip, which
 * grows THIS row by `detailLines × DETAIL_H`. `buildDisplayRows` reserves the
 * same height from the same line list, so `overflow:hidden` never eats content
 * (that was the 60px regression).
 *
 * `what` may be absent (old boundary): the row still shows two lines, never blank.
 */
function VersionRow({ record, top, t, level = 0, current = false, nested = false, branchLevel = 0, selectable = false, selected = false, onSelect = () => {}, what, summary, summaryCalled, discardedCount, turn = null, now = null, detailOpen = false, fullText = null, onToggleDetail, onPreview, onJump, onExport = () => {}, onRevertDelete = () => {} }) {
  const summaryText = summaryCalled === true && typeof summary === 'string' && summary.trim() !== '' ? summary : null
  const artifacts = artifactsLabel(what?.artifacts, t)
  const hasWhat = what !== null && what !== undefined
  const compaction = record.kind === 'compaction' || what?.op === 'compaction'
  const filePreimage = record.hasFilePreimage === true || (Array.isArray(record.touchedFiles) && record.touchedFiles.length > 0)
  const { lines, replacedTotal } = hasWhat
    ? whatLineList(what, summaryText, { suppressContinue: nested, artifacts, compaction, now, kind: record.kind })
    : { lines: [], replacedTotal: 0 }
  // No digest at all ⇒ the verbatim marker text (or the plain "why") IS this
  // row's content line; a boundary never renders as a blank row.
  const contentLines = lines.length > 0
    ? lines
    : [{
        kind: 'text',
        key: 'text',
        text: record.markerText
          ? (record.markerText.length > 120 ? `${record.markerText.slice(0, 120)}…` : record.markerText)
          : whyLabel(record.kind, t),
      }]
  // 0.4.145 final: collapsed by default = truncated summary (inline read-only summary); click "›" to expand and see the full
  // "old input / new input" comparison (truncated lines are appended into the details as full:<key>).
  const compactSource = contentLines.slice(0, SHOWN_CONTENT_LINES)
  const compactLines = compactSource.map(clippedLine)
  const restLines = contentLines.slice(SHOWN_CONTENT_LINES)
  // Collapsed state: compact lines clipped at 120 chars get a `full:` clone appended (the original shows only after opening).
  // Expanded state: compact lines render **in full**; a clone would repeat the same text ⇒ no longer generated.
  const detailLines = detailOpen === true
    ? restLines
    : [
        ...restLines,
        ...compactSource
          .filter((line) => clippedLine(line) !== line)
          .map((line) => ({ ...line, key: `full:${line.key ?? 'line'}` })),
      ]
  const impactCount = Number.isInteger(discardedCount) ? discardedCount : replacedTotal
  const levelClass = levelClassOf(level)
  const currentClass = current ? ' dsh-rt-current' : ''
  // Same function as the row model (single source): both sides derive the height
  // from the same line list, and neither can produce a non-finite value.
  const split = detailOpen === true ? detailSplitOf(contentLines, fullText) : null
  const boxH = split === null ? null : split.boxH
  const openBox = boxH !== null
  // Expanded state lines 2..3: keep old/more truncated while the full-text box takes them over (the box holds the full text), else render whole lines.
  const shownCompact = detailOpen !== true
    ? compactLines
    : (openBox
        ? compactLines.filter((line) => line.kind !== 'old' && line.kind !== 'more')
        : compactSource)
  const rowHeight = rowHeightOf({
    kind: 'row',
    detailOpen: detailOpen === true,
    detailCount: detailLines.length,
    contentCount: contentLines.length,
    detailKept: split === null ? detailLines.length : split.kept,
    detailBoxH: boxH,
    detailExtraH: split === null ? 0 : split.extraH,
  })
  // Expand entry: when collapsed there are still detail lines, or any compact line **might** be clipped by CSS
  // single-line ellipsis (even under 120 chars — the char threshold is only a conservative estimate) ⇒ offer "›"; hide it only when there is nothing to see.
  const hasOpenEntry = detailLines.length > 0
    || compactSource.some((line) => quoteTextOf(line).length > OPEN_HINT_CLIP)
  const branchDepth = Number.isInteger(branchLevel) && branchLevel > 0 ? Math.min(branchLevel, 3) : 0
  const branchClass = branchDepth > 0 ? ` dsh-rt-branch dsh-rt-branch-${branchDepth}` : ''
  const openClass = detailOpen === true ? ' dsh-rt-version-open' : ''
  return createElement('div', { className: `dsh-rt-version${levelClass}${currentClass}${branchClass}${openClass}`, style: { top: `${top}px`, height: `${rowHeight}px`, paddingLeft: indentOf(level + branchDepth) } }, [
    // Per-level guide lines: one `│ ` per level (CSS draws it as a thin color bar in that level's color) — levels never
    // depend on measuring pixels, and copying to plain text still yields `│ │ │ …`.
    rowSelectBox(record, selectable, selected, onSelect, t),
    createElement('div', { key: 'body', className: 'dsh-rt-version-body' }, [
      // Line head: action · Round N · time · (replaced N | raw message count when there is no summary)
      // Round derived from the log (the turn of the boundary event; when unavailable **omit the whole segment**, never show "Round ?");
      // separators are the visible `·` so copied plain text still reads correctly.
      createElement('div', { key: 'line1', className: 'dsh-rt-version-line' }, [
        createElement('span', { key: 'kind', className: 'dsh-rt-version-kind-label' }, kindLabel(record.kind, t)),
        // When the round is unavailable **omit the separator too** (never leave a lone ·)
        roundOf(turn) === null
          ? null
          : [
              line1Separator('sep-round'),
              createElement('span', { key: 'round', className: 'dsh-rt-version-round' }, t('timeline.round', { n: roundOf(turn) })),
            ],
        line1Separator('sep-time'),
        createElement('span', { key: 'time', className: 'dsh-rt-version-time' }, timeLabel(typeof what?.at === 'number' ? what.at : record.createdAt)),
        impactCount > 0
          ? [
              line1Separator('sep-count'),
              createElement('span', { key: 'count', className: 'dsh-rt-version-count' }, t('what.countShort', { count: impactCount })),
            ]
          : (hasWhat ? null : [
              line1Separator('sep-msgs'),
              createElement('span', { key: 'msgs', className: 'dsh-rt-version-msgs' }, t('timeline.messages', { count: record.messageCount })),
            ]),
        record.pending === true
          ? createElement('span', { key: 'pending', className: 'dsh-rt-pending', title: t('restore.pendingHint') }, t('checkpoint.pending'))
          : null,
        filePreimage
          ? createElement('span', { key: 'files', className: 'dsh-rt-file-mark', title: t('restore.fileMarkHint') }, t('restore.fileMark'))
          : null,
      ]),
      // Lines 2..3: ② the current message → ③ the original content (compacted lines still carry only one attribution note).
      // Expanded state: compact lines render whole (no more single-line ellipsis); when the full-text box takes over old/more, only the label line stays.
      shownCompact.map((line) => whatLineElement(line, t, { onJump })),
      // Expanded state: the remaining detail lines (quotes 2..3 / "M more" / "Summary" / "Continued" / artifact details)
      detailOpen === true
        ? (openBox
          ? [
              ...detailLines.filter((line) => line.kind !== 'old' && line.kind !== 'more').map((line) => whatLineElement(line, t, { onJump })),
              fullTextBoxElement(fullText, boxH, t),
            ]
          : detailLines.map((line) => whatLineElement(line, t, { onJump })))
        : null,
    ]),
    // The single entry to the details: the "›" at the row end (the old "▸ Details" chip was merged into it —
    // no two synonymous entries crowding one row). It appears only when there is something to see, avoiding dead entries.
    hasOpenEntry
      ? createElement('button', {
          key: 'open',
          type: 'button',
          className: 'dsh-rt-row-open',
          title: t('timeline.openEntry'),
          'aria-label': t('timeline.openEntry'),
          'aria-expanded': detailOpen === true,
          onClick: () => onToggleDetail(record.boundarySeq),
        }, '\u203a')
      : null,
    // Fixed actions at the row end (fixed order): rollback (preview → confirm) → export (read-only).
    // The "back to session" pure-navigation entry repeated on every row was removed (the "current message" inside content rows stays clickable).
    // ⛔ No row ever hides "Rollback"; a missing file snapshot only greys out "artifacts only / both"
    // in the popup with an explanation — the entry is always there.
    createElement('span', { key: 'actions', className: 'dsh-rt-version-actions' }, [
      (record.kind === 'delete' || record.kind === 'recall')
        ? createElement('button', { key: 'revert', type: 'button', className: 'dsh-rt-chip', title: t('revert.chipHint'), onClick: onRevertDelete }, t('revert.chip'))
        : null,
      createElement('button', { key: 'restore', type: 'button', className: 'dsh-rt-chip dsh-rt-chip-danger', onClick: onPreview }, t('restore.rollback')),
      createElement('button', { key: 'export', type: 'button', className: 'dsh-rt-chip', onClick: onExport }, t('restore.export')),
    ]),
  ])
}

/**
 * PANEL-LEVEL ERROR BOUNDARY (white-screen regression).
 *
 * The view renders inside the HOST's React tree. A render error with no boundary
 * propagates to the host root, and React unmounts the ENTIRE tree — the user's
 * whole GUI goes blank. This boundary
 * turns any render error of this panel into a small Chinese notice + a Retry
 * button, so the worst case is "this panel is broken", never "the app is gone".
 *
 * It MUST be a class component: React only implements error boundaries through
 * `getDerivedStateFromError` / `componentDidCatch`.
 */
class SimpleChatEditErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  componentDidCatch(error) {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`[dsh-simple-chat-edit] view render failed: ${message}`)
    try {
      const sent = callOp('clientReport', { id: 'view-render-error', source: `view-render-error: ${message}`.slice(0, 200) })
      if (sent && typeof sent.catch === 'function') sent.catch(() => { /* log only */ })
    } catch { /* diagnostics must never break the panel */ }
  }

  render() {
    const error = this.state.error
    if (error === null) return this.props.children
    const t = typeof this.props.t === 'function' ? this.props.t : (key) => key
    const title = typeof this.props.title === 'string' && this.props.title !== '' ? this.props.title : t('view.errorTitle')
    return createElement('div', { className: 'dsh-rt-view dsh-rt-view-error' }, [
      createElement('div', { key: 'title', className: 'dsh-rt-error-title' }, title),
      createElement('div', { key: 'hint', className: 'dsh-rt-view-intro' }, t('view.errorHint')),
      createElement('pre', { key: 'detail', className: 'dsh-rt-error-detail' }, String(error.message ?? error)),
      createElement('button', {
        key: 'retry',
        type: 'button',
        className: 'dsh-rt-chip dsh-rt-error-retry',
        onClick: () => this.setState({ error: null }),
      }, t('view.errorRetry')),
    ])
  }
}

/**
 * Wrap ONE registration surface in the shared `SimpleChatEditErrorBoundary`.
 *
 * EVERY React surface this plugin registers goes through here (the chat node rows,
 * the assistant action strip, the settings row, the read-point view), so a render
 * error can only break that one surface — never the host's whole tree. One
 * implementation, no copies.
 *
 * @param {Function} Component - the surface component
 * @param {string} titleKey - i18n key of that surface's failure title
 * @returns {Function} the wrapped slot component
 */
const withPanelBoundary = (Component, titleKey) => (props) => createElement(
  SimpleChatEditErrorBoundary,
  {
    t: props?.t,
    title: typeof props?.t === 'function' ? props.t(titleKey) : undefined,
  },
  createElement(Component, props),
)

// The tree canvas gets the SAME error-isolation wrapper as every other surface:
// a render error inside the graph must never take the host GUI down with it.
const SimpleChatEditTreeCanvas = withPanelBoundary(TreeCanvas, 'tree.errorTitle')

/**
 * Shared modal frame for the rollback preview and the undo-delete confirm:
 * a fixed scrim over the app plus a CENTERED, SOLID card — never a sheet that
 * stretches across the Edit History panel. Portaled to `document.body` so the
 * panel's overflow/stacking cannot clip or tint it.
 */
function ModalFrame({ children, wide = false }) {
  return createPortal(
    createElement('div', { className: 'dsh-rt-dialog-scrim', role: 'dialog', 'aria-modal': true },
      createElement('div', { className: `dsh-rt-modal-card${wide ? ' dsh-rt-modal-card-wide' : ''}` }, children)),
    document.body)
}

/** Rollback preview + confirm box (scope selector + artifact actions). */
function PreviewBox({ preview, scope, setScope, busy, hasFilePreimage = true, pending = false, stale = false, t, onConfirm, onCancel, onRepreview = () => {} }) {
  const data = preview.data
  const round = roundOf(preview.record?.turn)
  // A quiet change touched no artifacts, so only the CONTEXT rollback is offered
  // (an artifacts-only rollback would be a no-op).
  const contextOnly = preview.contextOnly === true
  const scopes = contextOnly
    ? [['context', 'timeline.contextOnly', 'timeline.contextOnlyDesc']]
    : [
        ['context', 'timeline.contextOnly', 'timeline.contextOnlyDesc'],
        ['artifacts', 'timeline.artifactsOnly', 'timeline.artifactsOnlyDesc'],
        ['both', 'timeline.both', 'timeline.bothDesc'],
      ]
  return createElement(ModalFrame, null, [
    createElement('div', { key: 'title', className: 'dsh-rt-modal-title' }, [
      t('timeline.preview'),
      createElement('span', { key: 'ver', className: 'dsh-rt-modal-sub' }, round === null
        ? t('timeline.previewDesc', { version: preview.versionId, kind: kindLabel(preview.kind, t) })
        : `${t('restore.previewDesc', { round, kind: kindLabel(preview.kind, t) })} · ${preview.versionId}`),
    ]),
    stale && createElement('div', { key: 'stale', className: 'dsh-rt-error' }, t('checkpoint.expired')),
    preview.error && !stale && createElement('div', { key: 'err', className: 'dsh-rt-error' }, preview.error),
    data === null && !preview.error && !stale && createElement('div', { key: 'wait', className: 'dsh-rt-timeline-empty' }, t('timeline.loading')),
    data && createElement('div', { key: 'body', className: 'dsh-rt-modal-body' }, [
      createElement('div', { key: 'ctx', className: 'dsh-rt-modal-line' },
        data.context?.messages > 0
          ? t('timeline.messagesRemoved', { count: data.context.messages })
          : t('timeline.noChanges')),
      // R34: the second confirmation must state WHAT it touches — the message
      // count above, plus the artifact count and the file detail below.
      scope !== 'context' && createElement('div', { key: 'art', className: 'dsh-rt-modal-line' },
        (data.artifacts?.rows?.length ?? 0) > 0
          ? t('timeline.artifactsImpact', { count: data.artifacts.rows.length })
          : t('timeline.filesNone')),
      scope !== 'context' && (data.artifacts?.rows?.length ?? 0) > 0 && createElement('ul', { key: 'files', className: 'dsh-rt-modal-files' }, (data.artifacts?.rows ?? []).slice(0, 12).map((row) =>
        createElement('li', { key: row.path }, [
          createElement('span', { key: 'a', className: `dsh-rt-art-${row.action}` },
            row.action === 'skip' ? `${t('timeline.artifact.skip')} (${row.reason ?? ''})` : (row.action === 'delete' ? t('timeline.artifact.delete') : t('timeline.artifact.restore'))),
          createElement('span', { key: 'p', className: 'dsh-rt-art-path' }, row.path),
        ]))),
      createElement('div', { key: 'scope', className: 'dsh-rt-modal-scope' }, scopes.map(([value, labelKey, descKey]) => {
        // No file preimage ⇒ artifacts-only/both unavailable (greyed out + note "this entry has no file snapshot").
        const disabled = !contextOnly && hasFilePreimage === false && value !== 'context'
        return createElement('label', { key: value, className: `dsh-rt-option${disabled ? ' dsh-rt-option-disabled' : ''}` }, [
          createElement('input', { type: 'radio', name: 'rt-scope', checked: scope === value, disabled, onChange: () => setScope(value) }),
          createElement('span', { className: 'dsh-rt-option-text' }, [
            createElement('span', { className: 'dsh-rt-option-label' }, t(labelKey)),
            createElement('span', { className: 'dsh-rt-option-desc' }, disabled ? t('restore.noFileSnapshot') : t(descKey)),
          ]),
        ])
      })),
      hasFilePreimage === false && createElement('div', { key: 'no-files', className: 'dsh-rt-modal-line dsh-rt-modal-risk' }, t('restore.noFileSnapshot')),
      pending && createElement('div', { key: 'pending', className: 'dsh-rt-modal-line dsh-rt-modal-risk' }, t('restore.pendingNotice')),
      createElement('div', { key: 'risk', className: 'dsh-rt-modal-line dsh-rt-modal-risk' }, t('restore.risk')),
    ]),
    createElement('div', { key: 'buttons', className: 'dsh-rt-modal-buttons' }, [
      createElement('button', { key: 'cancel', type: 'button', className: 'dsh-rt-editor-cancel', disabled: busy, onClick: onCancel }, t('timeline.cancel')),
      stale && createElement('button', { key: 'again', type: 'button', className: 'dsh-rt-chip', onClick: onRepreview }, t('checkpoint.repreview')),
      createElement('button', { key: 'confirm', type: 'button', className: 'dsh-rt-editor-send dsh-rt-confirm', disabled: busy || preview.error !== null || stale, onClick: onConfirm },
        busy ? t('timeline.busy') : t('timeline.confirm')),
    ]),
  ])
}

/** Expanded-state full-text scroll box: height is exactly what detailSplitOf reserves (px); overflow scrolls inside the box — rows and list are never stretched. */
function fullTextBoxElement(full, boxH, t) {
  if (!useFullText(full) || !Number.isFinite(boxH)) return null
  return createElement('div', { key: 'full-box', className: 'dsh-rt-full-box', style: { height: `${boxH}px` } }, [
    createElement('div', { key: 'label', className: 'dsh-rt-full-label' }, t('what.oldLabel')),
    ...full.replaced.map((entry) => createElement('div', { key: `fe-${entry.seq}`, className: 'dsh-rt-full-entry' }, [
      createElement('span', { key: 'role', className: 'dsh-rt-full-role' }, roleLabel2(entry.role, t)),
      createElement('span', { key: 'text', className: 'dsh-rt-full-text' }, entry.text),
    ])),
    full.truncated === true
      ? createElement('div', { key: 'note', className: 'dsh-rt-full-note' }, t('what.fullTruncated'))
      : null,
  ])
}

/** Undo-delete confirmation dialog (unshadow): confirm → execute → done; errors shown verbatim (messages like "please stop the current generation first" are directly actionable). */
function RevertDeleteBox({ state, t, onConfirm, onCancel }) {
  const { record, phase, error, result } = state
  const count = Number.isSafeInteger(record?.messageCount) && record.messageCount > 0 ? record.messageCount : null
  const doneCount = Number.isSafeInteger(result?.restored) ? result.restored : (count ?? 0)
  const kindText = typeof record?.kind === 'string' ? t('timeline.kind.' + record.kind) || record.kind : ''
  return createElement(ModalFrame, null, [
    createElement('div', { key: 'title', className: 'dsh-rt-modal-title' }, [
      t('revert.title'),
      createElement('span', { key: 'sub', className: 'dsh-rt-modal-sub' }, count === null ? kindText : t('revert.desc', { count })),
    ]),
    phase === 'done'
      ? [
          createElement('div', { key: 'done', className: 'dsh-rt-modal-line' }, result?.alreadyRestored === true ? t('revert.already') : t('revert.done', { count: doneCount })),
          createElement('div', { key: 'reload', className: 'dsh-rt-modal-line dsh-rt-modal-risk' }, t('revert.reloadNotice')),
        ]
      : [
          error !== null && error !== undefined
            ? createElement('div', { key: 'err', className: 'dsh-rt-error' }, error)
            : null,
          createElement('div', { key: 'idle', className: 'dsh-rt-modal-line' }, t('revert.idleNote')),
          createElement('div', { key: 'reload', className: 'dsh-rt-modal-line dsh-rt-modal-risk' }, t('revert.reloadNotice')),
        ],
    createElement('div', { key: 'buttons', className: 'dsh-rt-modal-buttons' }, [
      createElement('button', {
        key: 'close',
        type: 'button',
        className: 'dsh-rt-editor-cancel',
        disabled: phase === 'busy',
        onClick: onCancel,
      }, phase === 'done' ? t('revert.doneClose') : t('timeline.cancel')),
      phase !== 'done' && createElement('button', {
        key: 'confirm',
        type: 'button',
        className: 'dsh-rt-editor-send dsh-rt-confirm',
        disabled: phase === 'busy',
        onClick: onConfirm,
      }, phase === 'busy' ? t('timeline.busy') : t('revert.confirm')),
    ]),
  ])
}

/**
 * Checkpoint restore panel (Batch3): list → preview → confirm → per-file result.
 *
 * Rendered inside the Checkpoints page. Restores land through the Batch2 ops:
 *   checkpointList → checkpointPreview (ticket pinned to the log + per-file
 *   {key,version,action}) → checkpointExecute (CAS write-back + append-only
 *   replay). A stale preview or a drifted file is ALWAYS visible as
 *   "Snapshot expired — preview again" plus a re-preview button — never a silent no-op.
 */
/**
 * The content of one checkpoint row as an ORDERED LINE LIST.
 *
 * Single source of truth: the compact row (line 1 = action·time·count, line 2 = ONE
 * content line), the expandable detail block, and the row-height math all read
 * this list, so the reserved height can never disagree with what is rendered
 * (the "60px clipped content" regression was exactly such a desync).
 *
 * Line kinds: `now` ("the current message" = the message the action left behind) · `now-same`
 * (its excerpt and the original are the same text ⇒ ONE merged sentence) ·
 * `now-none` (honest notice: recall, or the counterpart is gone) · `old` (verbatim
 * discarded quote) · `compacted` (originals are gone) · `more` ("M more") ·
 * `summary` (optional AI summary) · `new` (continuation) · `files` (artifact
 * churn, only when the field exists).
 *
 * READ ORDER (user-specified): ② the current message → ③ the original content. ② is never
 * invented: no counterpart ⇒ a notice, never a guess at the round's input (that
 * text is still in the conversation and readable on its own).
 *
 * @param {object} what - lib/boundary-what.js payload
 * @param {string|null} summaryText - usable summary (called + non-empty)
 * @param {{suppressContinue?: boolean, artifacts?: string|null, compaction?: boolean,
 *   now?: {seq:number, role:string, excerpt:string}|null, kind?: string|null}} [options]
 * @returns {{lines: object[], replacedTotal: number}}
 */
function whatLineList(what, summaryText, { suppressContinue = false, artifacts = null, compaction = false, now = null, kind = null } = {}) {
  const rawReplaced = Array.isArray(what?.replaced) ? what.replaced : []
  const replaced = rawReplaced.filter((entry) => typeof entry?.excerpt === 'string' && entry.excerpt !== '')
  const newExcerpt = typeof what?.new?.excerpt === 'string' ? what.new.excerpt : ''
  const replacedTotal = rawReplaced.length + (Number.isInteger(what?.replacedMore) ? what.replacedMore : 0)
  const lines = []
  if (compaction === true) {
    // Host compaction: the compacted-away content **is not in the log**, and that text in what.replaced is actually
    // the compaction summary itself — labelling it "the original content" would be wrong. Compacted lines carry a fixed
    // attribution note only, **no excerpt at all**.
    lines.push({ kind: 'compacted', key: 'old-compacted', count: replacedTotal })
  } else {
    // ② the current message (the reader first sees "what is there now", then what was replaced)
    const nowExcerpt = typeof now?.excerpt === 'string' ? now.excerpt : ''
    const firstOld = replaced.length > 0 ? replaced[0].excerpt : ''
    // ② and ③ show the same visible text ⇒ merge into one sentence. Showing two identical quotes would make readers
    // think we rendered the wrong thing.
    const mergedSame = kind !== 'recall' && kind !== 'delete' && nowExcerpt !== '' && nowExcerpt === firstOld
    if (kind === 'recall' || kind === 'delete') {
      // A delete **does have** content (the deleted original); it just has no "new content" (later input is a different thing).
      // The old implementation unconditionally wrote "this entry has no new counterpart" as the **first line** ⇒ on real machines 47/64 rows
      // led with that phrase (it read like missing data / a misjudgement). When an original exists, say honestly "deleted N (original below)";
      // only when even the original is unavailable, keep the honest "no counterpart".
      if (replacedTotal > 0) lines.push({ kind: 'recall-removed', key: 'recall-removed', count: replacedTotal })
      else lines.push({ kind: 'now-none', key: 'now-none', reason: 'recall' })
    } else if (mergedSame) {
      lines.push({ kind: 'now-same', key: 'now-same', text: nowExcerpt })
    } else if (nowExcerpt !== '') {
      lines.push({ kind: 'now', key: 'now', text: nowExcerpt })
    } else if (kind === 'edit' || kind === 'regenerate') {
      lines.push({ kind: 'now-none', key: 'now-none', reason: 'missing' })
    }
    // ③ the original content (the merged sentence already stated the first text ⇒ don't repeat it)
    const oldShown = mergedSame ? replaced.slice(1) : replaced
    for (const entry of oldShown) lines.push({ kind: 'old', key: `old-${entry.seq}`, entry })
    const listedCount = mergedSame ? 1 + oldShown.length : replaced.length
    if (replacedTotal > 0 && replaced.length === 0) {
      // Every original was already compacted away ⇒ do NOT print a bare count:
      // say WHY there is no content (host finding).
      lines.push({ kind: 'compacted', key: 'old-compacted', count: replacedTotal })
    } else if (replacedTotal > listedCount) {
      lines.push({ kind: 'more', key: 'old-more', count: replacedTotal - listedCount })
    }
  }
  if (summaryText !== null && summaryText !== undefined) lines.push({ kind: 'summary', key: 'summary', text: summaryText })
  if (!suppressContinue && newExcerpt !== '') lines.push({ kind: 'new', key: 'new', text: newExcerpt })
  if (typeof artifacts === 'string' && artifacts !== '') lines.push({ kind: 'files', key: 'files', text: artifacts })
  return { lines, replacedTotal }
}

/** The visible separator between segments at the start of a line (copied plain text must still read correctly). */
function line1Separator(key) {
  return createElement('span', { key, className: 'dsh-rt-line-sep' }, '\u00b7')
}

/** The usable summary of one digest (`called` + non-empty), else null. */
function summaryTextOf(digest) {
  return digest?.called === true && typeof digest.summary === 'string' && digest.summary.trim() !== '' ? digest.summary : null
}

/**
 * Render ONE line of `whatLineList`.
 *
 * `onJump` (optional) makes the ② line itself the jump target — the SAME action
 * as the row-end "Jump" chip, not a second entry: clicking "the current message" takes you
 * to that message.
 */
function whatLineElement(line, t, { onJump = null } = {}) {
  if (line === null || line === undefined) return null
  if (line.kind === 'now') {
    return createElement('div', { key: line.key, className: 'dsh-rt-what-quote dsh-rt-what-now' }, [
      createElement('span', { key: 'label', className: 'dsh-rt-what-label' }, t('what.nowLabel')),
      typeof onJump === 'function'
        ? createElement('button', {
            key: 'jump',
            type: 'button',
            className: 'dsh-rt-what-text dsh-rt-what-jump',
            title: t('timeline.jump'),
            'aria-label': t('timeline.jump'),
            onClick: onJump,
          }, `「${line.text}」`)
        : createElement('span', { key: 'text', className: 'dsh-rt-what-text' }, `「${line.text}」`),
    ])
  }
  if (line.kind === 'now-same') {
    // Merged sentence: the text is stated once, still jumpable (②'s action didn't disappear by merging).
    return createElement('div', { key: line.key, className: 'dsh-rt-what-quote dsh-rt-what-now dsh-rt-what-same' }, [
      createElement('span', { key: 'label', className: 'dsh-rt-what-label' }, t('what.resentSame')),
      typeof onJump === 'function'
        ? createElement('button', {
            key: 'jump',
            type: 'button',
            className: 'dsh-rt-what-text dsh-rt-what-jump',
            title: t('timeline.jump'),
            'aria-label': t('timeline.jump'),
            onClick: onJump,
          }, `「${line.text}」`)
        : createElement('span', { key: 'text', className: 'dsh-rt-what-text' }, `「${line.text}」`),
    ])
  }
  if (line.kind === 'now-none') {
    // When unavailable, say so honestly (tell "never existed" apart from "no longer in the log"); never invent.
    return createElement('div', { key: line.key, className: 'dsh-rt-what-more dsh-rt-what-none' },
      line.reason === 'recall' ? t('what.noNewRecall') : t('what.noNewMissing'))
  }
  if (line.kind === 'old') {
    // Line 2: "The original content: {role} 'original text'" — never expose the raw seq, and never say "discarded".
    return createElement('div', { key: line.key, className: 'dsh-rt-what-quote dsh-rt-what-old' }, [
      createElement('span', { key: 'label', className: 'dsh-rt-what-label' }, t('what.oldLabel')),
      createElement('span', { key: 'role', className: 'dsh-rt-what-role' }, roleLabel2(line.entry.role, t)),
      createElement('span', { key: 'text', className: 'dsh-rt-what-text' }, `「${line.entry.excerpt}」`),
    ])
  }
  if (line.kind === 'recall-removed') {
    // Delete rows: state "how many were deleted" first; the original follows right below (no more "no new content" as the headline)
    return createElement('div', { key: line.key, className: 'dsh-rt-what-more dsh-rt-what-recall' }, t('what.recallRemoved', { count: line.count }))
  }
  if (line.kind === 'compacted') {
    return createElement('div', { key: line.key, className: 'dsh-rt-what-more' }, t('what.compacted', { count: line.count }))
  }
  if (line.kind === 'more') {
    return createElement('div', { key: line.key, className: 'dsh-rt-what-more' }, t('what.more', { count: line.count }))
  }
  if (line.kind === 'summary') {
    return createElement('div', { key: line.key, className: 'dsh-rt-what-summary' }, [
      createElement('span', { key: 'tag', className: 'dsh-rt-what-summary-tag' }, t('what.summaryTag')),
      createElement('span', { key: 'text', className: 'dsh-rt-what-summary-text' }, line.text),
    ])
  }
  if (line.kind === 'new') {
    return createElement('div', { key: line.key, className: 'dsh-rt-what-quote dsh-rt-what-new' }, [
      createElement('span', { key: 'tag', className: 'dsh-rt-what-new-tag' }, t('what.currentLabel')),
      createElement('span', { key: 'text', className: 'dsh-rt-what-text' }, `「${line.text}」`),
    ])
  }
  if (line.kind === 'files') {
    return createElement('div', { key: line.key, className: 'dsh-rt-version-files' }, line.text)
  }
  if (line.kind === 'text') {
    return createElement('div', { key: line.key, className: 'dsh-rt-version-text' }, line.text)
  }
  return null
}


// ---------------------------------------------------------------------------
// Conversation Definition registration (new host / old host)
// ---------------------------------------------------------------------------
/**
 * Resolve the registration entry point of a conversation service.
 *
 * The current host hangs the registry **inside** the service: `uiConversation` (the UiConversation class; its public methods are only
 * binding/imageUrl/peekImageUrl/seedImageUrl/inspectSystemPrompt/inspectRequestPrompt/drop
 * — **no register**; the word "register" does not even appear in the class body). The official entry is
 * `ctx.uiConversation.events.register(definition)` (all 29 official call sites in the asar use this shape; on the type side
 * `ConversationEventRegistry.register` also validates target/buildViewNode as a pair via `assertDefinitionTarget`).
 * The old host's `conversationEvents` puts `register` directly on the service.
 *
 * Both shapes are supported. `null` = no usable entry on the service instance — the caller must leave a log line and
 * never skip silently like 0.4.26 did (that was exactly the direct cause of "no edit and delete after installing the plugin").
 *
 * @param {unknown} service - `ctx.get('uiConversation')` / `ctx.get('conversationEvents')`
 * @returns {{ register: (definition: object) => () => void, via: 'events'|'self' }|null}
 */
function conversationRegistrar(service) {
  if (service === null || typeof service !== 'object') return null
  const events = service.events
  if (events !== null && typeof events === 'object' && typeof events.register === 'function') {
    return { register: (definition) => events.register(definition), via: 'events' }
  }
  if (typeof service.register === 'function') {
    return { register: (definition) => service.register(definition), via: 'self' }
  }
  return null
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------
export function apply(ctx) {
  const disposeStyle = ensureStyle()
  ctx.effect(() => () => disposeStyle(), 'dsh-simple-chat-edit: styles')
  // Settings changed in ANOTHER tab must land here too (the storage event is the
  // only signal a same-origin page gets); without this, two settings tabs drift.
  ctx.effect(() => configStore.sync(), 'dsh-simple-chat-edit: cross-tab config sync')
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-simple-chat-edit: dictionaries')
  // Pause-before-delete: wire the **official stop entry** — the client conversation surface `session.cancel()` (same source as the official
  // stop button; see the pauseRunningTurn comment in the first half of the file). The service is fetched **lazily** per call: this apply
  // may run earlier than the 'sessions' provide (rootCtx.reflect.provide("sessions", …),
  // dsh-api-session-controller/lib/client.js) ⇒ fetch again at each click; when unavailable return
  // {ok:false} (= unavailable; the client notes it and deletes as usual, never blocks).
  ctx.effect(() => {
    __setRecallPauseDeps({
      interrupt: (sessionId) => {
        try {
          const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
          const session = typeof sessions?.binding === 'function' ? sessions.binding(sessionId)?.session : undefined
          if (session && typeof session.cancel === 'function') return session.cancel()
          const remote = typeof ctx.get === 'function' ? ctx.get('remote') : undefined
          const cancel = remote?.session?.cancel
          if (typeof cancel === 'function') return cancel.call(remote.session, { sessionId })
        } catch (error) {
          return { ok: false, error: { code: 'interrupt-failed', message: String(error) } }
        }
        return { ok: false, error: { code: 'interrupt-unavailable', message: 'no client session.cancel surface' } }
      },
    })
    return () => __setRecallPauseDeps(null)
  }, 'dsh-simple-chat-edit: recall pause (official session.cancel)')
  // Image-preview dependency wiring: host `uiConversation.imageUrl` (lazy fetch + try/catch;
  // apply may run before the service is provided; a missing service = preview degrades, no crash).
  ctx.effect(() => {
    setAttachmentImageUrl((sessionId, attachment) => {
      try {
        const ui = typeof ctx.get === 'function' ? ctx.get('uiConversation') : undefined
        return ui && typeof ui.imageUrl === 'function' ? ui.imageUrl(sessionId, attachment) : null
      } catch (error) { reportBadgeFailure('attachmentImageUrl', `imageUrl 异常: ${error?.message ?? error}`); return null }
    })
    return () => setAttachmentImageUrl(null)
  }, 'dsh-simple-chat-edit: attachment image url')
  // No more automatic batch renaming of conversation titles (issue #7): the client startup path performs zero title writes.
  // (`bootstrapBadgeTitles` remains only as an explicit internal tool; there is no startup trigger point anymore.)
  // Sidebar conversation-identity injection layer: **augment, not replace** + MutationObserver keep-alive.
  // Data source = **the existing client conversation-identity cache** (canonicalBadgeOf, filled by the host route's badgeMap) ⇒ **the table never enters the publish surface**.
  // When the cache is empty, send badgeMap exactly once **inside this effect only** (don't touch the startup path __DSH_RETRACE_BADGE_BOOTSTRAP, which is off by default).
  ctx.effect(() => () => {}, 'dsh-simple-chat-edit: sidebar badge')
  const t = ctx.locale.bind(NS)


  // ★ Failure 2: the user reported "after installing the plugin, the client no longer has edit and delete". First-hand root cause:
  //   everything host-side is fine (route + watchdog heartbeat present), the plugin row in the boot manifest is present too
  //   (application batch, inject=[slots,locale]) ⇒ the client half is **loaded**; what's missing is the conversation
  //   Definition registration. The old code `ctx.get('uiConversation').register(...)` assumed the registration entry
  //   sat **on the service itself**, but 2.0.9's uiConversation keeps the registry on `.events`
  //   (see the conversationRegistrar comment) ⇒ the guard
  //   `typeof conversationEvents.register === 'function'` is **always false** ⇒ four
  //   Definitions silently fail to register ⇒ the user-actions row / marker nodes / edit-reference rows never appear
  //   (what the user sees is "no edit and delete anymore"), while boot stays all-green with no errors.
  //   Three fixes:
  //   1) Resolve in two layers: the new shape `.events.register`; the old host keeps the service's own `register`;
  //   2) Wait via a `ctx.inject([...])` child fiber — **do NOT add the service name to the static `export const inject`**:
  //      on an old host without that service, this plugin row stays pending forever ⇒ `assertEntriesActive()`
  //      throws `web boot: … did not activate` ⇒ **the whole renderer fails to start**;
  //      a child fiber is not a loader entry (`assertEntriesActive` only walks `ctx.loader.entries()`),
  //      so never waiting for it does not affect boot;
  //   3) Every result leaves one host log line (see sendClientReport) — "silent degradation" was itself the second-layer cause.
  //
  //   Slot counting: `slots` = seats that actually land in the registry (0..7); `seats` = mount points this half initiates (always 7).
  //   Reported separately because those seats are declared by **other plugin rows in the same batch** and may not yet be
  //   declared at apply time under concurrent boot (`slots.inject` defers its callback until declaration).
  let slotMounted = 0
  let slotSeats = 0
  let definitionsCount = 0
  let definitionsSource = 'none'
  let reportLines = 0
  let lastReportKey = ''
  const sendClientReport = () => {
    // Log only (the host handler goes through logger.info): no disk writes, no conversation writes.
    // At most two lines per apply: one status line + one correction when "the state really changed" (e.g. the fallback
    // reported definitions=0 first, then the service became ready and registration succeeded). Repeats of the same state are suppressed.
    const key = `${definitionsCount}|${definitionsSource}`
    if (reportLines > 0 && (key === lastReportKey || reportLines >= 2)) return
    reportLines += 1
    lastReportKey = key
    try {
      const sent = callOp('clientReport', {
        id: name,
        inject: [...inject],
        definitions: definitionsCount,
        slots: slotMounted,
        seats: slotSeats,
        source: definitionsSource,
      })
      if (sent && typeof sent.catch === 'function') sent.catch(() => { /* report failure does not affect the business path */ })
    } catch {
      /* report failure does not affect the business path */
    }
  }
  const scheduleClientReport = (delayMs) => {
    // The dynamic client realm replaces bare setTimeout/setInterval with throwing "teaching traps"
    // (dsh-cordis-client-runner's closureTraps), so timers only go through window.*;
    // without window (unit tests / DOM-less environments) fall back to a microtask — same semantics: report after this
    // apply's synchronous phase finishes, so the slot counts are final values.
    const schedule = typeof window === 'undefined' ? undefined : window.setTimeout
    if (typeof schedule === 'function') {
      schedule(sendClientReport, delayMs)
      return
    }
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(sendClientReport)
      return
    }
    sendClientReport()
  }
  // Fallback: even when neither service was awaited, leave a definitions=0 trace (window 3s: same-batch services
  // are usually ready in milliseconds, the normal path already reported at registration success; this is failure visibility only).
  scheduleClientReport(3000)
  const registerConversationDefinitions = (serviceName, service) => {
    if (definitionsCount > 0) return true
    const registrar = conversationRegistrar(service)
    if (registrar === null) {
      if (service !== undefined && service !== null) definitionsSource = `${serviceName}.no-register-entry`
      return false
    }
    // The disposer returned by register() must hang on ctx.effect: otherwise the Definition outlives plugin unload /
    // hot reload, and the next apply hits "already registered" directly (0.4.x review: one settings toggle and it crashes).
    const disposeDefinitions = [
      registrar.register(userActionsDefinition),
      registrar.register(assistantEditDefinition),
      registrar.register(recallMarkerDefinition),
      // Read-side context for the stage-1 audit `compaction/prune`: builds no view (no target); it only provides an
      // adjacent context fetchable by kind for "extracting the shadowed set when top-level provenance is stripped"
      // (0.4.12's data.shadowedSeqs redundancy was retired with the official vocabulary tightening).
      registrar.register(auditContextDefinition()),
    ]
    definitionsCount = disposeDefinitions.length
    definitionsSource = `${serviceName}.${registrar.via}`
    ctx.effect(
      () => () => disposeDefinitions.forEach((dispose) => { try { dispose() } catch { /* idempotent disposer */ } }),
      `dsh-simple-chat-edit: conversation definitions (${definitionsSource})`,
    )
    scheduleClientReport(0)
    return true
  }
  if (!registerConversationDefinitions('uiConversation', ctx.get('uiConversation'))) {
    // The client shell's plugin boot is Promise.all (same-batch concurrent, no order) ⇒ the same-batch
    // ui-conversation row may not have applied yet. The child fiber waits for it (non-blocking, boot unaffected).
    ctx.inject(['uiConversation'], (child) => {
      if (!registerConversationDefinitions('uiConversation', child.get('uiConversation'))) scheduleClientReport(0)
    })
  }
  if (definitionsCount === 0 && !registerConversationDefinitions('conversationEvents', ctx.get('conversationEvents'))) {
    // Old-host fallback (on 2.0.9 this service no longer exists ⇒ the child fiber waits forever; harmless).
    ctx.inject(['conversationEvents'], (child) => {
      if (!registerConversationDefinitions('conversationEvents', child.get('conversationEvents'))) scheduleClientReport(0)
    })
  }

  // Slot mounting: counts are for self-reporting only (slots/seats); the existing slot.inject semantics are unchanged.
  const mountSlot = (seat, mount) => {
    slotSeats += 1
    return ctx.slots.inject(seat, () => {
      const dispose = mount()
      slotMounted += 1
      return dispose
    })
  }

  mountSlot('conversation.chat.assistant-actions', () => ctx.slots.register({
    name: 'conversation.chat.assistant-actions',
    id: 'simple-chat-edit',
    order: 20,
    locale: NS,
  }, withPanelBoundary(AssistantActions, 'panel.error.actions')))

  // Edit / version ring / delete for a durable user message. Registered in the
  // NATIVE action row (between the copy button and the branch control) so the
  // buttons inherit the core hover cadence and glyph styling.
  mountSlot('conversation.chat.user-actions', () => ctx.slots.register({
    name: 'conversation.chat.user-actions',
    id: 'simple-chat-edit',
    order: 20,
    locale: NS,
  }, withPanelBoundary(UserMessageActions, 'panel.error.actions')))

  // Frame-wide dialog host: the action row fades its subtree with `opacity`,
  // so a confirmation rendered there would be invisible.
  mountSlot('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'simple-chat-edit-dialog',
    order: 100,
    locale: NS,
  }, withPanelBoundary(MessageDialogOverlay, 'panel.error.actions')))

  // Read-only branch-view banner + composer lock (version ring branch switching).
  // Same frame-wide rationale as the dialog host: the action row fades with
  // `opacity`, so the notice must render above it.
  mountSlot('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'simple-chat-edit-branch-guard',
    order: 100,
    locale: NS,
  }, withPanelBoundary(BranchGuard, 'panel.error.actions')))

  mountSlot('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'assistant-edit',
    locale: NS,
  }, withPanelBoundary(AssistantEditNode, 'panel.error.assistantEdit')))

  mountSlot('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'user-actions',
    locale: NS,
  }, withPanelBoundary(UserActionsRow, 'panel.error.userActions')))

  mountSlot('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'recall-marker',
    locale: NS,
  }, withPanelBoundary(RecallMarkerRow, 'panel.error.marker')))

  // P0 (0.4.2, trajectory-leverage) — the version timeline as an official
  // conversation view tab (next to Chat/Trajectory). The view shell + switching are
  // the official mechanisms; the versions data channel stays plugin-owned
  // (projection push frames → HTTP /versions fallback).
  mountSlot('conversation.view', () => ctx.slots.register({
    name: 'conversation.view',
    id: 'simple-chat-edit',
    order: 20,
    locale: NS,
    label: () => t('view.simpleChatEdit'),
    inject: (sessionId, actions) => ({
      actions,
      store: ctx.get?.('sessions')?.binding?.(sessionId)?.session,
    }),
    // The boundary wraps the view INSIDE the host's React tree, so a render error
    // can only break this panel (never the whole GUI).
  }, withPanelBoundary(SimpleChatEditView, 'view.errorTitle')))

  // Settings live on the plugin's own page (Plugins → dsh-simple-chat-edit),
  // keyed by the npm package name: `plugins.bundle.config` is rendered by the
  // Plugins page between the bundle's description and its rows. Nothing is
  // registered in Settings → General any more.
  mountSlot('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config',
    key: name,
    locale: NS,
  }, withPanelBoundary(OptionsRow, 'panel.error.options')))
}
