/**
 * dsh-simple-chat-edit — lib/adapter/contract.js
 *
 * The adapter-layer contract — the interface definitions that decouple the business
 * layer from the platform.
 * **Contracts as runtime assertions**: a contract is no longer just a JSDoc
 * declaration — shapes at cross-layer boundaries are asserted at **runtime**, and a
 * violation throws an error that **names what broke** (which contract / what was
 * expected / what was actual) instead of "failing in some weird way" or passing
 * silently.
 *
 * Goal: when the architecture changes (leaving DSH behind), the business layer
 * (message-list.js / the guards) stays untouched — you only implement the two new
 * adapters: "read events + write replacements".
 *
 * Three roles:
 * - Business layer: message-list.js (pure functions, zero dependencies) — consumes
 *   "generic events", produces message lists / shadowing;
 * - Adapter layer (this file): defines the "event reader" and "replacement writer"
 *   interfaces + runtime validation;
 * - Platform implementations: dsh.js / dsh-writer.js (the DSH implementations),
 *   future self-runtime-adapter.js and so on.
 *
 * Generic event format (the minimal shape the business layer consumes):
 *   { seq, type, turn, data, source } — independent of any platform's storage format.
 *
 * Validation principles (lightweight, zero-dependency):
 * - Pure functions: failure → **throw** (`code: 'contract-violation'`, carrying
 *   contract/expected/actual), or return a result with violations (for "health-check"
 *   style calls);
 * - Bounded cost: large logs (million-event scale) are only **sampled** at
 *   head/middle/tail — O(n) full assertions are forbidden;
 * - Validate only at **cross-layer boundaries**: adapter return values, spans passed
 *   across layers, markers written out — no gates on internal implementation details
 *   (keeps assertions from becoming a runtime burden).
 *
 * Zero platform imports (pure-semantic modules only) → the dynamic plugin realm can
 * inline it.
 */
import { SPAN_STATUS, isSpanStatus } from '../span-semantics.js'
// Shape/wording source of truth for the two-segment structure (pure module, zero imports; inlined ahead of this file during dynamic-artifact generation).
import { AUDIT_DATA_KEYS, AUDIT_EVENT_TYPE, CARRIER_DATA_KEYS, CARRIER_SOURCE_KIND, MARKER_ID_PREFIXES, isMarkerId } from '../marker-carrier.js'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'

/** Contract-violation error code (passed through to the wire by the host; the client shows the host message when it has no mapping). */
export const CONTRACT_VIOLATION = 'contract-violation'

/** Compact rendering of the actual value (readable error messages; over-long values are truncated rather than dumping a million events). */
function describeActual(value) {
  if (value === undefined) return 'undefined'
  if (value === null) return 'null'
  if (typeof value === 'function') return 'function'
  if (Array.isArray(value)) return `Array(${value.length})`
  if (typeof value === 'object') {
    const keys = Object.keys(value)
    return `{${keys.slice(0, 8).join(',')}${keys.length > 8 ? ',…' : ''}}`
  }
  const text = String(value)
  return text.length > 80 ? `${text.slice(0, 80)}…` : text
}

/**
 * Build a contract-violation error: the message spells out **which contract / what was
 * expected / what was actual**.
 * @param {string} contract - contract name (e.g. 'Span.shape' / 'ReplaceWriter.result')
 * @param {string} expected - expectation (human-readable)
 * @param {unknown} actual - actual value (rendered into the message; the raw value hangs off error.actual)
 * @returns {Error}
 */
export function contractViolation(contract, expected, actual) {
  const error = new Error(`契约违规[${contract}]:期望 ${expected};实际 ${describeActual(actual)}`)
  error.code = CONTRACT_VIOLATION
  error.contract = contract
  error.expected = expected
  error.actual = actual
  return error
}

/** Assertion (condition not met → throw a contract violation). */
export function assertContract(condition, contract, expected, actual) {
  if (!condition) throw contractViolation(contract, expected, actual)
  return true
}

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Span shape contract: {start, end, shadowedSeqs} with shadowedSeqs a
 * **position-contiguous run** (first/last === start/end).
 *
 * ⚠️ This does **not assert start <= end**: nodes are in **position order** (not seq
 * monotonic) — a replace marker carries a larger seq yet sits at the position of the
 * shadowed run, so "earlier in position, larger seq" is a legitimate shape.
 * The official `replacementRange` (dsh-session) decides purely by **position**
 * (`indexOf(start) <= indexOf(end)`), regardless of seq magnitude; requiring
 * start <= end would misjudge legitimate spans on real sessions as contract violations
 * (field-observed).
 * What is actually decidable: both ends are nodes on the current surface → the run is
 * position-contiguous → first/last agree (see below).
 */
export function assertSpanShape(span, contract = 'Span.shape') {
  assertContract(isPlainObject(span), contract, 'span 为对象 {start,end,shadowedSeqs}', span)
  assertContract(
    Number.isSafeInteger(span.start) && span.start >= 0,
    contract, 'span.start 为非负安全整数', span.start,
  )
  assertContract(
    Number.isSafeInteger(span.end) && span.end >= 0,
    contract, 'span.end 为非负安全整数', span.end,
  )
  assertContract(
    Array.isArray(span.shadowedSeqs) && span.shadowedSeqs.length > 0,
    contract, 'span.shadowedSeqs 为非空数组', span.shadowedSeqs,
  )
  assertContract(
    span.shadowedSeqs.every((seq) => Number.isSafeInteger(seq) && seq >= 0),
    contract, 'span.shadowedSeqs 元素全为非负安全整数', span.shadowedSeqs,
  )
  assertContract(
    span.shadowedSeqs[0] === span.start && span.shadowedSeqs[span.shadowedSeqs.length - 1] === span.end,
    contract, 'shadowedSeqs 首尾 === span.start/end(位置连续段;seq 数值可非单调)',
    `${span.shadowedSeqs[0]}..${span.shadowedSeqs[span.shadowedSeqs.length - 1]}`,
  )
  return span
}

/**
 * Span-computation result contract: `{ status, span, facts }` —
 * status must be a SPAN_STATUS member; when status ≠ ok, span must be empty
 * (explicit status; no self-contradictory "has a span and reports failure" results).
 */
export function assertSpanResult(result, contract = 'SpanResult.shape') {
  assertContract(isPlainObject(result), contract, '结果为对象 {status, span, facts}', result)
  assertContract(isSpanStatus(result.status), contract, `status ∈ SPAN_STATUS(${Object.values(SPAN_STATUS).join('|')})`, result.status)
  if (result.status === SPAN_STATUS.OK) {
    assertSpanShape(result.span, `${contract}.span`)
  } else {
    assertContract(
      result.span === null || result.span === undefined,
      contract, 'status ≠ ok 时 span 必须为空(null/undefined)', result.span,
    )
  }
  if (result.facts !== undefined) assertSpanFacts(result.facts, `${contract}.facts`)
  return result
}

/** File-snapshot facts contract: {fileMaxSeq, targetSeq} (-1 = unknown/unreadable). */
export function assertSpanFacts(facts, contract = 'SpanFacts.shape') {
  assertContract(isPlainObject(facts), contract, 'facts 为对象 {fileMaxSeq,targetSeq}', facts)
  assertContract(Number.isSafeInteger(facts.fileMaxSeq), contract, 'facts.fileMaxSeq 为安全整数(-1 = 快照不可读)', facts.fileMaxSeq)
  assertContract(Number.isSafeInteger(facts.targetSeq), contract, 'facts.targetSeq 为安全整数(-1 = 快照未含目标)', facts.targetSeq)
  return facts
}

/**
 * Event-list contract (EventReader return value) — **sampled** validation of the
 * minimal generic-event shape: elements must be non-null objects; when a seq is
 * present it must be a number (events without seq, like header frames, are legal).
 * Sampled at head/middle/tail (no O(n) assertions on million-event logs — the cost
 * must be negligible).
 */
export function assertEventListShape(events, contract = 'EventReader.events', { sample = 5 } = {}) {
  assertContract(Array.isArray(events), contract, '事件列表为数组(null = 读取失败,由调用方降级)', events)
  if (events.length === 0) return events
  const positions = new Set([0, events.length - 1, Math.floor(events.length / 2), 1, events.length - 2])
  let checked = 0
  for (const i of positions) {
    if (i < 0 || i >= events.length || checked >= sample) continue
    checked++
    const event = events[i]
    assertContract(isPlainObject(event), contract, `events[${i}] 为非 null 对象(通用事件形态)`, event)
    if (event.seq !== undefined) {
      assertContract(typeof event.seq === 'number' && Number.isSafeInteger(event.seq), contract, `events[${i}].seq 为安全整数(或省略)`, event.seq)
    }
    if (event.type !== undefined) {
      assertContract(typeof event.type === 'string', contract, `events[${i}].type 为字符串(或省略)`, event.type)
    }
  }
  return events
}

/**
 * Event contract for the writer-side **two-segment structure** (ReplaceWriter return
 * value / pre-write rehearsal before anything lands on disk).
 *
 * Why these fields are asserted: "prewrite validation guarantees the marker is legal"
 * is a **claim** — this assertion turns its shape part into a **checked** fact (the
 * two-segment structure: segment 1 audit + segment 2 carrier, each with its own
 * shape):
 * - Segment 1 `compaction/prune`: data is the official exact three-member list (no
 *   optional/opaque) ⇒ one extra member is rejected by the official
 *   `has unexpected member`;
 * - Segment 2 `user/message`: data is likewise an exact four-member list, and the
 *   `surfaceOp` range agrees end-to-end with the shadowed run in `sourceEventSeqs`
 *   (otherwise the replayed surface diverges from the writer — historically exactly
 *   this kind of inconsistency broke session loading).
 *
 * How to read `sourceEventSeqs` (consistent with lib/marker-carrier.js): the first
 * element = the seq of the segment-1 audit event; the shadowed run starts at the
 * **range start** after it ⇒ the endpoint assertion takes "first/last after dropping
 * the audit seq". During rehearsal (segment 1 not yet written, seq unknown) an
 * `auditSeq` placeholder may be passed; the assertion logic is unchanged.
 *
 * @param {object} marker - the segment-2 event (or the rehearsal object)
 * @param {string} contract - assertion context name
 * @param {{runtimeShape?:object, auditSeq?:number}} [opts] - runtimeShape injection
 *   (tests / multi-tree verification); auditSeq = expected audit seq (placeholder
 *   allowed, only used to check the first element's position)
 */
export function assertMarkerShape(marker, contract = 'ReplaceWriter.marker', opts = {}) {
  assertContract(isPlainObject(marker), contract, 'marker 为事件对象', marker)
  assertContract(Number.isSafeInteger(marker.seq) && marker.seq >= 0, contract, 'marker.seq 为非负安全整数', marker.seq)
  assertContract(marker.type === 'user/message', contract, "marker.type === 'user/message'(两段结构的第 2 段载体)", marker.type)
  const data = marker.data
  assertContract(isPlainObject(data), contract, 'marker.data 为对象', data)
  assertContract(
    sameKeySet(data, CARRIER_DATA_KEYS),
    contract,
    `marker.data 键集恰为 {${CARRIER_DATA_KEYS.join(',')}}(官方 user/message 词表,无 optional/opaque)`,
    Object.keys(data).join(','),
  )
  // The carrier's source.kind decides whether it is a "round boundary". Default 'model'
  // (the shadowed run becomes a human-readable line that is not user input, so the round
  // boundary does not shift); **reply rewrite** is the only exception: it replaces the
  // whole round with "original question (verbatim) + new reply", so the carrier must
  // claim real user input ⇒ callers pass opts.sourceKind='user' explicitly, or this round loses its boundary and a later regenerate shadows past it into the previous one.
  const sourceKind = opts.sourceKind ?? CARRIER_SOURCE_KIND
  assertContract(
    isPlainObject(data.source) && data.source.kind === sourceKind,
    contract,
    `marker.data.source.kind === '${sourceKind}'`,
    data.source?.kind,
  )
  assertContract(
    Array.isArray(data.content),
    contract,
    'marker.data.content 为数组(透明 splice 标记使用空数组;禁止注入占位文本)',
    data.content,
  )
  assertContract(isMarkerId(data.id), contract, `marker.data.id 为我方 marker id(前缀 ${MARKER_ID_PREFIXES.join('/')})`, data.id)
  const { start, end, startKey, endKey, shape } = markerSurfaceRange(marker.surfaceOp, contract)
  // Two-way misuse probe: **the shape must match the current runtime**.
  // Basis: session formats have several replace shapes (v0 three keys / v3 different key
  // names), and validating only the key count (=3) without the key-name semantics means
  // a wrong-shape error only surfaces downstream. Hence: this assertion is **strict on
  // the write side** (only the current runtime's shape is ever written; the other
  // format's key names are never pre-written; corpus-wide precedent for the new shape 0/308), while markerSurfaceRange's **parsing** stays lenient (both shapes parse, for reading historical data); the target tree can be injected via opts.runtimeShape (tests / multi-tree verification).
  const rtShape = opts.runtimeShape ?? runtimeSurfaceOpShape()
  assertContract(
    shape === rtShape.shape,
    contract,
    `marker.surfaceOp 形状须与当前运行时一致(${rtShape.shape};SESSION_FORMAT_VERSION=${rtShape.version})`,
    `实际 ${shape}`,
  )
  const seqs = marker.sourceEventSeqs
  assertContract(Array.isArray(seqs) && seqs.length > 0, contract, 'marker.sourceEventSeqs 为非空数组', seqs)
  if (opts.auditSeq !== undefined) {
    assertContract(seqs[0] === opts.auditSeq, contract, 'sourceEventSeqs 首元素 === 第 1 段(审计)事件 seq', seqs[0])
    assertContract(seqs.length >= 2, contract, 'sourceEventSeqs = [审计 seq, …被遮蔽节点](至少 2 项)', seqs)
  }
  // The shadowed run starts at the range start: if the first element is the range start (old shape / no audit reference), counting begins at 0.
  const from = seqs[0] === start ? 0 : 1
  assertContract(
    seqs[from] === start && seqs[seqs.length - 1] === end,
    contract,
    `去掉审计 seq 后 sourceEventSeqs 首尾 === surfaceOp.${startKey}/${endKey}(写入端与重放面一致)`,
    `${seqs[from]}..${seqs[seqs.length - 1]}`,
  )
  assertContract(
    seqs.every((seq) => Number.isSafeInteger(seq) && seq >= 0),
    contract,
    'sourceEventSeqs 元素全为非负安全整数',
    seqs,
  )
  assertContract(
    new Set(seqs).size === seqs.length,
    contract,
    'sourceEventSeqs 无重复项(官方 provenance 拒重复)',
    seqs.length,
  )
  if (opts.auditSeq !== undefined) {
    // The audit event is written after them ⇒ its seq is greater than every shadowed node
    // (official provenance only allows referencing earlier events; equality would also be
    // a duplicate). This also blocks "a span computed by the caller from a stale snapshot" — such a span would treat an event seq that does not exist yet as shadowed.
    const later = seqs.filter((seq) => seq !== opts.auditSeq && seq >= opts.auditSeq)
    assertContract(
      later.length === 0,
      contract,
      `全部被遮蔽节点 seq 早于审计事件 seq ${opts.auditSeq}(官方 provenance 只允许引用更早事件)`,
      later,
    )
  }
  return marker
}

/**
 * Event contract for segment 1 (`compaction/prune`, the log-only audit).
 *
 * Official vocabulary (`dsh-session-format-v0-to-v1`): data has exactly three members,
 * no optional/opaque; semantic constraints = shadowedRange is exactly `{start,end}`
 * and **both earlier than this event's seq**, shadowedSeqs non-empty with first/last
 * === the range endpoints, shadowedTokenCount a non-negative integer.
 * @param {object} audit - the segment-1 event (or the rehearsal object, seq placeholder 0)
 * @param {string} contract
 */
export function assertAuditShape(audit, contract = 'ReplaceWriter.audit') {
  assertContract(isPlainObject(audit), contract, '审计事件为对象', audit)
  assertContract(Number.isSafeInteger(audit.seq) && audit.seq >= 0, contract, '审计事件 seq 为非负安全整数', audit.seq)
  assertContract(audit.type === AUDIT_EVENT_TYPE, contract, `审计事件 type === '${AUDIT_EVENT_TYPE}'(官方 log-only 类型)`, audit.type)
  assertContract(
    audit.surfaceOp === undefined && audit.sourceEventSeqs === undefined,
    contract,
    '审计事件不带 surfaceOp/sourceEventSeqs(该类型非 surface-eligible,运行时直接抛)',
    describeActual({ surfaceOp: audit.surfaceOp, sourceEventSeqs: audit.sourceEventSeqs }),
  )
  const data = audit.data
  assertContract(isPlainObject(data), contract, '审计事件 data 为对象', data)
  assertContract(
    sameKeySet(data, AUDIT_DATA_KEYS),
    contract,
    `审计事件 data 键集恰为 {${AUDIT_DATA_KEYS.join(',')}}(官方词表:无 optional/opaque)`,
    Object.keys(data).join(','),
  )
  const range = data.shadowedRange
  assertContract(
    isPlainObject(range) && sameKeySet(range, ['start', 'end']),
    contract, 'shadowedRange 为精确 {start,end}', range,
  )
  assertContract(
    Number.isSafeInteger(range.start) && range.start >= 0 && Number.isSafeInteger(range.end) && range.end >= 0,
    contract, 'shadowedRange 端点为非负安全整数', `${range.start}..${range.end}`,
  )
  const seqs = data.shadowedSeqs
  assertContract(Array.isArray(seqs) && seqs.length > 0, contract, 'shadowedSeqs 为非空数组', seqs)
  assertContract(
    seqs.every((seq) => Number.isSafeInteger(seq) && seq >= 0),
    contract, 'shadowedSeqs 元素全为非负安全整数', seqs,
  )
  assertContract(
    seqs[0] === range.start && seqs[seqs.length - 1] === range.end,
    contract, 'shadowedSeqs 首尾 === shadowedRange 端点(官方语义约束)',
    `${seqs[0]}..${seqs[seqs.length - 1]}`,
  )
  assertContract(
    new Set(seqs).size === seqs.length,
    contract, 'shadowedSeqs 无重复 seq(官方 seqArray 拒重复)', `${seqs.length} 项/${new Set(seqs).size} 个不同值`,
  )
  assertContract(
    Number.isSafeInteger(data.shadowedTokenCount) && data.shadowedTokenCount >= 0,
    contract, 'shadowedTokenCount 为非负整数', data.shadowedTokenCount,
  )
  return audit
}

/** Whether two key sets are **exactly identical** (order-insensitive). */
function sameKeySet(value, keys) {
  const actual = Object.keys(value)
  if (actual.length !== keys.length) return false
  return keys.every((key) => Object.hasOwn(value, key))
}

/**
 * Range extraction for marker.surfaceOp's **two shapes** (feature detection — do not
 * hard-assert a single shape).
 *
 * - **Runtime 0.1.1-rc.2 (tree v0)**: `{op:'replace', start, end}`
 *   — `isReplaceOp` in `dsh-session/lib/types/surface.js` requires
 *   `Object.keys(op).length === 3`; and
 *   `assertReleasedV0Keys(replacement, ['op','start','end'], [], …)` in
 *   `dsh-session-format-v0-to-v1/lib/index.js` reports `has unexpected member` for
 *   **extra keys**.
 * - **lab 0.1.5 (v3)**: `{op:'replace', startSeq, endSeq}`
 *   — `isReplaceOp` in `surface.js` likewise requires the key count to be **exactly
 *   3**; key names are rewritten by the v2→v3 migration
 *   (`dsh-session-format-v2-to-v3/lib/index.js`).
 *
 * Both trees require **exactly 3 keys** → **mixing is forbidden** (carrying both
 * `start` and `startSeq` is illegal on both sides).
 * This function only decides the shape and extracts the range; it **does not decide
 * which set to write** — that is decided by runtime feature detection.
 *
 * @param op - marker.surfaceOp
 * @param contract - assertion context name
 * @returns {{start:number, end:number, shape:'start/end'|'startSeq/endSeq'}}
 */
/**
 * The current runtime's surfaceOp **shape** (feature detection — do not hardcode).
 *
 * Basis: the official `@deepseek-ai/dsh-session` **exports SESSION_FORMAT_VERSION on
 * both trees** — runtime 0.1.1-rc.2 = `0` (shape `{op,start,end}`); lab 0.1.5 = `3`
 * (shape `{op,startSeq,endSeq}`). Statically importing this constant is safe on both
 * trees (unlike the "removed `decodeStorageRecord`").
 *
 * ⚠️ Why detection: the official v0 tree only checks the key count (=3) and **not the
 * key-name semantics** ⇒ a wrong-shape write only errors downstream
 * (`surface start targets consumed assistant/chunk undefined`) ⇒ a wrong shape fails
 * **silently**.
 *
 * @returns {{shape:'start/end'|'startSeq/endSeq', version:number, startKey:string, endKey:string}}
 */
export function runtimeSurfaceOpShape() {
  let version = 0
  try {
    // Read dynamically so a bundling-time static-resolution failure cannot take everything down (degrades to v0 = this repo's current runtime shape)
    version = Number(SESSION_FORMAT_VERSION ?? 0)
  } catch { version = 0 }
  const v3 = Number.isFinite(version) && version >= 3
  return v3
    ? { shape: 'startSeq/endSeq', version, startKey: 'startSeq', endKey: 'endSeq' }
    : { shape: 'start/end', version, startKey: 'start', endKey: 'end' }
}

export function markerSurfaceRange(op, contract = 'ReplaceWriter.marker') {
  assertContract(
    isPlainObject(op) && op.op === 'replace',
    contract, "marker.surfaceOp = {op:'replace',start,end}(v0)或 {op:'replace',startSeq,endSeq}(v3)", op,
  )
  const keys = Object.keys(op).sort().join(',')
  const isV0Shape = keys === 'end,op,start'
  const isV3Shape = keys === 'endSeq,op,startSeq'
  assertContract(
    isV0Shape || isV3Shape,
    contract,
    "marker.surfaceOp 键集为 {op,start,end}(v0 运行时)或 {op,startSeq,endSeq}(v3 运行时);两棵树均要求键数精确为 3,不得混用",
    keys,
  )
  const start = isV0Shape ? op.start : op.startSeq
  const end = isV0Shape ? op.end : op.endSeq
  // "start 数值可 > end" stays legal on purpose: every producer builds the range from one surface
  // node list (span-semantics spanAt — position-ordered, RANGE mode rejects index > endIndex, and
  // dsh-writer re-checks the live slice against the planned shadowedSeqs before writing), and the
  // 0.3.0 host validates replacement ranges by NODE-INDEX order (indexOf(startSeq) ≤ indexOf(endSeq)
  // in the current fold; session-store/src/surface.ts replacementRange), not by seq value order.
  // A reversed seq-value pair is therefore not something this validator may reject outright.
  assertContract(
    Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= 0,
    contract, 'marker.surfaceOp 区间端点为非负安全整数(位置序,start 数值可 > end)', `${start}..${end}`,
  )
  return {
    start,
    end,
    shape: isV0Shape ? 'start/end' : 'startSeq/endSeq',
    startKey: isV0Shape ? 'start' : 'startSeq',
    endKey: isV0Shape ? 'end' : 'endSeq',
  }
}

/** Adapter assembly contract (both roles must implement their respective methods). */
export function assertAdapterShape(adapter, contract = 'Adapter.shape') {
  assertContract(isPlainObject(adapter), contract, '适配器为对象 {reader, writer}', adapter)
  assertContract(
    isPlainObject(adapter.reader) && typeof adapter.reader.readEvents === 'function',
    contract, 'adapter.reader.readEvents 为函数(EventReader)', adapter.reader,
  )
  assertContract(
    isPlainObject(adapter.writer) && typeof adapter.writer.writeReplace === 'function',
    contract, 'adapter.writer.writeReplace 为函数(ReplaceWriter)', adapter.writer,
  )
  return adapter
}

/**
 * Event-reader interface: provides "all events" per sessionId (durable facts, not an
 * in-memory view).
 * @typedef {Object} EventReader
 * @property {(sessionId: string) => Promise<Array<{seq:number, type:string, turn?:number, data?:object, source?:object}>|null>} readEvents
 *   - returns all events in ascending seq order;
 *   - must read from the persistence layer (files/store), not rely on live memory
 *     (host memory may be sparse/windowed);
 *   - on failure returns null / throws for the caller to fall back (validated at
 *     runtime by assertEventListShape's sampling).
 */

/**
 * Replacement-writer interface: writes a "shadow replacement" onto a session (the
 * model side consumes it).
 * @typedef {Object} ReplaceWriter
 * @property {(sessionId: string, span: {start:number, end:number, shadowedSeqs:number[]}) => Promise<object>} writeReplace
 *   - writes the replacement marker with the platform's mechanism (DSH =
 *     session.append + surfaceOp replace);
 *   - returns the write outcome (marker seq etc.), validated at runtime by
 *     assertMarkerShape.
 */

/**
 * Assemble a "complete adapter": read events + write replacements; the business layer
 * depends on this alone.
 * @param {EventReader} reader
 * @param {ReplaceWriter} writer
 */
export function createAdapter(reader, writer) {
  return assertAdapterShape({ reader, writer }, 'Adapter.assembly')
}

/** Empty adapter (with no platform, the business layer can still run standalone). */
export const NULL_ADAPTER = createAdapter(
  { readEvents: async () => null },
  { writeReplace: async () => null },
)
