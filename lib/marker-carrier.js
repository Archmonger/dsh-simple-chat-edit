/**
 * dsh-simple-chat-edit — lib/marker-carrier.js
 *
 * The "shadow carrier" = a two-segment structure — **the single shape truth shared by the reader and the writer** (zero imports, pure functions).
 *
 * Why the carrier became two segments (per two-segment-carrier design phase 1.1, official sources line-referenced):
 * - `assistant/message` is structurally out as a carrier: the official v3 tree refuses provenance on it
 *   (`dsh-session/lib/index.js` —— assistant/message embeds its source stream),
 *   and the v1→v2 migration edge unconditionally strips its `sourceEventSeqs` ⇒ today's shadowing ability is v0-only;
 * - `user/message` is the only one of the four surface-eligible types that can do "arbitrary multi-node range replacement"
 *   (`tool/result` is single-node only, `system/message` doesn't exist in v0 / must match an open step);
 * - the official code is itself two-segment: `dsh-compaction-basic` writes `compaction/summary` (log-only audit)
 *   + `user/message` (the real replacement); same for `dsh-compaction-tool-result-pruner`.
 *
 * Shape (segment 1 written first, segment 2 second — both reference earlier seqs):
 *   Segment 1 `compaction/prune` (log-only, not projected):
 *     data = { shadowedRange:{start,end}, shadowedSeqs:[…], shadowedTokenCount:n }
 *     — the official vocabulary defines data as **exactly three members** (no optional/opaque) ⇒ one extra member is rejected;
 *       and the type is not surface-eligible ⇒ carrying surfaceOp/sourceEventSeqs throws at runtime.
 *   Segment 2 `user/message` (the real shadowing):
 *     data = { role, id, content, source } (the official vocabulary likewise demands exactly four members)
 *     surfaceOp = {op:'replace',start,end}(v0)/ {op:'replace',startSeq,endSeq}(v3)
 *     sourceEventSeqs = [<segment 1 seq>, …all shadowed nodes]
 *     source.kind = 'model' (≠'user': see below)
 *
 * ⭐ Round boundary: the round-boundary predicate (`isRoundBoundaryEvent`) only recognizes `data.source.kind === 'user'`.
 * A carrier writing `kind:'user'` would be taken as "real user input" → swap turns → round/tail shadowing
 * segments shift wholesale (measured: the official side **doesn't block it**, it still loads and the ability looks fine). So the carrier always uses `kind:'model'`
 * (the official `messageSourceValue` only requires provider/model to be non-empty strings for `kind:'model'`,
 * independent of the message role ⇒ legal; v2→v3's SOURCE_KINDS also includes 'model').
 *
 * Correlation reading (this file is the rule) — **writer / reader side each state the truth**:
 *   Writer side: `sourceEventSeqs = [<segment 1 seq>, …all shadowed nodes]` (audit seq first, authoritative);
 *   Reader side: compatible with the **legacy shape without the audit seq** — that shape relies on "the audit segment **adjacent to** the carrier segment
 *         (`audit.seq = carrier.seq − 1`) and `audit.shadowedRange === the carrier's surfaceOp range`"
 *         to decide; **range match alone is not enough**: otherwise true orphans where "the audit segment is there but the carrier segment is far away
 *         or nonexistent" would be misjudged as paired — tolerance would instead hide the defect we want to detect.
 *         The three-way paired verdict = `isAuditPairedWithCarrier` (pure predicate) / `pairedAuditOf` (with reader).
 * Shadowed nodes = the contiguous run in that array **starting at the range start** (with the audit lead-in, the audit seq sits outside the range,
 * written before it and numerically larger). The legacy shape (assistant/message + data.editor)'s
 * `sourceEventSeqs` already starts at `surfaceOp.start` ⇒ the slice result = the original array.
 *
 * Pure module: zero imports, zero platform dependencies (inlinable in the dynamic plugin realm, browser/Node isomorphic).
 */

/**
 * This plugin's marker id prefix list (new markers use the first; the rest are historical plugin names that must still be recognized after renaming).
 *
 * ⚠️ Only the **list** is exported here, no singular constant: this module and host-core get inlined into the same
 * dynamic plugin scope (generate-dynamic strips import/export one by one), and host-core already exports
 * `MARKER_ID_PREFIX` (part of the public ./host-core surface) ⇒ re-declaring the same name yields `Identifier …
 * has already been declared`. The two values are pinned equal by a unit test (test/marker-carrier.test.js).
 */
export const MARKER_ID_PREFIXES = ['retrace', 'message-editor']

/** Segment 1 (audit carrier, log-only). */
export const AUDIT_EVENT_TYPE = 'compaction/prune'
/** Segment 1's exact data members (official vocabulary — not one may be added). */
export const AUDIT_DATA_KEYS = ['shadowedRange', 'shadowedSeqs', 'shadowedTokenCount']

/** Segment 2 (shadow carrier, surface). */
export const CARRIER_EVENT_TYPE = 'user/message'
/** Segment 2's exact data members (official vocabulary — not one may be added). */
export const CARRIER_DATA_KEYS = ['role', 'id', 'content', 'source']
/** Segment 2's source.kind (see the file header's "Round boundary"). */
export const CARRIER_SOURCE_KIND = 'model'

/**
 * MARKERS CARRY NO INJECTED TEXT.
 *
 * The carrier is a pure surface splice (the replacement event that makes the
 * shadowed range disappear from the model surface). Its `content` is `[]`:
 * writing a human-readable note here inserts text into the visible chat and
 * changes the model request prefix, invalidating prompt caches. Old logs may
 * still contain historical notes (e.g. "此处内容已被删除，可在恢复视图中查看");
 * lib/summary-gate.js keeps those strings as recognition-only patterns.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Auto-collapse is off by default (must be explicitly enabled)
//
// true = markers judged to come from an "auto-fold source" are refused outright at the lowest writer
// (manual recall / edit / regenerate and user-initiated folds write as usual). The scheduler side has the same switch;
// enabling auto-fold requires lifting both together.
export const AUTOFOLD_HARD_DISABLED = true

/**
 * Judge "auto-fold source": op = 'fold' and (the caller self-reports an auto source, or did not explicitly declare user initiation).
 *
 * - User-initiated = `meta.userInitiated === true` (the manual fold entry tags it);
 * - Auto source = `meta.autoFoldSource === true` (the auto layer tags it; on conflict with userInitiated,
 *   treat as auto source, fail-closed);
 * - Untagged folds (unknown callers) are likewise treated as auto source (fail-closed);
 * - Other ops (recall / edit / regenerate / restore) are not folds and are always false.
 * @param {{op?: string, userInitiated?: boolean, autoFoldSource?: boolean}} meta
 * @returns {boolean}
 */
export function isAutoFoldSource(meta) {
  if (String(meta?.op ?? '') !== 'fold') return false
  return meta?.autoFoldSource === true || meta?.userInitiated !== true
}

/** Whether this id is one of this plugin's marker ids (current or historical prefix). */
export function isMarkerId(id, prefixes = MARKER_ID_PREFIXES) {
  return typeof id === 'string' && prefixes.some((p) => id.startsWith(`${p}-`))
}

// ─────────────────────────────────────────────────────────────────────────────
// Migration traces (TRACE) — legal carriers for historically **illegal event types**
//
// Problem: early versions wrote two invented types that are **not in the official v0 frozen list (51 entries)**:
//   `retrace/goal-marker` (semantics = a trace that "a goal was once cleared", data only has originalOperation)
//   `retrace/marker` (product of dsh-log-contract `--neutralize`: turn-null markers
//     neutralized in place to `retrace/marker + ignorable`, leaving editor{targetSeq,text})
// The official v0→v1 edge **rejects every unknown historical type** (`dsh-session-format-v0-to-v1/lib/index.js`'s
// `assertReleasedArtifactCoordinates`: `unknown historical event type … migration
// refuses unknown historical events even when ignorable`) ⇒ sessions containing these types are **permanently
// un-migratable**. Policy: **do not delete** (keep the functional trace) ⇒ a pre-migration step **translates**
// them into officially legal shapes that our reader recognizes.
//
// Chosen carrier = `feedback/record`, reasons (point by point against the official vocabulary, line numbers below):
//  ① It is in the frozen list ⇒ migration accepts it (`RELEASED_V0_EVENT_DISPOSITIONS["feedback/record"]
//     = disposition(["text"])`, i.e. data has **exactly one** `text` member, no optional/opaque);
//  ② **Not** surface-eligible (`SURFACE_EVENT_TYPES` only contains user/message,
//     assistant/message, tool/result) ⇒ the envelope forbids surfaceOp/sourceEventSeqs,
//     and it never enters `deriveEventMessage`'s projection ⇒ **not projected into the model context**, no fake turn/step needed;
//  ③ The official token-meter only consumes assistant/message · assistant/attempt ·
//     compaction/summary · compaction/prune(`dsh-token-meter/lib/index.js,392,428`)
//     ⇒ **not consumed by the token-meter as a shadow-price claim**;
//  ④ It is the **only** "free text + zero coordinates + zero state machine" annotation slot in the official vocabulary: no
//     turn/step/callId/goalId required, participates in no goal/schedule/team/workflow fold ⇒ when carrying a trace
//     it **forges no id** and changes no official state.
// ⚠️ Known cost (registered honestly, not hidden): on the official side `feedback/record` is treated as a "feedback"
//   signal by OTel telemetry (`dsh-session-telemetry-otel/lib/index.js`'s `isFeedback`, which checks only the type,
//   not the payload). But that listener hangs off `session/event` (**runtime append**) with the
//   `session.eventAt(seq) === event` precondition (same file `:165-171`) — events written into the log by offline translation
//   go through the **load** path and never hit that listener; only "appending another trace at runtime" would. So the trace text
//   explicitly states `retrace-trace`, so neither the reader nor a person mistakes it for real user feedback (rules in
//   `test/migration-traces.test.js`'s reader verdict cases).
//
// Shape (in-place rewrite: seq/time/line count **all untouched**, only type and data change):
//   { type:'feedback/record', seq, time, data:{ text: 'retrace-trace/v1 {…}' } }
// The text prefix is the **only recognition rule** (prefix + v1 + JSON); real feedback without this plugin's prefix is never recognized.
// ─────────────────────────────────────────────────────────────────────────────

/** The official carrier type for trace events (see above: official vocabulary data has exactly one free-text member). */
export const TRACE_EVENT_TYPE = 'feedback/record'
/** The trace text prefix (only recognition rule; without it, not this plugin's trace). */
export const TRACE_TEXT_PREFIX = 'retrace-trace/v1 '
/** Trace format version (the prefix already carries v1; this is the same-source field inside the JSON, double-written for mutual proof). */
export const TRACE_VERSION = 1
/** Known trace kinds: goal-marker (kind A) / marker (kind B, neutralization product). */
export const TRACE_KINDS = Object.freeze(['goal-marker', 'marker'])
/** Kind-A original type / kind-B original type (input to migration translation, also the provenance field inside the trace). */
export const LEGACY_TRACE_TYPES = Object.freeze(['retrace/goal-marker', 'retrace/marker'])

/** The **fixed member order** of trace JSON (byte-stable: same input → same output, for idempotent comparison). */
const TRACE_KEY_ORDER = Object.freeze(['v', 'kind', 'originalType', 'originalSeq', 'originalTime'])
/** **Kind-specific members** per kind (fixed order; all pure data whose loss is detectable). */
const TRACE_KIND_KEYS = Object.freeze({
  'goal-marker': Object.freeze(['originalOperation']),
  marker: Object.freeze(['targetSeq', 'messageId', 'text']),
})

/**
 * Trace → official text member. Member order fixed (byte-stable); `v` and kind must have values.
 * @param {{kind:string, originalType:string, originalSeq:number, originalTime:number}} trace
 * @returns {string}
 */
export function encodeTraceText(trace) {
  const out = { v: TRACE_VERSION }
  const written = new Set(['v'])
  const put = (key) => {
    if (written.has(key) || trace?.[key] === undefined) return
    out[key] = trace[key]
    written.add(key)
  }
  for (const key of TRACE_KEY_ORDER) put(key)
  for (const key of TRACE_KIND_KEYS[trace?.kind] ?? []) put(key)
  // Remaining own members are **carried as-is** (unknown/future trace fields must not be silently dropped;
  // the caller constructs the argument in fixed order ⇒ output bytes are stable, usable for idempotent comparison).
  for (const key of Object.keys(trace ?? {})) put(key)
  return TRACE_TEXT_PREFIX + JSON.stringify(out)
}

/**
 * Official text member → trace payload. **Reader is permissive**: the prefix is the only gate (an unrecognized prefix = real feedback),
 * and within the prefix anything with a valid `v`/`kind` is accepted (unknown kinds too, so future traces aren't mistaken for real feedback).
 * @param {unknown} text - `data.text`
 * @returns {object|null} null when parsing fails
 */
export function decodeTraceText(text) {
  if (typeof text !== 'string' || !text.startsWith(TRACE_TEXT_PREFIX)) return null
  let parsed
  try { parsed = JSON.parse(text.slice(TRACE_TEXT_PREFIX.length)) } catch { return null }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  if (parsed.v !== TRACE_VERSION) return null
  if (typeof parsed.kind !== 'string' || parsed.kind.length === 0) return null
  return parsed
}

/** Trace-event verdict (carrier type + parseable text prefix; missing either means not recognized). */
export function isTraceEvent(event) {
  return event?.type === TRACE_EVENT_TYPE && decodeTraceText(event?.data?.text) !== null
}

/** The trace event's payload (non-trace → null). */
export function tracePayloadOf(event) {
  return isTraceEvent(event) ? decodeTraceText(event.data.text) : null
}

/**
 * A **human-readable** one-liner for trace events (reader display/troubleshooting; not part of any ability rule).
 * @param {object} payload - the result of `tracePayloadOf`
 * @returns {string} '' when it cannot be described
 */
export function traceSummary(payload) {
  if (!payload || typeof payload !== 'object') return ''
  const at = Number.isSafeInteger(payload.originalTime) ? new Date(payload.originalTime).toISOString() : '(时间未知)'
  if (payload.kind === 'goal-marker') return `目标曾被清空（${payload.originalOperation ?? '未知操作'}）@ ${at}`
  if (payload.kind === 'marker') return `旧载体 marker 痕迹（targetSeq=${payload.targetSeq ?? '?'}）@ ${at}`
  return `${payload.kind} 痕迹 @ ${at}`
}

/**
 * surfaceOp's range endpoints (dual-shape probe, permissive reader).
 * v0 runtime = `{op,start,end}`; v3 runtime = `{op,startSeq,endSeq}`.
 * Both trees require **exactly 3** keys with exact names ⇒ mixed shapes (carrying both start and startSeq)
 * are rejected here too (return null), leaving it to the caller to judge by index/shape.
 * @returns {{start:number, end:number}|null}
 */
export function spanRangeOf(surfaceOp) {
  if (!surfaceOp || typeof surfaceOp !== 'object' || Array.isArray(surfaceOp)) return null
  if (surfaceOp.op !== 'replace') return null
  const keys = Object.keys(surfaceOp)
  if (keys.length !== 3) return null
  const sorted = [...keys].sort().join(',')
  const v0 = sorted === 'end,op,start'
  const v3 = sorted === 'endSeq,op,startSeq'
  if (!v0 && !v3) return null
  const start = v0 ? surfaceOp.start : surfaceOp.startSeq
  const end = v0 ? surfaceOp.end : surfaceOp.endSeq
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null
  return { start, end }
}

/**
 * Segment-2 (shadow carrier) verdict: user/message + replace + this plugin's marker id.
 * The legacy shape (assistant/message + `data.editor`) is judged separately by `isLegacyMarkerEvent`
 * — the reader has both shapes coexisting (old markers remain in historical logs; recognition must not break after the rework).
 */
export function isCarrierMarkerEvent(event) {
  if (event?.type !== CARRIER_EVENT_TYPE) return false
  if (!spanRangeOf(event.surfaceOp)) return false
  return isMarkerId(event.data?.id)
}

/** Legacy-shape verdict (markers before the 2026-09 rework: assistant/message + data.editor). */
export function isLegacyMarkerEvent(event) {
  return event?.type === 'assistant/message' && Boolean(event?.data?.editor)
}

/** A shadow carrier of either shape (reader entry). */
export function isShadowCarrierEvent(event) {
  return isCarrierMarkerEvent(event) || isLegacyMarkerEvent(event)
}

/**
 * The carrier's shadowed target seq (business provenance) — the legacy shape reads `data.editor.targetSeq`,
 * the new shape **derives** it from the `surfaceOp` range start.
 *
 * Rationale (147/147 full measured): `data.editor.targetSeq` and `surfaceOp.start` match in every case
 * ⇒ in the new shape the field is dropped together with `editor`, and the reader derives it this way (the writer has a pre-write assertion pinning equality).
 * **The legacy shape still takes `editor.targetSeq` as authoritative** (it was the business intent written at the time; the two values matched in measurement,
 * but the derived value is only the range start, not the intent itself).
 * @returns {number} -1 = cannot derive
 */
export function carrierTargetSeq(event) {
  const legacy = event?.data?.editor?.targetSeq
  if (Number.isSafeInteger(legacy)) return legacy
  const range = spanRangeOf(event?.surfaceOp)
  return range ? range.start : -1
}

/**
 * Segment-1 (audit event) seq — the first element of segment 2's `sourceEventSeqs` (null if none).
 *
 * ⚠️ This lookup **depends on the top-level array**: when the event pipeline strips the whole thing it must return null (see
 * `carrierShadowedSeqs`'s fallback chain — that one can get the shadowed run without this function).
 */
export function carrierAuditSeq(event) {
  const range = spanRangeOf(event?.surfaceOp)
  const seqs = Array.isArray(event?.sourceEventSeqs) ? event.sourceEventSeqs : null
  if (!range || !seqs || seqs.length === 0) return null
  if (seqs[0] === range.start) return null // Legacy shape / no audit reference: first element is the range start
  return Number.isSafeInteger(seqs[0]) ? seqs[0] : null
}

/**
 * The kind of the client-side "audit context" — the reader-side context for segment-1 audit events (see
 * `auditContextDefinition` at the end of this file).
 */
export const AUDIT_CONTEXT_KIND = 'retrace-audit'

/** **Recognition** rules for segment-1 data (shape only, never throws; same vocabulary as contract.js's assertions). */
function isAuditData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false
  const keys = Object.keys(data)
  if (keys.length !== AUDIT_DATA_KEYS.length) return false
  if (!AUDIT_DATA_KEYS.every((key) => Object.hasOwn(data, key))) return false
  const range = data.shadowedRange
  if (!range || typeof range !== 'object' || Array.isArray(range)) return false
  if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end)) return false
  const seqs = data.shadowedSeqs
  return Array.isArray(seqs) && seqs.length > 0 && seqs.every((seq) => Number.isSafeInteger(seq))
}

/** Whether a segment-1 event (or its data) carries this plugin's recognizable audit shape. */
export function isAuditEvent(eventOrData) {
  const data = eventOrData && typeof eventOrData === 'object' && 'data' in eventOrData ? eventOrData.data : eventOrData
  return isAuditData(data)
}

/**
 * Take the "shadowed seqs" from the segment-1 audit record — **adopted only after validation**.
 *
 * Rules (missing any one → return []): ① the audit record's `shadowedRange` equals the carrier range value by value
 * (the official shadow-price protocol itself pairs claims by range; unequal ranges = not this carrier's audit segment
 * — the official `compaction-tool-result-pruner` also writes `compaction/prune`, both sides share the vocabulary,
 * so **range equality is the only rule that tells "who wrote it"**); ② `shadowedSeqs` is non-empty and its first/last === the range
 * endpoints (official semantic constraint: list every shadowed node).
 * @param {object} audit - the segment-1 event, or its data (client readers only get the data)
 * @param {object} event - the segment-2 carrier (provides the range)
 * @returns {number[]} [] when not adopted
 */
export function shadowedSeqsOfAudit(audit, event) {
  const range = spanRangeOf(event?.surfaceOp)
  if (!range) return []
  const data = audit && typeof audit === 'object' && 'data' in audit ? audit.data : audit
  if (!isAuditData(data)) return []
  if (data.shadowedRange.start !== range.start || data.shadowedRange.end !== range.end) return []
  const seqs = data.shadowedSeqs.slice()
  if (seqs[0] !== range.start || seqs[seqs.length - 1] !== range.end) return []
  return seqs
}

/**
 * Reader-side "audit segment ↔ carrier segment" pairing verdict (single truth; see the verdict criteria below).
 *
 * **Writer-side spec (authoritative)**: `sourceEventSeqs[0] = audit segment seq`. The reader adopts
 * a three-way choice for legacy compatibility — but **tolerance must not drop adjacency**:
 *   ① `sourceEventSeqs[0] === audit.seq` (the current writer shape);
 *   ② audit.seq **appears anywhere in** `sourceEventSeqs` (not first; in case someone puts it later in the future);
 *   ③ legacy shape (top-level array holds only range nodes, no audit seq, or the whole thing stripped by the pipeline) ⇒
 *      **audit segment adjacent to carrier segment** (`carrier.seq === audit.seq + 1`) **and**
 *      `audit.shadowedRange === carrier's surfaceOp range`.
 *
 * ⚠️ Rule ③ requires **both** adjacency + range match at once: accepting range match alone would misjudge true orphans where "the audit segment is there but the
 * carrier segment is far away or nonexistent" as paired — tolerance masking the defect we want to detect is the one unacceptable
 * outcome. Writer-side `assertPairing` **stays strict** (we always write the audit first ourselves; we should not tolerate our own deviations).
 *
 * @param {object} audit - candidate audit event (`compaction/prune`)
 * @param {object} carrier - candidate carrier event (`user/message` + replace + this plugin's marker id)
 * @returns {{paired: boolean, via: 'ref-first'|'ref-anywhere'|'adjacent-range'|null}}
 */
export function isAuditPairedWithCarrier(audit, carrier) {
  if (!isAuditEvent(audit) || !isCarrierMarkerEvent(carrier)) return { paired: false, via: null }
  const auditSeq = Number.isSafeInteger(audit.seq) ? audit.seq : null
  const seqs = Array.isArray(carrier.sourceEventSeqs)
    ? carrier.sourceEventSeqs.filter((seq) => Number.isSafeInteger(seq))
    : []
  if (auditSeq !== null && seqs.length > 0 && seqs[0] === auditSeq) return { paired: true, via: 'ref-first' }
  if (auditSeq !== null && seqs.includes(auditSeq)) return { paired: true, via: 'ref-anywhere' }
  // ③ Legacy shape: adjacency + range match (**both required**)
  const range = spanRangeOf(carrier.surfaceOp)
  if (auditSeq === null || !range || !Number.isSafeInteger(carrier.seq)) return { paired: false, via: null }
  if (carrier.seq !== auditSeq + 1) return { paired: false, via: null }
  const data = audit.data
  if (!isAuditData(data)) return { paired: false, via: null }
  if (data.shadowedRange.start !== range.start || data.shadowedRange.end !== range.end) return { paired: false, via: null }
  return { paired: true, via: 'adjacent-range' }
}

/**
 * The carrier's paired audit segment (reader entry; takes a seq→event reader).
 *
 * Candidate order: first by `sourceEventSeqs` (① first / ② anywhere), then by **adjacency** (③).
 * Every candidate is judged by `isAuditPairedWithCarrier` — the verdict logic exists in exactly one place.
 * @param {object} carrier
 * @param {(seq:number)=>object|undefined} eventAt
 * @returns {{seq:number, event:object, via:string}|null}
 */
export function pairedAuditOf(carrier, eventAt) {
  if (typeof eventAt !== 'function') return null
  const seqs = Array.isArray(carrier?.sourceEventSeqs)
    ? carrier.sourceEventSeqs.filter((seq) => Number.isSafeInteger(seq))
    : []
  const adjacent = Number.isSafeInteger(carrier?.seq) ? carrier.seq - 1 : null
  const candidates = [...new Set([...seqs, ...(adjacent === null ? [] : [adjacent])])]
  for (const seq of candidates) {
    const audit = eventAt(seq)
    const verdict = isAuditPairedWithCarrier(audit, carrier)
    if (verdict.paired) return { seq, event: audit, via: verdict.via }
  }
  return null
}

/**
 * Whether an audit segment is **paired with some carrier** (the only orphan-detection rule; same verdict criteria as above).
 * Orphan = `!isAuditPairedWithSomeCarrier(audit, log)`.
 * @param {object} audit
 * @param {object[]} carriers - all carrier candidates in the log
 * @returns {{paired: boolean, via: string|null, carrierSeq: number|null}}
 */
export function isAuditPairedWithSomeCarrier(audit, carriers) {
  for (const carrier of carriers) {
    const verdict = isAuditPairedWithCarrier(audit, carrier)
    if (verdict.paired) return { paired: true, via: verdict.via, carrierSeq: Number.isSafeInteger(carrier.seq) ? carrier.seq : null }
  }
  return { paired: false, via: null, carrierSeq: null }
}

/**
 * Client-side audit context definition (Cordis Conversation Definition) — **participates in value extraction only, builds no view**
 * (no target/buildViewNode ⇒ produces no conversation rows; definition registration and matching are converged by the `register` service per
 * kind, and the reader uses `reader.previous(AUDIT_CONTEXT_KIND)` to get the audit context preceding this carrier).
 *
 * Why the client needs it: the client can only fetch **adjacent context** by kind; there is no "fetch any event by seq"
 * interface ⇒ once the top-level `sourceEventSeqs` is stripped by the event pipeline, the carrier alone can no longer assemble the shadowed set
 * (0.4.12's `data.shadowedSeqs` redundancy was dropped with the official vocabulary tightening).
 */
export function auditContextDefinition() {
  return {
    kind: AUDIT_CONTEXT_KIND,
    match: (event) => (event?.type === AUDIT_EVENT_TYPE && isAuditData(event.data)
      ? { id: `audit:${Number(event.seq)}`, role: 'start' }
      : null),
    start: (_context, match) => match.event.data,
    update: (context) => context.state,
  }
}

/**
 * The carrier's **shadowed seq list** (single extraction rule).
 *
 * Reading: slice `sourceEventSeqs` from the **range start** item onward (the audit seq sits outside the range);
 * when the range start cannot be found (no surfaceOp / legacy data missing), return as-is, keeping the 0.4.x rule.
 *
 * Fallback chain (when top-level provenance is stripped/truncated by the event pipeline; takes the paired audit from `pairedAuditOf`,
 * then via `shadowedSeqsOfAudit` requires the range **endpoints to match**, same rule as the official semantic constraint):
 *   ① reference: audit seq at first / any position in `sourceEventSeqs` → `eventAt` fetches that segment;
 *   ② adjacency: audit segment **adjacent** to this carrier on disk (the official shadow-price protocol requires the two adjacent) and ranges match;
 *   ③ legacy field: this event's `data.shadowedSeqs` (0.4.12-shape redundancy).
 * ⚠️ The client has no `eventAt` (can only fetch adjacent context by kind) ⇒ that side goes through
 * the `AUDIT_CONTEXT_KIND` context + `shadowedSeqsOfAudit`, same rule.
 *
 * @param {object} event
 * @param {(seq:number)=>object|undefined} [eventAt] - optional: fetch event by seq.
 * @returns {number[]}
 */
export function carrierShadowedSeqs(event, eventAt) {
  const top = Array.isArray(event?.sourceEventSeqs)
    ? event.sourceEventSeqs.filter((s) => Number.isSafeInteger(s))
    : []
  const range = spanRangeOf(event?.surfaceOp)
  if (top.length > 0) {
    // No range (e.g. external checkpoint shape) → the top-level array is the shadowed run, return as-is
    if (!range) return top
    // The official provenance requires **listing every shadowed node** with the range start as the first node ⇒ the array must contain the range start;
    // anything before the start is the audit seq lead-in. Not finding the start = the top-level array is incomplete (event pipeline truncated),
    // fall to the fallback path below instead of treating the incomplete array as the shadowed run.
    const at = top.indexOf(range.start)
    if (at >= 0 && top[top.length - 1] === range.end) return top.slice(at)
  }
  // Fallback path (when the top level is stripped/truncated by the event pipeline): if the caller gave an event reader,
  // take the paired audit segment's (`pairedAuditOf`: ① first-position reference / ② any-position reference / ③ adjacency + range match)
  // `data.shadowedSeqs` (an official legal member) — the reader-side pairing rule exists in exactly one place.
  if (typeof eventAt === 'function') {
    const paired = pairedAuditOf(event, eventAt)
    if (paired) {
      const byPaired = shadowedSeqsOfAudit(paired.event, event)
      if (byPaired.length > 0) return byPaired
    }
  }
  const inner = event?.data?.shadowedSeqs
  return Array.isArray(inner) ? inner.filter((s) => Number.isSafeInteger(s)) : []
}

/** The carrier's content text (reader side: trace/explanation text = the human-readable part). */
export function carrierContentText(event) {
  const content = event?.data?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
}

/** The carrier's derived-text field (legacy shape reads editor.text; the new shape derives on demand — empty here, decided by the reader). */
export function carrierLegacyText(event) {
  const text = event?.data?.editor?.text
  return typeof text === 'string' ? text : ''
}

/**
 * This module **only carries the "carrier shape"**: the two-segment structure, the shadowed set, and the **reading** of human-readable text.
 *
 * The serialization of "structured business metadata → human-readable text" is a **business-side concept** (field names and copy are all business
 * vocabulary) and does not belong in the generic layer: the host assembles it into an **injection surface** handed to the writer (`deriveContentText`
 * in lib/adapter/dsh-writer.js). The generic layer therefore carries zero business vocabulary and needs no "always empty when no business data"
 * branch — an absent injection surface = that host simply has no structured business data.
 */
