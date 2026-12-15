import test from 'node:test'
import assert from 'node:assert/strict'
import { createEditorApi, markerOpOfMarkerId, editorId } from '../lib/host-core.js'

const MARKER_PREFIXES = ['retrace', 'message-editor']
const MARKER_OPS = ['unhide', 'recall', 'edit', 'regenerate', 'restore', 'fold', 'delete', 'reply-rewrite']

function makeReplyRewriteApi() {
  const carrier = {
    seq: 0,
    time: 1,
    type: 'user/message',
    surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
    sourceEventSeqs: [0],
    data: {
      role: 'user',
      id: editorId('reply-rewrite'),
      content: [{ type: 'text', text: 'original prompt' }],
      source: { kind: 'user' },
    },
  }
  const session = {
    id: 'reply-rewrite-session',
    header: { cwd: '/tmp' },
    events: [carrier],
    surface: { nodes: [0] },
    seq: 1,
    isRunning: false,
  }
  const api = createEditorApi(
    {},
    { get: (id) => (id === session.id ? session : undefined), flush: async () => {} },
    new Map(),
    () => {},
    {},
  )
  return { api, session }
}

test('markerOpOfMarkerId recognizes every marker op on both id prefixes', () => {
  for (const prefix of MARKER_PREFIXES) {
    for (const op of MARKER_OPS) {
      assert.equal(markerOpOfMarkerId(`${prefix}-${op}-test-id`), op, `${prefix}-${op}`)
    }
  }
  assert.equal(markerOpOfMarkerId('retrace-reply-rewrite-test'), 'reply-rewrite')
  assert.equal(markerOpOfMarkerId('unrelated-id'), '')
  assert.equal(markerOpOfMarkerId(''), '')
})

test('unhide refuses reply-rewrite carriers with marker-not-restorable (zero writes)', async () => {
  const { api, session } = makeReplyRewriteApi()
  const result = await api.unhide({ sessionId: session.id, markerSeq: 0 })
  assert.equal(result.ok, false)
  assert.equal(result.error?.code, 'marker-not-restorable')
  assert.equal(session.events.length, 1, 'no cancel marker was appended')
})

test('unshadow refuses reply-rewrite carriers with marker-not-restorable (zero writes)', async () => {
  const { api, session } = makeReplyRewriteApi()
  const result = await api.unshadow({ sessionId: session.id, markerSeq: 0 })
  assert.equal(result.ok, false)
  assert.equal(result.error?.code, 'marker-not-restorable')
  assert.equal(session.events.length, 1, 'no log write was requested')
})
