/**
 * dsh-simple-chat-edit — lib/boundary-tree.js
 *
 * The read-point outline forest: "which change landed inside which discarded
 * set". Derived from our own boundary artifact (one record per boundary, each
 * carrying `discardedSeqs` — the exact surface nodes that operation removed),
 * so the client can indent nested branches without touching the projection wire.
 *
 * RULE (frozen corrected by measurement; DO NOT change back to set
 * inclusion):
 *   parent(C) = the boundary B whose discarded set CONTAINS C's own event seq
 *   (or, when C is an edit whose own resend was re-edited, C's continuation
 *   seq), choosing the SMALLEST such |S(B)|.
 *
 * The continuation case is real and was previously missed: in a 4-edit session
 * C (#8791) was no longer on the surface when B (#8831) ran, because B's quoted
 * span STARTED AT C's resend #8796. Nothing contained C's marker seq; using the
 * continuation seq restores the branch edge B → C without numeric intervals.
 *
 * Why NOT `S(C) ⊆ S(B)` (the rule first written into the contract): measured on
 * a real 24k-event session, the child's discarded nodes were **already dead**
 * when the parent replaced its range (the child ran FIRST), so
 * `|S(child) ∩ S(parent)| = 0` for every one of the 8 links of the real 9-layer
 * chain. The parent's set only holds the child's MARKER event seq — that node was
 * still on the surface at that moment. Inclusion therefore yields a degenerate
 * forest (1 parent / depth 1) instead of 14 parents / depth 9. Membership is
 * still an EXACT SET operation: no numeric interval is ever enumerated, and no
 * `start ≤ end` ordering is assumed — a reversed range (`[16093..15458]`, real
 * data) never enters this module.
 *
 * The discarded sets may be STORED SLIMMED (`S ∩ allBoundarySeqs`, see
 * lib/versioning.js) because membership only ever asks about another boundary's
 * seq; `discardedCount` then carries the exact `|S|`. Both forms must yield a
 * byte-identical tree (pinned by a test).
 *
 * Zero imports (pure): the host, the route and the tests all share one rule.
 */

/** Parse one record's discarded seqs into a Set (invalid entries dropped). */
function discardedSetOf(record) {
  const raw = record?.discardedSeqs
  if (!Array.isArray(raw)) return null
  const set = new Set()
  for (const seq of raw) if (Number.isSafeInteger(seq) && seq >= 0) set.add(seq)
  return set
}

/** Exact `|S|`: the stored `discardedCount` when present, else the set's size. */
function discardedCountOf(record, set) {
  return Number.isSafeInteger(record?.discardedCount) && record.discardedCount >= 0 ? record.discardedCount : set.size
}

/** Distance used to break equal-size parent candidates (nearest ancestor wins). */
function tieBreak(childSeq, a, b) {
  const da = Math.abs(a.seq - childSeq)
  const db = Math.abs(b.seq - childSeq)
  if (da !== db) return da - db
  return a.seq - b.seq
}

/**
 * Build the outline forest from artifact records.
 *
 * @param {object[]} records - artifact lines ({ boundarySeq, discardedSeqs, ... })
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
    const set = discardedSetOf(record)
    if (set === null) continue
    const continuationSeq = Number.isSafeInteger(record.continuationSeq) && record.continuationSeq >= 0
      ? record.continuationSeq
      : null
    entries.push({ seq, set, count: discardedCountOf(record, set), continuationSeq })
  }
  if (entries.length === 0) return null

  const childrenBySeq = new Map(entries.map((entry) => [entry.seq, []]))
  const parentBySeq = new Map()
  for (const child of entries) {
    let best = null
    for (const candidate of entries) {
      // Causality invariant: a boundary can only discard events written strictly
      // BEFORE it (`candidate.seq > child.seq`). Enforcing this guarantees the
      // parent relation is a strict DAG even on corrupted/crafted artifacts.
      if (candidate.seq <= child.seq) continue
      const containsChild = candidate.set.has(child.seq)
        || (child.continuationSeq !== null && candidate.set.has(child.continuationSeq))
      if (!containsChild) continue
      // Smallest containing set = the direct parent; an intermediate D would be
      // smaller and would have won. Equal sizes fall back to the nearest seq.
      if (best === null || candidate.count < best.count || (candidate.count === best.count && tieBreak(child.seq, candidate, best) < 0)) {
        best = candidate
      }
    }
    parentBySeq.set(child.seq, best === null ? null : best.seq)
    if (best !== null) childrenBySeq.get(best.seq).push(child.seq)
  }

  const tree = {}
  for (const entry of entries) {
    tree[String(entry.seq)] = {
      parent: parentBySeq.get(entry.seq) ?? null,
      children: (childrenBySeq.get(entry.seq) ?? []).slice().sort((a, b) => a - b),
      discardedCount: entry.count,
    }
  }

  // Iterative depth pass. The previous recursive depthOf overflowed the stack
  // on deep chains (a corrupted/crafted artifact can nest thousands of
  // boundaries — the Edit History screen would crash with a RangeError), and
  // `Math.max(...kids)` would blow the spread-argument limit on wide nodes.
  // The causality invariant (parent.seq > child.seq) means children always
  // carry SMALLER seqs, so ascending-seq order resolves every child before
  // its parent — a valid topological order with no recursion and no cycle risk.
  const depthMemo = new Map()
  const ordered = entries.map((entry) => entry.seq).sort((a, b) => a - b)
  for (const seq of ordered) {
    const kids = childrenBySeq.get(seq) ?? []
    let depth = 0
    for (const kid of kids) {
      const kidDepth = depthMemo.get(kid) ?? 0
      if (kidDepth + 1 > depth) depth = kidDepth + 1
    }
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
