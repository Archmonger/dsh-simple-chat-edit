import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyVersionIndex,
  createVersionIndexState,
  touchedFilesFromEvent,
  viewVersionIndex,
} from '../lib/version-index.js'

const call = (seq, callId, name, args) => ({
  seq,
  type: 'tool/call',
  time: seq,
  data: { callId, name, arguments: JSON.stringify(args) },
})
const result = (seq, callId, extra = {}) => ({
  seq,
  type: 'tool/result',
  time: seq,
  data: { message: { toolCallId: callId, content: [] }, ...extra },
})

test('touchedFilesFromEvent: apply_patch result diffs distinguish add/edit/delete and ignore failures', () => {
  const patchResult = result(2, 'p', {
    message: {
      toolCallId: 'p',
      content: [{ type: 'text', text: 'Success. Updated the following files:\nA /new.txt\nM /edit.txt\nD /old.txt' }],
    },
    meta: {
      diffs: [
        { path: '/new.txt', oldText: '', newText: 'new' },
        { path: '/edit.txt', oldText: 'before', newText: 'after' },
        { path: '/old.txt', oldText: 'gone', newText: '' },
      ],
    },
  })
  const touched = touchedFilesFromEvent(patchResult, null)
  assert.deepEqual(
    touched.map((file) => [file.path, file.intent]).sort(),
    [['/edit.txt', 'write'], ['/new.txt', 'write'], ['/old.txt', 'delete']],
  )
  const failed = result(3, 'f', {
    error: 'boom',
    meta: { diffs: [{ path: '/bad.txt', oldText: '', newText: 'x' }] },
  })
  assert.deepEqual(touchedFilesFromEvent(failed, null), [])
})

test('touchedFilesFromEvent: correlated write without metadata uses the call path; reads never count', () => {
  const writeCall = call(1, 'w', 'write', { file_path: '/a.txt', content: 'x' })
  const writeResult = result(2, 'w', { message: { toolCallId: 'w', content: [{ type: 'text', text: 'ok' }] } })
  const state = applyVersionIndex(createVersionIndexState(), writeCall)
  const pending = state.pendingCalls.w
  assert.ok(pending, 'write call recorded as pending')
  assert.deepEqual(touchedFilesFromEvent(writeResult, pending), [{ path: '/a.txt', intent: 'write' }])
  const readResult = result(4, 'r', { meta: { path: '/read.txt', operation: 'read', diffs: [] } })
  assert.deepEqual(touchedFilesFromEvent(readResult, null), [])
})

test('hidden host replacement does not freeze or clear the file window of the next real edit', () => {
  let state = createVersionIndexState()
  state = applyVersionIndex(state, call(1, 'w', 'write', { file_path: '/a.txt', content: 'one' }))
  state = applyVersionIndex(state, result(2, 'w', {
    meta: { operation: 'create', path: '/a.txt', diffs: [] },
    message: { toolCallId: 'w', content: [{ type: 'text', text: 'Success' }] },
  }))
  state = applyVersionIndex(state, {
    seq: 3,
    type: 'developer/message',
    data: { id: 'host-uuid', content: [{ type: 'text', text: '(memory snapshot)' }] },
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
  })
  state = applyVersionIndex(state, {
    seq: 4,
    time: 4,
    type: 'user/message',
    data: { id: 'retrace-edit-real', content: [{ type: 'text', text: '(deleted)' }] },
    surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
  })
  const view = viewVersionIndex(state)
  assert.equal(view.versions.length, 1)
  assert.equal(view.versions[0].kind, 'edit')
  assert.deepEqual(view.versions[0].touchedFiles, [{ path: '/a.txt', mode: 'created' }])
  assert.equal(view.hostReplacementCount, 1)
})
