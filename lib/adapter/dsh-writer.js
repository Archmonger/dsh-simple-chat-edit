/**
 * dsh-simple-chat-edit — lib/adapter/dsh-writer.js
 *
 * The DSH platform's "shadow writer" (the DSH implementation of ReplaceWriter) — it
 * translates the business intent "shadow these messages" into DSH's **two-segment
 * structure** events (shape truth lives in lib/marker-carrier.js).
 *
 * Abstraction design:
 * edit / undo / branch / skip = generic message-list projection operations; the
 * business layer only expresses "shadow this roundRange".
 * **All DSH translation cost is isolated in this file**:
 * - Segment 1 `compaction/prune` = log-only audit (official vocabulary: data has
 *   exactly three members);
 * - Segment 2 `user/message` + `surfaceOp{op:'replace'}` + full provenance = the
 *   actual shadowing (the only surface-eligible type of the four that can replace an
 *   arbitrary multi-node range);
 * - Linking the two segments: segment 2's `sourceEventSeqs` first element = segment 1's
 *   seq (official precedent `dsh-compaction-basic`: `[startEvent.seq,
 *   summaryEvent.seq, ...shadowedSeqs]`); the direction can only be "segment 2 →
 *   segment 1", and both reference earlier seqs ⇒ **the audit is written first**.
 *
 * Differences from 0.4.x (each backed by measurement/source, see the lib/marker-carrier.js
 * file header):
 * - The carrier moved from `assistant/message` to `user/message` — the former is
 *   structurally out in official v3 (provenance banned / migration edge strips
 *   sourceEventSeqs);
 * - **The three-case turn/step translation is retired wholesale** (it depended on the
 *   step-pairing requirement of `assistant/message`; `user/message` has no such
 *   requirement) ⇒ no more turn/start·step/start·turn/end envelopes, no more
 *   agent-loop counter advancement, and 5 dead functions removed along with them;
 * - `data.editor` no longer lands on disk (the official closed vocabulary has no slot
 *   for it): `targetSeq` is now derived from the range start, `text` is derived on
 *   demand, and the **human-readable text derived from business metadata** comes from
 *   the host-injected derivation surface (see deriveContentText in carrierContentOf);
 * - The redundant `data.shadowedSeqs` is gone — segment 1's `data.shadowedSeqs` is an
 *   official legal member and readers can take it from there (also reachable when top-
 *   level provenance is stripped by the pipeline);
 * - Prewrite assertions became **two-segment**: segment 1's three-member shape +
 *   segment 2's four-member shape (range endpoints taken from first/last after
 *   dropping the audit seq).
 *
 * Zero host-core imports (runs in the dynamic plugin realm); this file is referenced
 * by index.js, dependency direction adapter → host-core (safe); host-core injects this
 * writer through hooks.writeMarker and never imports it back.
 */
import { editorError, editorId, lastModelSource } from '../host-core.js'
// Contract-as-runtime-assertion: cross-layer boundary validation — the span passed in by the business layer
// and the two-segment events written out must both be shape-conformant at the boundary (violation → a
// naming contract-violation, not a carrier that "looks successful on the surface but fails to match on replay").
import { assertContract, assertSpanShape, assertMarkerShape, assertAuditShape, runtimeSurfaceOpShape, contractViolation } from './contract.js'
// The single source of truth for the carrier's shape/wording (pure module, zero imports; inlined together with contract when generating dynamic artifacts).
import { normaliseTurnStep } from '../reply-blocks.js'
import { AUDIT_EVENT_TYPE, CARRIER_EVENT_TYPE, CARRIER_SOURCE_KIND, TRACE_TEXT, AUTOFOLD_HARD_DISABLED, isAutoFoldSource } from '../marker-carrier.js'
// Host event-view compatibility (new host: snapshotEvents/eventAt; old host: events array).
import { sessionEvents, eventAt, nextAppendSeq } from '../host-compat.js'

/**
 * Segment 2's content (the audit trail + explainable carrier).
 *
 * Priority: ① human-readable text given by the caller ② text derived from business
 * metadata by the injected surface ③ the finalized audit-trail wording.
 * content is always **non-empty**: empty content projects to an empty `role:'user'`
 * message that readers misread as "the user sent an empty message" (the finalized
 * shape explicitly rules it out).
 *
 * ② is an **injected surface**, not business logic implemented in this file: the
 * fields and wording of business metadata (structured cards/summaries) belong to the
 * business vocabulary, which the generic writer does not know. The host passes the
 * "business metadata → human-readable text" function in at assembly time (same shape
 * as meter/deriveMessage, see createDshMarkerWriter); a host without that injected
 * surface has no such business data to begin with ⇒ it falls straight through to ③
 * instead of taking a permanently empty branch.
 * @param {object} meta - the writer's business metadata
 * @param {(meta: object) => string} [deriveContentText] - the injected surface (see above)
 * @returns {Array<{type:'text', text:string}>}
 */
export function carrierContentOf(meta, deriveContentText) {
  const blocks = Array.isArray(meta?.content)
    ? meta.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.length > 0)
    : []
  if (blocks.length > 0) return blocks.map((b) => ({ type: 'text', text: b.text }))
  let derived = ''
  try {
    derived = typeof deriveContentText === 'function' ? deriveContentText(meta) : ''
  } catch { derived = '' }
  if (typeof derived === 'string' && derived.length > 0) return [{ type: 'text', text: derived }]
  return [{ type: 'text', text: TRACE_TEXT }]
}

/**
 * Resolve the injected official token-meter service surface.
 *
 * Why **injection** instead of import: this file runs inlined in the dynamic plugin
 * realm (the generator strips imports), where official packages are not loadable; the
 * host (the formal lib/index.js assembly and the dynamic-artifact wrapper) passes in
 * the getter function for `ctx.get('tokenMeter')`.
 * @param {object|Function} [meter] - the service object, or a getter returning it
 * @returns {object|null} the service surface (measure and/or estimateMessage); null when unobtainable
 */
function resolveMeter(meter) {
  let service
  try {
    service = typeof meter === 'function' ? meter() : meter
  } catch { service = undefined }
  if (!service) return null
  const usable = typeof service.measure === 'function' || typeof service.estimateMessage === 'function'
  return usable ? service : null
}

/**
 * Official price **per node**: `Σ meter.estimateMessage(deriveMessage(event))`.
 *
 * Same formula as the official `dsh-compaction-tool-result-pruner` producer
 * (`this.ctx.tokenMeter.estimateMessage(event.data.message)`), and same as the official
 * surface fold's node price (`estimateMessage(deriveEventMessage(event))`).
 * `deriveMessage` is host-injected (the official `@deepseek-ai/dsh-session`
 * `deriveEventMessage`) — the dynamic realm cannot reach it, so that path uses the
 * surface method instead.
 * @returns {{tokens:number, missing:number[]}|null} null = this source is unavailable
 */
function priceByNode({ service, deriveMessage, session, seqs }) {
  if (typeof deriveMessage !== 'function' || typeof service.estimateMessage !== 'function') return null
  // No event view (neither snapshotEvents nor an events array) → this source is unavailable (null, no longer a silent empty).
  const hasEventView = typeof session?.snapshotEvents === 'function' || Array.isArray(session?.events)
  if (!hasEventView) return null
  let tokens = 0
  const missing = []
  for (const seq of seqs) {
    const event = Number.isSafeInteger(seq) ? eventAt(session, seq) : undefined
    let price = null
    if (event !== undefined && event !== null) {
      try {
        const message = deriveMessage(event)
        price = message === null || message === undefined ? 0 : service.estimateMessage(message)
      } catch { price = null }
    }
    if (!Number.isSafeInteger(price) || price < 0) { missing.push(seq); continue }
    tokens += price
  }
  return { tokens, missing }
}

/**
 * Official price **by surface**: the tokens of the shadowed nodes inside
 * `Σ measure(session).nodes`.
 *
 * Same formula as the official `dsh-compaction-basic:544` producer
 * (`selectedNodes.reduce((total, node) => total + node.tokens, 0)`) — it takes exactly
 * the `measure()` surface nodes.
 * @returns {{tokens:number, missing:number[]}|null} null = this source is unavailable
 */
function priceBySurface({ service, session, seqs, log }) {
  if (typeof service.measure !== 'function') return null
  let nodes
  try {
    nodes = service.measure(session)?.nodes
  } catch (error) {
    log(`simple-chat-edit: token-meter measure(session) 失败(${String(error?.message ?? error)});shadow-price 改走逐节点估价`)
    return null
  }
  if (!Array.isArray(nodes)) return null
  const bySeq = new Map()
  for (const node of nodes) if (Number.isSafeInteger(node?.seq)) bySeq.set(node.seq, node)
  let tokens = 0
  const missing = []
  for (const seq of seqs) {
    const node = bySeq.get(seq)
    if (!node || !Number.isSafeInteger(node.tokens) || node.tokens < 0) { missing.push(seq); continue }
    tokens += node.tokens
  }
  return { tokens, missing }
}

/**
 * Segment 1's `shadowedTokenCount` = the **official token price** (shadow price) of the
 * shadowed range.
 *
 * Why not the node count (2026-09 measurement-driven correction): the official
 * `dsh-token-meter` `lib/types/surface-projection.js` arms `compaction/prune` as a
 * shadow-price claim (`{start,end,tokens:shadowedTokenCount}`), and the next surface
 * replace folds by `deltaTokens = this event's estimate − claim.tokens`; both official
 * producers write the **token price** (`dsh-compaction-tool-result-pruner`:
 * `ctx.tokenMeter.estimateMessage(...)`; `dsh-compaction-basic:544`:
 * `selectedNodes.reduce((t,n)=>t+n.tokens,0)`).
 * Writing the node count ⇒ every marker makes surfaceTokens overestimate by
 * "range price − node count", and `surfaceTokens → projectedTokens` feeds the
 * compression-pressure/occupancy ratio ⇒ folds would misfire early.
 *
 * Both sources are official-caliber (per-node / per-surface); both computable yet
 * giving different prices = the business span has diverged from the official current
 * surface (the written claim would not match the official fold) ⇒ log a prominent
 * diagnostic and take the per-node value.
 * When some nodes have no price (holes in the in-memory view / stale surface): **do not
 * invent a price** — the claim covers only the estimable part and a diagnostic line
 * names the seqs that could not be priced (official surfaceTokens will then run high
 * by those nodes' prices).
 *
 * @returns {number} non-negative integer token price
 */
function officialShadowPrice({ service, deriveMessage, session, span, log }) {
  const contract = 'dshAdapter.writeMarker.shadowPrice'
  const seqs = Array.isArray(span.shadowedSeqs) ? span.shadowedSeqs : []
  const byNode = priceByNode({ service, deriveMessage, session, seqs })
  const bySurface = priceBySurface({ service, session, seqs, log })
  const available = [byNode, bySurface].filter(Boolean)
  const complete = available.filter((result) => result.missing.length === 0)
  if (complete.length === 2 && complete[0].tokens !== complete[1].tokens) {
    log(`simple-chat-edit: shadow-price 两条官方口径不一致(逐节点 ${complete[0].tokens} vs 表面 ${complete[1].tokens})—— 业务 span 与官方当前面可能分叉;采逐节点值`)
  }
  // Pick the best: ① a complete source (per-node first — it does not depend on surface accounting) ② the source missing the least
  const chosen = complete[0] ?? [...available].sort((a, b) => a.missing.length - b.missing.length)[0] ?? null
  assertContract(!!chosen, contract, '官方 token-meter 能给出被遮蔽区间的估价(逐节点或表面)', '两条来源都不可用(未注入 meter / 会话不可量)')
  if (chosen.missing.length > 0) {
    log(`simple-chat-edit: shadow-price 降级 —— 被遮蔽节点 seq ${chosen.missing.join(',')} 在当前视图取不到(估不出价);claim 只含可估部分(官方 surfaceTokens 会偏高这些节点的价)`)
  }
  assertContract(Number.isSafeInteger(chosen.tokens) && chosen.tokens >= 0, contract, 'shadow-price 为非负整数', chosen.tokens)
  return chosen.tokens
}

/**
 * Derive the legal V4 turn/step coordinates for a newly appended reply.
 *
 * `assistant/message` carries `turn`/`step` and the host's format-v4
 * relationship scanner requires those coordinates to name the currently open
 * turn and step. The old reply-rewrite path reused the shadowed reply's old
 * (already closed) turn/step and appended the assistant node directly after a
 * `user/message` carrier. That produced a log that saved and folded in memory
 * but failed the next host load with:
 *   "assistant/message does not match an open turn and step".
 *
 * We mirror the host state machine here (the same rules as
 * `dsh-session-format-v3-to-v4/relationships.ts`) and reject a malformed live
 * tail BEFORE writing anything. The returned plan either opens a fresh
 * turn/step or continues an already-open one; a cleanly-open step is closed
 * after the reply, while an incomplete tail with pending tools is preserved
 * (the host explicitly permits incomplete open tails at load time).
 */
function deriveReplyTurnState(session) {
  const events = sessionEvents(session)
  let turn = null
  let step = null
  let nextTurn = 1
  let nextStep = 1
  const pendingTools = new Set()
  const fail = (event, reason) => {
    throw editorError(
      'reply-lifecycle-invalid',
      `Cannot append a rewritten reply: the live log has an invalid turn/step lifecycle at seq ${String(event?.seq)} (${reason}).`,
      { seq: event?.seq, type: event?.type, reason },
    )
  }
  for (const event of events) {
    const data = event?.data
    switch (event?.type) {
      case 'turn/start':
        if (turn !== null || data?.turn !== nextTurn) fail(event, 'turn/start does not open the expected turn')
        turn = nextTurn
        nextStep = 1
        pendingTools.clear()
        break
      case 'turn/end':
        if (turn === null || data?.turn !== turn || step !== null) fail(event, 'turn/end does not match the open turn with no open step')
        if (pendingTools.size > 0) fail(event, `turn/end leaves unresolved tool call ${pendingTools.values().next().value}`)
        turn = null
        nextTurn += 1
        break
      case 'step/start':
        if (turn === null || data?.turn !== turn || step !== null || data?.step !== nextStep) fail(event, 'step/start does not match the open turn and next step')
        step = nextStep
        break
      case 'step/end':
        if (turn === null || step === null || data?.turn !== turn || data?.step !== step) fail(event, 'step/end does not match the open turn and step')
        if (pendingTools.size > 0) fail(event, `step/end leaves unresolved tool call ${pendingTools.values().next().value}`)
        step = null
        nextStep += 1
        break
      case 'assistant/message':
        if (turn === null || step === null || data?.turn !== turn || data?.step !== step) fail(event, 'assistant/message does not match an open turn and step')
        for (const block of Array.isArray(data?.message?.content) ? data.message.content : []) {
          if (block?.type === 'tool-call') pendingTools.add(block.id)
        }
        break
      case 'tool/call':
        if (turn === null || step === null || data?.turn !== turn || data?.step !== step) fail(event, 'tool/call does not match an open turn and step')
        break
      case 'tool/result':
        if (event.surfaceOp !== 'append') {
          if (turn === null) fail(event, 'tool/result is outside an open turn')
        } else {
          if (turn === null || step === null || data?.turn !== turn || data?.step !== step) fail(event, 'tool/result does not match an open turn and step')
          pendingTools.delete(data?.message?.toolCallId)
        }
        break
      default:
        break
    }
  }
  return { turn, step, nextTurn, nextStep, pendingTools }
}

/**
 * Append the turn/step envelope + assistant reply synchronously. Runs from the
 * same synchronous block as the audit+carrier pair so no concurrent append can
 * land between the carrier and its replacement reply.
 */
function appendReplyEvents(session, { replyId, replyContent, model, log }) {
  const state = deriveReplyTurnState(session)
  const openedTurn = state.turn === null
  const openedStep = state.step === null
  const turn = openedTurn ? state.nextTurn : state.turn
  // turn/start resets the host's next-step counter to 1.
  const step = openedTurn ? 1 : (state.step ?? state.nextStep)
  if (!guardDurableAppend(session, log, 'reply')) {
    throw contractViolation('dshAdapter.writeReplyRewrite.turn-boundary', '会话运行中,拒绝持久 append(reply):轮边界外', session?.id)
  }
  if (openedTurn) session.append('turn/start', { turn })
  if (openedStep) session.append('step/start', { turn, step })
  const reply = session.append(
    'assistant/message',
    {
      turn,
      step,
      stream: [],
      message: {
        id: replyId,
        role: 'assistant',
        content: replyContent,
        source: { kind: 'model', provider: model.provider, model: model.model },
      },
    },
    { surfaceOp: 'append' },
  )
  // Close the synthetic exchange when there are no unresolved tool calls. A
  // pre-existing open step with pending calls is left open on purpose: the
  // host permits incomplete tails, but force-closing it would make the log
  // unloadable ("step/end leaves unresolved tool call ...").
  if (state.pendingTools.size === 0) {
    session.append('step/end', { turn, step })
    session.append('turn/end', { turn, reason: { kind: 'end_turn' } })
  }
  return reply
}

/**
 * Create the DSH shadow writer.
 * @param {object} deps
 * @param {Function} [deps.validateMarker] - prewrite validation hook (prewrite-guard).
 * @param {(line: string) => void} [deps.log]
 * @param {object|Function} [deps.meter] - the official token-meter service surface (or a
 *   getter for it); used to price the shadowed range's tokens before segment 1 is
 *   written; when it is entirely unobtainable, **refuse to write** (a claim with the
 *   wrong price silently pollutes the official occupancy caliber — see
 *   officialShadowPrice).
 * @param {Function} [deps.deriveMessage] - the official `deriveEventMessage` (host-
 *   injected): with it, prices come per node without depending on surface accounting;
 *   the dynamic realm without it falls back to the measure method.
 * @param {(meta: object) => string} [deps.deriveContentText] - host-injected: the
 *   derivation surface for **business metadata → segment-2 human-readable text** (side
 *   by side with meter/deriveMessage; the business vocabulary never enters the generic
 *   layer). A host without it (which simply has no structured business data) ⇒ segment
 *   2 falls back to the finalized audit-trail wording and the write proceeds normally.
 */
export function createDshMarkerWriter({ validateMarker, log = () => {}, meter, deriveMessage, deriveContentText } = {}) {
  /**
   * The **shared landing segment** of the two-segment structure (audit + carrier).
   *
   * The caller only provides "the already-translated segment-2 data + surfaceOp shape +
   * source.kind"; this function owns: prewrite shape assertions → business gate (pre)
   * → official token price → pair validation (audit-seq placeholder) → synchronous
   * segment landing (claim and replace adjacent) → pairing reconciliation. Two
   * business paths share it:
   *   · writeMarker — the shadow carrier (source.kind='model', round boundary does not shift);
   *   · writeReplyRewrite — reply rewrite (source.kind='user', keeps the round boundary).
   * With two separate implementations, the two disciplines "the segments must be
   * adjacent" and "validation must happen before any append" would sooner or later
   * hold in only one of them.
   */
  async function writeShadowPair(session, span, meta, opts) {
    const { data, sourceKind } = opts
    // Runtime shape detection (1.2): v0 runtime = {op,start,end}; v3 runtime = {op,startSeq,endSeq}.
    // The official v0 tree only checks the key count (=3), not key-name semantics ⇒ a wrong-shape write
    // surfaces downstream as a misleading error, so the shape is chosen per runtime, not hardcoded (see contract.js runtimeSurfaceOpShape).
    const opShape = opts.opShape ?? runtimeSurfaceOpShape()
    const surfaceOp = opShape.startKey === 'startSeq'
      ? { op: 'replace', startSeq: span.start, endSeq: span.end }
      : { op: 'replace', start: span.start, end: span.end }
    const shadowed = Array.isArray(span.shadowedSeqs) ? span.shadowedSeqs.slice() : []
      // ── Prewrite assertion/validation (all of it before any append) ──
      // The two-segment structure comes **as a pair** (rules = lib/marker-carrier.js shape / :23
      // sourceEventSeqs first element = segment 1's seq / :32 same reading). Any validation that
      // fails only **after** segment 1 has landed leaves an orphan audit line (live-fire:
      // seq 26032/26033 — the official shadow-price claim left unconsumed ⇒ contextPressure.surfaceTokens drift).
      // So the full contract validation is moved **forward**: the audit segment is synthesized into the event table at the position where it will be written, and validated together with the carrier.
      // seq is the only field that cannot be known in advance: the envelope handed to validateMarker **carries no seq**
      // — `createPreWriter.validateAppend` assigns nextSeq only when `candidate.seq === undefined`;
      // carrying a forged seq (historically hardcoded 0) is judged E2/S6/S8 (see the marker-append-seq tests).
      // `assertMarkerShape` still uses a **shape copy** with `seq: 0` (it only requires seq to be a non-negative safe integer).
      const carrierEnvelope = (seqs) => ({ type: CARRIER_EVENT_TYPE, data, surfaceOp, sourceEventSeqs: seqs })
      const withShapeSeq = (envelope) => ({ seq: 0, ...envelope })
      const preview = carrierEnvelope(shadowed.slice())
      assertMarkerShape(withShapeSeq(preview), 'dshAdapter.writeShadowPair.marker(preview)', { runtimeShape: opShape, sourceKind })
      // The prewrite validation hook has three states (see prewrite-guard):
      //   pre  = before landing, run only the business gate (rollback magnitude etc., seq-independent) ⇒ on rejection, **zero writes**;
      //   pair = run full contract validation over the **planned two segments** (audit + carrier) as a whole ⇒ on rejection, **zero writes**;
      //   post = compatibility shape for old callers where "segment 1 has already landed" (no longer used by this writer).
      // The business gate runs before "taking the token price": a business-rejection error code must not be covered by an internal error in the pricing path.
      if (typeof validateMarker === 'function') {
        await validateMarker(session, preview, {
          phase: 'pre',
          explicitUserTarget: meta?.explicitUserTarget === true,
          confirmLargeSpan: meta?.confirmLargeSpan === true,
        })
      }
      // Segment 1's shadowedTokenCount = the **official token price** (not the node count): the official fold consumes it as a
      // shadow-price claim (see officialShadowPrice). With the official meter entirely unobtainable, **refuse to write**
      // — inventing a price silently pollutes surfaceTokens (an input to compression pressure/occupancy), which is more dangerous than refusing.
      const meterService = resolveMeter(meter)
      if (!meterService) {
        throw contractViolation(
          'dshAdapter.writeMarker.meter',
          '宿主提供官方 token-meter 服务面(用于 shadow-price claim 的令牌价)',
          'undefined(未注入,或该宿主无 tokenMeter 服务)',
        )
      }
      const shadowedTokenCount = officialShadowPrice({ service: meterService, deriveMessage, session, span, log })
      const auditData = {
        shadowedRange: { start: span.start, end: span.end },
        shadowedSeqs: shadowed.slice(),
        shadowedTokenCount,
      }
      // ① Segment 1: the official vocabulary fixes `compaction/prune`'s data at exactly three members
      //    (no optional/opaque) ⇒ any shape non-conformity is intercepted before hitting disk.
      assertAuditShape({ seq: 0, type: AUDIT_EVENT_TYPE, data: auditData }, 'dshAdapter.writeMarker.audit(preview)')
      // ── Pair validation: the two segments as a whole, before any append ──────────────────────────
      // The planned audit seq = the current append position; after validation, **recheck synchronously** (no await between here and appendAudit),
      // rerunning validation when a concurrent append has invalidated the expectation; repeated drift errors out with zero writes (no orphans left).
      let plannedAuditSeq = nextAppendSeq(session)
      let pairValidated = typeof validateMarker !== 'function'
      for (let attempt = 0; attempt < 3 && !pairValidated; attempt++) {
        const pairEnvelope = carrierEnvelope([plannedAuditSeq, ...shadowed])
        assertMarkerShape(withShapeSeq(pairEnvelope), 'dshAdapter.writeShadowPair.marker(pair)', { runtimeShape: opShape, auditSeq: plannedAuditSeq, sourceKind })
        let stale = false
        try {
          await validateMarker(session, pairEnvelope, {
            phase: 'pair',
            audit: auditData,
            auditSeq: plannedAuditSeq,
            explicitUserTarget: meta?.explicitUserTarget === true,
            confirmLargeSpan: meta?.confirmLargeSpan === true,
          })
        } catch (error) {
          // A concurrent append during validation makes the guard report stale
          // pair coordinates. That is a retryable race, not a contract
          // rejection: re-read the live tail and re-plan the pair envelope.
          const pairStale = error?.code === 'marker-pair-race'
            || (error?.code === 'marker-rejected' && /Pair validation is stale/i.test(String(error?.message ?? '')))
          if (!pairStale) throw error
          stale = true
        }
        const live = nextAppendSeq(session)
        if (stale) {
          plannedAuditSeq = live
          continue
        }
        if (live === plannedAuditSeq) pairValidated = true
        else plannedAuditSeq = live
      }
      if (!pairValidated) {
        throw editorError(
          'marker-pair-race',
          'Concurrent appends kept moving the log tail while validating the two-segment marker; nothing was written. Retry.',
        )
      }
      // ── Synchronous segment: audit + carrier, no await in between ────────────────────────────
      // Synchronously verify against the live surface BEFORE writing Segment 1:
      // 1. span.start..span.end must still be a contiguous slice matching `shadowed` verbatim
      //    (prevents writing an orphan audit or a carrier whose surfaceOp covers different nodes
      //    than sourceEventSeqs if the surface shifted during async validation);
      // 2. node 0 when it is a `system/message` cannot be replaced by a `user/message` carrier
      //    (host foldSurface throws on reopen).
      const liveNodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : null
      if (liveNodes === null || liveNodes.length === 0) {
        throw editorError(
          'span-drift',
          `Live surface view is unavailable or empty; cannot verify range [${span.start}..${span.end}]; nothing was written.`,
        )
      }
      const startPos = liveNodes.indexOf(span.start)
      const endPos = liveNodes.indexOf(span.end)
      if (startPos === -1 || endPos === -1 || endPos < startPos) {
        throw editorError(
          'span-drift',
          `Live surface no longer contains contiguous range [${span.start}..${span.end}]; nothing was written.`,
        )
      }
      const liveSlice = liveNodes.slice(startPos, endPos + 1)
      if (liveSlice.length !== shadowed.length || liveSlice.some((s, i) => s !== shadowed[i])) {
        throw editorError(
          'span-drift',
          `Live surface slice [${span.start}..${span.end}] (${liveSlice.length} nodes) drifted from planned shadowedSeqs (${shadowed.length} nodes); nothing was written.`,
        )
      }
      if (startPos === 0 && eventAt(session, liveNodes[0])?.type === 'system/message') {
        throw editorError(
          'protected-system-head',
          'Cannot replace the session system prompt at surface node 0 with a user/message marker.',
        )
      }
      // The official shadow-price protocol requires the claim and the replace to be **adjacent** (surface-projection:
      // "producers append the metering event and the replacement synchronously
      // adjacent, so a surviving claim always prices the very next event"). The old flow had a post-validation await
      // between the two segments ⇒ a concurrent append could displace the claim; now all validation is moved forward and
      // both segments land inside the same synchronous segment, so adjacency holds structurally (rearmClaim is only a fallback).
      const auditSeq = appendAudit(session, auditData, log)
      if (auditSeq !== plannedAuditSeq) {
        throw editorError(
          'marker-pair-race',
          `Audit segment landed at seq ${auditSeq} but the two-segment marker was validated at ${plannedAuditSeq}; nothing further was written. Retry.`,
        )
      }
      const reArmed = rearmClaim(session, span, auditSeq, shadowedTokenCount, log)
      const finalAuditSeq = reArmed === auditSeq ? auditSeq : reArmed
      if (finalAuditSeq !== auditSeq) {
        log(`simple-chat-edit: 已重挂审计段 seq ${finalAuditSeq}(并发顶掉;旧段留在日志里,log-only,不遮蔽任何节点)`)
      }
      // Segment 2 lands (first element = audit seq, followed by every shadowed node).
      if (!guardDurableAppend(session, log, 'carrier')) throw contractViolation('dshAdapter.writeMarker.turn-boundary', '会话运行中,拒绝持久 append(carrier):轮边界外', session?.id)
      if (typeof opts.afterCarrier === 'function' && !guardDurableAppend(session, log, 'reply')) {
        throw contractViolation('dshAdapter.writeReplyRewrite.turn-boundary', '会话运行中,拒绝持久 append(reply):轮边界外', session?.id)
      }
      const carrier = session.append(CARRIER_EVENT_TYPE, data, { surfaceOp, sourceEventSeqs: [finalAuditSeq, ...shadowed] })
      // ── Post-write reconciliation: the two segments are paired (rules: lib/marker-carrier.js/:32) ──
      assertPairing(session, finalAuditSeq, carrier)
      if (typeof opts.afterCarrier === 'function') opts.afterCarrier(carrier)
      return carrier
  }

  return {
    /**
     * Write a "shadow carrier" (two-segment structure): translate the business intent (shadow span) into DSH event shape.
     * @param {object} session - the DSH Session instance.
     * @param {{start:number, end:number, shadowedSeqs:number[]}} span - the shadow range (computed by the business layer).
     * @param {{op:string, targetSeq:number, originalText:string, content?:Array}} meta - business metadata.
     * @returns {Promise<object>} the segment-2 event (the caller reads seq/surfaceOp).
     */
    async writeMarker(session, span, meta) {
      // ── Auto-collapse is off by default (the bottom-most gate; requires explicit enablement) ─────────────────────────
      // The decision converges in marker-carrier.isAutoFoldSource (op='fold' and not declared user-initiated);
      // AUTOFOLD_HARD_DISABLED=true ⇒ refuse to write and return an explicit error code, zero landing (neither the audit segment
      // nor the carrier segment is written). The refusal leaves one verifiable log line: through the injected host logger
      // (console.log never reaches host logs, so troubleshooting would find no evidence). Manual recall / edit /
      // regenerate and user-explicit folds (userInitiated) are unaffected.
      if (AUTOFOLD_HARD_DISABLED && isAutoFoldSource(meta)) {
        log(`simple-chat-edit: HARD-BLOCK 拒写自动触发的折叠 marker(AUTOFOLD_HARD_DISABLED=true):op=${String(meta?.op ?? '')} session=${String(session?.id ?? '')} targetSeq=${String(meta?.targetSeq ?? '')} span=${String(span?.start ?? '?')}..${String(span?.end ?? '?')} — 零写入`)
        throw editorError('autofold-hard-disabled', '自动触发的折叠默认关闭(AUTOFOLD_HARD_DISABLED=true):本次 marker 零落盘;手动编辑/撤回与用户显式折叠不受影响。')
      }
      // Contract boundary: business layer → adapter. A non-conformant span (empty/inverted/non-contiguous) errors out here immediately
      // and never enters shape translation — otherwise a carrier with inconsistent surfaceOp and sourceEventSeqs
      // would be written (the shadow range on the session surface diverges from the log record; historically exactly this kind of inconsistency caused load failures/edit deadlocks).
      assertSpanShape(span, 'dshAdapter.writeMarker.span')
      const op = String(meta?.op ?? '')
      const targetSeq = Number(meta?.targetSeq)
      const model = lastModelSource(session)
      if (!model) {
        throw editorError(
          'no-model-header',
          'This session has no model header yet; send at least one message before recalling or editing.',
        )
      }
      // Business provenance (targetSeq dropped together with editor; readers derive it from the range start): the reader's derived value
      // is the range start, so **business target ≠ range start** is logged as a diagnostic (the old guard only blocked
      // "outside the range"; "inside the range but not the start" would write a provenance value the reader cannot reconstruct — 2026-09,
      // with targetSeq=2 / span.start=0 the old guard logged nothing and silently misplaced). Log only, do not throw: on real markers
      // observed (203/203) the two are equal, while synthetic samples show they are theoretically separable — the deviation must be visible
      // without blocking legitimate operations.
      if (Number.isSafeInteger(targetSeq) && targetSeq >= 0 && targetSeq !== span.start) {
        log(`simple-chat-edit: marker targetSeq ${targetSeq} ≠ 被遮蔽区间起点 ${span.start}(读端按区间起点派生 ⇒ 该溯源值无法由载体还原;区间 ${span.start}..${span.end})`)
      }
      const data = {
        role: 'user',
        id: editorId(op),
        content: carrierContentOf(meta, deriveContentText),
        // Round-boundary guard: the round-boundary predicate only accepts source.kind === 'user'. The carrier writes 'model'
        // (the official messageSourceValue only requires provider/model to be non-empty strings for model, role-independent;
        //  v2→v3's SOURCE_KINDS also includes 'model') — writing 'user' would be taken as real user input
        // and split/exchange rounds, shifting the whole shadowed run, with the official side not intercepting.
        source: { kind: CARRIER_SOURCE_KIND, provider: model.provider, model: model.model },
      }
      return writeShadowPair(session, span, meta, { data, sourceKind: CARRIER_SOURCE_KIND })
    },

    /**
     * **Reply rewrite** (the true shape of rewrite + resend) — two-segment shadowing + one new reply.
     *
     * Why not "replace assistant/message in place": the kernel explicitly rejects it
     * (`assistant/message embeds its source stream and cannot carry sourceEventSeqs`),
     * and replace must list **every** shadowed node. So there is only one way to truly remove the old reply
     * from the model surface: replace the whole round (original question + old reply + every step of that round) with
     *   ① one `user/message` carrier = **the original question verbatim** (source.kind='user' ⇒ this round
     *      remains a real user round and the round boundary does not shift; otherwise a later regenerate would shadow past it into the previous round);
     *   ② immediately followed by an appended new `assistant/message` = the block the user kept/rewrote.
     *
     * Kernel constraint (the load path's `assertAssistantSettlementShape` + V4 relationships):
     * `assistant/message` must carry `turn`/`step` matching an OPEN turn and step, plus a `stream`
     * array. The old reply's coordinates are already closed by the time rewrite runs, so this
     * writer opens a fresh legal turn/step (or continues an open one), appends the reply inside it,
     * and closes the synthetic step/turn when no unresolved tool calls block closing. `stream` is
     * empty: the content lives in `message.content`, and the old stream does not belong to this reply.
     *
     * @param {object} session
     * @param {{start:number, end:number, shadowedSeqs:number[]}} span - the whole-round range
     * @param {{op:string, promptContent:Array, replyContent:Array, replyId:string,
     *          turn:number, step:number, confirmLargeSpan?:boolean}} meta - turn/step are legacy
     *          compatibility fields; legal coordinates are derived from the live log tail.
     * @returns {Promise<{carrier:object, reply:object}>}
     */
    async writeReplyRewrite(session, span, meta) {
      assertSpanShape(span, 'dshAdapter.writeReplyRewrite.span')
      const model = lastModelSource(session)
      if (!model) {
        throw editorError(
          'no-model-header',
          'This session has no model header yet; send at least one message before rewriting a reply.',
        )
      }
      const promptContent = Array.isArray(meta?.promptContent) ? meta.promptContent : []
      if (promptContent.length === 0) {
        throw editorError('bad-request', 'writeReplyRewrite needs the round-start prompt content (non-empty).')
      }
      const replyContent = Array.isArray(meta?.replyContent) ? meta.replyContent : []
      if (replyContent.length === 0) {
        throw editorError('bad-request', 'writeReplyRewrite needs non-empty reply content.')
      }
      if (replyContent.some((block) => block?.type === 'tool-call')) {
        throw editorError(
          'bad-request',
          'writeReplyRewrite cannot carry a tool-call block: its tool call/result lifecycle was shadowed with the old round and keeping the call would leave an unresolved tool.',
        )
      }
      const turn = normaliseTurnStep(meta?.turn)
      const step = normaliseTurnStep(meta?.step)
      if (turn === null || step === null) {
        throw editorError('bad-request', 'writeReplyRewrite needs the round turn/step (non-negative integers).')
      }
      // Fail fast before any write if the live tail is not a legal V4
      // lifecycle; the actual coordinates are re-derived synchronously after
      // the carrier lands so concurrent appends can never make them stale.
      deriveReplyTurnState(session)
      const replyId = typeof meta?.replyId === 'string' && meta.replyId.length > 0
        ? meta.replyId
        : `reply-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
      const data = {
        role: 'user',
        id: editorId('reply-rewrite'),
        content: promptContent,
        // The **only exception** to the round-boundary guard: reply rewrite replaces the whole round with "original question + new reply", and the carrier is
        // that question ⇒ it must claim to be real user input, or this round loses its round boundary.
        source: { kind: 'user' },
      }
      let reply = null
      const carrier = await writeShadowPair(session, span, meta, {
        data,
        sourceKind: 'user',
        afterCarrier: () => {
          reply = appendReplyEvents(session, { replyId, replyContent, model, log })
        },
      })
      if (reply === null) {
        throw contractViolation('dshAdapter.writeReplyRewrite.reply', 'assistant reply must be appended synchronously after its carrier', null)
      }
      return { carrier, reply }
    },

    /**
     * **Single-segment append** write of an "original-text reclaim" copy — semantics = append a readable copy/recovery marker
     * (host-core's `reclaim` op goes through here; the op segment is written with meta.op, currently = 'reclaim').
     *
     * Why a single-segment append instead of a two-segment replace carrier (point by point):
     *   ① The reclaim output is "a readable copy of the withdrawn original"; it only **adds** one human-readable line; a two-segment
     *      replace carrier would move a range off the model surface — the opposite direction (that is shadowing, not reclaiming);
     *   ② **The paired audit is not bypassed, it is inapplicable**: the two-segment path's pairing discipline (segment 1
     *      `compaction/prune` = shadow-price claim, paired adjacently with segment 2, see writeMarker
     *      and assertPairing) is preserved as-is; this path writes no claim at all — the reclaim copy shadows no
     *      node, and writing a claim would leave an orphan audit line nobody consumes (a shape seen in real sessions).
     *      A single-segment append has no segment 1 ⇒ no "half pair" to speak of;
     *   ③ The auto-collapse-off-by-default gate (AUTOFOLD_HARD_DISABLED + isAutoFoldSource) only checks
     *      `op === 'fold'`: this write's op is reclaim, which does not land on that gate; that gate's code stays untouched;
     *   ④ Before writing it passes the injected `validateMarker` (prewrite-guard full contract validation, the envelope carries no
     *      seq — same rule as the unhide cancel marker), sharing one validation chain with marker writes;
     *   ⑤ Zero changes to existing lines: append-only, the canonical record (shadowed original + two-segment marker) does not move one byte.
     *
     * Shape (the same carrier form as the unhide cancel marker: single-segment `user/message` + `surfaceOp:'append'`):
     *   data = { role, id, op, restores, sourceSeqs, content, source } — the four-member official
     *   vocabulary + business members (the kernel message-shape validation only checks id/role/source/content; extra members are legal).
     *   `source.kind = 'model'`: the round-boundary predicate only accepts kind==='user'; writing 'user' would be taken as
     *   real user input, splitting and exchanging rounds (marker-carrier file header, "round boundary").
     */
    async writeRestoreCopy(session, meta) {
      const op = String(meta?.op ?? '')
      // fold is carried by the two-segment path; this write only carries reclaim-type single-segment copies (fail-closed: missing op / op='fold' are all refused).
      if (op === '' || op === 'fold') {
        throw editorError('bad-request', `writeRestoreCopy 只写回收类单段副本,op 必为非 fold 的业务 op(收到 ${JSON.stringify(meta?.op ?? null)})`)
      }
      const content = Array.isArray(meta?.content)
        ? meta.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.length > 0)
        : []
      if (content.length === 0) {
        throw editorError('bad-request', 'writeRestoreCopy 需要非空 content(回收副本即可读原文;空 content 会投影成空消息)')
      }
      const model = lastModelSource(session)
      if (!model) {
        throw editorError(
          'no-model-header',
          'This session has no model header yet; send at least one message before reclaiming a recall.',
        )
      }
      const data = {
        role: 'user',
        id: editorId(op),
        op,
        ...(Number.isSafeInteger(meta?.restores) && meta.restores >= 0 ? { restores: meta.restores } : {}),
        ...(Array.isArray(meta?.sourceSeqs)
          ? { sourceSeqs: meta.sourceSeqs.filter((s) => Number.isSafeInteger(s)) }
          : {}),
        content: carrierContentOf(meta, deriveContentText),
        source: { kind: CARRIER_SOURCE_KIND, provider: model.provider, model: model.model },
      }
      const envelope = { type: CARRIER_EVENT_TYPE, data, surfaceOp: 'append' }
      if (typeof validateMarker === 'function') {
        await validateMarker(session, envelope)
      }
      if (!guardDurableAppend(session, log, 'restore-copy')) {
        throw contractViolation('dshAdapter.writeRestoreCopy.turn-boundary', '会话运行中,拒绝持久 append(restore-copy):轮边界外', session?.id)
      }
      return session.append(CARRIER_EVENT_TYPE, data, { surfaceOp: 'append' })
    },
  }
}


// ⑤ Runtime guardrail (the second one): session running ⇒ refuse durable appends (fail-loud to the caller, fail-soft to the user),
// counted into writerStats().appendRefused, with log dedup (at most one line per 5 occurrences of the same cause).
let appendRefused = 0
const refusedLogged = new Map()
export function writerStats() { return { appendRefused } }
export function guardDurableAppend(session, log, where) {
  if (session?.isRunning !== true) return true
  appendRefused += 1
  const n = (refusedLogged.get(where) ?? 0) + 1
  refusedLogged.set(where, n)
  if (typeof log === 'function' && (n === 1 || n % 5 === 0)) log(`simple-chat-edit: 拒绝持久 append(${where})第 ${n} 次:会话运行中(轮边界外)`)
  return false
}

/** Write segment 1 (the audit event) and return its seq (throws when invalid). */
function appendAudit(session, auditData, log) {
  if (!guardDurableAppend(session, log, 'audit')) throw contractViolation('dshAdapter.writeMarker.turn-boundary', '会话运行中,拒绝持久 append(audit):轮边界外', session?.id)
  const auditEvent = session.append(AUDIT_EVENT_TYPE, auditData)
  const auditSeq = Number(auditEvent?.seq)
  if (!Number.isSafeInteger(auditSeq) || auditSeq < 0) {
    throw contractViolation('dshAdapter.writeMarker.auditSeq', 'append 返回的审计事件 seq 为非负安全整数', auditEvent?.seq)
  }
  return auditSeq
}

/** The seq of the log-tail event (null when the session object has no events view ⇒ skip the adjacency recheck). */
function tailSeqOf(session) {
  const events = sessionEvents(session)
  if (!Array.isArray(events) || events.length === 0) return null
  const last = events[events.length - 1]
  return Number.isSafeInteger(last?.seq) ? last.seq : null
}

/**
 * Recheck the adjacency of claim and replace (see the writeMarker notes above): when not satisfied, re-arm the audit segment.
 * @returns {number} the audit seq segment 2 should reference (the original value when adjacent)
 */
function rearmClaim(session, span, auditSeq, shadowedTokenCount, log) {
  const tail = tailSeqOf(session)
  if (tail === null || tail === auditSeq) return auditSeq
  log(`simple-chat-edit: shadow-price claim(审计段 seq ${auditSeq})被并发事件 seq ${tail} 顶掉 ⇒ 重挂 claim;旧审计段留在日志里(log-only,不遮蔽任何节点)`)
  return appendAudit(session, {
    shadowedRange: { start: span.start, end: span.end },
    shadowedSeqs: Array.isArray(span.shadowedSeqs) ? span.shadowedSeqs.slice() : [],
    shadowedTokenCount,
  })
}

/**
 * Post-write reconciliation: segment 2 and segment 1 are **paired**.
 *
 * The rules come from the contract itself (`lib/marker-carrier.js`):
 *   - `:15` shape = segment 1 written first, segment 2 after, both referencing earlier seqs;
 *   - `:23` segment 2's `sourceEventSeqs = [<segment-1 seq>, …every shadowed node]`;
 *   - `:32` linking reading (rule): segment 2's `sourceEventSeqs` **first element = segment 1's seq**.
 * Not satisfied ⇒ explicit failure (marker-pair-unpaired); never a silent half-written result.
 * @param {object} session
 * @param {number} auditSeq - segment 1 (audit) seq
 * @param {object} carrier - the segment-2 (carrier) event
 */
function assertPairing(session, auditSeq, carrier) {
  const auditEvent = eventAt(session, auditSeq)
  const first = Array.isArray(carrier?.sourceEventSeqs) ? carrier.sourceEventSeqs[0] : undefined
  const paired = first === auditSeq
    && Number.isSafeInteger(carrier?.seq)
    && carrier.seq === auditSeq + 1
    && auditEvent?.type === AUDIT_EVENT_TYPE
  if (!paired) {
    throw editorError(
      'marker-pair-unpaired',
      `Marker segments are not paired: carrier.seq=${String(carrier?.seq)} sourceEventSeqs[0]=${String(first)} audit seq=${auditSeq} (event type=${String(auditEvent?.type ?? 'missing')}). An orphan audit segment may remain in the log () — do not ignore.`,
    )
  }
}
