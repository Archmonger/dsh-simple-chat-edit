/**
 * dsh-simple-chat-edit — lib/boundary-tree.js
 *
 * The read-point outline forest: each boundary is attached to the boundary
 * whose continuation it operated on. Derived from our own boundary artifact
 * (one record per boundary, each carrying `discardedSeqs` — the exact surface
 * nodes that operation removed), so the client can render a real edit history
 * tree without touching the projection wire.
 *
 * RULE:
 *   parent(B) = the nearest EARLIER boundary A whose continuationSeq is
 *   B's origin target (B.targetSeq, or the first seq of B.discardedSeqs when
 *   the full set is stored).
 *
 * Why origin-based (and not discarded-set containment): an edit's discarded
 * set starts at the message it replaced. When an edit E1 produced a resend S1
 * and a later edit E2 replaced S1, E2's set CONTAINS S1 — containment would
 * make E2 the parent (newer => root) and E1 its child, showing every fresh edit
 * as a new root and reversing the history. Origin-based attachment makes E2 a
 * child of E1: the node E2 originated from. Editing the same resend twice
 * creates siblings under E1, not a chain.
 *
 * Causality is enforced (A.seq < B.seq), so corrupted/crafted artifacts can
 * never create cycles. Records may carry a slimmed `discardedSeqs` (boundary
 * seqs only, see lib/versioning.js); `targetSeq` preserves the origin across
 * slimming and `discardedCount` keeps the exact |S|.
 *
 * Zero imports (pure): the host, the route and the tests all share one rule.
 */

/** Parse one record's discarded seqs as an ordered list (invalid entries dropped). */
function discardedSeqsOf(record) {
  const raw = record?.discardedSeqs
  if (!Array.isArray(raw)) return null
  const out = []
  for (const seq of raw) {
    if (Number.isSafeInteger(seq) && seq >= 0) out.push(seq)
  }
  return out
}

/** Exact `|S|`: the stored `discardedCount` when present, else the ordered list's size. */
function discardedCountOf(record, seqs) {
  return Number.isSafeInteger(record?.discardedCount) && record.discardedCount >= 0 ? record.discardedCount : seqs.length
}

/**
 * Build the outline forest from artifact records.
 *
 * @param {object[]} records - artifact lines ({ boundarySeq, discardedSeqs, targetSeq?, continuationSeq?, ... })
 * @returns {{
 *   tree: Record<string, {parent:number|null, children:number[], discardedCount:number}>,
 *   maxDepth: number,
 *   withChildren: number,
 *   nodes: number
 * } | null} null when no record carries a usable `discardedSeqs`
 *   (old artifacts, or a session that never recorded one) — the caller then
 *   OMITS the field and the client falls back to a flat list.
 */
export function boundaryTreeOf(records) {
  if (!Array.isArray(records)) return null
  // Latest record wins per boundary (the artifact is append-only).
  const latest = new Map()
  for (const record of records) {
    if (!Number.isSafeInteger(record?.boundarySeq) || record.boundarySeq < 0) continue
    latest.set(record.boundarySeq, record)
  }
  const entries = []
  for (const [seq, record] of latest) {
    const discarded = discardedSeqsOf(record)
    if (discarded === null) continue
    const count = discardedCountOf(record, discarded)
    const completeDiscardList = discarded.length === count
    const targetSeq = Number.isSafeInteger(record.targetSeq) && record.targetSeq >= 0
      ? record.targetSeq
      // A slimmed legacy record kept only boundary seqs; its first element is
      // not trustworthy as the origin. Leave it as a root rather than inventing
      // a wrong parent.
      : (completeDiscardList && discarded.length > 0 ? discarded[0] : null)
    const continuationSeq = Number.isSafeInteger(record.continuationSeq) && record.continuationSeq >= 0
      ? record.continuationSeq
      : null
    entries.push({
      seq,
      set: new Set(discarded),
      discarded,
      count,
      targetSeq,
      continuationSeq,
    })
  }
  if (entries.length === 0) return null

  // Continuations are unique in real data; group by the seq they created so a
  // corrupted artifact repeating one still resolves deterministically (nearest
  // earlier producer wins).
  const producersByContinuation = new Map()
  for (const entry of entries) {
    if (entry.continuationSeq === null) continue
    const list = producersByContinuation.get(entry.continuationSeq) ?? []
    list.push(entry)
    producersByContinuation.set(entry.continuationSeq, list)
  }

  const childrenBySeq = new Map(entries.map((entry) => [entry.seq, []]))
  const parentBySeq = new Map()
  for (const child of entries) {
    let parent = null
    if (child.targetSeq !== null) {
      for (const candidate of producersByContinuation.get(child.targetSeq) ?? []) {
        // Causality invariant: the origin boundary must strictly predate the child.
        if (candidate.seq < child.seq && (parent === null || candidate.seq > parent.seq)) parent = candidate
      }
    }
    parentBySeq.set(child.seq, parent === null ? null : parent.seq)
    if (parent !== null) childrenBySeq.get(parent.seq).push(child.seq)
  }

  const tree = {}
  for (const entry of entries) {
    tree[String(entry.seq)] = {
      parent: parentBySeq.get(entry.seq) ?? null,
      children: (childrenBySeq.get(entry.seq) ?? []).slice().sort((a, b) => a - b),
      discardedCount: entry.count,
    }
  }

  // Iterative depth pass. Parents always have strictly smaller seqs than their
  // children, so ascending-seq order resolves every parent before its child
  // (no recursion, no spread-argument blowup, no cycle risk).
  const depthMemo = new Map()
  const ordered = entries.map((entry) => entry.seq).sort((a, b) => a - b)
  for (const seq of ordered) {
    const parent = parentBySeq.get(seq)
    const depth = parent === null || parent === undefined ? 0 : (depthMemo.get(parent) ?? 0) + 1
    depthMemo.set(seq, depth)
  }
  let maxDepth = 0
  let withChildren = 0
  for (const entry of entries) {
    maxDepth = Math.max(maxDepth, depthMemo.get(entry.seq) ?? 0)
    if ((childrenBySeq.get(entry.seq) ?? []).length > 0) withChildren += 1
  }
  return { tree, maxDepth, withChildren, nodes: entries.length }
}
