/**
 * dsh-simple-chat-edit — lib/checkpoint-restore.js
 *
 * Batch2 checkpoint **restore** (preview-ticket → execute):
 *
 *   ① `previewCheckpoint(sessionId, versionId)` pins a ticket to the current log
 *      (cut = event count) and to every planned file `{ key, version, action }`;
 *      a ticket is valid for 120 s and any drift ⇒ `preview-expired`.
 *   ② `executeCheckpoint(ticket)` first captures the **preimage of the restore
 *      itself** (so a restore can be undone later), then
 *        · rewinds the conversation by appending a **validated batch** —
 *          `compaction/prune` (official shadow-price claim) + `system/message`
 *          with `surfaceOp:{op:'replace'}` — and re-appending the target
 *          surface messages. The whole batch is validated (dsh-log-contract
 *          `validateEdit` + kernel fold + surfaceKey equality) BEFORE the first
 *          append ⇒ a rejection appends nothing.
 *        · writes files back with CAS (`replaceIfVersion` / `createIfAbsent`);
 *          deleting a file needs the sandbox's own lock/identity APIs
 *          (`ctx.fs.withLock` + `checkedTarget` + `processPath`); when they are
 *          missing the action is reported `unsupported` and nothing is removed.
 *   ③ `collectGarbage()` merges the artifact-store `refCounts` refs
 *      (`seam.referencedShas()`) into the keep set, so shared-pool GC can never
 *      delete a version snapshot's object.
 *
 * Failure semantics follow the migration plan's asymmetry: the undo ticket in
 * `lib/rollback.js` stays fail-closed (it refuses the rollback), while a
 * checkpoint preimage capture failure degrades — the restore proceeds, marks
 * the checkpoint `filesComplete:false`, and reports the warning.
 */
import { createHash, randomUUID } from 'node:crypto'
import { lstat, unlink } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { deriveEventMessage } from '@deepseek-ai/dsh-session'
// foldSurface comes from the adapter (generation-aware parsing): newer hosts moved it from @deepseek-ai/dsh-session
// to @deepseek-ai/dsh-session-store; a static import would fail at link time.
import { foldSurface, foldSurfaceWithProjections, messageProjectionsOf } from './adapter/dsh.js'
import { runtimeSurfaceOpShape } from './adapter/contract.js'
import { nextAppendSeq, sessionEvents } from './host-compat.js'
import { editorError } from './host-core.js'
import { replaceIfVersion, statVersion } from './undo-store.js'

/** Preview tickets live this long (plan §2: 120 s). */
export const CHECKPOINT_TICKET_TTL_MS = 120_000
/** One preimage/file write is bounded to this many bytes (as Batch1/undo). */
export const CHECKPOINT_MAX_FILE_BYTES = 1024 * 1024
/** A pending checkpoint older than this is a crash leftover, not an operation. */
export const CHECKPOINT_PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000
/** Background pruning cycle (low-frequency maintenance beyond startup; only deletes overdue pending, never valid records). */
export const CHECKPOINT_PENDING_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000

const EXCLUDED_SEGMENTS = new Set(['.git', 'node_modules'])
const HEX64 = /^[0-9a-f]{64}$/

const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex')

/**
 * Bytes → text; binary/non-UTF-8 ⇒ **stable error code `binary-unsupported`**.
 *
 * Why a separate code: the host fs seam (both the 0.1.7-rc.2 and 0.2.2-rc.2 lines) only has text-change primitives
 * (`writeText`/`patchText`; see the "binary files" section of docs/COMPAT.md), so a binary preimage
 * has **no official write-back seam**. Failure here must show the caller/user "binary, cannot write back",
 * not a vague `unsupported`, and certainly must not write back mojibake.
 */
const textOf = (bytes) => {
  const buffer = Buffer.from(bytes)
  const text = buffer.toString('utf8')
  if (text.includes('\0') || !Buffer.from(text).equals(buffer)) throw editorError('binary-unsupported', 'binary-or-encoding')
  return text
}

const targetKeyOf = (target) => {
  if (typeof target === 'string') return target
  const key = target?.targetKey ?? target?.key ?? null
  return typeof key === 'string' ? key : null
}

/** Stable message identity: transport ids are not content (plan §3 surfaceKey). */
function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]))
  }
  return value
}

/**
 * The model-visible surface as entries `{ seq, event, message }`.
 * @param {Array<object>} events
 * @param {Function} [fold] - injected fold (defaults to the kernel's)
 */
export function surfaceEntriesOf(events, fold) {
  const folded = (fold ?? ((list) => foldSurface(list)))(events)
  const nodes = Array.isArray(folded?.nodes) ? folded.nodes : []
  return nodes
    .map((seq) => ({ seq, event: events[seq], message: deriveEventMessage(events[seq], folded?.projectedMessages) }))
    .filter((entry) => entry.event !== undefined && entry.message !== null && entry.message !== undefined)
}

/** Compare surfaces without depending on ids that a replay legitimately rewrites. */
export function surfaceKeyOf(entries) {
  const key = (message) => {
    const clone = structuredClone(message)
    delete clone.id
    if (clone.source && typeof clone.source === 'object') delete clone.source.rpcId
    return stableValue(clone)
  }
  return JSON.stringify(entries.map((entry) => key(entry.message)))
}

function surfaceOpRange(start, end, shape) {
  return shape?.startKey === 'startSeq'
    ? { op: 'replace', startSeq: start, endSeq: end }
    : { op: 'replace', start, end }
}

/**
 * Plan the append-only replay that makes the live surface equal `target`.
 *
 * Shape (same two-segment structure the marker writer uses):
 *   `compaction/prune` (shadow-price claim) → `system/message` carrying
 *   `surfaceOp:{op:'replace'}` → re-appended target messages (inside balanced
 *   step envelopes; no request/header, no usage ⇒ no model work is started).
 * An empty replacement system message derives to no message, so the restored
 * surface is exactly the checkpoint surface.
 *
 * @param {Array<object>} events
 * @param {Array<ReturnType<typeof surfaceEntriesOf>[number]>} target
 * @param {object} options
 * @param {Function} [options.fold]
 * @param {(message: object) => number|null} [options.estimateTokens]
 * @param {object} [options.surfaceOpShape]
 * @returns {{planned: Array<object>, removed: number[], common: number}}
 */
export function planCheckpointReplay(events, target, { fold, estimateTokens, surfaceOpShape = runtimeSurfaceOpShape(), now = () => Date.now() } = {}) {
  const folded = (fold ?? ((list) => foldSurface(list)))(events)
  const nodes = Array.isArray(folded?.nodes) ? folded.nodes : []
  const current = surfaceEntriesOf(events, fold)
  // Recover the V4 turn/step state from the committed log. A replay is not
  // legal merely because its surface folding succeeds: native V4 requires a
  // turn/start before step/start, an open turn/step for every system/message,
  // and every advertised tool call to be settled before step/end. The old
  // planner emitted step/start after a closed turn and system/message rows with
  // no turn/step, which the host rejects when it next scans the session.
  let maxTurn = 0
  let openTurn = null
  let openStep = null
  let stepsInOpenTurn = 0
  let pendingInOpenStep = new Map()
  for (const event of events) {
    const type = event?.type
    const data = event?.data
    if (!data || typeof data !== 'object') continue
    if (Number.isSafeInteger(data.turn) && data.turn > maxTurn) maxTurn = data.turn
    if (type === 'turn/start' && Number.isSafeInteger(data.turn)) {
      openTurn = data.turn
      openStep = null
      stepsInOpenTurn = 0
      pendingInOpenStep = new Map()
    } else if (type === 'turn/end' && openTurn === data.turn) {
      openTurn = null
      openStep = null
      stepsInOpenTurn = 0
      pendingInOpenStep = new Map()
    } else if (type === 'step/start' && openTurn !== null && data.turn === openTurn && Number.isSafeInteger(data.step)) {
      openStep = data.step
      stepsInOpenTurn = Math.max(stepsInOpenTurn, data.step)
      pendingInOpenStep = new Map()
    } else if (type === 'step/end' && openTurn !== null && openStep === data.step) {
      openStep = null
      pendingInOpenStep = new Map()
    } else if (openTurn !== null && openStep !== null) {
      if (type === 'assistant/message' && Array.isArray(data.message?.content)) {
        for (const block of data.message.content) {
          if (block?.type === 'tool-call' && typeof block.id === 'string' && block.id.length > 0) {
            pendingInOpenStep.set(block.id, { started: false, callSeq: null })
          }
        }
      } else if (type === 'tool/call' && typeof data.callId === 'string' && pendingInOpenStep.has(data.callId)) {
        pendingInOpenStep.get(data.callId).started = true
        pendingInOpenStep.get(data.callId).callSeq = event.seq
      } else if (type === 'tool/result') {
        const callId = data.message?.toolCallId ?? data.message?.source?.callId
        if (typeof callId === 'string') pendingInOpenStep.delete(callId)
      }
    }
  }
  let common = 0
  while (common < target.length && common < current.length
    && surfaceKeyOf([target[common]]) === surfaceKeyOf([current[common]])) common += 1
  // A replayed tool/result may only be appended under a fresh advertisement
  // from its assistant message in the same replay step (and a surface
  // replacement can only rewrite an already-current tool/result content).
  // If the common prefix ends after an assistant whose tool call result must
  // be replayed, replay that assistant too instead of trying to re-advertise
  // it illegally.
  const callOwnerIndex = new Map()
  for (const [index, entry] of target.entries()) {
    if (entry.event?.type !== 'assistant/message') continue
    for (const block of Array.isArray(entry.message?.content) ? entry.message.content : []) {
      if (block?.type === 'tool-call' && typeof block.id === 'string' && !callOwnerIndex.has(block.id)) {
        callOwnerIndex.set(block.id, index)
      }
    }
  }
  for (let changed = true; changed;) {
    changed = false
    for (let index = common; index < target.length; index += 1) {
      const entry = target[index]
      if (entry.event?.type !== 'tool/result') continue
      const callId = entry.message?.toolCallId ?? entry.message?.source?.callId
      const owner = typeof callId === 'string' ? callOwnerIndex.get(callId) : undefined
      if (owner !== undefined && owner < common && !pendingInOpenStep.has(callId)) {
        common = owner
        changed = true
        break
      }
    }
  }
  const keepEnd = common ? nodes.indexOf(current[common - 1].seq) : -1
  const removed = nodes.filter((_seq, index) => index > keepEnd)
  const planned = []
  const plannedBySeq = new Map()
  const add = (type, data, extra = {}) => {
    const event = { seq: events.length + planned.length, time: now(), type, data, ...extra }
    planned.push(event)
    plannedBySeq.set(event.seq, event)
    return event
  }
  const head = nodes.length > 0 && events[nodes[0]]?.type === 'system/message' ? nodes[0] : null
  const targetHead = target[0]?.event?.type === 'system/message' ? target[0] : null
  const rewriteHead = common === 0 && head !== null
  const replayEntries = []
  for (const [index, entry] of target.entries()) {
    if (index < common || (entry === targetHead && rewriteHead)) continue
    replayEntries.push(entry)
  }
  if (removed.length === 0 && replayEntries.length === 0) {
    return { planned: [], removed, common, restored: 0 }
  }

  const turn = openTurn !== null ? openTurn : maxTurn + 1
  let step = 0
  let currentStep = null
  let begun = false
  let weOpenedTurn = false
  let pendingTools = new Set()
  let pendingStarted = new Map()
  const begin = () => {
    if (begun) return
    begun = true
    if (openTurn === null) {
      add('turn/start', { turn })
      weOpenedTurn = true
      step = 0
      return
    }
    step = stepsInOpenTurn
    if (openStep !== null) {
      if (pendingInOpenStep.size > 0) {
        // The live log is a valid incomplete tail: an open step with pending
        // tool calls (crash/mid-turn cut). V4 forbids step/end while tools are
        // unresolved, so continue inside that same open step and carry its
        // pending lifecycle forward; a replayed result can settle it legally.
        currentStep = openStep
        step = openStep
        pendingTools = new Set(pendingInOpenStep.keys())
        pendingStarted = new Map([...pendingInOpenStep].filter(([, state]) => state.started).map(([id, state]) => [id, state.callSeq]))
        return
      }
      add('step/end', { turn, step: openStep })
    }
  }
  const ensureStep = () => {
    begin()
    if (currentStep === null) {
      step += 1
      currentStep = step
      add('step/start', { turn, step: currentStep })
      pendingTools = new Set()
      pendingStarted = new Map()
    }
    return currentStep
  }
  const closeStep = () => {
    if (currentStep === null) return
    if (pendingTools.size > 0) {
      throw editorError('restore-rejected', `Checkpoint restore cannot close a replay step with unresolved tool call(s): ${[...pendingTools].join(', ')}`)
    }
    add('step/end', { turn, step: currentStep })
    currentStep = null
    pendingStarted = new Map()
  }
  const closeTurn = () => {
    if (weOpenedTurn && openTurn === null && currentStep === null) add('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const emptySystem = () => ({
    message: { id: `retrace-restore-${randomUUID()}`, role: 'system', content: [], source: { kind: 'system-prompt' } },
  })
  const priceOf = (seqs) => {
    let total = 0
    for (const seq of seqs) {
      const message = deriveEventMessage(events[seq] ?? plannedBySeq.get(seq), folded?.projectedMessages)
      if (message === null || message === undefined) continue
      const price = typeof estimateTokens === 'function' ? estimateTokens(message) : null
      if (!Number.isSafeInteger(price) || price < 0) throw editorError('meter-unavailable', 'Checkpoint restore needs the official token price for the shadowed nodes')
      total += price
    }
    return total
  }
  const replacement = (seqs, data, { audit = true } = {}) => {
    if (seqs.length === 0) return
    const carrierStep = ensureStep()
    let sources = [...seqs]
    if (audit) {
      const auditEvent = add('compaction/prune', {
        shadowedRange: { start: seqs[0], end: seqs[seqs.length - 1] },
        shadowedSeqs: [...seqs],
        shadowedTokenCount: priceOf(seqs),
      })
      sources = [auditEvent.seq, ...seqs]
    }
    add('system/message', { ...data, turn, step: carrierStep }, {
      surfaceOp: surfaceOpRange(seqs[0], seqs[seqs.length - 1], surfaceOpShape),
      sourceEventSeqs: sources,
    })
  }
  const settlePendingCall = (callId) => {
    const activeStep = ensureStep()
    const startedSeq = pendingStarted.get(callId)
    const started = startedSeq !== undefined
    const seqNow = events.length + planned.length
    const message = {
      id: `interrupted-tool-result-${callId}-${seqNow}`,
      role: 'tool',
      toolCallId: callId,
      isError: true,
      source: { kind: 'tool', callId },
      content: [{
        type: 'text',
        text: started
          ? 'The tool call was interrupted after it was recorded, but no result was durably recorded. Its outcome is unknown. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.'
          : 'The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed.',
      }],
    }
    const result = add('tool/result', {
      turn,
      step: activeStep,
      message,
      error: started
        ? { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' }
        : { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' },
    }, {
      surfaceOp: 'append',
      ...(started ? { sourceEventSeqs: [startedSeq] } : {}),
    })
    pendingTools.delete(callId)
    pendingStarted.delete(callId)
    // The repair result settled the V4 tool lifecycle, but it is not part of
    // the checkpoint surface. Shadow it immediately with an invisible carrier.
    replacement([result.seq], emptySystem())
  }
  if (removed.length > 0) {
    if (rewriteHead) {
      // V4 compaction/prune may never shadow the protected system head. The
      // head rewrite itself is legal as a system/message over exactly node 0,
      // so emit it without an audit span; all non-head removals keep the audit.
      replacement([head], targetHead
        ? { message: { ...structuredClone(targetHead.message), id: `restore-message-${randomUUID()}` } }
        : emptySystem(), { audit: false })
    }
    replacement(rewriteHead ? removed.filter((seq) => seq !== head) : removed, emptySystem())
    if (pendingTools.size === 0) closeStep()
  }
  const replayedResultCallIds = new Set()
  const replayedAssistantCallIds = new Set()
  for (const entry of replayEntries) {
    if (entry.event?.type === 'tool/result') {
      const callId = entry.message?.toolCallId ?? entry.message?.source?.callId
      if (typeof callId === 'string') replayedResultCallIds.add(callId)
    } else if (entry.event?.type === 'assistant/message') {
      for (const block of Array.isArray(entry.message?.content) ? entry.message.content : []) {
        if (block?.type === 'tool-call' && typeof block.id === 'string') replayedAssistantCallIds.add(block.id)
      }
    }
  }
  const initialPending = openTurn !== null && openStep !== null ? [...pendingInOpenStep.keys()] : []
  for (const callId of initialPending) {
    // A result replayed against the still-open common assistant settles this
    // call naturally. Everything else (a removed/stale assistant or a fresh
    // assistant re-advertising the same id) must be closed first.
    if (replayedResultCallIds.has(callId) && !replayedAssistantCallIds.has(callId)) continue
    settlePendingCall(callId)
  }
  const toolCallData = new Map()
  for (const event of events) {
    if (event?.type === 'tool/call' && typeof event.data?.callId === 'string') toolCallData.set(event.data.callId, event.data)
  }
  const toolBlockData = new Map()
  for (const event of events) {
    if (event?.type !== 'assistant/message' || !Array.isArray(event.data?.message?.content)) continue
    for (const block of event.data.message.content) {
      if (block?.type === 'tool-call' && typeof block.id === 'string' && !toolBlockData.has(block.id)) toolBlockData.set(block.id, block)
    }
  }
  const advertised = (message) => {
    if (!Array.isArray(message?.content)) return []
    return message.content.filter((block) => block?.type === 'tool-call' && typeof block.id === 'string' && block.id.length > 0).map((block) => block.id)
  }
  let restored = 0
  for (const entry of replayEntries) {
    const type = entry.event.type
    const message = { ...structuredClone(entry.message), id: `restore-message-${randomUUID()}` }
    restored += 1
    if (type === 'user/message') {
      ensureStep()
      add(type, message, { surfaceOp: 'append' })
      continue
    }
    if (type === 'tool/result') {
      const activeStep = ensureStep()
      const callId = message.toolCallId ?? message.source?.callId
      if (typeof callId !== 'string' || callId.length === 0) throw editorError('restore-rejected', 'Checkpoint restore found a tool/result without a callId')
      const resultData = { ...structuredClone(entry.event.data), message }
      resultData.turn = turn
      resultData.step = activeStep
      if (pendingTools.has(callId)) {
        let callSeq = pendingStarted.get(callId)
        if (callSeq === undefined) {
          const originalCall = toolCallData.get(callId)
          const block = toolBlockData.get(callId)
          if (!originalCall && !block) throw editorError('restore-rejected', `Checkpoint restore cannot reconstruct tool/call data for ${callId}`)
          const callData = originalCall
            ? { ...structuredClone(originalCall), turn, step: activeStep }
            : { turn, step: activeStep, callId, name: block.name, arguments: block.arguments }
          callSeq = add('tool/call', callData).seq
        }
        add(type, resultData, { surfaceOp: 'append', sourceEventSeqs: [callSeq] })
        pendingTools.delete(callId)
        pendingStarted.delete(callId)
      } else {
        throw editorError('restore-rejected', `Checkpoint restore cannot replay tool/result ${callId} without a freshly replayed assistant tool-call`)
      }
      continue
    }
    // One step per replayed assistant reply; its tool results / injected
    // system or developer rows ride in that same step (pairing preserved).
    if (type === 'assistant/message') {
      if (pendingTools.size === 0) closeStep()
      ensureStep()
    } else {
      ensureStep()
    }
    const activeStep = currentStep
    const data = { ...structuredClone(entry.event.data), message }
    delete data.usage
    if (type === 'assistant/message' || type === 'system/message' || type === 'developer/message'
      || type === 'assistant/attempt' || 'turn' in data || 'step' in data) {
      data.turn = turn
      data.step = activeStep
    }
    if (type === 'assistant/message') data.stream = []
    if (type === 'assistant/message') {
      for (const callId of advertised(message)) pendingTools.add(callId)
    }
    add(type, data, { surfaceOp: 'append' })
  }
  // A target cut may deliberately sit mid-step (for example immediately after
  // an assistant tool-call and before its result). V4 session logs may end in
  // an incomplete open turn/step — persistence crash recovery and mid-turn
  // forks rely on that — so keep such a step open rather than inventing a
  // synthetic result. A later assistant (which needs a new step) still hits
  // the unresolved-tool guard above.
  if (pendingTools.size === 0) {
    closeStep()
    closeTurn()
  }
  return { planned, removed, common, restored }
}

/**
 * Validate a planned batch with dsh-log-contract **before** anything lands.
 * Baseline differencing mirrors `lib/prewrite-guard.js`: a violation that the
 * existing log already had must not block this restore (only our new rows can).
 * @throws editorError('restore-rejected') on any new error-level violation
 */
export async function validateReplayBatch(session, events, planned, { prewriterFactory, log = () => {} } = {}) {
  let factory = prewriterFactory
  if (typeof factory !== 'function') {
    try {
      factory = (await import('dsh-log-contract')).createPreWriter
    } catch (error) {
      log(`simple-chat-edit: checkpoint restore contract guard unavailable (dsh-log-contract not loadable): ${String(error)}`)
      return
    }
  }
  const ownTypes = new Set(planned.map((event) => event.type))
  const normalise = (list) => list.map((event) => (
    event && event.ignorable !== true && !ownTypes.has(event.type) ? { ...event, ignorable: true } : event
  ))
  const baseline = normalise(events)
  const keyOf = (violation) => `${violation?.id}|${violation?.message}`
  let baselineKeys = new Set()
  try {
    const verdict = factory({ events: baseline, header: session?.header ?? null }).validateEdit(baseline)
    baselineKeys = new Set((verdict?.violations ?? []).map(keyOf))
  } catch { /* baseline unavailable ⇒ keep the strict side */ }
  const full = [...baseline, ...normalise(planned)]
  let verdict
  try {
    verdict = factory({ events: full, header: session?.header ?? null }).validateEdit(full)
  } catch (error) {
    throw editorError('restore-rejected', `Checkpoint restore rejected by the pre-write contract: ${String(error?.message ?? error)}`)
  }
  if (verdict?.ok !== false) return
  // Kernel-version drift rules (same set prewrite-guard excludes, see that file).
  const drift = new Set(['E6', 'E9'])
  const ours = (verdict.violations ?? []).filter((violation) => !drift.has(violation?.id) && !baselineKeys.has(keyOf(violation)))
  if (ours.length > 0) {
    const detail = ours.slice(0, 6).map((violation) => `[${violation.id}] ${violation.message}`).join(' | ').slice(0, 600)
    log(`simple-chat-edit: checkpoint restore rejected by contract guard: ${detail}`)
    throw editorError('restore-rejected', `Checkpoint restore rejected by the pre-write contract: ${detail}`)
  }
}

/**
 * Land a planned batch. Hosts whose Session accepts `append([[type, data, opts], …])`
 * (detected through the batch-capable SurfaceManager) validate EVERY candidate
 * before the first one enters the log, so a kernel rejection mid-batch can never
 * leave a half-written replay (orphan `compaction/prune` claims, a replace with
 * no re-appended targets…). Older hosts fall back to sequential appends, each
 * checked against the seq the plan was validated at.
 * @param {object} session
 * @param {Array<object>} planned - planCheckpointReplay().planned
 * @returns {Array<object>} committed events
 */
export function appendPlanned(session, planned, log = () => {}) {
  if (planned.length === 0) return []
  const optsOf = (event) => (event.surfaceOp === undefined
    ? undefined
    : { surfaceOp: event.surfaceOp, ...(event.sourceEventSeqs ? { sourceEventSeqs: event.sourceEventSeqs } : {}) })
  if (typeof session?.surface?.prepareBatch === 'function') {
    const inputs = planned.map((event) => {
      const opts = optsOf(event)
      return opts === undefined ? [event.type, event.data] : [event.type, event.data, opts]
    })
    const committed = session.append(inputs)
    if (!Array.isArray(committed) || committed[0]?.seq !== planned[0].seq) {
      throw editorError('restore-rejected', `Replay batch landed at seq ${String(committed?.[0]?.seq)} but was planned at ${planned[0].seq}`)
    }
    return committed
  }
  const committed = []
  for (const event of planned) {
    const opts = optsOf(event)
    const written = opts === undefined ? session.append(event.type, event.data) : session.append(event.type, event.data, opts)
    if (written?.seq !== undefined && written.seq !== event.seq) {
      log(`simple-chat-edit: replay drifted (planned seq ${event.seq}, landed ${written.seq}) — stopping`)
      throw editorError('restore-rejected', `Replay drifted at planned seq ${event.seq} (landed ${written.seq}); reload the session.`)
    }
    committed.push(written)
  }
  return committed
}

/** The turn (1-based) of the last event at or before `seq`; null when unknown. */
export function turnAtSeq(events, seq) {
  const start = Math.min(Number.isSafeInteger(seq) ? seq : events.length - 1, events.length - 1)
  for (let i = start; i >= 0; i -= 1) {
    const turn = events[i]?.data?.turn
    if (Number.isSafeInteger(turn) && turn > 0) return turn
  }
  return null
}

/**
 * Turn index: `seq → the nearest positive turn at or before that position`, built with one scan (ascending start seqs + corresponding turns).
 *
 * Why needed: `turnAtSeq` is a **backward linear scan**, and `restoreList` calls it once per readpoint/checkpoint
 * (up to 200 + 200 times). Measured on a real session with 75k events and sparse turns: 400 calls
 * ≈ 46ms, ~80% of restoreList; the index drops each lookup to O(log n), with semantics **value-for-value identical**
 * to `turnAtSeq` (pinned by the equivalence cases in test/checkpoint-restore.test.js; no approximation).
 * @param {Array<object>} events
 * @returns {{seqs:number[], turns:number[]}}
 */
export function buildTurnIndex(events) {
  const list = Array.isArray(events) ? events : []
  const seqs = []
  const turns = []
  for (let i = 0; i < list.length; i += 1) {
    const turn = list[i]?.data?.turn
    if (Number.isSafeInteger(turn) && turn > 0) { seqs.push(i); turns.push(turn) }
  }
  return { seqs, turns }
}

/**
 * Indexed `turnAtSeq`: returns the nearest positive turn at or before `seq`; null when none.
 * @param {{seqs:number[], turns:number[]}} index - product of buildTurnIndex
 * @param {number} seq
 * @param {number} [length] - total event count (used to clamp an out-of-range seq to the last event)
 * @returns {number|null}
 */
export function turnAtIndex(index, seq, length) {
  const seqs = Array.isArray(index?.seqs) ? index.seqs : []
  const turns = Array.isArray(index?.turns) ? index.turns : []
  if (seqs.length === 0) return null
  const last = Number.isSafeInteger(length) && length > 0 ? length - 1 : seqs[seqs.length - 1]
  const target = Math.min(Number.isSafeInteger(seq) ? seq : last, last)
  let lo = 0
  let hi = seqs.length - 1
  let hit = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (seqs[mid] <= target) { hit = mid; lo = mid + 1 } else { hi = mid - 1 }
  }
  return hit >= 0 ? turns[hit] : null
}

/**
 * Merge readpoints (operation boundaries) and checkpoint preimages into ONE
 * restore list (newest first: turn desc, then time desc). Pure so the ordering
 * and pagination rules are asserted without a host.
 *
 * @param {Array<object>} readpoints
 * @param {Array<object>} checkpoints
 * @param {{offset?: number, limit?: number}} [page]
 */
export function mergeRestoreEntries(readpoints, checkpoints, { offset = 0, limit = 20 } = {}) {
  const all = [
    ...readpoints.map((entry) => ({ ...entry, source: 'readpoint' })),
    ...checkpoints.map((entry) => ({ ...entry, source: 'checkpoint' })),
  ]
  all.sort((a, b) => {
    const at = Number.isSafeInteger(a.turn) && a.turn > 0 ? a.turn : null
    const bt = Number.isSafeInteger(b.turn) && b.turn > 0 ? b.turn : null
    if (at !== null && bt !== null && at !== bt) return bt - at
    if (at === null && bt !== null) return 1
    if (at !== null && bt === null) return -1
    return (b.createdAt ?? 0) - (a.createdAt ?? 0)
  })
  const start = Math.max(0, offset)
  const page = all.slice(start, start + Math.max(1, limit))
  return { total: all.length, offset: start, limit, entries: page, hasMore: start + page.length < all.length }
}

/**
 * Create the checkpoint restore service.
 * @param {object} deps
 * @param {object} deps.ctx - host context (`fs`, `sandboxPolicy`)
 * @param {object} deps.sessions - session registry (`get` / `flush` / `messageProjections`)
 * @param {object} deps.seam - versioning seam (`agentOf` / `referencedShas`)
 * @param {object} deps.preimages - lib/preimage-store instance (shared with Batch1)
 * @param {Function} [deps.estimateTokens] - official per-message token price
 * @param {Function} [deps.prewriterFactory] - test injection (dsh-log-contract)
 * @param {Function} [deps.fold] - test injection (kernel foldSurface)
 * @param {() => number} [deps.now]
 * @param {(line: string) => void} [deps.log]
 */
export function createCheckpointRestore({
  ctx, sessions, seam, preimages, estimateTokens, prewriterFactory, fold, assertFresh, now = () => Date.now(), log = () => {},
} = {}) {
  if (!preimages) throw new Error('createCheckpointRestore requires a preimage store')
  const tickets = new Map()
  const foldEvents = fold ?? ((events) => foldSurfaceWithProjections(foldSurface, events, messageProjectionsOf(sessions)))
  const surfaceOpShape = runtimeSurfaceOpShape()

  const sessionOf = (sessionId) => {
    const session = sessions?.get?.(sessionId)
    if (!session) throw editorError('session-not-found', `session "${sessionId}" not found`)
    return session
  }
  const cwdOf = (session) => (typeof session.header?.cwd === 'string' && session.header.cwd !== '' ? session.header.cwd : null)

  function requireIdle(session) {
    if (session?.isRunning === true) {
      throw editorError('agent-busy', '请先停止当前回复，再恢复检查点。')
    }
    const agent = seam?.agentOf?.(session.id)
    if (!agent || typeof agent !== 'object') return
    let status
    try {
      status = agent.status
    } catch {
      status = undefined
    }
    if (status === 'running' || status === 'stopping') {
      throw editorError('agent-busy', '请先停止当前回复，再恢复检查点。')
    }
    let inbox
    try {
      inbox = agent.inbox
    } catch {
      inbox = null
    }
    if (!inbox || typeof inbox !== 'object') return
    let pending = false
    try {
      if (typeof inbox.hasPending === 'boolean') {
        pending = inbox.hasPending
      } else {
        const nextTurn = Array.isArray(inbox.nextTurn) ? inbox.nextTurn.length : 0
        const nextStep = Array.isArray(inbox.nextStep) ? inbox.nextStep.length : 0
        pending = nextTurn + nextStep > 0
      }
    } catch {
      pending = false
    }
    if (pending) {
      throw editorError('agent-busy', '该会话还有排队中的轮次，请先清空排队消息后再恢复检查点。')
    }
  }

  /** Resolve a record path inside the workspace (no escape, no `.git`/`node_modules`). */
  async function targetOf(session, path, expectedKey) {
    const cwd = cwdOf(session)
    if (!cwd) throw editorError('no-workspace', 'Workspace unavailable')
    const lexical = resolve(cwd, path)
    const rel = relative(cwd, lexical)
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw editorError('unsafe-path', 'outside-workspace')
    if (rel.split(/[\\/]/).some((part) => EXCLUDED_SEGMENTS.has(part.toLowerCase()))) throw editorError('unsafe-path', 'excluded-path')
    const target = await ctx.fs.resolve(path, { cwd })
    const workspace = await ctx.fs.resolve('.', { cwd })
    if (!ctx.fs.contains(workspace, target) || targetKeyOf(target) === targetKeyOf(workspace)) throw editorError('unsafe-path', 'outside-workspace')
    const key = targetKeyOf(target)
    if (expectedKey !== undefined && expectedKey !== null && key !== expectedKey) throw editorError('unsafe-path', 'path-changed')
    return { target, key }
  }

  /** Current on-disk state of one file (bounded, race-checked). */
  async function currentOf(target) {
    const stat = await ctx.fs.stat(target)
    if (!stat) return { exists: false, bytes: null, text: null, version: null }
    if (stat.type !== 'file' || stat.size > CHECKPOINT_MAX_FILE_BYTES) throw editorError('unsupported', 'not-text-or-too-large')
    const version = statVersion(stat)
    if (version === null) throw editorError('unsupported', 'no-version-guard')
    if (typeof ctx.fs.readBytes !== 'function') throw editorError('unsupported', 'no-bounded-read')
    const bytes = await ctx.fs.readBytes(target, undefined, CHECKPOINT_MAX_FILE_BYTES)
    if ((await ctx.fs.stat(target))?.version !== stat.version) throw editorError('file-conflict', 'capture-raced')
    return { exists: true, bytes, text: textOf(bytes), version }
  }

  /**
   * One row per planned file: `skip` (already at the checkpoint content), or
   * `restore` / `delete` with the current CAS token.
   */
  async function planFiles(session, record) {
    const rows = []
    for (const file of record.files) {
      try {
        const { target } = await targetOf(session, file.path, file.key)
        const current = await currentOf(target)
        if (!current.exists) {
          if (file.sha256 === null) { rows.push({ path: file.path, key: file.key, action: 'skip', reason: 'unchanged' }); continue }
          rows.push({ path: file.path, key: file.key, sha256: file.sha256, action: 'restore', version: null })
          continue
        }
        if (file.sha256 !== null && sha256Of(current.bytes) === file.sha256) {
          rows.push({ path: file.path, key: file.key, action: 'skip', reason: 'unchanged' })
          continue
        }
        rows.push({
          path: file.path,
          key: file.key,
          sha256: file.sha256,
          action: file.sha256 === null ? 'delete' : 'restore',
          version: current.version,
        })
      } catch (error) {
        rows.push({ path: file.path, key: file.key ?? null, action: 'skip', reason: error?.code ?? 'unreadable' })
      }
    }
    return rows
  }

  const deletionSupported = () => [ctx.fs?.withLock, ctx.fs?.checkedTarget, ctx.fs?.processPath].every((fn) => typeof fn === 'function')

  /**
   * Delete one file through the sandbox's own lock/identity path. Missing APIs
   * are reported explicitly (`unsupported`) — never a weaker `rm` fallback.
   */
  async function removeFile(session, target) {
    if (!deletionSupported()) throw editorError('unsupported', 'delete-unavailable')
    const policy = ctx.sandboxPolicy?.resolve?.({ session })
    return ctx.fs.withLock(targetKeyOf(target), async () => {
      const checked = await ctx.fs.checkedTarget(target, policy)
      if (!checked || targetKeyOf(checked) !== targetKeyOf(target)) throw editorError('unsafe-path', 'target-changed')
      const path = ctx.fs.processPath(checked)
      if (typeof path !== 'string' || !isAbsolute(path)) throw editorError('unsafe-path', 'target-changed')
      const stat = await lstat(path)
      if (!stat.isFile() || stat.isSymbolicLink()) throw editorError('unsafe-path', 'target-changed')
      await unlink(path)
    })
  }

  /** Preimage of the restore itself (so this restore can be undone later). */
  async function captureRestorePreimage(session, rows) {
    const events = sessionEvents(session)
    const files = []
    let complete = true
    for (const row of rows) {
      try {
        const { target } = await targetOf(session, row.path)
        const current = await currentOf(target)
        if (!current.exists) { files.push({ path: row.path, key: targetKeyOf(target), version: null, sha256: null, size: 0 }); continue }
        const saved = await preimages.objectStore.save(current.bytes)
        files.push({ path: row.path, key: targetKeyOf(target), version: current.version, sha256: saved.sha256, size: saved.sizeBytes })
      } catch (error) {
        complete = false
        log(`simple-chat-edit: checkpoint restore preimage capture degraded for ${row.path}: ${String(error?.message ?? error)}`)
      }
    }
    return preimages.append(session.id, {
      versionId: `cp-${randomUUID()}`,
      cutSeq: events.at(-1)?.seq ?? -1,
      kind: 'restore',
      createdAt: now(),
      files,
      filesComplete: complete,
      warnings: complete ? [] : ['capture-incomplete'],
    })
  }

  /**
   * Pin a preview ticket for "make the live surface equal the surface folded
   * from events[0..cutSeq]". Shared by checkpoint preimages (cutSeq = the
   * record's cut) and readpoints (cutSeq = the boundary's pre-operation tail),
   * so BOTH list kinds roll the conversation back with the same validated
   * replay engine (a pure shadow marker can only hide nodes — it can never
   * bring back nodes the target had, which is how repeated rollbacks used to
   * nest marker-over-marker forever).
   */
  function pinTicket(session, { versionId, cutSeq, rows = [], readpoint = false }) {
    const events = sessionEvents(session)
    if (!Number.isSafeInteger(cutSeq) || cutSeq < 0 || cutSeq >= events.length) {
      throw editorError('version-invalid', 'Checkpoint cut position is not inside the live log')
    }
    const target = surfaceEntriesOf(events.slice(0, cutSeq + 1), foldEvents)
    const current = surfaceEntriesOf(events, foldEvents)
    const changed = surfaceKeyOf(target) !== surfaceKeyOf(current)
    let removed = 0
    let restored = 0
    if (changed) {
      // Dry-run plan (pure): exact counts for the preview, no pricing needed.
      const plan = planCheckpointReplay(events, target, { fold: foldEvents, estimateTokens: () => 0, surfaceOpShape })
      removed = plan.removed.length
      restored = plan.restored
    }
    const token = randomUUID()
    for (const [key, ticket] of tickets) if (ticket.expires <= now()) tickets.delete(key)
    tickets.set(token, {
      token,
      sessionId: session.id,
      versionId,
      cutSeq,
      readpoint,
      cut: events.length,
      surfaceKey: surfaceKeyOf(current),
      targetKey: surfaceKeyOf(target),
      changed,
      files: rows.map(({ path, key, version, action, sha256, reason }) => ({ path, key, version: version ?? null, action, sha256: sha256 ?? null, reason: reason ?? null })),
      expires: now() + CHECKPOINT_TICKET_TTL_MS,
    })
    return { token, changed, removed, restored, target }
  }

  async function previewCheckpoint(sessionId, versionId) {
    const session = sessionOf(sessionId)
    // Pruning and reading share **one** index read (same criteria; no disk write when nothing is stale)
    const pruned = await preimages.prunePendingAndRecords(sessionId, { maxAgeMs: CHECKPOINT_PENDING_MAX_AGE_MS, at: now() })
    const records = pruned.records
    const record = records.find((candidate) => candidate.versionId === versionId)
    if (!record) throw editorError('version-not-found', `checkpoint "${versionId}" not found in session "${sessionId}"`)
    const unavailable = record.filesUnavailable === true || record.filesComplete === false
    const rows = unavailable
      ? record.files.map((file) => ({ path: file.path, key: file.key, action: 'skip', reason: 'snapshot-incomplete' }))
      : await planFiles(session, record)
    const pinned = pinTicket(session, { versionId, cutSeq: record.cutSeq, rows })
    return {
      versionId,
      kind: record.kind,
      cutSeq: record.cutSeq,
      token: pinned.token,
      expiresInMs: CHECKPOINT_TICKET_TTL_MS,
      context: { messages: pinned.removed, restored: pinned.restored, changed: pinned.changed },
      artifacts: { rows: rows.map(({ path, action, reason }) => ({ path, action, ...(reason ? { reason } : {}) })) },
      applicable: pinned.changed || rows.some((row) => row.action !== 'skip'),
    }
  }

  /** Context-only preview ticket at an arbitrary cut (readpoint rollback). */
  function previewContextAt(sessionId, { versionId, cutSeq }) {
    const session = sessionOf(sessionId)
    const pinned = pinTicket(session, { versionId, cutSeq, readpoint: true })
    return { token: pinned.token, changed: pinned.changed, messages: pinned.removed, restored: pinned.restored }
  }

  async function executeCheckpoint(ticketOrArgs) {
    const token = String(typeof ticketOrArgs === 'string' ? ticketOrArgs : ticketOrArgs?.token ?? ticketOrArgs?.previewToken ?? '')
    const ticket = tickets.get(token)
    tickets.delete(token)
    const requestedSession = typeof ticketOrArgs?.sessionId === 'string' ? ticketOrArgs.sessionId : null
    const requestedVersion = typeof ticketOrArgs?.versionId === 'string' && ticketOrArgs.versionId !== '' ? ticketOrArgs.versionId : null
    if (!ticket || ticket.expires <= now() || (requestedSession !== null && requestedSession !== ticket.sessionId)
      || (requestedVersion !== null && requestedVersion !== ticket.versionId)) {
      throw editorError('preview-expired', '请先预览，再确认恢复（预览已过期或不存在）。')
    }
    const session = sessionOf(ticket.sessionId)
    requireIdle(session)
    const events = sessionEvents(session)
    if (events.length !== ticket.cut) throw editorError('preview-expired', '会话已变化，请刷新预览后再恢复。')
    const current = surfaceEntriesOf(events, foldEvents)
    if (surfaceKeyOf(current) !== ticket.surfaceKey) throw editorError('preview-expired', '会话已变化，请刷新预览后再恢复。')
    const requested = String(ticketOrArgs?.scope ?? 'both')
    const scope = ['context', 'artifacts', 'both'].includes(requested) ? requested : 'both'
    return executeWithTicket(session, ticket, scope)
  }

  /** Shared body: revalidate the pinned files, capture the restore preimage, replay, write files. */
  async function executeWithTicket(session, ticket, scope = 'both') {
    if (ticket.readpoint !== true) {
      const record = (await preimages.records(session.id)).find((candidate) => candidate.versionId === ticket.versionId)
      if (!record) throw editorError('version-not-found', 'Checkpoint record disappeared')
    }
    const events = sessionEvents(session)
    const target = surfaceEntriesOf(events.slice(0, ticket.cutSeq + 1), foldEvents)
    if (surfaceKeyOf(target) !== ticket.targetKey) throw editorError('preview-expired', '检查点目标已变化，请刷新预览。')
    // Scope = the existing rollback semantics: context-only / artifacts-only / both.
    const filesWanted = scope !== 'context'
    const contextWanted = scope !== 'artifacts'

    // Files: validate every pinned row before any write (CAS + path identity).
    const actionable = []
    for (const row of ticket.files) {
      if (!filesWanted) break
      if (row.action === 'skip') continue
      const { target: fileTarget } = await targetOf(session, row.path, row.key)
      const current = await currentOf(fileTarget)
      if (row.action === 'delete') {
        if (!current.exists || current.version !== row.version) throw editorError('file-conflict', `文件已变化：${row.path}`)
      } else if (row.version === null) {
        if (current.exists) throw editorError('file-conflict', `文件已变化：${row.path}`)
      } else if (!current.exists || current.version !== row.version) {
        throw editorError('file-conflict', `文件已变化：${row.path}`)
      }
      actionable.push({ ...row, target: fileTarget })
    }

    // ① Preimage of the restore itself — before the first write.
    let restoreRecord = null
    let warnings = []
    try {
      restoreRecord = actionable.length > 0 ? await captureRestorePreimage(session, actionable) : null
      if (restoreRecord !== null && restoreRecord.filesComplete === false) warnings = ['capture-incomplete']
    } catch (error) {
      warnings = ['capture-unavailable']
      log(`simple-chat-edit: checkpoint restore preimage unavailable (restore proceeds): ${String(error?.message ?? error)}`)
    }

    // ② Conversation replay (validated whole batch ⇒ zero append on rejection).
    let contextMessages = 0
    let contextRestored = 0
    if (contextWanted && ticket.changed) {
      // ★ Pre-write baseSeq memory/disk consistency (in-memory view vs file tail): checkpoint replay is the largest
      //   session write batch in this tree (append-only). Stale/concurrent-writer state ⇒ reject **before any append**;
      //   read-failure fail-safe is handled by the guard itself with a visible warning (see lib/prewrite-guard.js coverage list #4).
      if (typeof assertFresh === 'function') await assertFresh(session)
      const plan = planCheckpointReplay(events, target, { fold: foldEvents, estimateTokens, surfaceOpShape })
      await validateReplayBatch(session, events, plan.planned, { prewriterFactory, log })
      const full = [...events, ...plan.planned]
      let restored
      try {
        restored = surfaceEntriesOf(full, foldEvents)
      } catch (error) {
        throw editorError('restore-rejected', `Checkpoint restore failed its fold assertion: ${String(error?.message ?? error)}`)
      }
      if (surfaceKeyOf(restored) !== surfaceKeyOf(target)) {
        throw editorError('restore-rejected', 'Checkpoint restore would not reproduce the checkpoint surface; nothing was appended.')
      }
      // Final synchronous guard immediately before landing: every await above
      // (preimage capture, contract validation, freshness check) leaves a window
      // where a concurrent user turn can append to the live session. Planning
      // against the stale snapshot would then land turn/step rows at shifted
      // seqs and make the persisted log fail host V4 relationship validation on
      // next load. There is no await between these checks and appendPlanned,
      // so the event loop cannot interleave another append.
      const liveEvents = sessionEvents(session)
      const liveNext = nextAppendSeq(session)
      if (liveEvents.length !== events.length || (plan.planned.length > 0 && liveNext !== plan.planned[0].seq)) {
        throw editorError('preview-expired', '会话在恢复准备期间发生了变化，未写入回放；请刷新预览后再恢复。')
      }
      requireIdle(session)
      if (surfaceKeyOf(surfaceEntriesOf(liveEvents, foldEvents)) !== ticket.surfaceKey) {
        throw editorError('preview-expired', '会话在恢复准备期间发生了变化，未写入回放；请刷新预览后再恢复。')
      }
      appendPlanned(session, plan.planned, log)
      contextMessages = plan.removed.length
      contextRestored = plan.restored
      try { await sessions.flush?.(session) } catch (error) { log(`simple-chat-edit: checkpoint restore flush failed: ${String(error)}`) }
    }

    // ③ File write-back (CAS), per-file results, partial completion reported.
    const artifacts = []
    for (const row of actionable) {
      try {
        if (row.action === 'delete') {
          if (!deletionSupported()) { artifacts.push({ path: row.path, status: 'unsupported', reason: 'delete-unavailable' }); continue }
          await removeFile(session, row.target)
          artifacts.push({ path: row.path, status: 'deleted' })
          continue
        }
        const bytes = await preimages.objectStore.read(row.sha256)
        const policy = ctx.sandboxPolicy?.resolve?.({ session })
        const expected = row.version === null ? { kind: 'createIfAbsent' } : replaceIfVersion(row.version)
        let text = null
        try {
          text = textOf(bytes)
        } catch (error) {
          if (error?.code !== 'binary-unsupported') throw error
          // Binary preimage: **write only when the host has a binary write seam** (feature-detect; neither current line has one).
          // Otherwise ⇒ explicit `failed/binary-unsupported` (no mojibake, no pretending success).
          const writeBytes = typeof ctx.fs?.writeBytes === 'function' ? ctx.fs.writeBytes.bind(ctx.fs) : null
          if (writeBytes === null) throw error
          await writeBytes(row.target, bytes, expected, undefined, policy)
          artifacts.push({ path: row.path, status: 'restored', via: 'bytes' })
          continue
        }
        await ctx.fs.writeText(row.target, text, expected, undefined, policy)
        artifacts.push({ path: row.path, status: 'restored' })
      } catch (error) {
        artifacts.push({ path: row.path, status: 'failed', reason: error?.code ?? 'write-failed' })
      }
    }
    const complete = artifacts.every((row) => ['restored', 'deleted'].includes(row.status))
    return {
      versionId: ticket.versionId,
      complete,
      context: { messages: contextMessages, restored: contextRestored, changed: contextWanted && ticket.changed === true },
      artifacts,
      ...(restoreRecord ? { checkpointId: restoreRecord.versionId } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  }

  /** Markdown transcript of a surface (used by the export bundle). */
  function markdownOf(entries) {
    return entries.map(({ message }) => {
      const role = typeof message?.role === 'string' ? message.role : 'assistant'
      const blocks = Array.isArray(message?.content) ? message.content : []
      const text = blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('')
      return `## ${role}\n\n${text}`.trim()
    }).join('\n\n')
  }

  /**
   * Export ONE entry as data for a zip bundle (READ-ONLY: never rolls back,
   * never touches the workspace). Checkpoint entries ship their file preimages
   * (bytes, relative paths, deleted marker); readpoint entries ship the marker
   * text. Both always ship a manifest.
   */
  async function exportEntry(args) {
    const sessionId = String(args?.sessionId ?? '')
    const versionId = String(args?.versionId ?? '')
    const session = sessionOf(sessionId)
    const events = sessionEvents(session)
    const records = await preimages.records(sessionId)
    const checkpoint = records.find((record) => record.versionId === versionId)
    if (checkpoint) {
      const files = []
      for (const file of checkpoint.files) {
        if (file.sha256 === null) {
          files.push({ path: file.path, deleted: true, sha256: null, size: 0, base64: null })
          continue
        }
        const bytes = await preimages.objectStore.read(file.sha256)
        files.push({
          path: file.path,
          deleted: false,
          sha256: file.sha256,
          size: bytes.byteLength,
          base64: Buffer.from(bytes).toString('base64'),
        })
      }
      const turn = turnAtSeq(events, checkpoint.cutSeq)
      const target = surfaceEntriesOf(events.slice(0, checkpoint.cutSeq + 1), foldEvents)
      return {
        filename: `simple-chat-edit-checkpoint-${turn ?? 'x'}-${versionId}.zip`,
        manifest: {
          format: 'dsh-simple-chat-edit/restore-export@1',
          source: 'checkpoint',
          sessionId,
          versionId,
          turn,
          kind: 'preimage',
          createdAt: checkpoint.createdAt,
          cutSeq: checkpoint.cutSeq,
          files: files.map(({ base64: _base64, ...rest }) => rest),
        },
        files,
        originalText: markdownOf(target),
      }
    }
    const snapshot = typeof seam?.snapshot === 'function' ? seam.snapshot(sessionId) : { versions: [] }
    const version = (snapshot?.versions ?? []).find((candidate) => candidate?.versionId === versionId && candidate.kind !== 'replace')
    if (!version) throw editorError('version-not-found', `entry "${versionId}" not found in session "${sessionId}"`)
    return {
      filename: `simple-chat-edit-readpoint-${turnAtSeq(events, version.boundarySeq) ?? 'x'}-${versionId}.zip`,
      manifest: {
        format: 'dsh-simple-chat-edit/restore-export@1',
        source: 'readpoint',
        sessionId,
        versionId,
        turn: turnAtSeq(events, version.boundarySeq),
        kind: version.kind ?? '',
        createdAt: version.createdAt ?? null,
        boundarySeq: version.boundarySeq ?? null,
        messageCount: version.messageCount ?? null,
        files: [],
      },
      files: [],
      originalText: typeof version.markerText === 'string' ? version.markerText : '',
    }
  }

  /**
   * ONE restore list: readpoints (operation boundaries, live projection) and
   * checkpoint preimages (this store) merged newest-first with pagination.
   * Every row carries what the UI needs: turn, kind, file preimage flag, the
   * jump seq and whether the entry is usable.
   */
  async function listUnified(args) {
    const sessionId = String(args?.sessionId ?? '')
    const session = sessionOf(sessionId)
    const prunedCheckpoints = await preimages.prunePendingAndRecords(sessionId, { maxAgeMs: CHECKPOINT_PENDING_MAX_AGE_MS, at: now() })
    const events = sessionEvents(session)
    // Lazy index build: one scan builds the table, replacing the per-entry backward linear scan (see the buildTurnIndex comment).
    // The table cost is paid only when readpoints/checkpoints actually exist (empty list ⇒ zero cost).
    let turnIndex = null
    const turnOf = (seq) => {
      if (turnIndex === null) turnIndex = buildTurnIndex(events)
      return turnAtIndex(turnIndex, seq, events.length)
    }
    const snapshot = typeof seam?.snapshot === 'function' ? seam.snapshot(sessionId) : { versions: [] }
    const readpoints = (snapshot?.versions ?? [])
      .filter((version) => version && version.kind !== 'replace')
      .map((version) => ({
        id: version.versionId,
        versionId: version.versionId,
        kind: version.kind,
        boundarySeq: version.boundarySeq,
        createdAt: version.createdAt,
        turn: turnOf(version.boundarySeq),
        messageCount: Number.isSafeInteger(version.messageCount) ? version.messageCount : 0,
        markerText: typeof version.markerText === 'string' ? version.markerText : '',
        fileCount: Array.isArray(version.touchedFiles) ? version.touchedFiles.length : 0,
        hasFilePreimage: Array.isArray(version.touchedFiles) && version.touchedFiles.length > 0,
        filesUnavailable: false,
        filesComplete: true,
        pending: false,
        warnings: [],
      }))
    const checkpoints = prunedCheckpoints.records.map((record) => ({
      id: record.versionId,
      versionId: record.versionId,
      kind: 'preimage',
      boundarySeq: record.cutSeq,
      createdAt: record.createdAt,
      turn: turnOf(record.cutSeq),
      messageCount: record.cutSeq + 1,
      markerText: '',
      fileCount: record.files.length,
      hasFilePreimage: record.files.length > 0 && record.filesComplete !== false,
      filesUnavailable: record.filesUnavailable === true,
      filesComplete: record.filesComplete !== false,
      pending: record.pending === true,
      warnings: Array.isArray(record.warnings) ? record.warnings : [],
    }))
    const offset = Math.max(0, Number(args?.offset) || 0)
    const limit = Math.min(100, Math.max(1, Number(args?.limit) || 20))
    return { sessionId, ...mergeRestoreEntries(readpoints, checkpoints, { offset, limit }) }
  }

  /**
   * The session's checkpoint records as UI-safe metadata (no file bytes, no
   * paths of unreadable snapshots — the preview owns the per-file detail).
   */
  async function listCheckpoints(sessionId) {
    sessionOf(sessionId)
    const pruned = await preimages.prunePendingAndRecords(sessionId, { maxAgeMs: CHECKPOINT_PENDING_MAX_AGE_MS, at: now() })
    const records = pruned.records
    const checkpoints = records.slice().reverse().map((record) => ({
      versionId: record.versionId,
      kind: record.kind,
      cutSeq: record.cutSeq,
      createdAt: record.createdAt,
      fileCount: record.files.length,
      filesComplete: record.filesComplete !== false,
      filesUnavailable: record.filesUnavailable === true,
      pending: record.pending === true,
      warnings: Array.isArray(record.warnings) ? record.warnings : [],
    }))
    return { sessionId, checkpoints }
  }

  /**
   * **Overdue pending pruning** (shared entry for startup / periodic / manual).
   * The criteria live in `prunePending`: only deletes `pending === true` and overdue — committed records
   * and fresh pending (operations in progress) are never touched; idempotent (nothing to delete ⇒ 0).
   * @returns {Promise<{sessions:number, removed:number}>}
   */
  async function pruneStalePending({ maxAgeMs = CHECKPOINT_PENDING_MAX_AGE_MS } = {}) {
    const result = await preimages.pruneAllPending({ maxAgeMs, at: now() })
    if (result.removed > 0) {
      log(`simple-chat-edit: pending 剪枝 → 清理 ${result.removed} 条超龄 pending（扫描 ${result.sessions} 个会话索引）`)
    }
    return result
  }

  /** GC = checkpoint refs + live undo tickets + artifact-store refCounts (never delete a pinned object). */
  async function collectGarbage({ extraKeep = [] } = {}) {
    let artifactRefs = []
    try {
      artifactRefs = [...(seam?.referencedShas?.() ?? [])]
    } catch (error) {
      log(`simple-chat-edit: checkpoint GC could not read artifact refCounts: ${String(error)}`)
    }
    return preimages.collect({ extraKeep: [...artifactRefs, ...extraKeep] })
  }

  const envelope = (fn) => async (args) => {
    try { return { ok: true, value: await fn(args) } }
    catch (error) { return { ok: false, error: { code: error?.code ?? 'internal', message: error?.message ?? String(error) } } }
  }

  return {
    previewCheckpoint,
    previewContextAt,
    executeCheckpoint,
    listCheckpoints,
    listUnified,
    list: envelope((args) => listCheckpoints(String(args?.sessionId ?? ''))),
    restoreList: envelope((args) => listUnified(args)),
    exportEntry,
    restoreExport: envelope((args) => exportEntry(args)),
    preview: envelope((args) => previewCheckpoint(String(args?.sessionId ?? ''), String(args?.versionId ?? ''))),
    execute: envelope((args) => executeCheckpoint(args)),
    collectGarbage,
    pruneStalePending,
    pruneTickets: () => { for (const [key, ticket] of tickets) if (ticket.expires <= now()) tickets.delete(key) },
  }
}
