import test from 'node:test'
import assert from 'node:assert/strict'
import { auditStats, searchToolCalls, exportToolOutputs, fileHistory, diffFileVersions, diffLines } from '../lib/session-audit.js'

const events = [
  { seq: 1, type: 'tool/call', data: { callId: 'a', name: 'bash', arguments: JSON.stringify({ command: 'git status' }) } },
  { seq: 2, type: 'tool/result', data: { message: { source: { callId: 'a' }, content: [{ type: 'text', text: 'clean' }] } } },
  { seq: 3, type: 'tool/call', data: { callId: 'b', name: 'write', arguments: JSON.stringify({ file_path: '/tmp/x', content: 'one\ntwo' }) } },
  { seq: 4, type: 'tool/call', data: { callId: 'c', name: 'edit', arguments: JSON.stringify({ file_path: '/tmp/x', old_string: 'two', new_string: 'three' }) } },
  { seq: 5, type: 'tool/call', data: { callId: 'd', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } },
]

test('auditStats counts calls, pairing and commands', () => {
  const stats = auditStats(events)
  assert.equal(stats.calls, 4)
  assert.equal(stats.results, 1)
  assert.equal(stats.paired, 1)
  assert.equal(stats.orphans, 3)
  assert.equal(stats.outputBytes, 5)
  assert.equal(stats.commands.distinct, 3)
  assert.deepEqual(stats.commands.top[0], { command: '(no-command)', count: 2 })
})

test('searchToolCalls filters by command regex and returns output', () => {
  const all = searchToolCalls(events, { pattern: '' })
  assert.equal(all.total, 4)
  assert.equal(all.rows.length, 4)
  const git = searchToolCalls(events, { pattern: 'git|npm' })
  assert.equal(git.matched, 2)
  assert.equal(git.rows[0].command, 'git status')
  assert.equal(git.rows[0].output, 'clean')
  const bad = searchToolCalls(events, { pattern: '[' })
  assert.equal(bad.matched, 0, 'invalid regex falls back to a literal that matches nothing here')
})

test('exportToolOutputs honours minSize and pattern', () => {
  const all = exportToolOutputs(events, { pattern: '', minSize: 0 })
  assert.equal(all.exported, 1)
  assert.equal(all.rows[0].text, 'clean')
  const none = exportToolOutputs(events, { pattern: '', minSize: 100 })
  assert.equal(none.exported, 0)
})

test('fileHistory replays write then edit into two versions', () => {
  const files = fileHistory(events)
  assert.equal(files.length, 1)
  assert.equal(files[0].path, '/tmp/x')
  assert.equal(files[0].versions.length, 2)
  assert.equal(files[0].versions[1].kind, 'edit')
  assert.equal(files[0].versions[1].size, 'one\nthree'.length)
})

test('diffFileVersions reports the edit and rejects unknown versions', () => {
  const diff = diffFileVersions(events, '/tmp/x', 3, 4)
  assert.equal(diff.ok, true)
  assert.equal(diff.added, 1)
  assert.equal(diff.removed, 1)
  assert.deepEqual(diff.lines.filter((line) => line.op !== 'same'), [
    { op: 'del', text: 'two' },
    { op: 'add', text: 'three' },
  ])
  const missing = diffFileVersions(events, '/tmp/x', 3, 99)
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'to-version-not-found')
})

test('diffLines keeps identical content identical', () => {
  const same = diffLines('a\nb', 'a\nb')
  assert.equal(same.added, 0)
  assert.equal(same.removed, 0)
  assert.equal(same.lines.length, 2)
})

test('fileHistory replays apply_patch using authoritative result diffs and ignores failed calls', () => {
  const patchEvents = [
    { seq: 8, type: 'tool/call', data: { callId: 'w', name: 'write', arguments: JSON.stringify({ file_path: '/tmp/b.txt', content: 'old' }) } },
    {
      seq: 10,
      type: 'tool/call',
      data: {
        callId: 'ap',
        name: 'apply_patch',
        arguments: JSON.stringify({
          input: [
            '*** Begin Patch',
            '*** Add File: /tmp/new.txt',
            '+hello',
            '+world',
            '*** Update File: /tmp/b.txt',
            '@@',
            '-old',
            '+new',
            '*** Delete File: /tmp/del.txt',
            '*** End Patch',
          ].join('\n'),
        }),
      },
    },
    {
      seq: 11,
      type: 'tool/result',
      data: {
        message: { toolCallId: 'ap', content: [{ type: 'text', text: 'Success. Updated the following files:\nA /tmp/new.txt\nM /tmp/b.txt\nD /tmp/del.txt' }] },
        meta: {
          diffs: [
            { path: '/tmp/new.txt', oldText: '', newText: 'hello\nworld' },
            { path: '/tmp/b.txt', oldText: 'old', newText: 'new' },
            { path: '/tmp/del.txt', oldText: 'gone', newText: '' },
          ],
        },
      },
    },
    {
      seq: 12,
      type: 'tool/call',
      data: { callId: 'bad', name: 'apply_patch', arguments: JSON.stringify({ input: '*** Begin Patch\n*** Add File: /tmp/bad.txt\n+x\n*** End Patch' }) },
    },
    {
      seq: 13,
      type: 'tool/result',
      data: {
        message: { toolCallId: 'bad', isError: true },
        error: 'failed',
        meta: { diffs: [{ path: '/tmp/bad.txt', oldText: '', newText: 'x' }] },
      },
    },
    {
      seq: 14,
      type: 'tool/result',
      data: { message: { toolCallId: 'read' }, meta: { path: '/tmp/read.txt', operation: 'read', diffs: [] } },
    },
  ]
  const files = fileHistory(patchEvents)
  assert.deepEqual(files.map((file) => file.path), ['/tmp/b.txt', '/tmp/del.txt', '/tmp/new.txt'])
  assert.equal(files[0].versions.length, 2)
  assert.equal(files[0].versions[0].kind, 'write')
  assert.equal(files[0].versions[1].kind, 'edit')
  assert.equal(files[0].versions[1].tool, 'apply_patch')
  assert.equal(files[2].versions[0].kind, 'write')
  assert.equal(files[2].versions[0].size, 'hello\nworld'.length)
  const bDiff = diffFileVersions(patchEvents, '/tmp/b.txt', 8, 11)
  assert.equal(bDiff.ok, true)
  assert.equal(bDiff.from.size, 'old'.length)
  assert.equal(bDiff.to.size, 'new'.length)
  assert.equal(bDiff.added, 1)
  assert.equal(bDiff.removed, 1)
  assert.deepEqual(bDiff.lines.filter((line) => line.op !== 'same'), [
    { op: 'del', text: 'old' },
    { op: 'add', text: 'new' },
  ])
})
