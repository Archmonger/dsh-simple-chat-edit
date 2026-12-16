/**
 * dsh-simple-chat-edit — lib/boundary-derive.js
 *
 * READ-SIDE derivation of the boundary digest ("what did this boundary throw
 * away?") for boundaries that have NO stored artifact record.
 *
 * Why this exists (host finding): the digest artifact
 * (`<pluginDataHome()>/dsh-simple-chat-edit/summaries/<sessionId>.jsonl`) is written at
 * OPERATION time and only started shipping with the summary feature, so every
 * boundary that predates it has no record — the read point then rendered one
 * bare line (`Replace / 9-1 16:30 / 2241 messages at this point`) with no content at all.
 * The discarded ORIGINALS are still in the session log, so the digest can be
 * recomputed on read.
 *
 * Authority order: a STORED record always wins. The stored digest was built at
 * operation time, when the replaced window was still on the surface; once
 * compaction removes those events, the log can no longer reproduce it. This
 * module is the fallback, never an override.
 *
 * Pure (no imports beyond two pure siblings, no I/O): the caller passes an
 * `eventAt(seq)` accessor, so the host seam, the HTTP route and the tests all
 * drive the same rule and a test can hand it a plain Map.
 */
import { makeWhat } from './boundary-what.js'
import { classifyBoundaryKind, replacedSeqsOfBoundary } from './version-index.js'
import { carrierTargetSeq } from './marker-carrier.js'

/**
 * Derive one digest record per version that has no stored artifact line.
 *
 * @param {object} input
 * @param {Array<{boundarySeq:number, versionId?:string}>} input.versions - the
 *   boundaries to derive for (normally "our" boundaries only; a host-side
 *   replacement is skipped even if it is passed in).
 * @param {(seq:number)=>object|undefined} input.eventAt - one event by exact seq.
 * @param {(seq:number)=>({seq:number, role:string, text:string}|null)} [input.continuationAt]
 *   read-side lookup of the text this boundary wrote (edit resend / regenerate
 *   reply), including continuations later shadowed by another boundary. Only the
 *   surrounding excerpt is derived here; full text is served by boundaryFullText.
 * @returns {object[]} derived artifact-shaped records (`derived: true`)
 */
/** Which round this entry belongs to (human-readable): carrier event → first event with a turn inside the replaced span → null. */
export function turnOfBoundary(event, spanEvents = []) {
  //
  // To get the turn: check the carrier first, then take the first usable turn in the
  // replaced span. If neither has one, return null (the caller omits the whole section
  // instead of fabricating a "Round ?").
  const usable = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null)
  const own = usable(event?.data?.turn) ?? usable(event?.turn)
  if (own !== null) return own
  for (const spanEvent of spanEvents) {
    const found = usable(spanEvent?.data?.turn) ?? usable(spanEvent?.turn)
    if (found !== null) return found
  }
  return null
}

export function deriveBoundaryRecords({ versions, eventAt, continuationAt = null } = {}) {
  const list = Array.isArray(versions) ? versions : []
  if (typeof eventAt !== 'function') return []
  const out = []
  for (const version of list) {
    const boundarySeq = version?.boundarySeq
    if (!Number.isSafeInteger(boundarySeq)) continue
    const event = eventAt(boundarySeq)
    if (event === undefined || event === null) continue
    const kind = classifyBoundaryKind(event)
    // Host-origin surface replacement (a tool result re-rendered by the host):
    // never a read point of ours, so never given a digest.
    if (kind === 'replace') continue
    // The EXACT removed set: the carrier's own citation minus its audit guide
    // item (never a numeric window — see lib/boundary-tree.js).
    const removed = replacedSeqsOfBoundary(event, null)
    const spanEvents = removed.map((seq) => eventAt(seq)).filter((spanEvent) => spanEvent !== undefined)
    // Round: the carrier itself often has no turn; the replaced span does ⇒ use its
    // turn to tell the user which round "this round's input" belongs to; omit when
    // neither is available (no fabrication).
    const turn = turnOfBoundary(event, spanEvents)
    const continuation = typeof continuationAt === 'function' ? continuationAt(boundarySeq) : null
    const newText = typeof continuation?.text === 'string' ? continuation.text : ''
    const carrierTarget = carrierTargetSeq(event)
    const targetSeq = carrierTarget >= 0 ? carrierTarget : (removed.length > 0 ? removed[0] : null)
    const what = makeWhat({
      op: kind,
      at: event.time,
      spanEvents,
      // The EXACT seq list is passed explicitly: when compaction already ate the
      // originals, `makeWhat` still lists them (role `unknown`, empty excerpt) and
      // reports `replacedMore`, so the row keeps saying "discarded N messages" instead
      // of collapsing to a content-free line.
      replacedSeqs: removed,
      newText,
    })
    out.push({
      boundarySeq,
      turn,
      versionId: typeof version.versionId === 'string' ? version.versionId : `v${boundarySeq}`,
      kind,
      at: typeof event.time === 'number' ? event.time : undefined,
      what,
      // Full, not slimmed: the read-side tree needs membership for the child's
      // own seq AND its continuation seq, which is usually not a boundary seq.
      discardedSeqs: removed,
      discardedCount: removed.length,
      ...(targetSeq !== null ? { targetSeq } : {}),
      ...(continuation ? { continuationSeq: continuation.seq } : {}),
      derived: true,
    })
  }
  return out
}
