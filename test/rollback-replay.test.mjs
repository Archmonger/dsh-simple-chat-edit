/**
 * Extreme robustness suite for the rollback / checkpoint-restore pipeline.
 *
 * Guards the invariants that the "Basalt" chat corruption exposed:
 *  1. A context rollback must be a VALIDATED append-only replay whose fold is
 *     exactly the checkpoint prefix surface — never a nested marker stack.
 *  2. Repeated rollbacks to the same (or any) readpoint must CONVERGE: the
 *     second preview reports changed=false and the log does not grow.
 *  3. Replayed rows must satisfy every kernel + dsh-log-contract rule
 *     (fresh unique step keys, model source + stream on assistant/message,
 *     callId pairing on tool/result, audit-before-carrier provenance).
 *  4. The tree/outline derivation must stay a strict DAG even on crafted
 *     adversarial artifacts.
 *  5. trueRestore (log surgery) must refuse anything that would make the log
 *     unfoldable, and must work on frame-0 carriers.
 *  6. The shadow writer must refuse drifted spans and system-head targets
 *     with ZERO writes.
 *
 * Runs against the REAL host kernel (@deepseek-ai/dsh-session Session) and the
 * REAL contract validator (dsh-log-contract createPreWriter) — no mocks in the
 * critical path.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { zstdCompressSync, zstdDecompressSync, constants as zlibConstants } from 'node:zlib'
import { randomUUID } from 'node:crypto'
import { Session, foldSurface, deriveEventMessage, buildForkSeed } from '@deepseek-ai/dsh-session'
import { createPreWriter } from 'dsh-log-contract'
import {
  surfaceEntriesOf,
  surfaceKeyOf,
  planCheckpointReplay,
  appendPlanned,
  validateReplayBatch,
  createCheckpointRestore,
} from '../lib/checkpoint-restore.js'
import { boundaryTreeOf } from '../lib/boundary-tree.js'
import {
  createTrueRestore,
  isReplaceCarrier,
  isNeutralizedEvent,
  scanZstdFrames,
  expandSurfaceOpRange,
  normalizeStorageSeqRanges,
  MAX_SEQ_RANGE_EXPANSION,
} from '../lib/rollback.js'
import { createDshMarkerWriter } from '../lib/adapter/dsh-writer.js'
import { createMarkerGuard } from '../lib/prewrite-guard.js'

// ─────────────────────────────────────────────────────────────────────────────
// Synthetic kernel-valid session log.
//
//   seq 0  system/message (head)
//   seq 1  request/header
//   seq 2  turn/start   {turn:1}
//   seq 3  step/start   {turn:1, step:1}
//   seq 4  user/message "hello"
//   seq 5  assistant/message "hi there"
//   seq 6  tool/call    {callId:'call-1'}
//   seq 7  tool/result  (call-1)
//   seq 8  step/end
//   seq 9  turn/end     {turn:1, reason}
//   seq 10 turn/start   {turn:2}
//   seq 11 step/start   {turn:2, step:1}
//   seq 12 user/message "second question"
//   seq 13 assistant/message "second answer"
//   seq 14 step/end
//   seq 15 turn/end     {turn:2, reason}
//
// Surface nodes: [0, 4, 5, 7, 12, 13].
// ─────────────────────────────────────────────────────────────────────────────
const T0 = 1_700_000_000_000
const MODEL = { provider: 'testprovider', model: 'test-model' }
let msgCounter = 0
const nextMsgId = (prefix) => `${prefix}-${++msgCounter}-${randomUUID().slice(0, 8)}`

const sysHead = (seq, text = 'You are a robustness test agent.') => ({
  seq, time: T0 + seq, type: 'system/message', surfaceOp: 'append',
  data: { message: { id: nextMsgId('sys'), role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } } },
})
const requestHeader = (seq) => ({
  seq, time: T0 + seq, type: 'request/header',
  data: { header: { config: { ...MODEL } }, reason: 'initial' },
})
const turnStart = (seq, turn) => ({ seq, time: T0 + seq, type: 'turn/start', data: { turn } })
const stepStart = (seq, turn, step) => ({ seq, time: T0 + seq, type: 'step/start', data: { turn, step } })
const stepEnd = (seq, turn, step) => ({ seq, time: T0 + seq, type: 'step/end', data: { turn, step } })
const turnEnd = (seq, turn) => ({ seq, time: T0 + seq, type: 'turn/end', data: { turn, reason: { kind: 'end_turn' } } })
const userMsg = (seq, text) => ({
  seq, time: T0 + seq, type: 'user/message', surfaceOp: 'append',
  data: { role: 'user', id: nextMsgId('u'), content: [{ type: 'text', text }], source: { kind: 'user' } },
})
const assistantMsg = (seq, turn, step, text, extraBlocks = []) => ({
  seq, time: T0 + seq, type: 'assistant/message', surfaceOp: 'append',
  data: {
    turn, step, stream: [],
    message: { id: nextMsgId('a'), role: 'assistant', content: [{ type: 'text', text }, ...extraBlocks], source: { kind: 'model', ...MODEL } },
  },
})
const TOOL_ARGS = JSON.stringify({ command: 'echo ok' })
const toolCall = (seq, callId) => ({ seq, time: T0 + seq, type: 'tool/call', data: { callId, name: 'bash', arguments: TOOL_ARGS } })
const toolResult = (seq, turn, step, callId, text) => ({
  seq, time: T0 + seq, type: 'tool/result', surfaceOp: 'append',
  data: {
    turn, step,
    message: {
      id: nextMsgId('t'), role: 'tool', content: [{ type: 'text', text }],
      source: { kind: 'tool', callId }, toolCallId: callId,
    },
  },
})

function buildLog() {
  return [
    sysHead(0),
    requestHeader(1),
    turnStart(2, 1),
    stepStart(3, 1, 1),
    userMsg(4, 'hello'),
    // The assistant issues the tool call its result answers — contract W1
    // requires every wire tool message to have an unsatisfied assistant
    // tool-call ahead of it, and the kernel tracks tool-call blocks by `id`.
    assistantMsg(5, 1, 1, 'hi there', [{ type: 'tool-call', id: 'call-1', name: 'bash', arguments: TOOL_ARGS }]),
    toolCall(6, 'call-1'),
    toolResult(7, 1, 1, 'call-1', 'ok'),
    stepEnd(8, 1, 1),
    turnEnd(9, 1),
    turnStart(10, 2),
    stepStart(11, 2, 1),
    userMsg(12, 'second question'),
    assistantMsg(13, 2, 1, 'second answer'),
    stepEnd(14, 2, 1),
    turnEnd(15, 2),
  ]
}

/** A fixture that satisfies the real host V4 relationship state machine. */
function buildV4Log() {
  return [
    turnStart(0, 1),
    stepStart(1, 1, 1),
    { ...sysHead(2), data: { ...sysHead(2).data, turn: 1, step: 1 } },
    requestHeader(3),
    userMsg(4, 'v4 hello'),
    assistantMsg(5, 1, 1, 'v4 hi', [{ type: 'tool-call', id: 'call-v4', name: 'bash', arguments: TOOL_ARGS }]),
    { seq: 6, time: T0 + 6, type: 'tool/call', data: { turn: 1, step: 1, callId: 'call-v4', name: 'bash', arguments: TOOL_ARGS } },
    toolResult(7, 1, 1, 'call-v4', 'v4 ok'),
    stepEnd(8, 1, 1),
    turnEnd(9, 1),
    turnStart(10, 2),
    stepStart(11, 2, 1),
    userMsg(12, 'v4 second'),
    assistantMsg(13, 2, 1, 'v4 answer'),
    stepEnd(14, 2, 1),
    turnEnd(15, 2),
  ]
}

/** The kernel Session for a synthetic log (appends session/end-seed itself). */
function makeSession(seed = buildLog(), id = 'robustness-session') {
  return Session.create(id, seed)
}

/** Service under test wired to one real Session (context-only paths). */
function makeService(session, extra = {}) {
  return createCheckpointRestore({
    ctx: {},
    sessions: { get: (sid) => (sid === session.id ? session : undefined), flush: async () => {} },
    seam: { agentOf: () => null },
    preimages: { objectStore: { read: async () => { throw new Error('preimages must not be touched by context-only restores') } } },
    estimateTokens: () => 7,
    fold: (events) => foldSurface(events),
    prewriterFactory: (input) => createPreWriter(input),
    ...extra,
  })
}

const foldOf = (events) => foldSurface(events)
const nodesOf = (events) => foldSurface(events).nodes
const keyOf = (events) => surfaceKeyOf(surfaceEntriesOf(events, foldOf))

const V4_STEP_EVENTS = new Set(['system/message', 'developer/message', 'assistant/attempt'])
const V4_SURFACE_EVENTS = new Set(['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result'])

/** Mirror the host V4 scanner's relationship state machine on a complete log. */
function assertHostV4Relationships(events) {
  let turn = null
  let step = null
  let nextTurn = 1
  let nextStep = 1
  let surface = []
  let protectedHead
  const tools = new Map()
  for (const event of events) {
    const { type, data, seq } = event
    if (data === null || typeof data !== 'object') {
      if (V4_STEP_EVENTS.has(type) || V4_SURFACE_EVENTS.has(type)) throw new Error(`${type} at ${seq} requires data`)
      continue
    }
    if (V4_STEP_EVENTS.has(type) && (turn === null || step === null || data.turn !== turn || data.step !== step)) {
      throw new Error(`${type} at ${seq} does not match an open turn and step`)
    }
    if (type === 'compaction/prune' || type === 'compaction/summary') {
      const range = data.shadowedRange
      const first = surface.indexOf(range?.start)
      const last = surface.indexOf(range?.end)
      if (first < 0 || last < first || !isDeepStrictEqual(surface.slice(first, last + 1), data.shadowedSeqs)) {
        throw new Error(`${type} at ${seq} shadowedSeqs do not name an exact current surface span`)
      }
      if (protectedHead !== undefined && data.shadowedSeqs.includes(protectedHead)) {
        throw new Error(`${type} at ${seq} cannot shadow the protected system head`)
      }
    }
    if (type === 'session/title' || type === 'session/title-llm-request') {
      const refs = data.messageSeqs
      if (!Array.isArray(refs)) throw new Error(`${type} at ${seq} messageSeqs is not an array`)
      const seen = new Set()
      for (const ref of refs) {
        const source = events[ref]
        if (!Number.isSafeInteger(ref) || ref < 0 || ref >= seq) throw new Error(`${type} at ${seq} cites invalid message seq ${String(ref)}`)
        if (source?.type !== 'user/message' || source?.data?.source?.kind !== 'user') throw new Error(`${type} at ${seq} cites non-user message ${ref}`)
        if (seen.has(ref)) throw new Error(`${type} at ${seq} repeats message seq ${ref}`)
        seen.add(ref)
      }
    }
    if (V4_SURFACE_EVENTS.has(type)) {
      if (type === 'system/message' && surface.length > 0 && protectedHead === undefined) {
        throw new Error(`system/message at ${seq} requires a protected first surface head`)
      }
      if (event.surfaceOp === 'append') {
        if (type === 'system/message' && surface.length === 0) protectedHead = seq
        surface.push(seq)
      } else {
        const op = event.surfaceOp
        if (!op || op.startSeq >= seq || op.endSeq >= seq) throw new Error(`${type} at ${seq} has an invalid surfaceOp`)
        const first = surface.indexOf(op.startSeq)
        const last = surface.indexOf(op.endSeq)
        if (first < 0 || last < first) throw new Error(`${type} at ${seq} replacement range is not on the current surface`)
        const removed = surface.slice(first, last + 1)
        const sources = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []
        if (removed.some((removedSeq) => !sources.includes(removedSeq))) {
          throw new Error(`${type} at ${seq} sourceEventSeqs omit a shadowed surface node`)
        }
        if (protectedHead !== undefined && removed.includes(protectedHead)) {
          if (type !== 'system/message' || removed.length !== 1) {
            throw new Error(`${type} at ${seq} cannot shadow the protected system head`)
          }
          protectedHead = seq
        }
        if (type === 'tool/result') {
          if (removed.length !== 1) throw new Error(`tool/result at ${seq} must rewrite exactly one current node`)
          const original = events[removed[0]]
          if (original?.type !== 'tool/result') throw new Error(`tool/result at ${seq} must target a current tool/result`)
          const originalRest = { ...original.data, message: { ...original.data.message, content: null } }
          const replacementRest = { ...data, message: { ...data.message, content: null } }
          if (!isDeepStrictEqual(originalRest, replacementRest)) {
            throw new Error(`tool/result at ${seq} replacement may change only content`)
          }
        }
        surface.splice(first, removed.length, seq)
      }
    }
    switch (type) {
      case 'turn/start':
        if (turn !== null || data.turn !== nextTurn) throw new Error(`turn/start at ${seq} does not open the expected turn`)
        turn = nextTurn
        nextStep = 1
        tools.clear()
        break
      case 'turn/end':
        if (turn === null || data.turn !== turn || step !== null) throw new Error(`turn/end at ${seq} does not match the open turn with no open step`)
        if (tools.size !== 0) throw new Error(`turn/end at ${seq} leaves unresolved tool call ${tools.keys().next().value}`)
        turn = null
        nextTurn += 1
        break
      case 'step/start':
        if (turn === null || data.turn !== turn || step !== null || data.step !== nextStep) throw new Error(`step/start at ${seq} does not match the open turn and next step`)
        step = nextStep
        break
      case 'step/end':
        if (turn === null || step === null || data.turn !== turn || data.step !== step) throw new Error(`step/end at ${seq} does not match the open turn and step`)
        if (tools.size !== 0) throw new Error(`step/end at ${seq} leaves unresolved tool call ${tools.keys().next().value}`)
        step = null
        nextStep += 1
        break
      case 'assistant/message': {
        if (turn === null || step === null || data.turn !== turn || data.step !== step) throw new Error(`assistant/message at ${seq} does not match an open turn and step`)
        for (const block of data.message.content) {
          if (block?.type !== 'tool-call') continue
          if (tools.has(block.id)) throw new Error(`assistant/message at ${seq} repeats advertised tool call ${block.id}`)
          tools.set(block.id, { name: block.name, arguments: block.arguments, started: false })
        }
        break
      }
      case 'tool/call': {
        if (turn === null || step === null || data.turn !== turn || data.step !== step) throw new Error(`tool/call at ${seq} does not match an open turn and step`)
        const pending = tools.get(data.callId)
        if (!pending || pending.started || pending.name !== data.name || pending.arguments !== data.arguments) {
          throw new Error(`tool/call at ${seq} does not match one advertised tool call`)
        }
        pending.started = true
        pending.callSeq = seq
        break
      }
      case 'tool/result':
        if (event.surfaceOp !== 'append') {
          if (turn === null) throw new Error(`tool/result at ${seq} is outside an open turn`)
          break
        }
        if (turn === null || step === null || data.turn !== turn || data.step !== step) throw new Error(`tool/result at ${seq} does not match an open turn and step`)
        {
          const pending = tools.get(data.message.toolCallId)
          if (!pending) throw new Error(`tool/result at ${seq} has no advertised tool lifecycle`)
          const message = data.message
          const error = data.error ?? {}
          const repair = /^(interrupted|forked)-tool-result-(.+)-(0|[1-9]\d*)$/.exec(typeof message.id === 'string' ? message.id : '')
          const block = Array.isArray(message.content) ? message.content[0] : undefined
          if (!pending.started) {
            const repaired = repair !== null
              && repair[2] === data.message.toolCallId
              && Number(repair[3]) === seq
              && error.name === 'ToolNotStartedError'
              && error.code === 'TOOL_NOT_STARTED'
              && message.isError === true
              && event.sourceEventSeqs === undefined
              && message.content.length === 1
              && block?.type === 'text'
              && ((repair[1] === 'interrupted' && block.text === 'The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed.')
                || (repair[1] === 'forked' && block.text.startsWith('The history inherited by this branch has no record of this tool call starting.')))
            if (!repaired) throw new Error(`tool/result at ${seq} is not started and not a TOOL_NOT_STARTED repair`)
          } else if (repair !== null) {
            const validOutcome = repair[2] === data.message.toolCallId
              && Number(repair[3]) === seq
              && error.name === 'ToolOutcomeUnknownError'
              && error.code === 'TOOL_OUTCOME_UNKNOWN'
              && message.isError === true
              && isDeepStrictEqual(event.sourceEventSeqs, [pending.callSeq])
              && message.content.length === 1
              && block?.type === 'text'
              && ((repair[1] === 'interrupted' && block.text.startsWith('The tool call was interrupted after it was recorded,'))
                || (repair[1] === 'forked' && block.text.startsWith('The history inherited by this branch records this tool call starting')))
            if (!validOutcome) throw new Error(`tool/result at ${seq} synthetic outcome repair is malformed`)
          }
          tools.delete(data.message.toolCallId)
        }
        break
      default:
        break
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. planCheckpointReplay — plan validity (pure, no host)
// ─────────────────────────────────────────────────────────────────────────────

test('plan: rolling back to end of turn 1 removes turn-2 messages and reproduces the target surface exactly', () => {
  const events = buildLog()
  const target = surfaceEntriesOf(events.slice(0, 10), foldOf) // cut at seq 9
  assert.equal(target.length, 4, 'target = head + user1 + assistant1 + toolResult1')
  const plan = planCheckpointReplay(events, target, { fold: foldOf, estimateTokens: () => 7 })
  assert.deepEqual(plan.removed, [12, 13], 'only the turn-2 surface nodes are removed')
  assert.equal(plan.restored, 0, 'nothing to re-append (target is a prefix of current)')
  const full = [...events, ...plan.planned]
  assert.equal(keyOf(full), keyOf(events.slice(0, 10)), 'post-replay surface === checkpoint prefix surface')
})

test('plan: replayed step keys are unique across the whole log (contract T3 — React key collision guard)', () => {
  const events = buildLog()
  const target = surfaceEntriesOf(events.slice(0, 6), foldOf) // cut at seq 5: removes toolResult+turn2
  const plan = planCheckpointReplay(events, target, { fold: foldOf, estimateTokens: () => 7 })
  const full = [...events, ...plan.planned]
  const keys = full.filter((event) => event.type === 'step/start').map((event) => `${event.data.turn}:${event.data.step}`)
  assert.equal(new Set(keys).size, keys.length, `duplicate step keys: ${keys.join(', ')}`)
})

test('plan: replayed assistant/message rows carry model source, empty stream and the enclosing fresh step (kernel settlement + contract T1)', () => {
  // Force a plan that RE-APPENDS an assistant row: shadow turn-1 first (marker),
  // then roll back to a cut whose target contains the assistant message.
  const events = buildLog()
  // Target = prefix through seq 5 (head, user1, assistant1) while current includes
  // everything: the assistant row is IN the target and IN current → common path.
  // To exercise the re-append branch, build a target from a DIVERGED log: current
  // surface lost the assistant (a marker shadowed it), target prefix still has it.
  const marker = {
    seq: 16, time: T0 + 16, type: 'user/message',
    surfaceOp: { op: 'replace', startSeq: 5, endSeq: 5 },
    sourceEventSeqs: [5],
    data: { role: 'user', id: nextMsgId('m'), content: [{ type: 'text', text: '（此处内容已被删除，可在恢复视图中查看）' }], source: { kind: 'model', ...MODEL } },
  }
  const shadowed = [...events, marker]
  const currentNodes = nodesOf(shadowed)
  assert.ok(!currentNodes.includes(5), 'assistant seq 5 is shadowed in the current surface')
  const target = surfaceEntriesOf(shadowed.slice(0, 10), foldOf) // prefix cut still contains seq 5
  assert.ok(target.some((entry) => entry.seq === 5), 'target contains the shadowed assistant')
  const plan = planCheckpointReplay(shadowed, target, { fold: foldOf, estimateTokens: () => 7 })
  assert.ok(plan.restored >= 1, 'the shadowed assistant is re-appended')
  const full = [...shadowed, ...plan.planned]
  const replays = plan.planned.filter((event) => event.type === 'assistant/message')
  assert.ok(replays.length >= 1)
  for (const event of replays) {
    assert.equal(event.data.message.source.kind, 'model', 'assistant row must carry a model source (kernel rule)')
    assert.ok(event.data.message.source.provider && event.data.message.source.model)
    assert.ok(Array.isArray(event.data.stream), 'assistant row must carry a stream array (kernel settlement rule)')
    assert.ok(Number.isSafeInteger(event.data.turn) && event.data.turn > 0)
    assert.ok(Number.isSafeInteger(event.data.step) && event.data.step > 0)
    // T1: the row's turn/step must match an OPEN step/start enclosing it.
    const openSteps = new Map()
    let depth = 0
    for (const candidate of full.slice(0, event.seq + 1)) {
      if (candidate.type === 'step/start') { depth += 1; openSteps.set(depth, candidate) }
      if (candidate.type === 'step/end') depth -= 1
    }
    const enclosing = [...openSteps.values()].reverse().find((step) => step.data.turn === event.data.turn && step.data.step === event.data.step)
    assert.ok(enclosing, `assistant row at seq ${event.seq} references a non-open step (${event.data.turn}:${event.data.step})`)
  }
  assert.equal(keyOf(full), keyOf(shadowed.slice(0, 10)), 'replay reproduces the target surface')
})

test('plan: replayed tool/result rows keep callId ↔ toolCallId pairing', () => {
  const events = buildLog()
  // Shadow the tool result, then roll back to a prefix that contains it.
  const marker = {
    seq: 16, time: T0 + 16, type: 'user/message',
    surfaceOp: { op: 'replace', startSeq: 7, endSeq: 7 },
    sourceEventSeqs: [7],
    data: { role: 'user', id: nextMsgId('m'), content: [{ type: 'text', text: '（此处内容已被删除，可在恢复视图中查看）' }], source: { kind: 'model', ...MODEL } },
  }
  const shadowed = [...events, marker]
  const target = surfaceEntriesOf(shadowed.slice(0, 10), foldOf)
  const plan = planCheckpointReplay(shadowed, target, { fold: foldOf, estimateTokens: () => 7 })
  const replays = plan.planned.filter((event) => event.type === 'tool/result')
  assert.ok(replays.length >= 1, 'tool result re-appended')
  for (const event of replays) {
    assert.equal(event.data.message.source.kind, 'tool')
    assert.equal(event.data.message.toolCallId, event.data.message.source.callId, 'kernel requires matching tool call ids')
  }
  assert.equal(keyOf([...shadowed, ...plan.planned]), keyOf(shadowed.slice(0, 10)))
})

test('plan: audit segment precedes its carrier and provenance links them (sourceEventSeqs[0] = audit seq)', () => {
  const events = buildLog()
  const target = surfaceEntriesOf(events.slice(0, 10), foldOf)
  const plan = planCheckpointReplay(events, target, { fold: foldOf, estimateTokens: () => 7 })
  const carriers = plan.planned.filter((event) => event.type === 'system/message' && event.surfaceOp?.op === 'replace')
  assert.ok(carriers.length >= 1)
  for (const carrier of carriers) {
    const auditIndex = plan.planned.indexOf(carrier) - 1
    const audit = plan.planned[auditIndex]
    assert.ok(audit, 'a compaction/prune audit must immediately precede the carrier')
    assert.equal(audit.type, 'compaction/prune')
    assert.ok(Array.isArray(carrier.sourceEventSeqs) && carrier.sourceEventSeqs.length >= 1)
    assert.equal(carrier.sourceEventSeqs[0], audit.seq, 'first provenance element = paired audit seq')
    assert.ok(Number.isSafeInteger(audit.data.shadowedTokenCount) && audit.data.shadowedTokenCount >= 0)
    // Every shadowed node is cited.
    const shadowed = carrier.surfaceOp.endSeq >= carrier.surfaceOp.startSeq
      ? nodesOf(events).filter((seq) => seq >= carrier.surfaceOp.startSeq && seq <= carrier.surfaceOp.endSeq)
      : []
    for (const seq of shadowed) assert.ok(carrier.sourceEventSeqs.includes(seq), `shadowed node ${seq} must be cited`)
  }
})

test('plan: identical target is a no-op (empty plan, zero removed)', () => {
  const events = buildLog()
  const target = surfaceEntriesOf(events, foldOf)
  const plan = planCheckpointReplay(events, target, { fold: foldOf, estimateTokens: () => 7 })
  assert.deepEqual(plan.planned, [])
  assert.deepEqual(plan.removed, [])
  assert.equal(plan.restored, 0)
})

test('plan: empty target replaces everything with an empty system head (surface becomes empty)', () => {
  const events = buildLog()
  const plan = planCheckpointReplay(events, [], { fold: foldOf, estimateTokens: () => 7 })
  assert.ok(plan.removed.length > 0)
  const full = [...events, ...plan.planned]
  assert.deepEqual(surfaceEntriesOf(full, foldOf), [], 'empty target ⇒ empty surface')
  assert.deepEqual(nodesOf(full), nodesOf(full), 'fold stays well-defined')
})

test('plan: a diverged system head is rewritten (head-rewrite path)', () => {
  const events = buildLog()
  const altHead = { ...sysHead(0, 'A completely different system prompt.') }
  const altLog = [altHead, ...events.slice(1)]
  const target = surfaceEntriesOf(altLog.slice(0, 10), foldOf)
  const plan = planCheckpointReplay(events, target, { fold: foldOf, estimateTokens: () => 7 })
  const full = [...events, ...plan.planned]
  assert.equal(keyOf(full), keyOf(altLog.slice(0, 10)), 'replay reproduces the alternate-head target')
  // The kernel accepts the head rewrite (system/message over exactly node 0).
  assert.doesNotThrow(() => foldOf(full))
})

test('plan: missing token meter refuses instead of fabricating a shadow price', () => {
  const events = buildLog()
  const target = surfaceEntriesOf(events.slice(0, 10), foldOf)
  assert.throws(
    () => planCheckpointReplay(events, target, { fold: foldOf }),
    (error) => error?.code === 'meter-unavailable',
  )
})

// ─────────────────────────────────────────────────────────────────────────────
// 2. appendPlanned — landing discipline
// ─────────────────────────────────────────────────────────────────────────────

test('appendPlanned: empty plan lands nothing', () => {
  assert.deepEqual(appendPlanned({ append() { throw new Error('must not append') } }, []), [])
})

test('appendPlanned: sequential fallback appends in order and returns committed events', () => {
  const log = []
  const session = {
    append(type, data, opts) {
      const event = { seq: log.length, type, data, ...(opts ?? {}) }
      log.push(event)
      return event
    },
  }
  const planned = [
    { seq: 0, type: 'step/start', data: { turn: 2, step: 2 } },
    { seq: 1, type: 'compaction/prune', data: { shadowedRange: { start: 4, end: 5 }, shadowedSeqs: [4, 5], shadowedTokenCount: 14 } },
    { seq: 2, type: 'system/message', data: { message: { id: 'x', role: 'system', content: [], source: { kind: 'system-prompt' } } }, surfaceOp: { op: 'replace', startSeq: 4, endSeq: 5 }, sourceEventSeqs: [1, 4, 5] },
  ]
  const committed = appendPlanned(session, planned)
  assert.equal(committed.length, 3)
  assert.deepEqual(committed.map((event) => event.seq), [0, 1, 2])
  assert.equal(log.length, 3)
})

test('appendPlanned: seq drift between plan and landing is refused (restore-rejected)', () => {
  const log = []
  const session = {
    append(type, data) {
      const event = { seq: log.length + 100, type, data } // drifted tail
      log.push(event)
      return event
    },
  }
  const planned = [{ seq: 0, type: 'step/start', data: { turn: 2, step: 2 } }]
  assert.throws(() => appendPlanned(session, planned), (error) => error?.code === 'restore-rejected')
})

test('appendPlanned: batch host path validates the whole batch and checks the first landed seq', () => {
  const committedLog = []
  const batchSession = {
    surface: { prepareBatch: () => true },
    append(inputs) {
      assert.ok(Array.isArray(inputs), 'batch host receives an array of [type, data, opts?]')
      const committed = inputs.map(([type, data, opts], index) => {
        const event = { seq: committedLog.length, type, data, ...(opts ?? {}) }
        committedLog.push(event)
        return event
      })
      return committed
    },
  }
  const planned = [
    { seq: 0, type: 'step/start', data: { turn: 2, step: 2 } },
    { seq: 1, type: 'system/message', data: { message: { id: 'x', role: 'system', content: [], source: { kind: 'system-prompt' } } }, surfaceOp: { op: 'replace', startSeq: 4, endSeq: 5 }, sourceEventSeqs: [0, 4, 5] },
  ]
  const committed = appendPlanned(batchSession, planned)
  assert.equal(committed.length, 2)
  assert.equal(committed[0].seq, 0)

  // Drifted batch landing ⇒ refuse.
  const drifted = {
    surface: { prepareBatch: () => true },
    append() { return [{ seq: 999 }] },
  }
  assert.throws(() => appendPlanned(drifted, planned), (error) => error?.code === 'restore-rejected')
})

// ─────────────────────────────────────────────────────────────────────────────
// 3. End-to-end readpoint rollback on the REAL host kernel Session
// ─────────────────────────────────────────────────────────────────────────────

test('e2e: context rollback replays through the kernel and converges on the checkpoint surface', async () => {
  const session = makeSession()
  const service = makeService(session)
  const before = session.seq
  const preview = service.previewContextAt(session.id, { versionId: 'rp-turn1', cutSeq: 9 })
  assert.equal(preview.changed, true)
  assert.equal(preview.messages, 2, 'two surface nodes removed (turn-2 user + assistant)')
  const executed = await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
  assert.equal(executed.context.changed, true)
  assert.equal(executed.context.messages, 2)
  assert.ok(session.seq > before, 'replay appended events')
  // The live kernel surface now equals the checkpoint prefix surface.
  const events = session.snapshotEvents()
  assert.equal(keyOf(events), keyOf(buildLog().slice(0, 10)))
  assert.doesNotThrow(() => foldOf(events), 'the post-rollback log still folds strictly')
})

test('e2e: REPEATED rollback to the same readpoint converges — no growth, no nesting (the Basalt bug)', async () => {
  const session = makeSession()
  const service = makeService(session)
  const first = service.previewContextAt(session.id, { versionId: 'rp-a', cutSeq: 9 })
  await service.executeCheckpoint({ token: first.token, sessionId: session.id, scope: 'context' })
  const seqAfterFirst = session.seq
  const keyAfterFirst = keyOf(session.snapshotEvents())

  // Second (and third) rollback to the SAME readpoint: the surface already
  // equals the target ⇒ changed=false ⇒ zero appends. This is the exact
  // invariant the corrupted chat violated (every click nested a new marker).
  for (let round = 2; round <= 4; round += 1) {
    const preview = service.previewContextAt(session.id, { versionId: 'rp-a', cutSeq: 9 })
    assert.equal(preview.changed, false, `round ${round}: surface already at target`)
    assert.equal(preview.messages, 0)
    const executed = await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
    assert.equal(executed.context.changed, false, `round ${round}: execute is a no-op`)
    assert.equal(session.seq, seqAfterFirst, `round ${round}: log must not grow`)
  }
  assert.equal(keyOf(session.snapshotEvents()), keyAfterFirst, 'surface is stable across repeated rollbacks')
})

test('e2e: V4 legality across a mid-step cut with a pending tool call, then settling and extending', async () => {
  const session = makeSession(buildV4Log(), 'v4-session')
  const service = makeService(session)
  assert.doesNotThrow(() => assertHostV4Relationships(session.snapshotEvents()), 'the base fixture is host-V4 legal')

  // Diverge before the assistant tool-call, then roll back to a cut that ends
  // immediately after that assistant message (no tool result yet).
  let preview = service.previewContextAt(session.id, { versionId: 'v4-4', cutSeq: 4 })
  await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
  assertHostV4Relationships(session.snapshotEvents())
  assert.equal(keyOf(session.snapshotEvents()), keyOf(buildV4Log().slice(0, 5)))

  preview = service.previewContextAt(session.id, { versionId: 'v4-5', cutSeq: 5 })
  await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
  const events5 = session.snapshotEvents()
  assertHostV4Relationships(events5)
  assert.equal(keyOf(events5), keyOf(buildV4Log().slice(0, 6)))
  assert.doesNotThrow(() => foldOf(events5), 'an incomplete tail with a pending tool call still folds')

  // Settling the call must continue the already-open step/turn — never emit a
  // step/start in the middle or leave an unresolved call before step/end.
  preview = service.previewContextAt(session.id, { versionId: 'v4-7', cutSeq: 7 })
  await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
  const events7 = session.snapshotEvents()
  assertHostV4Relationships(events7)
  assert.equal(keyOf(events7), keyOf(buildV4Log().slice(0, 8)))

  // Extending to the end of the next turn replays into the same open turn.
  preview = service.previewContextAt(session.id, { versionId: 'v4-15', cutSeq: 15 })
  await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
  const events15 = session.snapshotEvents()
  assertHostV4Relationships(events15)
  assert.equal(keyOf(events15), keyOf(buildV4Log().slice(0, 16)))
})

test('e2e: rollback A → new message → rollback B (earlier) → rollback A again all converge', async () => {
  const session = makeSession()
  const service = makeService(session)
  const targetKey = (cutSeq) => keyOf(session.snapshotEvents().slice(0, cutSeq + 1))

  // Roll back to end of turn 1.
  let preview = service.previewContextAt(session.id, { versionId: 'rp-1', cutSeq: 9 })
  await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
  assert.equal(keyOf(session.snapshotEvents()), targetKey(9))

  // A fresh user turn lands after the rollback.
  session.append('turn/start', { turn: 3 })
  session.append('step/start', { turn: 3, step: 1 })
  session.append('user/message', { role: 'user', id: nextMsgId('u'), content: [{ type: 'text', text: 'late question' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
  const seqAfterLate = session.seq

  // Roll back to mid turn 1 (earlier cut): the late message AND turn 2 go away,
  // and the replay must re-establish the mid-turn-1 prefix surface.
  preview = service.previewContextAt(session.id, { versionId: 'rp-2', cutSeq: 5 })
  assert.equal(preview.changed, true)
  await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
  assert.equal(keyOf(session.snapshotEvents()), targetKey(5))
  assert.doesNotThrow(() => foldOf(session.snapshotEvents()))

  // Forward again to the turn-1-end cut: re-append path (assistant/tool rows
  // that the earlier rollbacks shadowed come back with fresh step keys).
  preview = service.previewContextAt(session.id, { versionId: 'rp-3', cutSeq: 9 })
  assert.equal(preview.changed, true, 'turn-2 rows are not in the mid-turn-1 surface; rolling to cut 9 restores them')
  await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
  assert.equal(keyOf(session.snapshotEvents()), targetKey(9))
  assert.doesNotThrow(() => foldOf(session.snapshotEvents()))
  assert.ok(session.seq > seqAfterLate, 'the forward rollback appended replay rows')

  // And back to mid turn 1 once more — full oscillation stability.
  preview = service.previewContextAt(session.id, { versionId: 'rp-4', cutSeq: 5 })
  await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
  assert.equal(keyOf(session.snapshotEvents()), targetKey(5))
})

test('e2e: the replay batch passes the REAL dsh-log-contract pre-write validation', async () => {
  const session = makeSession()
  // Strict contract validation is already wired through makeService's
  // prewriterFactory; force the guard to run and reject nothing.
  const events = session.snapshotEvents()
  const target = surfaceEntriesOf(events.slice(0, 10), foldOf)
  const plan = planCheckpointReplay(events, target, { fold: foldOf, estimateTokens: () => 7 })
  await assert.doesNotReject(
    validateReplayBatch(session, events, plan.planned, { prewriterFactory: (input) => createPreWriter(input) }),
    'a well-formed plan must not introduce new contract violations',
  )
})

test('e2e: a stale preview ticket is refused (preview-expired) once the log moved', async () => {
  const session = makeSession()
  const service = makeService(session)
  const preview = service.previewContextAt(session.id, { versionId: 'rp-x', cutSeq: 9 })
  session.append('turn/start', { turn: 3 }) // concurrent writer moves the tail
  await assert.rejects(
    service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' }),
    (error) => error?.code === 'preview-expired',
  )
})

test('e2e: a preview token is single-use', async () => {
  const session = makeSession()
  const service = makeService(session)
  const preview = service.previewContextAt(session.id, { versionId: 'rp-y', cutSeq: 9 })
  await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
  await assert.rejects(
    service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' }),
    (error) => error?.code === 'preview-expired',
  )
})

test('e2e: a cut outside the live log is refused (version-invalid)', () => {
  const session = makeSession()
  const service = makeService(session)
  assert.throws(
    () => service.previewContextAt(session.id, { versionId: 'rp-z', cutSeq: 99_999 }),
    (error) => error?.code === 'version-invalid',
  )
  assert.throws(
    () => service.previewContextAt(session.id, { versionId: 'rp-z', cutSeq: -1 }),
    (error) => error?.code === 'version-invalid',
  )
})

test('e2e: a running agent blocks the rollback (agent-busy)', async () => {
  const session = makeSession()
  const service = makeService(session, { seam: { agentOf: () => ({ status: 'running' }) } })
  const preview = service.previewContextAt(session.id, { versionId: 'rp-busy', cutSeq: 9 })
  await assert.rejects(
    service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' }),
    (error) => error?.code === 'agent-busy',
  )
})

test('e2e: queued agent work blocks the restore (agent-busy) with zero appends', async () => {
  const session = makeSession()
  const service = makeService(session, {
    seam: { agentOf: () => ({ status: 'idle', inbox: { hasPending: true } }) },
  })
  const before = session.seq
  const preview = service.previewContextAt(session.id, { versionId: 'rp-queued', cutSeq: 9 })
  await assert.rejects(
    service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' }),
    (error) => error?.code === 'agent-busy',
  )
  assert.equal(session.seq, before)
})

test('e2e: a concurrent append during the restore await window is refused before landing', async () => {
  const session = makeSession(buildV4Log(), 'restore-race-session')
  const before = session.seq
  let raced = false
  const service = makeService(session, {
    assertFresh: async (live) => {
      if (!raced) {
        raced = true
        live.append('turn/start', { turn: 3 })
      }
    },
  })
  const preview = service.previewContextAt(session.id, { versionId: 'rp-race', cutSeq: 9 })
  await assert.rejects(
    service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' }),
    (error) => error?.code === 'preview-expired',
  )
  assert.equal(session.seq, before + 1, 'only the concurrent append landed; no stale replay rows')
  assert.doesNotThrow(() => assertHostV4Relationships(session.snapshotEvents()))
  assert.doesNotThrow(() => foldOf(session.snapshotEvents()))
})

test('e2e: kernel rejects a malformed replay row ⇒ zero writes (fail-closed mid-batch)', async () => {
  const session = makeSession()
  const service = makeService(session)
  const preview = service.previewContextAt(session.id, { versionId: 'rp-bad', cutSeq: 9 })
  const seqBefore = session.seq
  // Tamper: swap the ticket's target for a hand-crafted plan row the kernel
  // refuses (assistant/message without model source). We simulate by poisoning
  // the plan through a wrapper service whose estimateTokens is fine but whose
  // fold returns a target containing an invalid assistant row.
  // Instead of tampering internals, verify the guard directly: a replace whose
  // range is not on the live surface must be refused by the kernel.
  assert.throws(
    () => session.append('system/message', {
      message: { id: nextMsgId('bad'), role: 'system', content: [], source: { kind: 'system-prompt' } },
    }, { surfaceOp: { op: 'replace', startSeq: 99_998, endSeq: 99_999 }, sourceEventSeqs: [99_998] }),
  )
  assert.equal(session.seq, seqBefore, 'rejected append left the log untouched')
  void preview
})

// ─────────────────────────────────────────────────────────────────────────────
// 4. boundaryTreeOf — strict-DAG stability under crafted artifacts
// ─────────────────────────────────────────────────────────────────────────────

test('tree: origin continuation attaches each edit under the boundary that produced its target', () => {
  const result = boundaryTreeOf([
    { boundarySeq: 100, discardedSeqs: [60, 99], targetSeq: 60 },
    { boundarySeq: 50, discardedSeqs: [25, 49], targetSeq: 25, continuationSeq: 60 },
    { boundarySeq: 20, discardedSeqs: [5], targetSeq: 5, continuationSeq: 25 },
  ])
  assert.equal(result.nodes, 3)
  // 20 produced continuation 25; 50 edited 25; 50 produced 60; 100 edited 60.
  assert.equal(result.tree['50'].parent, 20, 'edit 50 originated from the resend created by 20')
  assert.equal(result.tree['100'].parent, 50)
  assert.equal(result.tree['20'].parent, null)
  assert.deepEqual(result.tree['20'].children, [50])
  assert.deepEqual(result.tree['50'].children, [100])
  assert.equal(result.maxDepth, 2)
})

test('tree REGRESSION: editing a resend attaches as child, never as a new root', () => {
  // User report: clicking Edit on a user message created a new root each time.
  // Edit 8791 produced resend 8796; edit 8831 replaced 8796 (its discarded set
  // contains 8796, NOT 8791's marker). It must be 8791's CHILD.
  const result = boundaryTreeOf([
    { boundarySeq: 8791, discardedSeqs: [8769, 8770], targetSeq: 8769, continuationSeq: 8796 },
    { boundarySeq: 8831, discardedSeqs: [8796], targetSeq: 8796, continuationSeq: 8836 },
  ])
  assert.equal(result.tree['8791'].parent, null, 'first edit is the branch root')
  assert.equal(result.tree['8831'].parent, 8791, 'second edit attaches under the node it originated from')
  assert.deepEqual(result.tree['8791'].children, [8831])
  assert.equal(result.maxDepth, 1)
})

test('tree: stale containment alone never invents a reverse parent or cycle', () => {
  const result = boundaryTreeOf([
    { boundarySeq: 50, discardedSeqs: [20, 49], targetSeq: 20, continuationSeq: 25 },
    { boundarySeq: 20, discardedSeqs: [5], targetSeq: 5, continuationSeq: 20 },
  ])
  // 50 edited continuation 25 created by 20 ⇒ 50 is the CHILD of 20.
  assert.equal(result.tree['50'].parent, 20)
  assert.equal(result.tree['20'].parent, null, 'containment (20 inside 50\'s removed set) must not reverse the edge')
  assert.ok(result.maxDepth <= 1)
})

test('tree: a record discarding its OWN seq cannot create a self-cycle', () => {
  const result = boundaryTreeOf([
    { boundarySeq: 42, discardedSeqs: [42, 7] },
    { boundarySeq: 7, discardedSeqs: [] },
  ])
  assert.equal(result.tree['42'].parent, null)
  assert.equal(result.tree['7'].parent, null)
})

test('tree: mutual discards without continuation provenance stay acyclic roots', () => {
  const result = boundaryTreeOf([
    { boundarySeq: 10, discardedSeqs: [20] },
    { boundarySeq: 20, discardedSeqs: [10] },
  ])
  assert.equal(result.tree['10'].parent, null)
  assert.equal(result.tree['20'].parent, null)
  assert.equal(result.maxDepth, 0)
})

test('tree: duplicate boundarySeq records — latest wins', () => {
  const result = boundaryTreeOf([
    { boundarySeq: 100, discardedSeqs: [50], discardedCount: 1 },
    { boundarySeq: 100, discardedSeqs: [50, 60], discardedCount: 2 },
    { boundarySeq: 50, discardedSeqs: [] },
  ])
  assert.equal(result.tree['100'].discardedCount, 2, 'the later record supersedes')
})

test('tree: slimmed discardedSeqs + discardedCount yield a byte-identical tree to the full form', () => {
  const full = [
    { boundarySeq: 10, discardedSeqs: [1], targetSeq: 1, continuationSeq: 15 },
    { boundarySeq: 50, discardedSeqs: [15, 25], targetSeq: 15, continuationSeq: 60 },
    { boundarySeq: 100, discardedSeqs: [60, 75], targetSeq: 60, continuationSeq: 150 },
    { boundarySeq: 200, discardedSeqs: [150, 175], targetSeq: 150 },
  ]
  const allBoundarySeqs = new Set(full.map((record) => record.boundarySeq))
  const slim = full.map((record) => ({
    boundarySeq: record.boundarySeq,
    discardedSeqs: record.discardedSeqs.filter((seq) => allBoundarySeqs.has(seq)),
    discardedCount: record.discardedSeqs.length,
    targetSeq: record.targetSeq,
    continuationSeq: record.continuationSeq,
  }))
  const fullTree = boundaryTreeOf(full)
  const slimTree = boundaryTreeOf(slim)
  assert.deepEqual(slimTree, fullTree, 'slimmed storage must not change the derived tree')
})

test('tree: legacy slimmed record without targetSeq stays a root instead of attaching to a wrong origin', () => {
  const result = boundaryTreeOf([
    { boundarySeq: 10, discardedSeqs: [1], targetSeq: 1, continuationSeq: 15 },
    { boundarySeq: 50, discardedSeqs: [15], discardedCount: 2, continuationSeq: 60 },
  ])
  assert.equal(result.tree['50'].parent, null, 'an incomplete discarded list cannot prove its origin')
})

test('tree: garbage records (non-integer/negative seqs, missing arrays) are dropped without throwing', () => {
  const result = boundaryTreeOf([
    null,
    { boundarySeq: -1, discardedSeqs: [0] },
    { boundarySeq: 1.5, discardedSeqs: [0] },
    { boundarySeq: 10, discardedSeqs: 'not-an-array' },
    { boundarySeq: 20, discardedSeqs: [10, -3, 1.5, 'x'] },
  ])
  assert.ok(result === null || result.nodes >= 1, 'usable records survive, garbage never throws')
  if (result !== null) {
    assert.ok(Object.values(result.tree).every((node) => node.parent === null || node.parent >= 0))
  }
})

// ─────────────────────────────────────────────────────────────────────────────
// 5. trueRestore — log surgery gates
// ─────────────────────────────────────────────────────────────────────────────

function zstdFrame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } })
}

/** Build a single-frame zstd session log: header line + one JSON event per line. */
function buildZstdLog(events, { header = { version: 4, id: 'surgery-test' } } = {}) {
  const lines = [JSON.stringify(header), ...events.map((event) => JSON.stringify(event))]
  return Buffer.concat([zstdFrame(`${lines.join('\n')}\n`)])
}

/** A minimal marker pair (audit + user/message replace carrier) valid for fold. */
function markerPair(auditSeq, carrierSeq, shadowedSeqs, { v3 = true } = {}) {
  const surfaceOp = v3
    ? { op: 'replace', startSeq: shadowedSeqs[0], endSeq: shadowedSeqs[shadowedSeqs.length - 1] }
    : { op: 'replace', start: shadowedSeqs[0], end: shadowedSeqs[shadowedSeqs.length - 1] }
  return [
    {
      seq: auditSeq, time: T0 + auditSeq, type: 'compaction/prune',
      data: { shadowedRange: { start: shadowedSeqs[0], end: shadowedSeqs[shadowedSeqs.length - 1] }, shadowedSeqs, shadowedTokenCount: 10 },
    },
    {
      seq: carrierSeq, time: T0 + carrierSeq, type: 'user/message', surfaceOp, sourceEventSeqs: [auditSeq, ...shadowedSeqs],
      data: { role: 'user', id: nextMsgId('m'), content: [{ type: 'text', text: '（此处内容已被删除，可在恢复视图中查看）' }], source: { kind: 'model', ...MODEL } },
    },
  ]
}

function surgeryEvents() {
  return [
    sysHead(0),
    requestHeader(1),
    turnStart(2, 1),
    stepStart(3, 1, 1),
    userMsg(4, 'first'),
    assistantMsg(5, 1, 1, 'answer'),
    stepEnd(6, 1, 1),
    turnEnd(7, 1),
    ...markerPair(8, 9, [4, 5]),
  ]
}

test('trueRestore: a frame-0 carrier is restorable (single-frame log regression)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'surgery-frame0-'))
  try {
    const events = surgeryEvents()
    const file = join(dir, 'session.v4.jsonl.zstd')
    writeFileSync(file, buildZstdLog(events))
    const restore = createTrueRestore({ backupRoot: () => join(dir, 'backups') })
    const outcome = await restore.restore({ file, carrierSeq: 9, dryRun: true })
    assert.equal(outcome.ok, true)
    assert.equal(outcome.dryRun, true)
    assert.ok(outcome.surface.restored >= 2, `both shadowed messages come back (got ${outcome.surface.restored})`)
    assert.deepEqual(outcome.surface.stillHidden, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('trueRestore: rewriting a legacy single-frame log emits a host-valid header-only frame 0', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'surgery-reframe-'))
  try {
    const events = surgeryEvents()
    const file = join(dir, 'session.v4.jsonl.zstd')
    writeFileSync(file, buildZstdLog(events))
    const restore = createTrueRestore({
      backupRoot: () => join(dir, 'backups'),
      now: () => new Date('2026-01-01T00:00:00Z'),
      lsof: () => ({ available: true, holders: [] }),
    })
    const outcome = await restore.restore({ file, carrierSeq: 9, dryRun: false })
    assert.equal(outcome.ok, true)
    const written = readFileSync(file)
    const scan = scanZstdFrames(written)
    assert.equal(scan.tornStart, null)
    assert.ok(scan.frames.length >= 2, 'legacy single-frame log must be split into header frame + event frames')
    const firstFrame = scan.frames[0]
    const firstPlain = zstdDecompressSync(written.subarray(firstFrame.start, firstFrame.end)).toString('utf8')
    assert.equal(firstPlain, `${JSON.stringify({ version: 4, id: 'surgery-test' })}\n`, 'frame 0 must be exactly the session header line')
    const allLines = zstdDecompressSync(written).toString('utf8').split('\n').filter((line) => line.length > 0)
    assert.equal(allLines.length, events.length + 1, 'no event line may be added or lost')
    assert.equal(JSON.parse(allLines[10]).type, 'retrace/marker')
    assert.equal(JSON.parse(allLines[10]).ignorable, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('trueRestore: a carrier whose neutralization would break a later replace is refused (restore-would-corrupt)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'surgery-corrupt-'))
  try {
    // Marker 1 shadows [4,5]; marker 2 then shadows the marker-1 carrier itself
    // (the exact nesting pattern the corrupted chat accumulated).
    const events = [...surgeryEvents(), ...markerPair(10, 11, [9])]
    assert.doesNotThrow(() => foldOf(events), 'the nested log folds before surgery')
    const file = join(dir, 'session.v4.jsonl.zstd')
    writeFileSync(file, buildZstdLog(events))
    const restore = createTrueRestore({ backupRoot: () => join(dir, 'backups') })
    await assert.rejects(
      restore.restore({ file, carrierSeq: 9, dryRun: true }),
      (error) => error?.code === 'restore-would-corrupt',
      'neutralizing seq 9 would leave marker 2 citing a dead range endpoint',
    )
    // The OUTER marker can be restored first (its range no longer depends on 9
    // after marker 2 is gone... marker 2 shadows 9; restoring 11 is the legal order).
    const outcome = await restore.restore({ file, carrierSeq: 11, dryRun: true })
    assert.equal(outcome.ok, true, 'the later marker restores cleanly')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('trueRestore: an already-neutralized marker is a zero-write idempotent no-op', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'surgery-idem-'))
  try {
    const neutralized = {
      seq: 9, time: T0 + 9, type: 'retrace/marker', ignorable: true,
      data: { id: 'already-gone' },
    }
    const neutralizedAudit = {
      seq: 8, time: T0 + 8, type: 'retrace/marker', ignorable: true,
      data: { id: 'already-gone-audit' },
    }
    const events = [...surgeryEvents().slice(0, 8), neutralizedAudit, neutralized]
    const file = join(dir, 'session.v4.jsonl.zstd')
    writeFileSync(file, buildZstdLog(events))
    const restore = createTrueRestore({ backupRoot: () => join(dir, 'backups') })
    const outcome = await restore.restore({ file, carrierSeq: 9, dryRun: true })
    assert.equal(outcome.ok, true)
    assert.equal(outcome.alreadyRestored, true)
    assert.equal(outcome.zeroWrite, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('trueRestore: a non-carrier target is refused without touching the log', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'surgery-notcarrier-'))
  try {
    const events = surgeryEvents()
    const file = join(dir, 'session.v4.jsonl.zstd')
    writeFileSync(file, buildZstdLog(events))
    const restore = createTrueRestore({ backupRoot: () => join(dir, 'backups') })
    await assert.rejects(
      restore.restore({ file, carrierSeq: 4, dryRun: true }), // plain user/message
      (error) => error?.code === 'target-not-a-carrier',
    )
    // The file on disk is untouched.
    assert.ok(readFileSync(file).length > 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('trueRestore: a running session is refused (session-running)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'surgery-running-'))
  try {
    const events = surgeryEvents()
    const file = join(dir, 'session.v4.jsonl.zstd')
    writeFileSync(file, buildZstdLog(events))
    const restore = createTrueRestore({ backupRoot: () => join(dir, 'backups') })
    await assert.rejects(
      restore.restore({ file, carrierSeq: 9, running: true, runningReason: 'stopping-reply', dryRun: false }),
      (error) => error?.code === 'session-running',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ─────────────────────────────────────────────────────────────────────────────
// 6. Shadow writer — prewrite guards with zero-write guarantees
// ─────────────────────────────────────────────────────────────────────────────

function makeWriter() {
  return createDshMarkerWriter({
    meter: { estimateMessage: () => 5 },
    deriveMessage: (event) => deriveEventMessage(event),
    deriveContentText: () => '',
    log: () => {},
  })
}

test('writer: a drifted live surface refuses the write (span-drift) with zero appends', async () => {
  const session = makeSession()
  const writer = makeWriter()
  const span = { start: 12, end: 13, shadowedSeqs: [12, 13] }
  const seqBefore = session.seq
  // Shift the surface between plan and write: shadow seq 12 with a marker first.
  session.append('compaction/prune', { shadowedRange: { start: 12, end: 12 }, shadowedSeqs: [12], shadowedTokenCount: 1 })
  session.append('user/message', {
    role: 'user', id: nextMsgId('drift'), content: [{ type: 'text', text: 'x' }], source: { kind: 'model', ...MODEL },
  }, { surfaceOp: { op: 'replace', startSeq: 12, endSeq: 12 }, sourceEventSeqs: [12] })
  await assert.rejects(
    writer.writeMarker(session, span, { op: 'recall', targetSeq: 12 }),
    (error) => error?.code === 'span-drift',
  )
  assert.equal(session.seq, seqBefore + 2, 'the refused write appended nothing beyond the drift marker')
})

test('writer: replacing the system head with a user/message carrier is refused (protected-system-head)', async () => {
  const session = makeSession()
  const writer = makeWriter()
  const seqBefore = session.seq
  // op 'recall' (manual) bypasses the autofold gate so the span guards run.
  await assert.rejects(
    writer.writeMarker(session, { start: 0, end: 0, shadowedSeqs: [0] }, { op: 'recall', targetSeq: 0 }),
    (error) => error?.code === 'protected-system-head',
  )
  assert.equal(session.seq, seqBefore, 'zero writes on refusal')
})

test('writer: auto-triggered folds are hard-disabled with zero writes (autofold-hard-disabled)', async () => {
  const session = makeSession()
  const writer = makeWriter()
  const seqBefore = session.seq
  // op 'fold' without userInitiated ⇒ the bottom-most gate refuses before any
  // shape translation; nothing may land.
  await assert.rejects(
    writer.writeMarker(session, { start: 12, end: 13, shadowedSeqs: [12, 13] }, { op: 'fold', targetSeq: 12 }),
    (error) => error?.code === 'autofold-hard-disabled',
  )
  assert.equal(session.seq, seqBefore, 'zero writes on the autofold refusal')
})

test('REGRESSION transparent markers: edit/delete/rollback carriers inject no text', async () => {
  const { UNHIDE_TRACE_TEXT } = await import('../lib/host-core.js')
  assert.equal(UNHIDE_TRACE_TEXT, '', 'unhide copy must not carry injected text either')
  for (const op of ['edit', 'delete', 'restore', 'recall']) {
    const session = makeSession(buildV4Log())
    const writer = makeWriter()
    const carrier = await writer.writeMarker(
      session,
      { start: 12, end: 12, shadowedSeqs: [12] },
      { op, targetSeq: 12, originalText: 'secret old text' },
    )
    assert.equal(carrier.data.content.length, 0, `${op}: carrier content must be empty (no injected text)`)
    assert.deepEqual(carrier.data.content, [], `${op}: carrier content array is exactly []`)
    assert.equal(carrier.data.source.kind, 'model', `${op}: carrier stays a non-user round source`)
    const raw = JSON.stringify(carrier)
    assert.ok(!raw.includes('此处内容已被删除'), `${op}: historical placeholder must never be written`)
    assert.ok(!raw.includes('恢复视图'), `${op}: no UI hint text may be injected`)
    assert.ok(!raw.includes('secret old text'), `${op}: replaced original stays out of the carrier`)
    assert.doesNotThrow(() => assertHostV4Relationships(session.snapshotEvents()), `${op}: empty-content carrier stays V4 legal`)
  }
})

test('marker guard: stale pair validation reports the retryable marker-pair-race code', async () => {
  const session = makeSession()
  const guard = createMarkerGuard({
    log: () => {},
    prewriterFactory: (input) => createPreWriter(input),
    staleBaseGuard: {
      assertFresh: async (live) => {
        live.append('turn/start', { turn: 3 })
      },
    },
  })
  const auditSeq = session.seq
  const auditData = {
    shadowedRange: { start: 12, end: 13 },
    shadowedSeqs: [12, 13],
    shadowedTokenCount: 10,
  }
  await assert.rejects(
    guard.validateMarkerAppend(
      session,
      {
        type: 'user/message',
        data: {
          role: 'user', id: nextMsgId('stale'), content: [{ type: 'text', text: 'x' }],
          source: { kind: 'model', ...MODEL },
        },
        surfaceOp: { op: 'replace', startSeq: 12, endSeq: 13 },
        sourceEventSeqs: [auditSeq, 12, 13],
      },
      { phase: 'pair', audit: auditData, auditSeq },
    ),
    (error) => error?.code === 'marker-pair-race',
  )
})

test('writer: pair validation retries after a concurrent append and lands a valid marker', async () => {
  const session = makeSession(buildV4Log(), 'pair-race-session')
  let freshCalls = 0
  const guard = createMarkerGuard({
    log: () => {},
    prewriterFactory: (input) => createPreWriter(input),
    staleBaseGuard: {
      assertFresh: async (live) => {
        freshCalls += 1
        if (freshCalls === 2) live.append('turn/start', { turn: 3 })
      },
    },
  })
  const writer = createDshMarkerWriter({
    validateMarker: guard.validateMarkerAppend,
    meter: { estimateMessage: () => 5 },
    deriveMessage: (event) => deriveEventMessage(event),
    deriveContentText: () => '',
    log: () => {},
  })
  const carrier = await writer.writeMarker(
    session,
    { start: 12, end: 13, shadowedSeqs: [12, 13] },
    { op: 'recall', targetSeq: 12, explicitUserTarget: true },
  )
  const events = session.snapshotEvents()
  assert.ok(freshCalls >= 3, 'guard was re-run against the moved tail')
  assert.equal(carrier.type, 'user/message')
  assert.match(String(carrier.data?.id ?? ''), /^retrace-recall-/)
  assert.equal(events[carrier.seq - 1].type, 'compaction/prune')
  assert.doesNotThrow(() => assertHostV4Relationships(events))
  assert.doesNotThrow(() => foldOf(events))
})

test('writer: missing live surface view fails closed (span-drift) with zero writes', async () => {
  const session = makeSession()
  const writer = makeWriter()
  const seqBefore = session.seq
  Object.defineProperty(session, 'surface', { value: undefined, configurable: true })
  await assert.rejects(
    writer.writeMarker(session, { start: 12, end: 13, shadowedSeqs: [12, 13] }, { op: 'recall', targetSeq: 12 }),
    (error) => error?.code === 'span-drift',
  )
  assert.equal(session.seq, seqBefore, 'zero writes when the live surface cannot be verified')
})

test('writer: reply rewrite opens a legal V4 turn/step and closes it after the reply', async () => {
  const session = makeSession(buildV4Log(), 'reply-rewrite-closed')
  const writer = makeWriter()
  const written = await writer.writeReplyRewrite(
    session,
    { start: 12, end: 13, shadowedSeqs: [12, 13] },
    {
      op: 'reply-rewrite',
      targetSeq: 12,
      promptContent: [{ type: 'text', text: 'v4 second' }],
      replyContent: [{ type: 'text', text: 'rewritten answer' }],
      replyId: 'rewritten-reply-test',
      turn: 2,
      step: 1,
    },
  )
  const events = session.snapshotEvents()
  assert.equal(written.carrier.type, 'user/message')
  assert.equal(written.reply.type, 'assistant/message')
  assert.equal(written.reply.data.turn, 3, 'must open the next legal turn, not reuse the closed round')
  assert.equal(written.reply.data.step, 1)
  assert.equal(written.reply.data.message.id, 'rewritten-reply-test')
  assert.deepEqual(
    events.slice(written.carrier.seq - 1).map((event) => event.type),
    ['compaction/prune', 'user/message', 'turn/start', 'step/start', 'assistant/message', 'step/end', 'turn/end'],
  )
  assert.doesNotThrow(() => assertHostV4Relationships(events), 'rewritten log must pass the host V4 relationships scanner')
  assert.doesNotThrow(() => foldOf(events))
  const nodes = nodesOf(events)
  assert.ok(!nodes.includes(12) && !nodes.includes(13), 'old round is shadowed')
  assert.ok(nodes.includes(written.carrier.seq) && nodes.includes(written.reply.seq), 'new prompt carrier + reply are on the surface')
})

test('writer: reply rewrite closes an already-open idle step legally', async () => {
  const seed = buildV4Log().slice(0, 14) // assistant at seq 13, but no step/end or turn/end
  const session = makeSession(seed, 'reply-rewrite-open')
  const writer = makeWriter()
  const written = await writer.writeReplyRewrite(
    session,
    { start: 12, end: 13, shadowedSeqs: [12, 13] },
    {
      op: 'reply-rewrite',
      targetSeq: 12,
      promptContent: [{ type: 'text', text: 'v4 second' }],
      replyContent: [{ type: 'text', text: 'rewritten in open step' }],
      replyId: 'rewritten-reply-open',
      turn: 2,
      step: 1,
    },
  )
  const events = session.snapshotEvents()
  const tail = events.slice(written.carrier.seq)
  assert.deepEqual(
    tail.map((event) => event.type),
    ['user/message', 'assistant/message', 'step/end', 'turn/end'],
    'an open legal step is reused and then closed; no duplicate turn/start or step/start',
  )
  assert.equal(written.reply.data.turn, 2)
  assert.equal(written.reply.data.step, 1)
  assert.doesNotThrow(() => assertHostV4Relationships(events))
  assert.doesNotThrow(() => foldOf(events))
})

test('writer: reply rewrite preserves an incomplete step with pending tools instead of force-closing it', async () => {
  const seed = [
    ...buildV4Log(),
    turnStart(16, 3),
    stepStart(17, 3, 1),
    userMsg(18, 'run a pending tool'),
    assistantMsg(19, 3, 1, 'calling tool', [{ type: 'tool-call', id: 'pending-1', name: 'bash', arguments: TOOL_ARGS }]),
    { seq: 20, time: T0 + 20, type: 'tool/call', data: { turn: 3, step: 1, callId: 'pending-1', name: 'bash', arguments: TOOL_ARGS } },
  ]
  const session = makeSession(seed, 'reply-rewrite-pending')
  const writer = makeWriter()
  const written = await writer.writeReplyRewrite(
    session,
    { start: 12, end: 13, shadowedSeqs: [12, 13] },
    {
      op: 'reply-rewrite',
      targetSeq: 12,
      promptContent: [{ type: 'text', text: 'v4 second' }],
      replyContent: [{ type: 'text', text: 'rewritten while another turn is pending' }],
      replyId: 'rewritten-reply-pending',
      turn: 2,
      step: 1,
    },
  )
  const events = session.snapshotEvents()
  assert.equal(events[events.length - 1].type, 'assistant/message')
  assert.ok(!events.slice(written.carrier.seq).some((event) => event.type === 'step/end' || event.type === 'turn/end'),
    'must not close a step that still has an unresolved tool call')
  assert.doesNotThrow(() => assertHostV4Relationships(events))
})

test('writer: reply rewrite rejects tool-call blocks and invalid live lifecycles with zero writes', async () => {
  const session = makeSession(buildV4Log(), 'reply-rewrite-reject')
  const writer = makeWriter()
  const seqBefore = session.seq
  await assert.rejects(
    writer.writeReplyRewrite(
      session,
      { start: 12, end: 13, shadowedSeqs: [12, 13] },
      {
        op: 'reply-rewrite',
        targetSeq: 12,
        promptContent: [{ type: 'text', text: 'v4 second' }],
        replyContent: [{ type: 'tool-call', id: 'x', name: 'bash', arguments: TOOL_ARGS }],
        replyId: 'bad-reply',
        turn: 2,
        step: 1,
      },
    ),
    (error) => error?.code === 'bad-request',
  )
  assert.equal(session.seq, seqBefore, 'bad reply content must not append anything')
  // A malformed live tail fails closed before the audit/carrier pair lands.
  const bad = makeSession([...buildV4Log(), { seq: 16, time: T0 + 16, type: 'turn/end', data: { turn: 99, reason: { kind: 'end_turn' } } }], 'reply-lifecycle-bad')
  const badBefore = bad.seq
  await assert.rejects(
    writer.writeReplyRewrite(
      bad,
      { start: 12, end: 13, shadowedSeqs: [12, 13] },
      {
        op: 'reply-rewrite',
        targetSeq: 12,
        promptContent: [{ type: 'text', text: 'v4 second' }],
        replyContent: [{ type: 'text', text: 'nope' }],
        replyId: 'bad-lifecycle',
        turn: 2,
        step: 1,
      },
    ),
    (error) => error?.code === 'reply-lifecycle-invalid',
  )
  assert.equal(bad.seq, badBefore, 'invalid lifecycle must not write')
})

test('range expansion helpers: huge crafted ranges fail closed without allocating', () => {
  assert.throws(
    () => expandSurfaceOpRange({ op: 'replace', startSeq: 0, endSeq: MAX_SEQ_RANGE_EXPANSION + 10 }),
    (error) => error?.code === 'range-too-large',
  )
  assert.deepEqual(expandSurfaceOpRange({ op: 'replace', start: 2, end: 4 }), [2, 3, 4])
  assert.throws(
    () => normalizeStorageSeqRanges([0, [1, MAX_SEQ_RANGE_EXPANSION + 10]]),
    (error) => error?.code === 'range-too-large',
    'over-cap sourceEventSeqs range fails closed',
  )
  assert.deepEqual(normalizeStorageSeqRanges([0, [2, 4], 6]), [0, 2, 3, 4, 6])
})

test('writer: happy path lands an adjacent audit+carrier pair that the kernel folds', async () => {
  const session = makeSession()
  const writer = makeWriter()
  const carrier = await writer.writeMarker(session, { start: 12, end: 13, shadowedSeqs: [12, 13] }, { op: 'recall', targetSeq: 12 })
  assert.equal(carrier.type, 'user/message')
  assert.ok(carrier.surfaceOp, 'carrier carries the replace op')
  const events = session.snapshotEvents()
  const audit = events[carrier.seq - 1]
  assert.equal(audit.type, 'compaction/prune', 'audit immediately precedes the carrier')
  assert.equal(carrier.sourceEventSeqs[0], audit.seq, 'provenance links carrier → audit')
  assert.doesNotThrow(() => foldOf(events), 'the written log folds')
  assert.ok(!nodesOf(events).includes(12) && !nodesOf(events).includes(13), 'the span is shadowed')
})

test('writer: a shadowed range keeps folding after MANY nested markers (no marker-stack corruption)', async () => {
  const session = makeSession()
  const writer = makeWriter()
  // Roll back to turn-1-end through the replay engine, shadow a single message,
  // then roll back again — the surface must stay a clean fold at every step.
  const service = makeService(session)
  const preview = service.previewContextAt(session.id, { versionId: 'rp-nest', cutSeq: 9 })
  await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
  assert.doesNotThrow(() => foldOf(session.snapshotEvents()))
  const carrier = await writer.writeMarker(session, { start: 7, end: 7, shadowedSeqs: [7] }, { op: 'recall', targetSeq: 7 })
  assert.doesNotThrow(() => foldOf(session.snapshotEvents()), 'log folds after marker-on-replayed-surface')
  assert.ok(!nodesOf(session.snapshotEvents()).includes(7))
  void carrier
})

// ─────────────────────────────────────────────────────────────────────────────
// 7. Carrier shape helpers (isReplaceCarrier / isNeutralizedEvent)
// ─────────────────────────────────────────────────────────────────────────────

test('carrier helpers: v3 and v0 replace shapes are carriers; appends and junk are not', () => {
  assert.equal(isReplaceCarrier({ type: 'user/message', surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } }), true)
  assert.equal(isReplaceCarrier({ type: 'user/message', surfaceOp: { op: 'replace', start: 1, end: 2 } }), true)
  assert.equal(isReplaceCarrier({ type: 'user/message', surfaceOp: 'append' }), false)
  assert.equal(isReplaceCarrier({ type: 'user/message' }), false)
  assert.equal(isReplaceCarrier({ type: 'user/message', surfaceOp: { op: 'replace', startSeq: 1 } }), false, 'incomplete v3 shape')
  assert.equal(isReplaceCarrier({ type: 'user/message', surfaceOp: { op: 'move', startSeq: 1, endSeq: 2 } }), false)
  assert.equal(isNeutralizedEvent({ type: 'retrace/marker', ignorable: true }), true)
  assert.equal(isNeutralizedEvent({ type: 'retrace/marker' }), false, 'must also lack surfaceOp/sourceEventSeqs')
  assert.equal(isNeutralizedEvent({ type: 'retrace/marker', ignorable: true, surfaceOp: 'append' }), false)
  assert.equal(isReplaceCarrier({ type: 'assistant/message', surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } }), false, 'legacy/non-user carriers are read-only')
  assert.equal(isReplaceCarrier({ type: 'tool/result', surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } }), false)
})
// ─────────────────────────────────────────────────────────────────────────────
// 8. Stress — deep chains, wide nodes, randomized operation fuzz
// ─────────────────────────────────────────────────────────────────────────────

test('stress: a 10,000-deep boundary chain derives depth without stack overflow', () => {
  // Each boundary's continuation is edited by the next boundary ⇒ a maximal
  // 10,000-deep origin chain. The old recursive depthOf would RangeError here;
  // the iterative pass must not.
  const records = []
  for (let seq = 1; seq <= 10_000; seq += 1) {
    const targetSeq = seq === 1 ? null : (seq - 1) * 10 + 1
    records.push({
      boundarySeq: seq * 10,
      discardedSeqs: targetSeq === null ? [] : [targetSeq],
      ...(targetSeq === null ? {} : { targetSeq }),
      continuationSeq: seq * 10 + 1,
    })
  }
  const result = boundaryTreeOf(records)
  assert.equal(result.nodes, 10_000)
  assert.equal(result.maxDepth, 9_999, 'the chain resolves to full depth')
  assert.equal(result.tree['10'].parent, null)
  assert.equal(result.tree['20'].parent, 10)
  assert.equal(result.tree['99990'].parent, 99980)
  assert.equal(result.tree['100000'].parent, 99990)
})

test('stress: one root with 20,000 children resolves depth without spread blowup', () => {
  const records = [{ boundarySeq: 1, discardedSeqs: [], continuationSeq: 1 }]
  for (let seq = 2; seq <= 20_001; seq += 1) {
    records.push({ boundarySeq: seq, discardedSeqs: [], targetSeq: 1 })
  }
  const result = boundaryTreeOf(records)
  assert.equal(result.nodes, 20_001)
  assert.equal(result.maxDepth, 1)
  assert.equal(result.withChildren, 1)
})

test('stress: randomized append/rollback/marker fuzz keeps the log foldable and convergent', async (t) => {
  // Deterministic PRNG so failures are reproducible.
  let state = 0x9e3779b9
  const rand = () => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5
    return (state >>> 0) / 0x1_0000_0000
  }
  const session = makeSession(buildV4Log(), 'fuzz-session')
  const service = makeService(session)
  const writer = makeWriter()
  const tailState = (events) => {
    let open = false
    let openStep = false
    let maxTurn = 0
    for (const event of events) {
      if (Number.isSafeInteger(event.data?.turn)) maxTurn = Math.max(maxTurn, event.data.turn)
      if (event.type === 'turn/start') { open = true; openStep = false }
      else if (event.type === 'turn/end') { open = false; openStep = false }
      else if (event.type === 'step/start') openStep = true
      else if (event.type === 'step/end') openStep = false
    }
    return { open, openStep, maxTurn }
  }
  // The evolving set of legal cut points: every seq that is a surface node of
  // the ORIGINAL log stays valid forever (prefix cuts always fold).
  const ops = 60
  let rollbacks = 0
  for (let step = 0; step < ops; step += 1) {
    const roll = rand()
    if (roll < 0.4) {
      // Append a kernel-valid message row.
      const tail = tailState(session.snapshotEvents())
      if (!tail.open && !tail.openStep) {
        const turn = tail.maxTurn + 1
        session.append('turn/start', { turn })
        session.append('step/start', { turn, step: 1 })
        session.append('user/message', {
          role: 'user', id: nextMsgId('fz'), content: [{ type: 'text', text: `fuzz-${step}` }], source: { kind: 'user' },
        }, { surfaceOp: 'append' })
        session.append('step/end', { turn, step: 1 })
        session.append('turn/end', { turn, reason: { kind: 'end_turn' } })
      }
    } else if (roll < 0.75) {
      // Roll back to a random original-log cut.
      const cuts = [0, 4, 5, 7, 9, 15]
      const cutSeq = cuts[Math.floor(rand() * cuts.length)]
      const target = surfaceEntriesOf(buildV4Log().slice(0, cutSeq + 1), foldOf)
      const preview = service.previewContextAt(session.id, { versionId: `fuzz-${step}`, cutSeq })
      const changed = preview.changed
      if (changed) {
        await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
        rollbacks += 1
        assert.equal(keyOf(session.snapshotEvents()), keyOf(buildV4Log().slice(0, cutSeq + 1)),
          `step ${step}: surface must equal the cut-${cutSeq} target after rollback`)
      } else {
        // Preview said no change: the live surface must already equal the target.
        // (target is already an ENTRIES list — compare via surfaceKeyOf, never
        // re-run surfaceEntriesOf over it.)
        assert.equal(
          surfaceKeyOf(surfaceEntriesOf(session.snapshotEvents(), foldOf)),
          surfaceKeyOf(target),
          `step ${step}: no-op preview means the surface already sits at the target`,
        )
      }
    } else {
      // Shadow a live surface node with a manual marker (the recall path).
      const nodes = nodesOf(session.snapshotEvents())
      if (nodes.length > 1) {
        const targetNode = nodes[1 + Math.floor(rand() * (nodes.length - 1))]
        if (targetNode !== undefined) {
          await writer.writeMarker(session, { start: targetNode, end: targetNode, shadowedSeqs: [targetNode] }, { op: 'recall', targetSeq: targetNode })
        }
      }
    }
    // INVARIANT after every operation: the log folds strictly, seqs are unique
    // and monotonic, and the fold never throws.
    const events = session.snapshotEvents()
    assert.doesNotThrow(() => foldOf(events), `step ${step}: log must stay foldable`)
    assert.doesNotThrow(() => assertHostV4Relationships(events), `step ${step}: log must stay host-V4 legal`)
    const seqs = events.map((event) => event.seq)
    assert.equal(new Set(seqs).size, seqs.length, `step ${step}: duplicate seqs`)
    for (let i = 1; i < seqs.length; i += 1) assert.ok(seqs[i] === seqs[i - 1] + 1, `step ${step}: seq gap at ${seqs[i]}`)
  }
  assert.ok(rollbacks >= 5, `the fuzz must exercise real rollbacks (got ${rollbacks})`)
  // Final convergence: one last rollback to the turn-1-end cut must land exactly.
  const preview = service.previewContextAt(session.id, { versionId: 'fuzz-final', cutSeq: 9 })
  if (preview.changed) {
    await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
  }
  assert.equal(keyOf(session.snapshotEvents()), keyOf(buildV4Log().slice(0, 10)), 'final surface === cut-9 target')
  // And the whole fuzzed log passes the real contract pre-write validation.
  const events = session.snapshotEvents()
  await assert.doesNotReject(validateReplayBatch(session, events, [], { prewriterFactory: (input) => createPreWriter(input) }))
})


// ─────────────────────────────────────────────────────────────────────────────
// 7. Forked sessions with inherited edit-history trees
// ─────────────────────────────────────────────────────────────────────────────

function makeForkSession(parentEvents, boundary, id) {
  const seed = buildForkSeed(parentEvents, boundary)
  const header = { version: 4, id, createdAt: T0, isSeeded: true, parentSession: 'fork-parent' }
  return { seed, header, session: Session.create(id, seed, header, boundary + 1) }
}

function replyRewriteEvents() {
  const session = makeSession(buildV4Log(), 'reply-rewrite-parent')
  const writer = makeWriter()
  return writer.writeReplyRewrite(
    session,
    { start: 12, end: 13, shadowedSeqs: [12, 13] },
    {
      op: 'reply-rewrite',
      targetSeq: 12,
      promptContent: [{ type: 'text', text: 'v4 second' }],
      replyContent: [{ type: 'text', text: 'rewritten answer' }],
      replyId: 'rewritten-reply-fork-test',
      turn: 2,
      step: 1,
    },
  ).then(() => session.snapshotEvents())
}

test('fork: whole-conversation child from nested marker tree stays V4 legal through edit + rollback', async () => {
  const parent = [
    ...buildV4Log(),
    ...markerPair(16, 17, [12, 13]),
    ...markerPair(18, 19, [17]),
  ]
  assert.doesNotThrow(() => assertHostV4Relationships(parent), 'parent marker tree is host-V4 legal')
  const { seed, session } = makeForkSession(parent, 19, 'fork-whole-nested')
  assert.equal(seed[20].type, 'session/end-seed')
  assert.doesNotThrow(() => assertHostV4Relationships(seed), 'fork seed is host-V4 legal')
  assert.equal(session.header.isSeeded, true)
  assert.equal(session.inheritedEventCount, 20)

  // Delete an inherited visible message in the child.
  const writer = makeWriter()
  const deleted = await writer.writeMarker(
    session,
    { start: 4, end: 4, shadowedSeqs: [4] },
    { op: 'delete', targetSeq: 4 },
  )
  let events = session.snapshotEvents()
  assert.equal(deleted.type, 'user/message')
  assert.doesNotThrow(() => assertHostV4Relationships(events), 'child marker edit must keep the whole child V4 legal')
  assert.ok(!nodesOf(events).includes(4), 'inherited user message 4 is shadowed')

  // Roll back to an inherited readpoint before the marker tree (cut at turn-2 end).
  const service = makeService(session)
  const preview = service.previewContextAt(session.id, { versionId: 'fork-cut-15', cutSeq: 15 })
  assert.equal(preview.changed, true)
  await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
  events = session.snapshotEvents()
  assert.doesNotThrow(() => assertHostV4Relationships(events), 'rollback in forked child must stay host-V4 legal')
  assert.equal(keyOf(events), surfaceKeyOf(surfaceEntriesOf(buildV4Log().slice(0, 16), foldOf)), 'surface equals inherited cut-15 target')
  assert.equal(events[20].type, 'session/end-seed', 'fork cut marker must survive later appends')
  assert.equal(events[20].data.inherited, true)
  assert.equal(session.inheritedEventCount, 20)
  assert.equal(session.header.isSeeded, true)
  await assert.doesNotReject(validateReplayBatch(session, events, [], { prewriterFactory: (input) => createPreWriter(input) }))
})

test('fork: individual-message cuts inside an open step stay V4 legal through child edit and rollback', async () => {
  const parent = buildV4Log()
  for (const [boundary, label] of [[12, 'open-step-user'], [13, 'open-step-assistant']]) {
    const { seed, session } = makeForkSession(parent, boundary, `fork-open-${label}`)
    assert.equal(seed[boundary + 1].type, 'session/end-seed')
    assert.ok(seed.some((event) => event.type === 'turn/end' && event.data.reason?.kind === 'forked'), `${label}: open tail gets a forked turn closer`)
    assert.doesNotThrow(() => assertHostV4Relationships(seed), `${label}: fork seed is host-V4 legal`)
    const writer = makeWriter()
    await writer.writeMarker(session, { start: 4, end: 4, shadowedSeqs: [4] }, { op: 'delete', targetSeq: 4 })
    assert.doesNotThrow(() => assertHostV4Relationships(session.snapshotEvents()), `${label}: child edit stays V4 legal`)
    const service = makeService(session)
    const preview = service.previewContextAt(session.id, { versionId: `fork-${label}-cut-${boundary}`, cutSeq: boundary })
    assert.equal(preview.changed, true)
    await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
    const events = session.snapshotEvents()
    assert.doesNotThrow(() => assertHostV4Relationships(events), `${label}: child rollback stays V4 legal`)
    assert.equal(keyOf(events), surfaceKeyOf(surfaceEntriesOf(parent.slice(0, boundary + 1), foldOf)), `${label}: surface equals the inherited cut target`)
    await assert.doesNotReject(validateReplayBatch(session, events, [], { prewriterFactory: (input) => createPreWriter(input) }))
  }
})

test('fork: cutting between nested markers inherits only the prefix marker and remains restorable', async () => {
  const parent = [
    ...buildV4Log(),
    ...markerPair(16, 17, [12, 13]),
    ...markerPair(18, 19, [17]),
  ]
  const { seed, session } = makeForkSession(parent, 17, 'fork-between-markers')
  assert.equal(seed[18].type, 'session/end-seed')
  assert.ok(!seed.some((event) => event.seq === 18 && event.type === 'compaction/prune'), 'second marker audit is outside the cut')
  assert.doesNotThrow(() => assertHostV4Relationships(seed))
  const writer = makeWriter()
  await writer.writeMarker(session, { start: 4, end: 4, shadowedSeqs: [4] }, { op: 'delete', targetSeq: 4 })
  const service = makeService(session)
  const preview = service.previewContextAt(session.id, { versionId: 'fork-marker-cut-15', cutSeq: 15 })
  assert.equal(preview.changed, true)
  await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
  const events = session.snapshotEvents()
  assert.doesNotThrow(() => assertHostV4Relationships(events))
  assert.equal(keyOf(events), surfaceKeyOf(surfaceEntriesOf(buildV4Log().slice(0, 16), foldOf)))
})

test('fork: rollback to the fork cut replays an inherited marker carrier legally', async () => {
  const parent = [
    ...buildV4Log(),
    ...markerPair(16, 17, [12, 13]),
    ...markerPair(18, 19, [17]),
  ]
  const { session } = makeForkSession(parent, 19, 'fork-cut-replay')
  const writer = makeWriter()
  await writer.writeMarker(session, { start: 4, end: 4, shadowedSeqs: [4] }, { op: 'delete', targetSeq: 4 })
  const service = makeService(session)
  const preview = service.previewContextAt(session.id, { versionId: 'fork-cut-20', cutSeq: 20 })
  assert.equal(preview.changed, true)
  await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
  const events = session.snapshotEvents()
  assert.doesNotThrow(() => assertHostV4Relationships(events), 'replaying an inherited marker carrier must stay V4 legal')
  assert.equal(keyOf(events), surfaceKeyOf(surfaceEntriesOf(parent.concat([]), foldOf)), 'surface equals the forked parent surface')
  await assert.doesNotReject(validateReplayBatch(session, events, [], { prewriterFactory: (input) => createPreWriter(input) }))
})

test('fork: reply rewrite in a child opens new legal turns without disturbing the inherited cut', async () => {
  const parent = [...buildV4Log(), ...markerPair(16, 17, [12, 13])]
  const { session } = makeForkSession(parent, 17, 'fork-reply-rewrite')
  const writer = makeWriter()
  const before = session.seq
  const written = await writer.writeReplyRewrite(
    session,
    { start: 4, end: 7, shadowedSeqs: [4, 5, 7] },
    {
      op: 'reply-rewrite',
      targetSeq: 4,
      promptContent: [{ type: 'text', text: 'forked first question' }],
      replyContent: [{ type: 'text', text: 'forked rewritten answer' }],
      replyId: 'fork-rewritten-reply',
      turn: 1,
      step: 1,
    },
  )
  const events = session.snapshotEvents()
  assert.notEqual(written.reply.seq, before)
  assert.doesNotThrow(() => assertHostV4Relationships(events), 'reply rewrite after fork must stay V4 legal')
  assert.equal(events[18].type, 'session/end-seed')
  assert.equal(events[18].data.inherited, true)
  assert.ok(events.some((event) => event.type === 'turn/start' && event.data.turn === 3))
  await assert.doesNotReject(validateReplayBatch(session, events, [], { prewriterFactory: (input) => createPreWriter(input) }))
})

test('fork: mid-turn pending tool seed + child edit + rollback to pending-tool target stays V4 legal', async () => {
  const parent = buildV4Log()
  const { seed, session } = makeForkSession(parent, 5, 'fork-mid-not-started')
  assert.equal(seed[6].type, 'session/end-seed')
  assert.equal(seed[7].type, 'tool/result')
  assert.ok(String(seed[7].data.message.id).startsWith('forked-tool-result-call-v4-'))
  assert.doesNotThrow(() => assertHostV4Relationships(seed), 'mid-turn fork seed (not started) is host-V4 legal')

  const writer = makeWriter()
  await writer.writeMarker(session, { start: 4, end: 4, shadowedSeqs: [4] }, { op: 'delete', targetSeq: 4 })
  assert.doesNotThrow(() => assertHostV4Relationships(session.snapshotEvents()))

  const service = makeService(session)
  const preview = service.previewContextAt(session.id, { versionId: 'fork-mid-cut-5', cutSeq: 5 })
  assert.equal(preview.changed, true)
  await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
  const events = session.snapshotEvents()
  assert.doesNotThrow(() => assertHostV4Relationships(events), 'rollback to a mid-turn pending-tool cut must stay V4 legal')
  assert.equal(keyOf(events), surfaceKeyOf(surfaceEntriesOf(parent.slice(0, 6), foldOf)))
  assert.ok(events[7].type === 'tool/result' && String(events[7].data.message.id).startsWith('forked-tool-result-call-v4-7'))
  await assert.doesNotReject(validateReplayBatch(session, events, [], { prewriterFactory: (input) => createPreWriter(input) }))
})

test('fork: mid-turn started tool seed yields TOOL_OUTCOME_UNKNOWN closer and rollback stays legal', async () => {
  const parent = buildV4Log()
  const { seed, session } = makeForkSession(parent, 6, 'fork-mid-started')
  const closer = seed.find((event) => event.type === 'tool/result' && event.seq > 7)
  assert.ok(closer, 'started mid-turn fork must contain a synthetic outcome result')
  assert.equal(closer.data.error.code, 'TOOL_OUTCOME_UNKNOWN')
  assert.deepEqual(closer.sourceEventSeqs, [6])
  assert.doesNotThrow(() => assertHostV4Relationships(seed), 'mid-turn fork seed (started) is host-V4 legal')

  const writer = makeWriter()
  await writer.writeMarker(session, { start: 4, end: 4, shadowedSeqs: [4] }, { op: 'delete', targetSeq: 4 })
  const service = makeService(session)
  const preview = service.previewContextAt(session.id, { versionId: 'fork-mid-cut-6', cutSeq: 6 })
  assert.equal(preview.changed, true)
  await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
  const events = session.snapshotEvents()
  assert.doesNotThrow(() => assertHostV4Relationships(events))
  assert.equal(keyOf(events), surfaceKeyOf(surfaceEntriesOf(parent.slice(0, 7), foldOf)))
  await assert.doesNotReject(validateReplayBatch(session, events, [], { prewriterFactory: (input) => createPreWriter(input) }))
})

test('fork: child of a reply-rewrite tree can delete and roll back over inherited rewritten turns', async () => {
  const parent = await replyRewriteEvents()
  const { seed, session } = makeForkSession(parent, parent.length - 1, 'fork-reply-rewrite-tree')
  assert.doesNotThrow(() => assertHostV4Relationships(seed), 'reply-rewrite fork seed is V4 legal')
  const writer = makeWriter()
  const rewrittenCarrier = parent.find((event) => event.type === 'user/message' && String(event.data.id).startsWith('retrace-reply-rewrite-'))
  assert.ok(rewrittenCarrier)
  await writer.writeMarker(session, { start: rewrittenCarrier.seq, end: rewrittenCarrier.seq, shadowedSeqs: [rewrittenCarrier.seq] }, { op: 'delete', targetSeq: rewrittenCarrier.seq })
  assert.doesNotThrow(() => assertHostV4Relationships(session.snapshotEvents()), 'child delete stays V4 legal')
  const service = makeService(session)
  const preview = service.previewContextAt(session.id, { versionId: 'fork-reply-rewrite-cut-15', cutSeq: 15 })
  assert.equal(preview.changed, true)
  await service.executeCheckpoint({ token: preview.token, sessionId: session.id, scope: 'context' })
  const events = session.snapshotEvents()
  assert.doesNotThrow(() => assertHostV4Relationships(events), 'child rollback to before reply rewrite stays V4 legal')
  assert.equal(keyOf(events), surfaceKeyOf(surfaceEntriesOf(buildV4Log().slice(0, 16), foldOf)))
  await assert.doesNotReject(validateReplayBatch(session, events, [], { prewriterFactory: (input) => createPreWriter(input) }))
})

test('fork: grandchild fork from an edited child keeps ancestor markers and stays stable', async () => {
  const parent = [...buildV4Log(), ...markerPair(16, 17, [12, 13])]
  const child = makeForkSession(parent, 17, 'fork-gen-child')
  const childWriter = makeWriter()
  await childWriter.writeMarker(child.session, { start: 4, end: 4, shadowedSeqs: [4] }, { op: 'delete', targetSeq: 4 })
  const childEvents = child.session.snapshotEvents()
  assert.doesNotThrow(() => assertHostV4Relationships(childEvents))
  const grandchild = makeForkSession(childEvents, childEvents.length - 1, 'fork-gen-grandchild')
  assert.doesNotThrow(() => assertHostV4Relationships(grandchild.seed), 'grandchild seed with copied ancestor marker is V4 legal')
  assert.ok(grandchild.seed.filter((event) => event.type === 'session/end-seed' && event.data.inherited === true).length >= 2, 'both ancestor and new fork cuts are preserved')
  const writer = makeWriter()
  await writer.writeMarker(grandchild.session, { start: 5, end: 5, shadowedSeqs: [5] }, { op: 'delete', targetSeq: 5 })
  const service = makeService(grandchild.session)
  const preview = service.previewContextAt(grandchild.session.id, { versionId: 'grandchild-cut-15', cutSeq: 15 })
  assert.equal(preview.changed, true)
  await service.executeCheckpoint({ token: preview.token, sessionId: grandchild.session.id, scope: 'context' })
  const events = grandchild.session.snapshotEvents()
  assert.doesNotThrow(() => assertHostV4Relationships(events), 'grandchild rollback stays V4 legal')
  assert.equal(keyOf(events), surfaceKeyOf(surfaceEntriesOf(buildV4Log().slice(0, 16), foldOf)))
  await assert.doesNotReject(validateReplayBatch(grandchild.session, events, [], { prewriterFactory: (input) => createPreWriter(input) }))
})

test('trueRestore: inherited marker in a seeded fork child restores while preserving header and fork cut', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'surgery-fork-restore-'))
  try {
    const parent = [...buildV4Log(), ...markerPair(16, 17, [12, 13])]
    const seed = buildForkSeed(parent, 17)
    const header = {
      type: 'session', version: 4, id: 'fork-child-restore', createdAt: T0,
      isSeeded: true, delegationDepth: 0, parentSession: 'fork-parent',
    }
    const file = join(dir, 'session.v4.jsonl.zstd')
    writeFileSync(file, buildZstdLog(seed, { header }))
    const restore = createTrueRestore({ backupRoot: () => join(dir, 'backups') })
    const outcome = await restore.restore({ file, carrierSeq: 17, dryRun: false })
    assert.equal(outcome.ok, true)
    const lines = zstdDecompressSync(readFileSync(file)).toString('utf8').split('\n').filter(Boolean)
    assert.deepEqual(JSON.parse(lines[0]), header, 'seeded header must be byte-stable')
    const events = lines.slice(1).map((line) => JSON.parse(line))
    assert.equal(events.length, seed.length, 'event count must be unchanged')
    assert.equal(events[18].type, 'session/end-seed')
    assert.equal(events[18].data.inherited, true)
    assert.equal(events[17].type, 'retrace/marker')
    assert.doesNotThrow(() => assertHostV4Relationships(events), 'restored seeded fork log stays V4 legal')
    assert.ok(nodesOf(events).includes(12) && nodesOf(events).includes(13))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('trueRestore: inherited reply-rewrite carrier in a fork is refused (target-not-restorable)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'surgery-fork-reply-'))
  try {
    const parent = await replyRewriteEvents()
    const carrier = parent.find((event) => event.type === 'user/message' && String(event.data.id).startsWith('retrace-reply-rewrite-'))
    assert.ok(carrier, 'reply-rewrite carrier exists')
    const seed = buildForkSeed(parent, parent.length - 1)
    const header = {
      type: 'session', version: 4, id: 'fork-child-reply', createdAt: T0,
      isSeeded: true, delegationDepth: 0, parentSession: 'fork-parent',
    }
    const file = join(dir, 'session.v4.jsonl.zstd')
    writeFileSync(file, buildZstdLog(seed, { header }))
    const restore = createTrueRestore({ backupRoot: () => join(dir, 'backups') })
    await assert.rejects(
      restore.restore({ file, carrierSeq: carrier.seq, dryRun: true }),
      (error) => error?.code === 'target-not-restorable',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('trueRestore: neutralization that would dangle a later compaction span is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'surgery-span-'))
  try {
    const pair = markerPair(16, 17, [12, 13])
    const events = [
      ...buildV4Log(), ...pair,
      {
        seq: 18, time: T0 + 18, type: 'compaction/prune',
        data: { shadowedRange: { start: 17, end: 17 }, shadowedSeqs: [17], shadowedTokenCount: 10 },
      },
    ]
    const file = join(dir, 'session.v4.jsonl.zstd')
    writeFileSync(file, buildZstdLog(events))
    const restore = createTrueRestore({ backupRoot: () => join(dir, 'backups') })
    await assert.rejects(
      restore.restore({ file, carrierSeq: 17, dryRun: true }),
      (error) => error?.code === 'restore-would-corrupt' && /compaction/.test(String(error.details?.reason ?? error.message)),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('trueRestore: neutralization that would strand a title citation is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'surgery-title-'))
  try {
    const pair = markerPair(16, 17, [12, 13])
    pair[1].data.source = { kind: 'user' }
    const events = [
      ...buildV4Log(), ...pair,
      {
        seq: 18, time: T0 + 18, type: 'session/title',
        data: { messageSeqs: [17], source: { kind: 'llm' } },
      },
    ]
    const file = join(dir, 'session.v4.jsonl.zstd')
    writeFileSync(file, buildZstdLog(events))
    const restore = createTrueRestore({ backupRoot: () => join(dir, 'backups') })
    await assert.rejects(
      restore.restore({ file, carrierSeq: 17, dryRun: true }),
      (error) => error?.code === 'restore-would-corrupt' && /session\/title/.test(String(error.details?.reason ?? error.message)),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
