/**
 * dsh-simple-chat-edit — Version index fold (pure, zero imports).
 *
 * Rewritten per PLAN.md v0.3: the old "hand-written
 * VersionIndex service + custom jsonl index" design is scrapped. This module
 * is the pure fold consumed by the official `ctx.sessionProjections`
 * projection unit (lib/projection/versions.js) — the framework owns the
 * session/event subscription, the per-session watermark cache, checkpoint
 * persistence and cold-read restore; this file owns only deterministic state
 * transitions over one session's committed events.
 *
 * Boundary semantics mirror the official surface fold (`foldSurface` in
 * `@deepseek-ai/dsh-session/surface`): an append pushes the event seq onto
 * the surface; a replace splices [start..end] out and inserts the
 * replacement's own seq. Every replacement event closes a "version" — our
 * markers (recall / edit / regenerate / restore), compaction checkpoints, or
 * any other future surface replacer. Between two boundaries the fold also
 * accumulates the session's touched files (parsing tool calls and tool
 * results), so each version records what artifacts changed in its window.
 *
 * The state is plain JSON only (arrays, no Set/Map) so the projection cache
 * can persist it verbatim (`dsh-session-projection-cache` validates rows
 * with `z.json()`).
 */

import { carrierContentText, carrierLegacyText, carrierAuditSeq, isCarrierMarkerEvent, isLegacyMarkerEvent, spanRangeOf } from './marker-carrier.js'

export const MARKER_ID_PREFIX = 'retrace'

/**
 * Every marker-id prefix this build can classify. `MARKER_ID_PREFIX` is the
 * prefix NEW markers are written with; the rest are LEGACY prefixes from
 * earlier plugin names (dsh-message-editor). RENAME RULE: when the plugin
 * changes identity again, keep the retired prefix here so markers written
 * under the previous name keep classifying correctly.
 */
export const MARKER_ID_PREFIXES = [MARKER_ID_PREFIX, 'message-editor']

/** Timeline keeps the most recent N versions; full history stays replayable from the log. */
export const VERSION_LIMIT = 200

// ---------------------------------------------------------------------------
// Official-equivalent predicates
// ---------------------------------------------------------------------------
// Semantics copied from the official contracts (not code) and locked by unit
// tests, so this module stays import-free and runnable in every realm:
//   isReplacementSurfaceEvent — @deepseek-ai/dsh-session/surface
//   isCompactCheckpointSource — @deepseek-ai/dsh-compaction/checkpoint

// The surface vocabulary takes the **kernel** as the single source of truth: @deepseek-ai/dsh-session's
// lib/types/surface.js `SURFACE_EVENT_TYPES` = 5 types (system/developer/user/assistant/tool-result),
// `isSurfaceEvent` = one of those 5 types AND carrying a surfaceOp marker. Copied here with the same
// shape (test/session-v4-vocab.test.js checks this module's predicates against the kernel's per type;
// vocabulary drift turns the test red). History: the v3 base (DSH Desktop 2.0.9 / dsh-session
// 0.1.5-rc.1) eligibility table once missed `system/message` (the v3 session corpus actually had 9
// system/message replaces), so forkmap undercounted surface nodes; v4 then added `developer/message`.
// The replace range shapes v0 {start,end} / v3 {startSeq,endSeq} are both read through
// marker-carrier#spanRangeOf.
const SURFACE_EVENT_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])

/** Whether an event is surface-eligible AND carries a surfaceOp marker. */
export function isSurfaceEvent(event) {
  return SURFACE_EVENT_TYPES.has(event?.type) && event.surfaceOp !== undefined
}

/** Whether an event shadowed an existing surface range (append is the only non-replacement). */
export function isReplacementSurfaceEvent(event) {
  return isSurfaceEvent(event) && event.surfaceOp !== 'append'
}

/** Whether a message source identifies a compaction checkpoint (`plugin: compact`). */
export function isCompactCheckpointSource(source) {
  return Boolean(source) && source.kind === 'plugin' && source.plugin === 'compact'
}

/** Map a marker event id prefix to a user-facing version kind. */
export function kindFromMarkerId(id) {
  if (typeof id !== 'string') return 'edit'
  for (const p of MARKER_ID_PREFIXES) {
    const prefix = `${p}-`
    if (!id.startsWith(prefix)) continue
    const op = id.slice(prefix.length).split('-')[0]
    // `delete` = recycle-bin delete (host-core DELETE_OP). Previously missed ⇒ kindFromMarkerId
    // fell back to 'edit', delete read points were labeled "Resend", and the undo entry could not be attached.
    if (op === 'recall' || op === 'delete' || op === 'edit' || op === 'regenerate' || op === 'restore') return op
  }
  return 'edit'
}

/**
 * Classify a replacement boundary event into a version kind.
 * 1. our carriers — the two-segment shape (`user/message` + replace + id
 *    `retrace-<op>-…`) and the legacy shape (`assistant/message` + `data.editor`);
 * 2. compaction checkpoints are user/message with the `plugin: compact` source;
 * 3. anything else is a generic `replace`.
 * The rules for the two shapes come from lib/marker-carrier.js (single source of truth); this module only classifies.
 */
export function classifyBoundaryKind(event) {
  if (isLegacyMarkerEvent(event)) return kindFromMarkerId(event.data?.message?.id)
  if (isCarrierMarkerEvent(event)) return kindFromMarkerId(event.data?.id)
  if (isCompactCheckpointSource(event?.data?.source)) return 'compaction'
  return 'replace'
}

// ---------------------------------------------------------------------------
// Touched-file extraction (pure)
// ---------------------------------------------------------------------------

/**
 * Tool name → write intent. Unknown tools are ignored unless the result's
 * structured metadata says otherwise. `apply_patch` is intentionally listed
 * explicitly: its underscore form was the real DSH tool name and did not match
 * the old `apply-patch` regex. `write` is also a real DSH tool name.
 */
const WRITE_TOOLS = /(?:^|\.)(fs\.(?:write|edit|create|append|patch)|edit|write|patch|apply[-_]patch)(?:$|\.)/i
const DELETE_TOOLS = /(?:^|\.)(fs\.(?:remove|delete|rename)|rm|del)(?:$|\.)/i

function classifyToolIntent(name) {
  if (typeof name !== 'string') return null
  if (DELETE_TOOLS.test(name)) return 'delete'
  if (WRITE_TOOLS.test(name)) return 'write'
  return null
}

const PATCH_HEADER = /^\*\*\* (Add File|Update File|Delete File|Move to):[ \t]*(.+?)[ \t]*$/

/** Parse the files and intents encoded in an apply_patch body. */
export function patchFilesFromText(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  const intents = new Map()
  let current = null
  for (const raw of text.split(/\r?\n/)) {
    const match = PATCH_HEADER.exec(raw)
    if (!match) continue
    const [, verb, path] = match
    if (path.length === 0 || path === '.' || path === '..') continue
    if (verb === 'Move to') {
      // A move is a delete of the old path plus a write at the new path.
      if (current !== null) intents.set(current, 'delete')
      if (intents.get(path) !== 'write') intents.set(path, 'write')
      continue
    }
    const intent = verb === 'Delete File' ? 'delete' : 'write'
    if (verb === 'Update File') current = path
    else if (verb === 'Add File') current = null
    else current = null
    if (intents.get(path) !== 'write' || intent === 'write') intents.set(path, intent)
  }
  return [...intents].map(([path, intent]) => ({ path, intent }))
}

/** Collect path values only from keys that are paths by tool contract. */
function collectArgumentPaths(args) {
  const found = new Map()
  const PATH_KEYS = new Set(['path', 'paths', 'file_path', 'filepath', 'target', 'files'])
  const visit = (value, depth = 0) => {
    if (depth > 8) return
    if (typeof value === 'string') {
      if (value.length > 0 && value !== '.' && value !== '..') found.set(value, true)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (PATH_KEYS.has(key)) visit(child, depth + 1)
        else if (child && typeof child === 'object') visit(child, depth + 1)
      }
    }
  }
  visit(args)
  return [...found.keys()]
}

/** Pull the touched files of a tool call, preserving per-file intent. */
export function filesFromToolCallArguments(name, argumentsJson) {
  if (typeof argumentsJson !== 'string' || argumentsJson.length === 0) return []
  const toolIntent = classifyToolIntent(name)
  if (toolIntent === null) return []
  let args
  try {
    args = JSON.parse(argumentsJson)
  } catch {
    return []
  }
  if (typeof args !== 'object' || args === null) return []
  if (/apply[-_]patch/i.test(String(name))) {
    const patch = [args.input, args.patch, args.diff].find((value) => typeof value === 'string')
    const fromPatch = patchFilesFromText(patch ?? '')
    if (fromPatch.length > 0) return fromPatch
  }
  return collectArgumentPaths(args).map((path) => ({ path, intent: toolIntent }))
}

/** Backwards-compatible path list helper (tests/importers expect strings). */
export function pathsFromToolCallArguments(name, argumentsJson) {
  return filesFromToolCallArguments(name, argumentsJson).map((file) => file.path)
}

/** Join the text blocks of a tool result message. */
function resultTextOf(data) {
  const blocks = Array.isArray(data?.message?.content)
    ? data.message.content
    : Array.isArray(data?.content) ? data.content : []
  return blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** Parse `Success. Updated the following files:` lines emitted by apply_patch. */
export function patchFilesFromResultText(text) {
  if (typeof text !== 'string') return []
  const marker = 'Success. Updated the following files:'
  const at = text.indexOf(marker)
  if (at === -1) return []
  const intents = new Map()
  for (const raw of text.slice(at + marker.length).split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '') continue
    const match = /^([AMD])\s+(.+)$/.exec(line)
    if (!match) break
    const [, op, path] = match
    if (path.length === 0) continue
    // An A+D pair on the same path is a delete-then-add replacement: the
    // resulting file exists, so write wins over delete.
    if (op === 'D') {
      if (intents.get(path) !== 'write') intents.set(path, 'delete')
    } else {
      intents.set(path, 'write')
    }
  }
  return [...intents].map(([path, intent]) => ({ path, intent }))
}

function mergeTouched(target, additions) {
  const intents = new Map(target.map((file) => [file.path, file.intent]))
  for (const { path, intent } of additions) {
    if (typeof path !== 'string' || path.length === 0) continue
    if (intents.get(path) !== 'write' || intent === 'write') intents.set(path, intent)
  }
  return [...intents].map(([path, intent]) => ({ path, intent }))
}

/**
 * Parse one event's touched-file contribution.
 * @returns {Array<{path: string, intent: 'write'|'delete'|'unknown'}>}
 */
export function touchedFilesFromEvent(event, pendingCall = null) {
  if (!event) return []
  const { type, data } = event
  if (type !== 'tool/result' || !data) return []
  if (data.error || data.message?.isError === true || data.isError === true) return []

  const meta = data.meta && typeof data.meta === 'object' ? data.meta : null
  const fromMeta = []
  if (meta) {
    const op = typeof meta.operation === 'string' ? meta.operation : ''
    const opIntent = /^(?:delete|remove|rm|unlink)$/i.test(op)
      ? 'delete'
      : /^(?:create|write|edit|update|append|patch|replace|move|rename)$/i.test(op) ? 'write' : null
    if (Array.isArray(meta.diffs)) {
      for (const diff of meta.diffs) {
        if (!diff || typeof diff.path !== 'string' || diff.path.length === 0) continue
        // apply_patch delete diffs carry no meta.operation: oldText set with an
        // empty newText is the only signal. A later `M path` line from the result
        // text overrides this back to write (mergeTouched prefers write), so an
        // edit that legitimately empties a file is not mislabeled as a delete.
        let intent = opIntent
        if (intent === null && typeof diff.oldText === 'string' && typeof diff.newText === 'string' &&
            diff.oldText.length > 0 && diff.newText.length === 0) {
          intent = 'delete'
        }
        fromMeta.push({ path: diff.path, intent: intent ?? 'write' })
      }
    }
    if (typeof meta.path === 'string' && meta.path.length > 0 && opIntent !== null) {
      fromMeta.push({ path: meta.path, intent: opIntent })
    }
  }

  const resultText = resultTextOf(data)
  const fromResult = patchFilesFromResultText(resultText)
  let touched = mergeTouched(fromMeta, fromResult)

  // Generic hosts may only carry `meta.path` (or no metadata at all). The
  // correlated call's tool name is authoritative; never treat a read result's
  // bare meta.path as a write.
  if (touched.length === 0) {
    if (pendingCall && Array.isArray(pendingCall.paths) && pendingCall.paths.length > 0) {
      if (!/^(?:error|failed|failure)\b/i.test(resultText.trim())) {
        touched = pendingCall.paths.map((entry) => ({
          path: entry.path,
          intent: entry.intent === 'delete' ? 'delete' : 'write',
        }))
      }
    } else if (meta && typeof meta.path === 'string' && meta.path.length > 0) {
      const opIntent = typeof meta.operation === 'string' && /^(?:create|write|edit|update|append|patch|replace|move|rename)$/i.test(meta.operation)
        ? 'write'
        : typeof meta.operation === 'string' && /^(?:delete|remove|rm|unlink)$/i.test(meta.operation) ? 'delete' : null
      if (opIntent !== null) touched = [{ path: meta.path, intent: opIntent }]
    }
  }
  return touched
}

// ---------------------------------------------------------------------------
// Version index fold
// ---------------------------------------------------------------------------

/**
 * @typedef {object} VersionFile
 * @property {string} path        — canonical path relative to the session cwd.
 * @property {'created'|'modified'|'deleted'} mode
 */

/**
 * @typedef {object} VersionRecord
 * @property {string} versionId          — `v<boundarySeq>`.
 * @property {number} boundarySeq        — the replacement event's seq.
 * @property {number} createdAt          — event time (ms), keeps the fold replayable.
 * @property {'recall'|'delete'|'edit'|'regenerate'|'restore'|'compaction'|'replace'} kind
 * @property {string} markerText         — boundary highlight: legacy `editor.text`, else the
 *                                          carrier's segment-2 content text; '' when neither.
 * @property {VersionFile[]} touchedFiles
 * @property {number} messageCount       — surface node count at the boundary.
 * @property {null} git                  — P1: { headHash, dirty, diffSha }.
 */

/** Create the empty per-session fold state (plain JSON only). */
export function createVersionIndexState() {
  return {
    versions: [],
    /** path → { intent, end position } — files touched since the last boundary. */
    windowFiles: {},
    /** paths that appeared in any already-finalized version (for created/modified). */
    knownFiles: [],
    /** current surface node seqs (mirrors foldSurface). */
    surface: [],
    /** tool calls awaiting a result while parsing touched files. */
    pendingCalls: {},
    /** host-side surface replacements filtered from the visible version list. */
    hostReplacementCount: 0,
  }
}

/** Map a window file entry to its version mode against the previous versions. */
function fileMode(state, path, window) {
  if (window.intent === 'delete') return 'deleted'
  return state.knownFiles.includes(path) ? 'modified' : 'created'
}

/**
 * The seqs a boundary reports as replaced (for `what.replaced`):
 * the live splice's shadowed nodes when the span was on the surface, else the
 * marker's own citation with its audit-seq guide item removed (the audit is not
 * a message; `carrierAuditSeq` is the read-side predicate for that item).
 * @param {object} event
 * @param {number[]|null} shadowedSeqs
 * @returns {number[]}
 */
export function replacedSeqsOfBoundary(event, shadowedSeqs) {
  if (Array.isArray(shadowedSeqs)) return shadowedSeqs
  const cited = Array.isArray(event?.sourceEventSeqs)
    ? event.sourceEventSeqs.filter((seq) => Number.isSafeInteger(seq))
    : []
  const audit = carrierAuditSeq(event)
  return audit === null ? cited : cited.filter((seq) => seq !== audit)
}

function extractMarkerText(event, kind) {
  if (kind === 'compaction') return ''
  // Legacy shape: editor.text (excerpt of the replaced original).
  // New shape: the original is no longer stored with the carrier (the read side derives it from
  // the log on demand) ⇒ take the second segment's content trace/summary text (the deletion notice,
  // or a business-side human-readable summary); that is this boundary's description on the timeline.
  const legacy = carrierLegacyText(event)
  if (legacy) return legacy
  return carrierContentText(event)
}

/**
 * Close a version at a replacement boundary (window files frozen, window cleared).
 *
 * `shadowedSeqs` are the surface seqs the splice removed (surface order). The
 * fold records only the boundary itself; the human-readable digest of WHAT it
 * replaced is built from the log at operation time and stored as the plugin's
 * own artifact (lib/boundary-what.js + lib/llm-summary.js), so neither the wire
 * nor the durable checkpoint carries it.
 */
function freezeVersion(state, event, shadowedSeqs = null) {
  const boundarySeq = event.seq
  const kind = classifyBoundaryKind(event)
  const files = Object.entries(state.windowFiles)
    .map(([path, window]) => ({ path, mode: fileMode(state, path, window) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const record = {
    versionId: `v${boundarySeq}`,
    boundarySeq,
    createdAt: typeof event.time === 'number' ? event.time : 0,
    kind,
    markerText: extractMarkerText(event, kind),
    touchedFiles: files,
    messageCount: state.surface.length,
    git: null,
  }
  const versions = [...state.versions, record]
  if (versions.length > VERSION_LIMIT) versions.splice(0, versions.length - VERSION_LIMIT)
  const knownFiles = [...state.knownFiles]
  for (const file of files) {
    if (!knownFiles.includes(file.path)) knownFiles.push(file.path)
  }
  return { ...state, versions, windowFiles: {}, knownFiles }
}

/**
 * Fold one committed event into the version index state.
 *
 * Performance contract (load-bearing for the projection registry): when the
 * event changes nothing — not surface, not files, not a boundary — the SAME
 * state reference is returned (`Object.is` gates the change feed, so a new
 * object means a downstream snapshot/push).
 *
 * @param {ReturnType<typeof createVersionIndexState>} state
 * @param {object} event
 * @returns the next state (same reference when nothing changed).
 */
export function applyVersionIndex(state, event) {
  if (!event || typeof event.seq !== 'number') return state
  let next = state

  // 1. Surface fold (mirror foldSurface): append → push; replace → splice.
  let shadowedSeqs = null
  if (isSurfaceEvent(event)) {
    const op = event.surfaceOp
    if (op === 'append') {
      next = { ...next, surface: [...next.surface, event.seq] }
    } else if (op && op.op === 'replace') {
      // Dual-shape range reader: v0 hosts write `{start,end}`, the 0.1.5 host
      // writes `{startSeq,endSeq}` (lib/marker-carrier.js#spanRangeOf). Reading
      // only v0 keys silently disabled the live splice on real 2.0.9 sessions
      // (found by folding a real session log: every boundary showed 0
      // shadowed nodes and the surface never shrank).
      const range = spanRangeOf(op)
      const startIdx = range === null ? -1 : next.surface.indexOf(range.start)
      const endIdx = range === null ? -1 : next.surface.indexOf(range.end)
      if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
        shadowedSeqs = next.surface.slice(startIdx, endIdx + 1)
        const surface = next.surface.slice()
        surface.splice(startIdx, endIdx - startIdx + 1, event.seq)
        next = { ...next, surface }
      }
    }
  }

  // 2. Tool call/result correlation and touched-file window.
  if (event.type === 'tool/call' && event.data && typeof event.data.arguments === 'string') {
    const files = filesFromToolCallArguments(event.data.name, event.data.arguments)
    if (files.length > 0 && typeof event.data.callId === 'string' && event.data.callId !== '') {
      const pending = { ...(next.pendingCalls ?? {}) }
      pending[event.data.callId] = {
        name: String(event.data.name ?? ''),
        intent: classifyToolIntent(event.data.name),
        paths: files,
        seq: event.seq,
      }
      const entries = Object.entries(pending).sort((a, b) => (a[1]?.seq ?? 0) - (b[1]?.seq ?? 0))
      if (entries.length > 256) {
        for (const [key] of entries.slice(0, entries.length - 256)) delete pending[key]
      }
      next = { ...next, pendingCalls: pending }
    }
  }
  let pendingCall = null
  if (event.type === 'tool/result' && event.data) {
    const callId = event.data.message?.toolCallId ?? event.data.toolCallId ?? event.data.callId
    if (typeof callId === 'string' && Object.prototype.hasOwnProperty.call(next.pendingCalls ?? {}, callId)) {
      pendingCall = next.pendingCalls[callId]
      const pending = { ...(next.pendingCalls ?? {}) }
      delete pending[callId]
      next = { ...next, pendingCalls: pending }
    }
  }
  const touched = touchedFilesFromEvent(event, pendingCall)
  if (touched.length > 0) {
    const windowFiles = { ...next.windowFiles }
    for (const { path, intent } of touched) {
      const prev = windowFiles[path]
      if (!prev || event.seq > prev.lastSeq) windowFiles[path] = { intent, lastSeq: event.seq }
    }
    next = { ...next, windowFiles }
  }

  // 3. Version boundary. Host surface replacements are counted but never
  // frozen into the visible history and never clear the file window: they are
  // not user edits, and consuming the window here silently swallowed every
  // artifact change between two real boundaries.
  if (isReplacementSurfaceEvent(event)) {
    const kind = classifyBoundaryKind(event)
    if (kind === 'replace') {
      next = { ...next, hostReplacementCount: (Number.isSafeInteger(next.hostReplacementCount) ? next.hostReplacementCount : 0) + 1 }
    } else {
      next = freezeVersion(next, event, shadowedSeqs)
    }
  }

  return next
}

/** Count file modes of one version's touched files (timeline badge input). */
export function countFileModes(touchedFiles) {
  const counts = { created: 0, modified: 0, deleted: 0 }
  for (const file of touchedFiles) {
    if (file.mode === 'created') counts.created += 1
    else if (file.mode === 'modified') counts.modified += 1
    else if (file.mode === 'deleted') counts.deleted += 1
  }
  return counts
}

/**
 * The client-visible wire value (what `ctx.sessionProjections` serves in
 * `session/projection` frames and `snapshot()`). Compact per-version summary
 * plus the full touched-file list (the HTTP `/versions` route serves this
 * same shape; rollback/detail reads files lazily in P1).
 *
 * HOST-SIDE surface replacements are FILTERED OUT here (kind `replace`: a
 * replacement whose event is neither one of our carriers nor an official
 * compaction checkpoint — measured on the real session: 27/61 boundaries, all
 * `tool/result` + a plain UUID id, e.g. the host re-rendering a tool result).
 * They are not the user's changes; listing them made the read point look like
 * "Replace/Replace/Replace" with no content (host finding). The count
 * travels as `hostReplacementCount` so the view can say how many were hidden
 * instead of silently dropping them.
 *
 * The RAW fold state keeps every boundary: `artifactCountsOf` /
 * `boundarySeqsOf` (write side) read it, and the durable checkpoint contract is
 * unchanged (no `stateVersion` bump).
 */
export function viewVersionIndex(state) {
  const all = Array.isArray(state?.versions) ? state.versions : []
  const mine = all.filter((record) => record?.kind !== 'replace')
  return {
    versions: mine.map((record) => ({
      versionId: record.versionId,
      boundarySeq: record.boundarySeq,
      createdAt: record.createdAt,
      kind: record.kind,
      markerText: record.markerText,
      messageCount: record.messageCount,
      fileCounts: countFileModes(record.touchedFiles),
      touchedFiles: record.touchedFiles,
      git: record.git,
    })),
    hostReplacementCount: Math.max(
      Number.isSafeInteger(state?.hostReplacementCount) ? state.hostReplacementCount : 0,
      all.length - mine.length,
    ),
  }
}
