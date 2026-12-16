/**
 * dsh-simple-chat-edit — lib/session-audit.js
 *
 * Read-only session audit for the Manage Edits tab (replaces the deleted
 * `retrace` archaeology CLI):
 *
 *   · auditStats(events)        — calls/results, orphans, pairing rate,
 *                                 output bytes, top commands (CLI `index`).
 *   · searchToolCalls(events)   — command-regex search (CLI `query --cmd`).
 *   · exportToolOutputs(events) — matched raw tool outputs (CLI `extract`).
 *   · fileHistory(events)       — per-file write/edit version timeline
 *                                 (CLI `file-history`).
 *   · diffFileVersions(events)  — unified line diff between two versions
 *                                 (CLI `file-diff`).
 *
 * Pure and read-only: every function takes the session event array and returns
 * plain data; nothing touches the log. The host ops in lib/index.js feed them
 * `sessionEvents(session)`.
 */
// Tool-call archaeology helpers, vendored from dsh-log-contract/lib/archaeology.js
// (MIT, v0.3.20) instead of importing the package: its `lib/compat.js` statically
// imports `foldSurface` from `@deepseek-ai/dsh-session`, which DSH 0.2.3 moved to
// `@deepseek-ai/dsh-session-store` — a static import here makes the whole host
// half fail to link ("does not provide an export named 'foldSurface'").
// These are pure, read-only functions; keep them in sync with that source.

/** Metadata fields that never carry archaeology text. */
const META_KEYS = new Set([
  'type', 'toolCallId', 'isError', 'id', 'role', 'source', 'name', 'status',
  'usage', 'provider', 'model', 'callId', 'kind', 'version', 'error',
  'title', 'timestamp', 'threadId', 'messageId', 'sessionId', 'plugin',
])

/** Recursively collect every text block in a tool result's content. */
export function extractText(content) {
  const parts = []
  const walk = (node) => {
    if (typeof node === 'string') {
      parts.push(node)
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (node !== null && typeof node === 'object') {
      if (node.type === 'text' && typeof node.text === 'string') {
        parts.push(node.text)
        return
      }
      for (const key of Object.keys(node)) {
        if (META_KEYS.has(key)) continue
        if (key === 'text' && typeof node[key] === 'string') {
          parts.push(node[key])
          continue
        }
        walk(node[key])
      }
    }
  }
  walk(content)
  return parts.join('\n')
}

/** Parse the `command` field out of a tool/call's arguments (JSON string tolerant). */
export function toolCommandOf(event) {
  if (event?.type !== 'tool/call') return ''
  try {
    const args = typeof event.data?.arguments === 'string' ? JSON.parse(event.data.arguments) : event.data?.arguments
    return typeof args?.command === 'string' ? args.command : ''
  } catch {
    return ''
  }
}

/**
 * Pair tool calls with their outputs by `callId`.
 *
 * @returns {{ calls: Map<string, {command: string, callSeq: number}>,
 *            outputs: Map<string, {text: string, size: number, resultSeq: number}>,
 *            orphans: string[] }}
 */
export function indexToolCalls(events) {
  const calls = new Map()
  const outputs = new Map()
  for (const event of events) {
    if (event.type === 'tool/call') {
      const callId = event.data?.callId
      if (typeof callId === 'string' && callId !== '') {
        calls.set(callId, { command: toolCommandOf(event), callSeq: event.seq })
      }
    } else if (event.type === 'tool/result') {
      const callId = event.data?.message?.source?.callId
      if (typeof callId === 'string' && callId !== '') {
        const text = extractText(event.data?.message?.content)
        outputs.set(callId, { text, size: text.length, resultSeq: event.seq })
      }
    }
  }
  const orphans = [...calls.keys()].filter((callId) => !outputs.has(callId))
  return { calls, outputs, orphans }
}

/**
 * Export tool outputs whose command matches a regex.
 *
 * @param events - session events in log order.
 * @param pattern - command regex (string matches as a regex; empty matches all).
 * @param opts.minSize - minimum output size filter (default 0).
 * @returns {{ pairs: Array<{callId, command, text, size}>, matched: number, total: number }}
 */
export function extractToolOutputs(events, pattern = '', { minSize = 0 } = {}) {
  const { calls, outputs } = indexToolCalls(events)
  const re = pattern instanceof RegExp ? pattern : (pattern ? new RegExp(pattern) : null)
  const pairs = []
  for (const [callId, call] of calls) {
    const matched = re === null || re.test(call.command)
    if (!matched) continue
    const output = outputs.get(callId)
    if (!output || output.size < minSize) continue
    pairs.push({ callId, command: call.command, text: output.text, size: output.size })
  }
  return { pairs, matched: pairs.length, total: calls.size }
}

/** Pairing statistics + command distribution for the audit dialog. */
export function auditToolCalls(events) {
  const { calls, outputs, orphans } = indexToolCalls(events)
  const commandCounts = new Map()
  for (const call of calls.values()) {
    const key = call.command || '(no-command)'
    commandCounts.set(key, (commandCounts.get(key) ?? 0) + 1)
  }
  const top = [...commandCounts.entries()]
    .map(([command, count]) => ({ command, count }))
    .sort((a, b) => b.count - a.count)
  let outputBytes = 0
  let largest = null
  for (const [callId, output] of outputs) {
    outputBytes += output.size
    if (!largest || output.size > largest.size) {
      largest = { callId, command: calls.get(callId)?.command ?? '', size: output.size }
    }
  }
  const paired = outputs.size
  return {
    calls: calls.size,
    results: outputs.size,
    paired,
    orphans: orphans.length,
    pairingRate: calls.size > 0 ? paired / calls.size : 0,
    commands: { top: top.slice(0, 15), distinct: top.length },
    outputBytes,
    largest,
  }
}

/** File-writing tool names (same family as host-core WRITE_TOOLS). */
const WRITE_NAMES = /^(?:fs\.)?(?:write|edit|create|append|patch|apply[-_]patch)$/i

/** Cap on the output preview returned by search (the export keeps more). */
export const SEARCH_PREVIEW_CHARS = 400
/** Cap on the expanded output returned by search (one row at a time). */
export const SEARCH_EXPANDED_CHARS = 8_000
/** Cap on ONE exported tool output; larger outputs are truncated with a marker. */
export const EXPORT_MAX_OUTPUT_CHARS = 200_000
/** Cap on the total exported payload so one session cannot blow up the wire. */
export const EXPORT_MAX_TOTAL_CHARS = 8_000_000

/**
 * Extract one file write/edit op from a `tool/call` event.
 *
 * @returns {null | { path, kind: 'write'|'edit', content?, oldString?, newString?, seq, time, name }}
 */
export function fileOpFromCall(event) {
  return fileOpsFromCall(event)[0] ?? null
}

/** Extract one or more file write/edit/add ops from a `tool/call` event. */
export function fileOpsFromCall(event) {
  if (event?.type !== 'tool/call') return null
  const name = typeof event.data?.name === 'string' ? event.data.name : ''
  if (!WRITE_NAMES.test(name)) return []
  let args = {}
  try {
    args = typeof event.data?.arguments === 'string' ? JSON.parse(event.data.arguments) : event.data?.arguments ?? {}
  } catch {
    return []
  }
  if (/apply[-_]patch/i.test(name) && typeof args.input === 'string') {
    const ops = []
    let current = null
    for (const line of args.input.split('\n')) {
      const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line)
      if (header) {
        if (current) ops.push(current)
        current = { path: header[2].trim(), action: header[1], lines: [] }
        continue
      }
      if (line.startsWith('*** ')) {
        if (current) {
          ops.push(current)
          current = null
        }
        continue
      }
      if (current && header === null && current.action === 'Add') {
        if (line.startsWith('+')) current.lines.push(line.slice(1))
        else if (line.startsWith(' ')) current.lines.push(line.slice(1))
      }
    }
    if (current) ops.push(current)
    return ops.map((op) => ({
      path: op.path,
      kind: op.action === 'Add' ? 'write' : 'edit',
      content: op.action === 'Add' ? op.lines.join('\n') : undefined,
      seq: event.seq,
      time: event.time,
      name,
    }))
  }
  const path = args.file_path ?? args.path ?? args.filePath ?? args.file ?? args.target
  if (typeof path !== 'string' || path === '') return []
  const isEdit = /edit|patch/i.test(name)
  if (isEdit) {
    if (typeof args.old_string !== 'string' || typeof args.new_string !== 'string') return []
    return [{ path, kind: 'edit', oldString: args.old_string, newString: args.new_string, seq: event.seq, time: event.time, name }]
  }
  if (typeof args.content !== 'string') return []
  return [{ path, kind: 'write', content: args.content, seq: event.seq, time: event.time, name }]
}

/**
 * Extract file changes from a `tool/result` event's authoritative diff metadata.
 * Results carry `{message.toolCallId, meta.diffs:[{path, oldText, newText}]}`;
 * older events may instead name the call under `source.callId` / `callId`.
 */
export function fileOpsFromResult(event, toolName = '') {
  if (event?.type !== 'tool/result') return []
  const data = event.data ?? {}
  const message = data.message ?? {}
  if (data.error || data.isError === true || message.isError === true) return []
  const diffs = Array.isArray(data.meta?.diffs) ? data.meta.diffs : []
  const ops = []
  for (const diff of diffs) {
    if (!diff || typeof diff.path !== 'string' || diff.path === '') continue
    const oldText = typeof diff.oldText === 'string' ? diff.oldText : ''
    const newText = typeof diff.newText === 'string' ? diff.newText : ''
    ops.push({
      path: diff.path,
      kind: oldText === '' ? 'write' : 'edit',
      oldString: oldText,
      newString: newText,
      seq: event.seq,
      time: event.time,
      name: toolName,
    })
  }
  return ops
}

/** Lightweight content hash (version identity only; not cryptographic). */
export function simpleHash(text) {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/**
 * Replay every write/edit in the session → full content per version.
 *
 * @returns {{ files: Map<string, Array<{ seq, time, kind, tool, hash, size, content }>> }}
 */
export function replayFileHistory(events) {
  const files = new Map()
  const callById = new Map()
  const resultOpsBySeq = new Map()
  const failedCalls = new Set()
  const callsWithDiffResults = new Set()
  for (const event of events) {
    if (event?.type === 'tool/call' && typeof event.data?.callId === 'string') {
      callById.set(event.data.callId, event.data.name)
    }
    if (event?.type !== 'tool/result') continue
    const data = event.data ?? {}
    const message = data.message ?? {}
    const callId = message.toolCallId ?? data.toolCallId ?? message.source?.callId ?? data.source?.callId
    const failed = Boolean(data.error || data.isError === true || message.isError === true)
    if (typeof callId === 'string' && failed) failedCalls.add(callId)
    const ops = fileOpsFromResult(event, callById.get(callId) ?? '')
    if (ops.length > 0) {
      if (typeof callId === 'string') callsWithDiffResults.add(callId)
      resultOpsBySeq.set(event.seq ?? event, ops)
    }
  }
  // One chronological pass so a diff-bearing result and a later call-based
  // write cannot be reordered into the wrong file version.
  for (const event of events) {
    let ops = []
    if (event?.type === 'tool/call') {
      const callId = event.data?.callId
      if (!failedCalls.has(callId) && !callsWithDiffResults.has(callId)) ops = fileOpsFromCall(event)
    } else if (event?.type === 'tool/result') {
      ops = resultOpsBySeq.get(event.seq ?? event) ?? []
    }
    for (const op of ops) applyFileOp(files, op)
  }
  return { files }
}

/** Apply one extracted op to the accumulated per-file history. */
function applyFileOp(files, op) {
  const history = files.get(op.path) ?? []
  const prev = history[history.length - 1]?.content ?? ''
  let content
  if (op.kind === 'write') {
    content = typeof op.content === 'string' ? op.content : (op.newString ?? '')
  } else if (typeof op.oldString === 'string' && typeof op.newString === 'string') {
    // Diff metadata is authoritative even when the prior content was created outside the log.
    content = op.oldString === '' ? op.newString : (prev.includes(op.oldString) ? prev.replace(op.oldString, op.newString) : op.newString)
  } else {
    content = prev
  }
  history.push({
    seq: op.seq,
    time: op.time,
    kind: op.kind,
    tool: op.name,
    hash: simpleHash(content),
    size: content.length,
    content,
  })
  files.set(op.path, history)
}

/**
 * Unified line diff. Uses a capped LCS for a readable middle, falling back to
 * prefix/suffix alignment when either side is very large.
 *
 * @returns {{ added: number, removed: number, lines: Array<{ op: 'same'|'add'|'del', text: string }> }}
 */
export function diffLines(a, b) {
  const al = String(a ?? '').split('\n')
  const bl = String(b ?? '').split('\n')
  const lines = []
  let added = 0
  let removed = 0
  let i = 0
  let j = 0
  while (i < al.length && j < bl.length && al[i] === bl[j]) {
    lines.push({ op: 'same', text: al[i] })
    i++
    j++
  }
  // Trim the common suffix, then diff the middle.
  let ae = al.length
  let be = bl.length
  while (ae > i && be > j && al[ae - 1] === bl[be - 1]) {
    ae--
    be--
  }
  const midA = al.slice(i, ae)
  const midB = bl.slice(j, be)
  if (midA.length > 0 && midB.length > 0 && midA.length <= 2000 && midB.length <= 2000) {
    for (const line of lcsDiff(midA, midB)) {
      lines.push(line)
      if (line.op === 'add') added++
      else if (line.op === 'del') removed++
    }
  } else {
    for (const text of midA) { lines.push({ op: 'del', text }); removed++ }
    for (const text of midB) { lines.push({ op: 'add', text }); added++ }
  }
  for (let k = ae; k < al.length; k++) lines.push({ op: 'same', text: al[k] })
  return { added, removed, lines }
}

/** Classic LCS table → add/del/same lines (small inputs only). */
function lcsDiff(a, b) {
  const n = a.length
  const m = b.length
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let x = n - 1; x >= 0; x--) {
    for (let y = m - 1; y >= 0; y--) {
      dp[x][y] = a[x] === b[y] ? dp[x + 1][y + 1] + 1 : Math.max(dp[x + 1][y], dp[x][y + 1])
    }
  }
  const out = []
  let x = 0
  let y = 0
  while (x < n && y < m) {
    if (a[x] === b[y]) {
      out.push({ op: 'same', text: a[x] })
      x++
      y++
    } else if (dp[x + 1][y] >= dp[x][y + 1]) {
      out.push({ op: 'del', text: a[x] })
      x++
    } else {
      out.push({ op: 'add', text: b[y] })
      y++
    }
  }
  while (x < n) out.push({ op: 'del', text: a[x++] })
  while (y < m) out.push({ op: 'add', text: b[y++] })
  return out
}

/** CLI `index` equivalent: aggregate audit stats. */
export function auditStats(events) {
  const report = auditToolCalls(events)
  return {
    calls: report.calls,
    results: report.results,
    paired: report.paired,
    orphans: report.orphans,
    pairingRate: report.pairingRate,
    outputBytes: report.outputBytes,
    commands: report.commands,
    largest: report.largest,
  }
}

/** Tool name per callId (indexToolCalls only keeps the command). */
function toolNamesOf(events) {
  const names = new Map()
  for (const event of events) {
    if (event?.type !== 'tool/call') continue
    const callId = event.data?.callId
    if (typeof callId === 'string' && callId !== '') {
      names.set(callId, typeof event.data?.name === 'string' ? event.data.name : '')
    }
  }
  return names
}

function argsPreviewOf(event) {
  try {
    const args = typeof event.data?.arguments === 'string' ? JSON.parse(event.data.arguments) : event.data?.arguments
    if (!args || typeof args !== 'object') return ''
    const preview = args.command ?? args.file_path ?? args.path ?? args.query ?? ''
    return typeof preview === 'string' ? preview.slice(0, 160) : ''
  } catch {
    return ''
  }
}

/**
 * CLI `query --cmd` equivalent: list tool calls whose command matches `pattern`
 * (empty pattern = every call). Includes the paired output size + a preview.
 *
 * @param {object[]} events
 * @param {{ pattern?: string, limit?: number }} [options]
 */
export function searchToolCalls(events, { pattern = '', limit = 50 } = {}) {
  const cap = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50
  const { calls, outputs } = indexToolCalls(events)
  const names = toolNamesOf(events)
  const byCall = new Map()
  for (const event of events) {
    if (event?.type === 'tool/call') {
      const callId = event.data?.callId
      if (typeof callId === 'string' && calls.has(callId) && !byCall.has(callId)) byCall.set(callId, event)
    }
  }
  let re = null
  const source = String(pattern ?? '').trim()
  if (source !== '') {
    try { re = new RegExp(source) } catch { re = new RegExp(escapeRegExp(source)) }
  }
  const rows = []
  for (const [callId, call] of calls) {
    if (re && !re.test(call.command)) continue
    const event = byCall.get(callId)
    const output = outputs.get(callId)
    rows.push({
      callId,
      seq: call.callSeq,
      name: names.get(callId) ?? '',
      command: call.command,
      argsPreview: event ? argsPreviewOf(event) : '',
      outputBytes: output?.size ?? 0,
      outputPreview: output ? output.text.slice(0, SEARCH_PREVIEW_CHARS) : '',
      // Expanded view in the dialog: enough to read, capped so 100 rows cannot
      // blow up the wire (the export path keeps the full text).
      output: output ? output.text.slice(0, SEARCH_EXPANDED_CHARS) : '',
      outputTruncated: output ? output.text.length > SEARCH_EXPANDED_CHARS : false,
      hasOutput: output !== undefined,
    })
  }
  rows.sort((a, b) => a.seq - b.seq)
  return {
    total: calls.size,
    matched: rows.length,
    truncated: rows.length > cap,
    rows: rows.slice(0, cap),
  }
}

/** Escape a literal string for RegExp use. */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * CLI `extract` equivalent: matched tool outputs ready to zip.
 *
 * @param {object[]} events
 * @param {{ pattern?: string, minSize?: number, maxOutputChars?: number, maxTotalChars?: number }} [options]
 */
export function exportToolOutputs(events, {
  pattern = '',
  minSize = 50,
  maxOutputChars = EXPORT_MAX_OUTPUT_CHARS,
  maxTotalChars = EXPORT_MAX_TOTAL_CHARS,
} = {}) {
  const floor = Number.isSafeInteger(minSize) && minSize > 0 ? minSize : 0
  const { pairs, matched, total } = extractToolOutputs(events, String(pattern ?? ''), { minSize: floor })
  const names = toolNamesOf(events)
  let budget = maxTotalChars
  let truncated = 0
  const rows = []
  for (const pair of pairs) {
    if (budget <= 0) { truncated++; continue }
    let text = pair.text
    if (text.length > maxOutputChars) {
      text = `${text.slice(0, maxOutputChars)}\n…（导出截断：原文 ${pair.text.length} 字符）`
      truncated++
    }
    if (text.length > budget) {
      text = text.slice(0, budget)
      truncated++
    }
    budget -= text.length
    rows.push({
      callId: pair.callId,
      name: names.get(pair.callId) ?? '',
      command: pair.command,
      size: pair.size,
      text,
    })
  }
  return { total, matched, exported: rows.length, truncated, rows }
}

/** CLI `file-history` equivalent: per-file version metadata (no content). */
export function fileHistory(events) {
  const { files } = replayFileHistory(events)
  return [...files.entries()].map(([path, versions]) => ({
    path,
    versions: versions.map((version) => ({
      seq: version.seq,
      time: version.time,
      kind: version.kind,
      tool: version.tool,
      hash: version.hash,
      size: version.size,
    })),
  })).sort((a, b) => a.path.localeCompare(b.path))
}

/**
 * CLI `file-diff` equivalent: diff two versions of one file.
 *
 * @param {object[]} events
 * @param {string} path
 * @param {number} fromSeq  version to diff FROM
 * @param {number} toSeq    version to diff TO
 */
export function diffFileVersions(events, path, fromSeq, toSeq) {
  const { files } = replayFileHistory(events)
  const versions = files.get(String(path)) ?? []
  const from = versions.find((version) => version.seq === Number(fromSeq))
  const to = versions.find((version) => version.seq === Number(toSeq))
  if (!from) return { ok: false, error: { code: 'from-version-not-found', message: `version ${fromSeq} of ${path} not found` } }
  if (!to) return { ok: false, error: { code: 'to-version-not-found', message: `version ${toSeq} of ${path} not found` } }
  const diff = diffLines(from.content, to.content)
  return {
    ok: true,
    path: String(path),
    from: { seq: from.seq, time: from.time, hash: from.hash, size: from.size },
    to: { seq: to.seq, time: to.time, hash: to.hash, size: to.size },
    added: diff.added,
    removed: diff.removed,
    lines: diff.lines,
  }
}

/** `indexToolCalls`, `extractText`, `toolCommandOf` are exported above for host
 * ops that want the raw pairing table. */
