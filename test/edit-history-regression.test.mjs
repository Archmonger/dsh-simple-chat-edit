/**
 * Regression tests for the live Edit History failures (2026-12):
 *  - quiet summaries dropped `what` and hid native edit nodes;
 *  - old stored summaries carry quiet:true / no kind / slim discardedSeqs;
 *  - an edit's resend can be shadowed by a later edit yet must still show the
 *    text the earlier node wrote;
 *  - branch hierarchy must follow real continuations, not a linear spine.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildContinuationIndex } from '../lib/boundary-now.js'
import { deriveBoundaryRecords } from '../lib/boundary-derive.js'
import { boundaryTreeOf } from '../lib/boundary-tree.js'
import { makeWhat } from '../lib/boundary-what.js'
import { runSummary } from '../lib/llm-summary.js'
import { readSummaries } from '../lib/summary-store.js'
import { createVersioningSeam } from '../lib/versioning.js'

const T0 = 1_700_000_000_000
const textEvent = (seq, text, id = `msg-${seq}`, extra = {}) => ({
  seq,
  time: T0 + seq,
  type: 'user/message',
  surfaceOp: 'append',
  data: { role: 'user', id, content: [{ type: 'text', text }], source: { kind: 'user' }, ...extra },
})
const resendEvent = (seq, text, id) => textEvent(seq, text, id)
const markerEvent = (seq, id, start, end, shadowed) => ({
  seq,
  time: T0 + seq,
  type: 'user/message',
  surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
  sourceEventSeqs: shadowed,
  data: {
    role: 'user',
    id,
    content: [],
    source: { kind: 'model', provider: 'test', model: 'test' },
  },
})

/** Synthetic 4-edit history modelled on the real target session's seq pattern. */
function fixtureEvents() {
  const events = [
    textEvent(1002, 'old one'),
    markerEvent(1003, 'retrace-edit-one', 1002, 1002, [1002]),
    resendEvent(1009, 'continue one', 'retrace-resend-one'),

    textEvent(1152, 'old two'),
    textEvent(1153, 'old answer'),
    markerEvent(1166, 'retrace-edit-two', 1152, 1153, [1152, 1153]),
    resendEvent(1173, 'continue two', 'retrace-resend-two'),

    textEvent(8769, 'old branch message'),
    textEvent(8770, 'old branch answer'),
    textEvent(8787, 'old branch tail'),
    markerEvent(8791, 'retrace-edit-a', 8769, 8787, [8769, 8770, 8787]),
    textEvent(8796, 'second edit replacement', 'retrace-resend-a'),
    textEvent(8797, 'ordinary follow up'),
    textEvent(8813, 'ordinary follow up 2'),
    textEvent(8824, 'ordinary follow up 3'),
    // This edit shadows 8791's resend 8796 — the real session's missing parent edge.
    markerEvent(8831, 'retrace-edit-b', 8796, 8824, [8796, 8813, 8824]),
    resendEvent(8836, 'final replacement', 'retrace-resend-b'),
  ]
  return events.sort((a, b) => a.seq - b.seq)
}

function makeSeam(events, versions) {
  const session = {
    id: 's1',
    header: { cwd: '/tmp' },
    events,
    snapshotEvents: () => events,
    eventAt: (seq) => events.find((event) => event.seq === seq),
  }
  const emptyTable = { size: 0, get: () => undefined, entries: () => [][Symbol.iterator]() }
  const domain = {
    table: () => emptyTable,
    global: { get: () => null },
    close: async () => {},
  }
  const seam = {
    sessionProjections: {
      register: () => () => {},
      onChanged: () => () => {},
      snapshot: () => ({ values: { 'simple-chat-edit/versions': { enabled: true, versions, hostReplacementCount: 0 } } }),
    },
    sessionQuery: {},
    storageDomain: { open: async () => domain },
  }
  const ctx = {
    sessions: { get: (id) => (id === session.id ? session : undefined) },
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') dispose() },
    inject: (_deps, cb) => cb(seam),
    get: () => undefined,
  }
  const root = mkdtempSync(join(tmpdir(), 'sce-seam-'))
  return { seam: createVersioningSeam(ctx, () => {}, { storeRoot: root }), root }
}

test('quiet summary regression: runSummary always persists what even with summary off', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sce-summary-'))
  try {
    const spanEvents = [textEvent(1, 'old text')]
    const what = makeWhat({ op: 'edit', at: T0 + 20, spanEvents, newText: 'new text' })
    const record = await runSummary({
      root,
      sessionId: 's1',
      boundarySeq: 20,
      versionId: 'v20',
      spanEvents,
      what,
      discardedSeqs: [],
      discardedCount: 1,
      summaryEnabled: false,
    })
    assert.equal(record.quiet, undefined, 'must not write a quiet record')
    assert.deepEqual(record.what, what)
    const stored = await readSummaries(root, 's1')
    assert.equal(stored.records.length, 1)
    assert.equal(stored.records[0].quiet, undefined)
    assert.equal(stored.records[0].what.new.excerpt, 'new text')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('continuation index pairs edits with their resend even after a later edit shadows it', () => {
  const events = fixtureEvents()
  const index = buildContinuationIndex(events)
  assert.equal(index.get(1003)?.seq, 1009)
  assert.equal(index.get(1166)?.seq, 1173)
  assert.equal(index.get(8791)?.seq, 8796, 'shadowed resend must remain the continuation of 8791')
  assert.equal(index.get(8791)?.text, 'second edit replacement')
  assert.equal(index.get(8831)?.seq, 8836)
  assert.equal(index.get(8831)?.text, 'final replacement')
})

test('derive + tree: shadowed continuation restores the real branch edge', () => {
  const events = fixtureEvents()
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  const versions = [8791, 8831].map((seq) => ({ boundarySeq: seq, versionId: `v${seq}`, kind: 'edit', createdAt: T0 + seq }))
  const continuations = buildContinuationIndex(events)
  const records = deriveBoundaryRecords({
    versions,
    eventAt: (seq) => bySeq.get(seq),
    continuationAt: (seq) => continuations.get(seq) ?? null,
  })
  const child = records.find((record) => record.boundarySeq === 8791)
  const parent = records.find((record) => record.boundarySeq === 8831)
  assert.equal(child.what.new.excerpt, 'second edit replacement')
  assert.equal(child.continuationSeq, 8796)
  assert.ok(child.discardedSeqs.includes(8769), 'derived records keep the full removed set')
  assert.ok(parent.discardedSeqs.includes(8796))
  const forest = boundaryTreeOf(records)
  assert.equal(forest.tree['8791'].parent, null, 'first edit is a branch root')
  assert.equal(forest.tree['8831'].parent, 8791, '8831 edited 8791 continuation 8796 => child of 8791')
  assert.equal(forest.maxDepth, 1)
})

test('REGRESSION user-edit: editing a resend adds a child node, never a new root', () => {
  // Extend the fixture with another edit of 8831's resend (8836): the new
  // boundary must attach under 8831, forming a true edit chain 8791→8831→…
  const events = fixtureEvents()
  events.push(markerEvent(8840, 'retrace-edit-c', 8836, 8836, [8836]))
  events.push(resendEvent(8841, 'third replacement', 'retrace-resend-c'))
  events.sort((a, b) => a.seq - b.seq)
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  const versions = [8791, 8831, 8840].map((seq) => ({ boundarySeq: seq, versionId: `v${seq}`, kind: 'edit', createdAt: T0 + seq }))
  const continuations = buildContinuationIndex(events)
  const records = deriveBoundaryRecords({
    versions,
    eventAt: (seq) => bySeq.get(seq),
    continuationAt: (seq) => continuations.get(seq) ?? null,
  })
  const forest = boundaryTreeOf(records)
  assert.equal(forest.tree['8791'].parent, null)
  assert.equal(forest.tree['8831'].parent, 8791)
  assert.equal(forest.tree['8840'].parent, 8831)
  assert.deepEqual(forest.tree['8791'].children, [8831])
  assert.deepEqual(forest.tree['8831'].children, [8840])
  assert.equal(forest.tree['8840'].children.length, 0)
  assert.equal(forest.maxDepth, 2)
})

test('old quiet stored records are normalized with content, metadata, and full tree sets', () => {
  const events = fixtureEvents()
  const versions = [1003, 1166, 8791, 8831].map((seq) => ({
    boundarySeq: seq,
    versionId: `v${seq}`,
    kind: 'edit',
    createdAt: T0 + seq,
  }))
  const { seam, root } = makeSeam(events, versions)
  seam.register()
  const stored = [
    {
      boundarySeq: 1003,
      what: {
        op: 'edit',
        at: T0 + 1003,
        new: { excerpt: 'continue one' },
        replaced: [{ seq: 1002, role: 'user', excerpt: 'old one' }],
      },
      discardedSeqs: [],
      discardedCount: 1,
    },
    { boundarySeq: 1166, quiet: true, what: null, discardedSeqs: [], discardedCount: 2 },
    { boundarySeq: 8791, quiet: true, what: null, discardedSeqs: [], discardedCount: 3 },
    { boundarySeq: 8831, quiet: true, what: null, discardedSeqs: [], discardedCount: 3 },
  ]
  const view = seam.boundariesFor('s1', stored)
  const bySeq = new Map(view.records.map((record) => [record.boundarySeq, record]))
  assert.equal(view.records.length, 4)
  for (const seq of [1003, 1166, 8791, 8831]) {
    const record = bySeq.get(seq)
    assert.ok(record, `record ${seq} present`)
    assert.notEqual(record.quiet, true, `record ${seq} must not stay quiet`)
    assert.equal(record.kind, 'edit')
    assert.equal(typeof record.versionId, 'string')
    assert.equal(record.createdAt, T0 + seq)
    assert.ok(typeof record.what?.new?.excerpt === 'string' && record.what.new.excerpt !== '', `record ${seq} has new text`)
  }
  assert.equal(bySeq.get(1166).what.new.excerpt, 'continue two')
  assert.equal(bySeq.get(8791).what.new.excerpt, 'second edit replacement')
  assert.equal(bySeq.get(8791).continuationSeq, 8796)
  assert.deepEqual(bySeq.get(8791).discardedSeqs, [8769, 8770, 8787])
  const forest = boundaryTreeOf(view.records)
  assert.equal(forest.nodes, 4)
  assert.equal(forest.tree['8791'].parent, null)
  assert.equal(forest.tree['8831'].parent, 8791)
  assert.equal(forest.tree['1003'].parent, null)
  assert.equal(forest.tree['1166'].parent, null)

  const fullChild = seam.boundaryFullText('s1', 8791)
  assert.equal(fullChild.value.newText, 'second edit replacement')
  assert.equal(fullChild.value.continuationSeq, 8796)
  assert.deepEqual(fullChild.value.replaced.map((entry) => entry.seq), [8769, 8770, 8787])
  const fullParent = seam.boundaryFullText('s1', 8831)
  assert.equal(fullParent.value.newText, 'final replacement')
  rmSync(root, { recursive: true, force: true })
})
