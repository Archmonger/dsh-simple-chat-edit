/**
 * dsh-simple-chat-edit — lib/message-list.js
 *
 * Message list projection — the Agent business layer's first abstraction capability.
 *
 * Philosophy (log/expression separation):
 * - Log layer: objectively records all message events + edit/delete operations (append-only, never rewritten);
 * - Business layer (this module): derives "current conversation = which messages" per business rules —
 *   edited/deleted messages are not in the current list ("people forget, but things have records");
 * - Render layer: consumes the message list this module outputs, independent of how the log is expressed (DSH surface/replace/turn).
 *
 * This module is **pure business**: zero platform imports (only the pure rules from lib/span-semantics.js),
 * pure functions, testable, cross-platform. It only understands two abstractions:
 *   - `messages`: the full set of message events ({ seq, role, turn, text }, from the log layer adapter);
 *   - `shadows`: shadow ranges ({ start, end }, from edit/delete operation records).
 * DSH's surfaceOp/replace/turn are the adapter's translations, not concepts of this module.
 *
 * Business rules (current version):
 *   1. Shadow ranges are applied in "chronological order": later-applied shadows override earlier ones;
 *   2. Messages covered by any shadow range → not in the current list (status kept as 'shadowed' for audit);
 *   3. The shadow range itself is not a message (edit/delete markers are expressed by the log layer; the business layer only consumes the result).
 *
 * Future extension (lifecycle integration, direction of problem 3): messages may carry `source` (user/model/tool/subtask),
 * subtask lifecycle (complete/fail/suspend) can be a state input of the projection — the command layer handles lifecycle.
 */
// Shadow range rules (round-start rewind / tail slicing) = lib/span-semantics.js is the single source of truth.
// This module only provides "active message seq node sequence + round boundary predicate"; the rules themselves are not implemented in this file.
import { SPAN_MODE, spanForSeq } from './span-semantics.js'

/** Minimal business shape of a message event (the adapter translates host events into this). */
// { seq, role: 'user'|'assistant'|'tool', turn, text, source? }

/**
 * Project the current message list per business rules.
 * @param {Array<{seq:number, role:string, turn?:number, text?:string}>} messages - all messages (chronological order).
 * @param {Array<{seqs?:number[], start?:number, end?:number}>} [shadows] - shadows (chronological order, may be empty).
 *   `seqs` = exact set of shadowed seqs (recommended — sourceEventSeqs as-is, no collateral damage to unshadowed messages within the range);
 *   `start/end` = contiguous range (compatibility; every seq in the range is shadowed).
 * @returns {Array<{seq:number, role:string, turn?:number, text?:string, status:'active'|'shadowed'}>}
 *   current message list (status='active' is the current conversation; shadowed are kept for audit/rollback).
 */
export function projectMessageList(messages, shadows = []) {
  if (!Array.isArray(messages)) return []
  const covered = new Set()
  const ranges = []
  for (const s of shadows) {
    if (!s) continue
    if (Array.isArray(s.seqs)) {
      for (const seq of s.seqs) {
        if (typeof seq === 'number') covered.add(seq)
      }
      continue
    }
    if (typeof s.start === 'number' && typeof s.end === 'number' && s.start <= s.end) {
      ranges.push([s.start, s.end])
    }
  }
  return messages.map((m) => ({
    ...m,
    status: covered.has(m.seq) || ranges.some(([start, end]) => m.seq >= start && m.seq <= end) ? 'shadowed' : 'active',
  }))
}

/** "Active message list" of the current conversation (status === 'active', chronological order). */
export function activeMessages(messages, shadows = []) {
  return projectMessageList(messages, shadows).filter((m) => m.status === 'active')
}

/** "Active turn count" of the current conversation (dedup by turn; counted by user messages when no turn). */
export function activeTurnCount(messages, shadows = []) {
  const active = activeMessages(messages, shadows)
  const turns = new Set(active.map((m) => (typeof m.turn === 'number' ? m.turn : null)))
  turns.delete(null)
  if (turns.size > 0) return turns.size
  return active.filter((m) => m.role === 'user').length
}

/**
 * Shadow range of edit/delete (the business layer computes it itself from the message list).
 *
 * **The slicing rules are not implemented in this file** — round-start rewind / tail slicing
 * always calls spanForSeq from lib/span-semantics.js, sharing the **same implementation** with the adapter layer
 * (computeSpan in adapter/dsh.js; the main path uses the full file + official foldSurface nodes) and the host business layer (host-core).
 * Previously this function's tail mode sliced from "the target's own position" to the active tail, while the adapter layer's tail first
 * **rewound to the target's round start** — one input, two results (audit: "preview and write will sooner or later mismatch"). Now both modes
 * have unified semantics (see the span-semantics file header):
 *   - 'round' = [target round start .. target round end] (edit/regenerate);
 *   - 'tail'  = [target round start .. end of active list] (delete/restart).
 * Round boundary predicate: prefers `source.kind` (when the message shape carries source it is synonymous with the adapter layer's event predicate
 * isRoundBoundaryEvent — injected context/steering user messages have source.kind !== 'user',
 * **must not** split exchange rounds); falls back to `role === 'user'` when the message layer has no source dimension.
 * Both layers share **the same rules**; the predicate is given explicitly per shape (this is exactly the "preview = write" premise).
 *
 * @param {Array<{seq:number, role:string, turn?:number, source?:object}>} messages - all messages.
 * @param {Array<{start:number, end:number}>} shadows - existing shadows (after application).
 * @param {number} targetSeq - target message seq.
 * @param {object} [opts]
 * @param {'round'|'tail'} [opts.mode='tail'] - semantics see above.
 * @returns {{start:number, end:number, shadowedSeqs:number[]}|null}
 *   null = target is not in the current active list (already shadowed / does not exist).
 */
/**
 * Round boundary predicate for message shape (synonymous with isRoundBoundaryEvent in lib/span-semantics.js):
 * only **real user input** is a round boundary. When a message carries `source`, decide by `source.kind === 'user'`
 * (injected context/steering have a kind that is not 'user'; the shadow carrier's kind is 'model');
 * falls back to `role === 'user'` when the message layer has no source dimension.
 *
 * Exported separately rather than inlined: this predicate is one end of "preview = write", and also the upper bound of
 * carrier refactoring (a carrier writing `kind:'user'` would shift every round boundary wholesale) — once exported,
 * acceptance scripts can directly assert it returns false on projection results, without relying on indirect inference.
 * @param {{role?:string, source?:{kind?:string}}} message - projected message (adapter product)
 */
export function isRoundBoundaryMessage(message) {
  if (!message) return false
  if (message.source && typeof message.source.kind === 'string') {
    return message.role === 'user' && message.source.kind === 'user'
  }
  return message.role === 'user'
}

export function shadowSpanOf(messages, shadows, targetSeq, { mode = SPAN_MODE.TAIL } = {}) {
  const projected = projectMessageList(messages, shadows)
  const active = projected.filter((m) => m.status === 'active')
  const nodes = active.map((m) => m.seq)
  const bySeq = new Map(active.map((m) => [m.seq, m]))
  return spanForSeq(nodes, targetSeq, {
    mode,
    isBoundary: (seq) => isRoundBoundaryMessage(bySeq.get(seq)),
  })
}
