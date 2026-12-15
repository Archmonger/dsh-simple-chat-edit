/**
 * dsh-simple-chat-edit — Rollback executor ().
 *
 * Rolls a session (and optionally its artifacts) back to a recorded version:
 *
 *   scope 'context'   — make the model-visible surface equal the surface just
 *                       BEFORE the version's operation, via the validated replay
 *                       engine: one replace hides what was added since, and the
 *                       target messages that are missing are re-appended (a
 *                       marker alone can only hide, never bring content back).
 *                       Non-destructive: the log only grows.
 *   scope 'artifacts' — restore the files the version's window touched to their
 *                       content at that version: git checkout when the workspace
 *                       is a repository and the version recorded a HEAD, else
 *                       content-addressed snapshot read-back through `ctx.fs`
 *                       (CAS-guarded), with subprocess `rm` for files that were
 *                       deleted in the version's window (realpath-in-workspace +
 *                       in-manifest guards only).
 *   scope 'both'      — context first, then artifacts.
 *
 * Every execution is dry-run-previewable first and records the restore as a new
 * version (kind='restore') in the projection feed, so a rollback is itself a
 * version and can be rolled back again (idempotent per-session lock included).
 */
import { randomUUID } from 'node:crypto'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
// The executor no longer folds anything itself: context rollback delegates to the
// validated replay engine (lib/checkpoint-restore.js). It still registers the session
// registry as the source of message projections for the adapter-level folds.
import { mirrorSurfaceNodeSeqs, setSessionProjectionsSource, surfaceFoldOf } from './adapter/dsh.js'
import { editorError } from './host-core.js'
import { sessionEvents } from './host-compat.js'
// The backup location shares the same origin as the session base (pluginDataHome = $DSH_HOME → active session base → old home),
// and is **not under `sessions/`** (hard requirement: outside the session directory). ⛔ Do not hardcode any local absolute path
// (tilde home directory / workspace directory name would bake personal paths into the published package; the pre-publish leak scan actually flagged red).
import { pluginDataHome } from './platform/session-paths.js'
// Rollback is undoable (P0 data safety): pre-write content-addressed capture + quota/entry limit + TTL + realpath/version CAS + audit.
import { UNDO_MAX_BYTES, UNDO_MAX_FILES, UNDO_TTL_MS, createUndoStore, replaceIfVersion, statVersion } from './undo-store.js'
// Batch1 checkpoint preimages (store only, no restore): before the rollback write, shadow-write "the old content about to be overwritten"
// into the content-addressed pool + per-session JSON index. ⛔ Not involved in rollback execution; failure only degrades (see captureCheckpointPreimages).
import { createPreimageStore } from './preimage-store.js'
import { MARKER_ID_PREFIXES, spanRangeOf } from './marker-carrier.js'
const VALID_SCOPES = ['context', 'artifacts', 'both']

/**
 * Create the rollback executor.
 * @param {object} deps
 * @param {object} deps.ctx            — host context (ctx.fs / ctx.subprocess / ctx.sandboxPolicy).
 * @param {object} deps.sessions       — session registry (sessions.get / sessions.flush).
 * @param {object} deps.seam           — versioning seam (snapshot / resolveSnapshot /
 *                                       readSnapshot / gitStatus / gitHeadFor).
 * @param {(line: string) => void} [deps.log]
 * @param {object} [deps.checkpoints]  — lib/checkpoint-restore service: context rollback for BOTH
 *                                       readpoints and checkpoint preimages goes through its
 *                                       validated replay (preview ticket → atomic append).
 * @param {object} [deps.preimageStore] — checkpoint preimage store (default: created on demand as lib/preimage-store.js;
 *                                       tests inject a tmp root; shadow-capture failure does not affect rollback).
 */
export function createRollbackExecutor({ ctx, sessions, seam, log = () => {}, undoStore = createUndoStore({ log }), preimageStore, checkpoints = null }) {
  /** One in-flight rollback per session; later ops wait for the earlier one. */
  const locks = new Map()

  /** Preimage store created on demand: no rollback run, no directory created; tests may inject the whole thing. */
  let checkpointPreimages = preimageStore ?? null
  const preimageStoreOf = () => {
    checkpointPreimages ??= createPreimageStore({ log })
    return checkpointPreimages
  }

  /** Checkpoint entries (pre-operation snapshots) also go through rollback preview/execute in the unified list. */
  async function checkpointRecordOf(sessionId, versionId) {
    if (typeof versionId !== 'string' || versionId === '') return null
    try {
      return (await preimageStoreOf().records(sessionId)).find((record) => record.versionId === versionId) ?? null
    } catch { return null }
  }

  /** The session registry for this executor (registered message projections are read from here; see the import comment above). */
  const sessionStore = () => sessions ?? ctx?.sessions ?? null
  setSessionProjectionsSource(sessionStore)

  function locked(sessionId, fn) {
    const previous = locks.get(sessionId) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(fn)
    locks.set(sessionId, next)
    void next.finally(() => {
      if (locks.get(sessionId) === next) locks.delete(sessionId)
    }).catch(() => {})
    return next
  }

  function requireSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw editorError('bad-request', 'sessionId must be a non-empty string')
    }
    const session = sessions.get(sessionId)
    if (!session) throw editorError('session-not-found', `session "${sessionId}" not found`)
    return session
  }

  function requireIdle(sessionId) {
    const agent = seam.agentOf?.(sessionId)
    if (agent && typeof agent.status === 'string' && agent.status === 'running') {
      throw editorError('agent-busy', 'The agent is still responding; stop the current reply before rolling back.')
    }
  }

  function versionOf(sessionId, versionId) {
    const snap = seam.snapshot(sessionId)
    const record = (snap.versions ?? []).find((v) => v.versionId === versionId)
    if (!record) throw editorError('version-not-found', `version "${versionId}" not found in session "${sessionId}"`)
    return record
  }

  function cwdOf(session) {
    return typeof session.header?.cwd === 'string' ? session.header.cwd : null
  }

  /** Realpath must stay inside the workspace and match a manifest path. */
  async function workspaceRealpath(session, relPath) {
    const cwd = cwdOf(session)
    if (!cwd) return null
    const target = await ctx.fs.resolve(relPath, { cwd })
    const root = await ctx.fs.resolve('.', { cwd })
    if (!ctx.fs.contains(root, target)) return null
    return target
  }

  /** Artifact plan for one version: per file the action and the method. */
  async function artifactPlan(session, record, git) {
    const rows = []
    const cwd = cwdOf(session)
    const headHash = git?.headHash
    for (const file of record.touchedFiles) {
      if (file.mode === 'deleted') {
        const target = cwd ? await workspaceRealpath(session, file.path) : null
        rows.push({
          path: file.path,
          action: 'delete',
          method: 'subprocess',
          safe: target !== null,
        })
        continue
      }
      if (git && headHash) {
        rows.push({ path: file.path, action: 'restore', method: 'git', safe: true })
        continue
      }
      const sha = await seam.resolveSnapshot(record.versionId, file.path)
      if (sha) {
        rows.push({ path: file.path, action: 'restore', method: 'snapshot', safe: true })
      } else {
        rows.push({ path: file.path, action: 'skip', reason: 'no-snapshot' })
      }
    }
    return { rows, git: git ? { enabled: true, headHash: git.headHash } : { enabled: false } }
  }

  /**
   * Readpoint rollback target = the conversation exactly as it was BEFORE the
   * boundary's operation (fold of `events[0..boundarySeq-1]`; the paired audit
   * at boundarySeq-1 is log-only). Folding a log PREFIX is always well defined,
   * however many later markers nested over this one, so any readpoint can be
   * reached directly — and the rollback itself becomes a new readpoint whose
   * own pre-operation state undoes it.
   */
  function readpointCut(record) {
    return Math.max(0, record.boundarySeq - 1)
  }

  function readpointContext(sessionId, record, scope) {
    if (scope === 'artifacts') return { changed: false, messages: 0, restored: 0, token: null }
    if (!checkpoints || typeof checkpoints.previewContextAt !== 'function') {
      throw editorError('checkpoints-unavailable', 'Context restore engine unavailable')
    }
    return checkpoints.previewContextAt(sessionId, { versionId: record.versionId, cutSeq: readpointCut(record) })
  }

  /**
   * Dry-run preview: what a rollback would remove / touch (no side effects).
   *
   * Carries the SAME idle gate as execute() (same requireIdle / same `agent-busy`
   * code and message): while the agent is running the preview must be refused
   * too, otherwise the panel first reports "rollback available" and the confirm
   * is then rejected — the "preview says yes, confirm says no" defect.
   */
  async function preview(args) {
    const sessionId = String(args?.sessionId ?? '')
    const versionId = String(args?.versionId ?? '')
    const scope = String(args?.scope ?? 'both')
    if (!VALID_SCOPES.includes(scope)) throw editorError('bad-scope', `scope must be one of ${VALID_SCOPES.join(', ')}`)
    const session = requireSession(sessionId)
    // The idle gate uses exactly the same semantics as execute() (requireIdle / agent-busy / the same message text):
    // A preview during a run must also be rejected, otherwise the UI shows "can roll back" and only the confirmation gets rejected by agent-busy
    // ("preview says yes, confirmation says no"). The order also follows execute(): session → idle → version.
    requireIdle(sessionId)
    const checkpoint = await checkpointRecordOf(sessionId, versionId)
    if (checkpoint !== null) {
      if (!checkpoints) throw editorError('checkpoints-unavailable', 'Checkpoint restore surface unavailable')
      const planned = await checkpoints.previewCheckpoint(sessionId, versionId)
      const pending = checkpoint.pending === true
      // A pending preimage is an unfinished operation: its file set is not
      // trustworthy, so the preview degrades to conversation-only (explicitly).
      const hasFilePreimage = !pending && checkpoint.files.length > 0
        && checkpoint.filesComplete !== false && checkpoint.filesUnavailable !== true
      const contextChanged = planned.context?.changed === true
      return {
        versionId,
        kind: 'preimage',
        boundarySeq: checkpoint.cutSeq,
        scope,
        previewToken: planned.token,
        pending,
        context: { messages: contextChanged ? planned.context.messages : 0, changed: contextChanged },
        artifacts: { rows: planned.artifacts.rows },
        hasFilePreimage,
        applicable: (scope !== 'artifacts' && contextChanged)
          || (scope !== 'context' && hasFilePreimage && planned.artifacts.rows.some((row) => row.action !== 'skip')),
      }
    }
    const record = versionOf(sessionId, versionId)
    const context = readpointContext(sessionId, record, scope)
    const git = seam.configFor(sessionId).git ? await seam.gitStatus(sessionId) : null
    const artifacts = await artifactPlan(session, record, git)
    const contextApplicable = context.changed === true
    const artifactsApplicable = artifacts.rows.some((row) => row.action !== 'skip')
    return {
      versionId,
      kind: record.kind,
      boundarySeq: record.boundarySeq,
      scope,
      ...(context.token ? { previewToken: context.token } : {}),
      context: { messages: context.messages, restored: context.restored, changed: contextApplicable },
      artifacts,
      hasFilePreimage: Array.isArray(record.touchedFiles) && record.touchedFiles.length > 0,
      applicable: scope === 'context' ? contextApplicable : scope === 'artifacts' ? artifactsApplicable : contextApplicable || artifactsApplicable,
    }
  }

  /** Delete one manifest file via `rm`, after realpath-in-workspace verification. */
  async function removeOne(session, file) {
    const target = await workspaceRealpath(session, file.path)
    if (!target) return { path: file.path, status: 'skipped', reason: 'outside-workspace' }
    const cwd = cwdOf(session)
    if (!cwd) return { path: file.path, status: 'skipped', reason: 'no-cwd' }
    const handle = ctx.subprocess.spawn({
      argv: ['rm', '--', relative(resolve(cwd), resolve(target))],
      cwd,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 64 * 1024 }, stderr: { maxBytes: 64 * 1024 } },
      graceMs: 15_000,
      signal: undefined,
      env: {},
    })
    const outcome = await handle.done
    return { path: file.path, status: outcome.exitCode === 0 ? 'deleted' : 'failed', version: null }
  }

  /** Restore one snapshot file through the sandboxed fs (CAS-guarded write). */
  async function restoreSnapshot(session, file, sha) {
    const cwd = cwdOf(session)
    if (!cwd) return { path: file.path, status: 'skipped', reason: 'no-cwd' }
    const bytes = await seam.readSnapshot(sha)
    const text = new TextDecoder().decode(bytes)
    const target = await ctx.fs.resolve(file.path, { cwd })
    let expected
    try {
      const stat = await ctx.fs.stat(target)
      if (stat && typeof stat.version === 'number') expected = { kind: 'replaceIfVersion', version: stat.version }
    } catch { /* missing file: plain create */ }
    const policy = ctx.sandboxPolicy?.resolve?.({ session, mode: 'workspace-write' })
    const written = await ctx.fs.writeText(target, text, expected, undefined, policy)
    // Prefer the write outcome's version (atomic): it is the token of the bytes
    // the rollback actually wrote, so undo's CAS cannot mistake a concurrent
    // external edit for the post-rollback state.
    return { path: file.path, status: 'restored', version: statVersion(written) }
  }

  /**
   * Planned artifact work for one version, before any write: which paths go
   * through git checkout, which through content snapshots, and which are
   * deleted. Kept separate so the undo capture can walk exactly the paths the
   * rollback is going to write (capture strictly before write).
   */
  async function plannedArtifactGroups(session, record, git) {
    const gitPaths = []
    const snapshotJobs = []
    const deletes = []
    const skipped = []
    const headHash = git?.headHash
    for (const file of record.touchedFiles) {
      if (file.mode === 'deleted') {
        deletes.push(file)
        continue
      }
      if (git && headHash) {
        gitPaths.push(file.path)
        continue
      }
      const sha = await seam.resolveSnapshot(record.versionId, file.path)
      if (sha) snapshotJobs.push({ file, sha })
      else skipped.push({ path: file.path, status: 'skipped', reason: 'no-snapshot' })
    }
    return { gitPaths, snapshotJobs, deletes, skipped }
  }

  /** Execute artifact rollback for one version (git first, snapshot fallback). */
  async function rollbackArtifacts(session, record, git) {
    const results = []
    const cwd = cwdOf(session)
    const { gitPaths, snapshotJobs, deletes, skipped } = await plannedArtifactGroups(session, record, git)
    results.push(...skipped)
    const headHash = git?.headHash
    if (gitPaths.length > 0 && cwd && headHash) {
      const outcome = await seam.gitCheckout(cwd, headHash, gitPaths)
      for (const path of gitPaths) {
        results.push({
          path,
          status: outcome.ok && outcome.checked.includes(path) ? 'restored' : outcome.ok ? 'unchanged' : 'failed',
        })
      }
    }
    for (const { file, sha } of snapshotJobs) {
      try {
        results.push(await restoreSnapshot(session, file, sha))
      } catch (error) {
        results.push({ path: file.path, status: 'failed', reason: String(error) })
      }
    }
    for (const file of deletes) {
      try {
        results.push(await removeOne(session, file))
      } catch (error) {
        results.push({ path: file.path, status: 'failed', reason: String(error) })
      }
    }
    return results
  }

  /**
   * Capture what the artifact rollback is about to overwrite, strictly before
   * any write. Every planned path is captured or the rollback is refused
   * (`undo-limit` / `undo-capture-failed`) — a partial capture would make the
   * undo restore the wrong subset, so it must never be silently truncated.
   */
  async function captureUndoEntries(session, record, git) {
    const { gitPaths, snapshotJobs, deletes } = await plannedArtifactGroups(session, record, git)
    const paths = [...gitPaths, ...snapshotJobs.map((job) => job.file.path), ...deletes.map((file) => file.path)]
    const entries = []
    let bytes = 0
    for (const path of paths) {
      const target = await workspaceRealpath(session, path)
      if (!target) throw editorError('undo-capture-failed', `回退被拒：${path} 不在工作区内，无法安全捕获 undo`)
      let stat = null
      try { stat = await ctx.fs.stat(target) } catch { stat = null }
      if (!stat) { entries.push({ path, sha256: null, sizeBytes: 0, version: null }); continue }
      if (entries.length >= UNDO_MAX_FILES) {
        throw editorError('undo-limit', `回退被拒：undo 捕获超过限额（最多 ${UNDO_MAX_FILES} 个文件 / ${UNDO_MAX_BYTES} 字节）`)
      }
      if (typeof stat.size === 'number' && bytes + stat.size > UNDO_MAX_BYTES) {
        throw editorError('undo-limit', `回退被拒：undo 捕获超过限额（最多 ${UNDO_MAX_FILES} 个文件 / ${UNDO_MAX_BYTES} 字节）`)
      }
      if (typeof ctx.fs.readBytes !== 'function') {
        throw editorError('undo-capture-failed', '回退被拒：当前 fs 服务不支持有界读取，无法安全捕获 undo')
      }
      const remaining = Math.max(0, UNDO_MAX_BYTES - bytes)
      let current
      try {
        current = await ctx.fs.readBytes(target, undefined, remaining)
      } catch (error) {
        throw editorError('undo-capture-failed', `回退被拒：读取 ${path} 失败（${String(error)}）`)
      }
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(current)
      } catch {
        throw editorError('undo-capture-failed', `回退被拒：${path} 不是 UTF-8 文本，无法用文本写入原语还原`)
      }
      const saved = await undoStore.saveBytes(current)
      bytes += saved.sizeBytes
      if (bytes > UNDO_MAX_BYTES) {
        throw editorError('undo-limit', `回退被拒：undo 捕获超过限额（最多 ${UNDO_MAX_FILES} 个文件 / ${UNDO_MAX_BYTES} 字节）`)
      }
      entries.push({ path, sha256: saved.sha256, sizeBytes: saved.sizeBytes, version: statVersion(stat) })
    }
    return entries
  }

  /**
   * Record the stat version each path has AFTER the rollback finished. Undo
   * passes it back as a CAS token: a later edit (or another process touching the
   * file) turns the undo into an explicit conflict instead of an overwrite.
   */
  async function recordPostWriteVersions(session, entries, resultByPath = new Map()) {
    for (const entry of entries) {
      const row = resultByPath.get(entry.path)
      if (row !== undefined && row.status === 'deleted') { entry.version = null; continue }
      if (row !== undefined && row.version !== undefined && row.version !== null) { entry.version = row.version; continue }
      // git checkout / failed writes do not return a version: fall back to a
      // stat. (Snapshot writes use the write outcome above, atomically.)
      const target = await workspaceRealpath(session, entry.path)
      if (!target) { entry.version = null; continue }
      let stat = null
      try { stat = await ctx.fs.stat(target) } catch { stat = null }
      entry.version = stat ? statVersion(stat) : null
    }
  }

  /** Resolve a `ctx.fs.resolve` result to a stable target key (local fs returns a string). */
  function targetKeyOf(target) {
    if (typeof target === 'string') return target
    const key = target?.targetKey ?? target?.key ?? null
    return typeof key === 'string' ? key : null
  }

  /**
   * Batch1 shadow checkpoint: persist the pre-operation preimages the rollback
   * is about to overwrite. It NEVER throws into the rollback path — a failed
   * key resolution marks the checkpoint `filesComplete:false` (a later restore
   * may only rewind the conversation), and a failed index write is reported by
   * the caller's log. The asymmetry is deliberate: the undo ticket stays
   * fail-closed (it refuses the rollback) because it is the only copy of the
   * bytes, while a checkpoint is an additive audit/preimage trail.
   */
  async function captureCheckpointPreimages(session, undoEntries) {
    const store = preimageStoreOf()
    const cwd = cwdOf(session)
    const files = []
    let complete = true
    for (const entry of undoEntries ?? []) {
      try {
        const key = targetKeyOf(await ctx.fs.resolve(entry.path, { cwd }))
        files.push({
          path: entry.path,
          key,
          version: entry.version ?? null,
          sha256: entry.sha256 ?? null,
          size: entry.sizeBytes ?? 0,
        })
      } catch {
        complete = false
      }
    }
    return store.append(session.id, {
      versionId: `cp-${randomUUID()}`,
      cutSeq: sessionEvents(session).at(-1)?.seq ?? -1,
      kind: 'restore',
      createdAt: Date.now(),
      files,
      filesComplete: complete,
      warnings: complete ? [] : ['capture-incomplete'],
      // Pending until this rollback commits; a crash/abort leaves it for pruning
      // (lib/preimage-store.js#prunePending), a no-op rollback removes it below.
      pending: true,
    })
  }

  /** Execute a rollback (callers must preview first; the host enforces confirm). */
  async function execute(args) {
    const sessionId = String(args?.sessionId ?? '')
    const versionId = String(args?.versionId ?? '')
    const scope = String(args?.scope ?? 'both')
    if (!VALID_SCOPES.includes(scope)) throw editorError('bad-scope', `scope must be one of ${VALID_SCOPES.join(', ')}`)
    return locked(sessionId, async () => {
      const session = requireSession(sessionId)
      requireIdle(sessionId)
      const checkpoint = await checkpointRecordOf(sessionId, versionId)
      if (checkpoint !== null) {
        if (!checkpoints) throw editorError('checkpoints-unavailable', 'Checkpoint restore surface unavailable')
        if (checkpoint.pending === true && scope !== 'context') {
          throw editorError('checkpoint-pending', '该档前像尚未完成，只能回退对话（请选择「仅对话」）。')
        }
        const token = String(args?.previewToken ?? '')
        if (token === '') throw editorError('preview-required', '请先预览，再确认回档。')
        const executed = await checkpoints.executeCheckpoint({ token, sessionId, scope })
        return {
          op: 'restore',
          versionId,
          scope,
          markerSeq: null,
          artifacts: executed.artifacts ?? [],
          context: { messages: executed.context?.messages ?? 0 },
        }
      }
      const record = versionOf(sessionId, versionId)
      const git = seam.configFor(sessionId).git ? await seam.gitStatus(sessionId) : null
      const outcome = { op: 'restore', versionId, scope, markerSeq: null, artifacts: [], context: { messages: 0 } }
      const touchesArtifacts = (scope === 'artifacts' || scope === 'both')
        && Array.isArray(record.touchedFiles) && record.touchedFiles.length > 0
      // Capture runs before the FIRST side effect (including the context marker):
      // a refusal here leaves the session and workspace untouched.
      let undoEntries = null
      if (touchesArtifacts) {
        try {
          undoEntries = await captureUndoEntries(session, record, git)
        } catch (error) {
          await undoStore.audit({
            op: 'rollback',
            sessionId,
            versionId,
            ok: false,
            files: record.touchedFiles.map((file) => file.path),
            failure: { code: typeof error?.code === 'string' ? error.code : 'undo-capture-failed', message: String(error?.message ?? error) },
          })
          throw error
        }
      }
      let undoId = null
      // Batch1 shadow checkpoint: preimage of the state BEFORE this rollback.
      // Failures degrade to conversation-only and never change the rollback
      // path below (the undo ticket above stays fail-closed).
      let shadowCheckpoint = null
      // Only file-bearing rollbacks get a shadow checkpoint: the conversation
      // side is already undoable through the restore readpoint the replay
      // writes, and an extra file-less entry per rollback is exactly what made
      // the Edit History list grow with every click.
      if (Array.isArray(undoEntries) && undoEntries.length > 0) {
        try {
          shadowCheckpoint = await captureCheckpointPreimages(session, undoEntries)
        } catch (error) {
          log(`simple-chat-edit: checkpoint shadow capture degraded: ${String(error?.message ?? error)}`)
        }
      }
      try {
        if (scope === 'context' || scope === 'both') {
          let token = String(args?.previewToken ?? '')
          if (token === '') token = readpointContext(sessionId, record, 'context').token
          const executed = await checkpoints.executeCheckpoint({ token, sessionId, versionId, scope: 'context' })
          const messages = executed.context?.messages ?? 0
          outcome.context = { messages, restored: executed.context?.restored ?? 0 }
          outcome.contextChanged = executed.context?.changed === true
        }
        if (touchesArtifacts) {
          outcome.artifacts = await rollbackArtifacts(session, record, git)
          // Keep the ticket even when some writes failed: the captured bytes are
          // still the only copy of what a successful write overwrote, and every
          // entry carries a post-write CAS token, so a retry is safe.
          if (undoEntries !== null && undoEntries.length > 0) {
            const resultByPath = new Map(outcome.artifacts.map((row) => [row.path, row]))
            await recordPostWriteVersions(session, undoEntries, resultByPath)
            undoId = undoStore.nextUndoId()
            await undoStore.put({ undoId, sessionId, versionId, createdAt: undoStore.now(), entries: undoEntries })
            outcome.undoId = undoId
            outcome.undoExpiresInMs = UNDO_TTL_MS
          }
        }
      } catch (error) {
        await undoStore.audit({
          op: 'rollback',
          sessionId,
          versionId,
          undoId,
          ok: false,
          files: touchesArtifacts ? record.touchedFiles.map((file) => file.path) : [],
          failure: { code: typeof error?.code === 'string' ? error.code : 'internal', message: String(error?.message ?? error) },
        })
        throw error
      }
      await undoStore.audit({
        op: 'rollback',
        sessionId,
        versionId,
        undoId,
        ok: true,
        files: touchesArtifacts ? record.touchedFiles.map((file) => file.path) : [],
        result: {
          markerSeq: outcome.markerSeq,
          contextMessages: outcome.context.messages,
          artifacts: outcome.artifacts.map((row) => ({ path: row.path, status: row.status })),
          undoId,
        },
      })
      // Commit (or drop) the pending checkpoint now that the rollback finished.
      // A throw path leaves it pending for lib/preimage-store.js#prunePending.
      if (shadowCheckpoint !== null) {
        const changed = outcome.contextChanged === true
          || outcome.artifacts.some((row) => row.status === 'restored' || row.status === 'deleted')
        try {
          if (changed) await preimageStoreOf().updateRecord(session.id, shadowCheckpoint.versionId, { pending: false })
          else await preimageStoreOf().removeRecord(session.id, shadowCheckpoint.versionId)
        } catch (error) {
          log(`simple-chat-edit: checkpoint finalize failed: ${String(error?.message ?? error)}`)
        }
      }
      return outcome
    })
  }

  /**
   * Undo one artifact rollback: put back exactly what it overwrote (and delete
   * what it created). Single use; expired tickets are rejected explicitly.
   *
   * Restoration is CAS-guarded and realpath-contained: a path that drifted
   * since the rollback (version mismatch) is reported as `conflict` and left
   * untouched. Any failed/conflicted entry KEEPS the ticket (retryable); only a
   * fully successful undo consumes it.
   */
  async function undo(args) {
    const sessionId = String(args?.sessionId ?? '')
    const undoId = String(args?.undoId ?? '')
    return locked(sessionId, async () => {
      const session = requireSession(sessionId)
      requireIdle(sessionId)
      if (undoId.length === 0) throw editorError('undo-not-found', 'No undo id was supplied.')
      const { record, expired } = await undoStore.get(undoId)
      if (expired) throw editorError('undo-expired', 'This undo expired; the captured bytes are gone.')
      if (record === null || record.sessionId !== sessionId) {
        throw editorError('undo-not-found', 'This undo expired or was already used.')
      }
      const results = []
      for (const entry of record.entries) {
        try {
          const target = await workspaceRealpath(session, entry.path)
          if (!target) { results.push({ path: entry.path, status: 'failed', reason: 'outside-workspace' }); continue }
          let stat = null
          try { stat = await ctx.fs.stat(target) } catch { stat = null }
          const currentVersion = stat ? statVersion(stat) : null
          if (entry.sha256 === null) {
            // Nothing existed before the rollback: undo removes what the
            // rollback created — only while it still is that file (CAS).
            if (stat === null) { results.push({ path: entry.path, status: 'deleted' }); continue }
            if (entry.version === null || entry.version === undefined || currentVersion !== entry.version) {
              results.push({ path: entry.path, status: 'conflict', reason: 'version-drift' })
              continue
            }
            if (typeof ctx.fs.remove === 'function') await ctx.fs.remove(target)
            else await removeOne(session, { path: entry.path })
            results.push({ path: entry.path, status: 'deleted' })
            continue
          }
          const bytes = await undoStore.readBytes(entry.sha256)
          let text
          try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch {
            results.push({ path: entry.path, status: 'failed', reason: 'binary-unsupported' }); continue
          }
          const policy = ctx.sandboxPolicy?.resolve?.({ session, mode: 'workspace-write' })
          if (stat === null) {
            // The rollback deleted the file (captured sha, no post-write
            // version). Re-create it only if nothing appeared in between.
            if (entry.version === null || entry.version === undefined) {
              await ctx.fs.writeText(target, text, undefined, undefined, policy)
              results.push({ path: entry.path, status: 'restored' })
            } else {
              results.push({ path: entry.path, status: 'conflict', reason: 'missing-since-rollback' })
            }
            continue
          }
          if (entry.version === null || entry.version === undefined || currentVersion !== entry.version) {
            results.push({ path: entry.path, status: 'conflict', reason: 'version-drift' })
            continue
          }
          await ctx.fs.writeText(target, text, replaceIfVersion(entry.version), undefined, policy)
          results.push({ path: entry.path, status: 'restored' })
        } catch (error) {
          results.push({ path: entry.path, status: 'failed', reason: String(error) })
        }
      }
      const incomplete = results.some((row) => !['restored', 'deleted'].includes(row.status))
      if (!incomplete) await undoStore.deleteRecord(undoId)
      await undoStore.audit({
        op: 'undo',
        sessionId,
        versionId: record.versionId,
        undoId,
        ok: !incomplete,
        files: record.entries.map((entry) => entry.path),
        result: { artifacts: results },
        failure: incomplete ? 'partial-undo' : null,
      })
      return { op: 'undo', versionId: record.versionId, artifacts: results, partial: incomplete, undoId }
    })
  }

  return { preview, execute, undo, undoStore }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * "True restore" — log-level shadow reversal (0.4.126)
 *
 * Why the log must be touched (step-1 research conclusions, verbatim evidence):
 *   · The official surfaceOp vocabulary is **closed**: only `"append"` and the
 *     exactly-three-member `{op:'replace',startSeq,endSeq}` exist (kernel
 *     `isReplaceOp`/`surfaceOpOf`, `@deepseek-ai/dsh-session` 0.1.7-rc.2
 *     `lib/index.js`; the migrator uses the same closed set,
 *     `dsh-session-format-v2-to-v3/lib/index.js`). There is **no** un-replace /
 *     unfold / restore / remove reverse operation (grep across the whole
 *     @deepseek-ai domain has no hits).
 *   · fold semantics are append-only + replace shadowing: `planSurfaceEvent`
 *     `splice`s the replace range out of the surface and inserts replacement nodes
 *     (`lib/index.js`, `applySurfacePlan:460-472`).
 *     ⇒ **Appending events alone cannot put nodes removed by replace back onto the
 *     surface** — this is the root reason "true restore" must rewrite existing log
 *     lines (not implementation laziness).
 *
 * The means = **neutralize**: rewrite the target marker's two segments in place into
 * log-only shape (`type:'retrace/marker'` + `ignorable:true`, dropping
 * `surfaceOp`/`sourceEventSeqs`), **without touching seq / line count / time /
 * data**:
 *   · the kernel `surfaceOpOf` returns undefined outright for "non-surface
 *     vocabulary + unknown type + ignorable" (`lib/index.js`) ⇒ fold skips it and
 *     the token-meter's shadow-price claim disappears with it;
 *   · `assertSessionEventEnvelope`'s field admission list already includes
 *     `ignorable` (`lib/index.js`);
 *   · `retrace/marker` is already in the contract package's
 *     `KNOWN_IGNORABLE_CONSUMERS` admission list (`dsh-log-contract/lib/checks.js`)
 *     and does not trigger E7.
 *
 * Why deletion is **not allowed** (measured, see the seq-hole case in
 * test/true-restore.test.js):
 *   the kernel `foldSurface` uses the array index as seq (`lib/index.js` passes
 *   `SessionSeq(index)`); deleting a line leaves a hole ⇒
 *   `session event seq N is not contiguous; expected M` (`:423`) makes the whole
 *   log unfolded; the contract package also reports E2 error (strictScan/E2 in
 *   `dsh-log-contract/lib/checks.js`).
 *   ⇒ the deletion route is **falsified**; neutralization is the only viable shape.
 *
 * Safety gates (none may be missing; all run **before any write**):
 *   ① occupancy gate: lsof shows no holders + the target session is not running
 *      (outside round boundaries);
 *   ② in-flight round gate: the only session-state rejection reason is "this
 *      session has an in-flight round (running / stopping / queued in inbox)", and
 *      the reason always points to an actionable step ("stop the current reply
 *      first, then restore"). Rationale: ① an in-flight round can append at any
 *      time, concurrent with "temp file + rename" ⇒ lost appends (data corruption)
 *      — this is a real gate; ② "the session the caller is viewing == the target"
 *      is **no longer** a rejection reason — the button lives inside that very
 *      session, and demanding a switch away makes the entry unreachable ().
 *      Rewriting a session in use in place would diverge the host's **in-memory
 *      log** from disk; this divergence is caught by the post-write verification
 *      (verifyWritten's fold-replay proof) + the client's "truly restored" local
 *      view ledger (see markTrueRestored / rereadSessionView in lib/client.js).
 *   ③ fold dry-run: the **whole log after neutralization must still fold**, and
 *      the target range **must actually return to the surface** — otherwise reject
 *      with zero writes (re-shadowed by a later replace = restore that later one
 *      first);
 *   ④ backup: the original file is byte-copied to **outside** the session
 *      directory;
 *   ⑤ frame-level minimal rewrite: only recompress frames containing target lines;
 *      all other frames stay byte-for-byte untouched; write a temp file first,
 *      then rename;
 *   ⑥ post-write verification: re-read and decompress frame by frame (0 bad
 *      frames) + all other lines byte-identical + line count unchanged + fold-
 *      replay proof; any failure ⇒ **byte-level rollback** from the backup and
 *      fail-loud;
 *   ⑦ idempotence: already neutralized ⇒ zero-write return alreadyRestored.
 * ═════════════════════════════════════════════════════════════════════════ */

/** zstd magic (little-endian u32; `28 b5 2f fd`). */
const ZSTD_MAGIC = 0xfd2fb528
/** Neutralized type: non-surface vocabulary + ignorable ⇒ skipped by both the official fold and the token-meter. */
export const NEUTRALIZED_MARKER_TYPE = 'retrace/marker'
/** Temp file suffix (before rename; differs from the real filename, so it will not be scanned as a session file). */
const TRUE_RESTORE_TMP_SUFFIX = '.simple-chat-edit-tmp'

/**
 * Scan zstd frame boundaries (no rewrite, no decompression).
 *
 * **Same algorithm** as the official `@deepseek-ai/dsh-session-persistence-jsonl`
 * `scanZstdFrames` (that file `lib/index.js`):
 * `payloadBytes = blockType === 1 ? 1: blockSize`
 * (Raw_Block=Block_Size / RLE_Block=1 byte / Compressed_Block=Block_Size).
 * Difference: a torn trailing frame is **not thrown**; tornStart is returned for
 * the caller to fail-closed (the official one throws; entry semantics differ).
 * @param {Buffer} buf - the file's full bytes
 * @returns {{frames: Array<{start:number,end:number,checksum:boolean}>, tornStart: number|null, reason: string|null}}
 */
export function scanZstdFrames(buf) {
  const frames = []
  let offset = 0
  while (offset < buf.length) {
    const start = offset
    if (buf.length - offset < 4) return { frames, tornStart: start, reason: 'truncated-magic' }
    if (buf.readUInt32LE(offset) !== ZSTD_MAGIC) return { frames, tornStart: start, reason: `invalid-magic-at-${offset}` }
    offset += 4
    if (offset === buf.length) return { frames, tornStart: start, reason: 'truncated-descriptor' }
    const descriptor = buf.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) return { frames, tornStart: start, reason: `reserved-header-bit-at-${offset - 1}` }
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buf.length - offset < remainingHeaderBytes) return { frames, tornStart: start, reason: 'truncated-frame-header' }
    offset += remainingHeaderBytes
    for (;;) {
      if (buf.length - offset < 3) return { frames, tornStart: start, reason: 'truncated-block-header' }
      const blockHeader = buf.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) return { frames, tornStart: start, reason: `reserved-block-type-at-${offset - 3}` }
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buf.length - offset < payloadBytes) return { frames, tornStart: start, reason: 'truncated-block-payload' }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buf.length - offset < 4) return { frames, tornStart: start, reason: 'truncated-checksum' }
      offset += 4
    }
    frames.push({ start, end: offset, checksum })
  }
  return { frames, tornStart: null, reason: null }
}

/** Same as the official writer: single frame, with checksum (`dsh-session-persistence-jsonl`'s CHECKSUM_OPTIONS). */
function compressFrame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } })
}

/**
 * Decompress frame by frame into "frame → full line text". Requires each frame's plaintext to end with `\n` (frame boundary = line boundary).
 * @returns {{frames: Array<{start:number,end:number,checksum:boolean}>, texts: string[], lines: Array<{text:string,frame:number}>, headerLine: string}}
 */
function decodeLogFrames(buf) {
  const scan = scanZstdFrames(buf)
  if (scan.tornStart !== null) {
    throw editorError('log-damaged', `会话日志的 zstd 帧结构不完整(${scan.reason} @ byte ${scan.tornStart})——不重写损坏日志,请先用 dsh-log-contract 修复`, { tornStart: scan.tornStart, reason: scan.reason })
  }
  if (scan.frames.length === 0) {
    throw editorError('log-damaged', '会话日志没有任何 zstd 帧')
  }
  const texts = []
  const lines = []
  scan.frames.forEach((frame, index) => {
    let text
    try {
      text = zstdDecompressSync(buf.subarray(frame.start, frame.end)).toString('utf8')
    } catch (error) {
      throw editorError('log-damaged', `第 ${index} 个 zstd 帧解压失败(${String(error?.message ?? error)})——不重写损坏日志`, { frame: index })
    }
    if (text.length > 0 && !text.endsWith('\n')) {
      throw editorError('log-not-line-aligned', `第 ${index} 个 zstd 帧明文不以换行结尾(帧边界不是行边界)——本工具只做行级最小改写,拒绝猜测`, { frame: index })
    }
    texts.push(text)
    const frameLines = text.split('\n')
    for (let inFrame = 0; inFrame < frameLines.length; inFrame++) {
      const line = frameLines[inFrame]
      if (line.length > 0) lines.push({ text: line, frame: index, inFrame })
    }
  })
  if (lines.length === 0) throw editorError('log-damaged', '会话日志没有任何行')
  // The DSH JSONL persistence format requires the FIRST frame to contain
  // exactly the session header line. A legacy single-frame log (header plus
  // events in frame 0) can still be read and normalized on rewrite, but a
  // frame with no header line is not a valid session log.
  const firstFrameLineCount = texts[0].split('\n').length - 1
  if (firstFrameLineCount < 1) {
    throw editorError('log-damaged', '会话日志首帧缺少会话头行')
  }
  return { frames: scan.frames, texts, lines, headerLine: lines[0].text }
}

/**
 * Neutralize one event: keep `seq/time/data`, change to log-only shape.
 * Pure function (unit tests pin the shape directly).
 * @param {object} event - the original event (any surface carrier)
 * @returns {object} the neutralized event
 */
export function neutralizeMarkerEvent(event) {
  const out = { type: NEUTRALIZED_MARKER_TYPE, seq: event.seq }
  if (event.time !== undefined) out.time = event.time
  out.data = event.data
  out.ignorable = true
  return out
}

/** Whether the event is already in "neutralized state" (idempotence rule; the shape corresponds strictly to neutralizeMarkerEvent). */
export function isNeutralizedEvent(event) {
  return event?.type === NEUTRALIZED_MARKER_TYPE
    && event.ignorable === true
    && event.surfaceOp === undefined
    && event.sourceEventSeqs === undefined
}

/**
 * Whether it is a "shadow carrier": the replace range is **exactly three members** (both v3
 * `startSeq/endSeq` and the old v0 shape `start/end` are recognized; the rule is isomorphic
 * to the kernel `isReplaceOp`, and both shapes are normalized by spanRangeOf).
 */
export function isReplaceCarrier(event) {
  // True restore only reverses the plugin's two-segment shadow carrier, which
  // is always a `user/message` replacement (legacy assistant/message markers
  // are read-only and never restorable). Refusing other surface types here
  // also prevents neutralizing a tool/result or assistant/message row (which
  // could break its tool-call/turn lifecycle).
  if (event?.type !== 'user/message') return false
  const op = event?.surfaceOp
  if (op === undefined || op === 'append') return false
  if (op === null || typeof op !== 'object' || Array.isArray(op)) return false
  if (Object.keys(op).length !== 3 || op.op !== 'replace') return false
  const v3 = Number.isSafeInteger(op.startSeq) && Number.isSafeInteger(op.endSeq)
  const v0 = Number.isSafeInteger(op.start) && Number.isSafeInteger(op.end)
  return v3 || v0
}

/**
 * Validate the log relationships that neutralizing a carrier can break even
 * when `foldSurface` still succeeds: compaction/summary spans and title source
 * citations. Runs on the full rewritten event list (including fork seeds and
 * inherited history).
 * @param {object[]} events
 * @param {Set<number>} neutralizedSeqs
 * @returns {string|null} error description or null when valid
 */
function rewriteRelationshipViolation(events, neutralizedSeqs) {
  const surface = []
  let protectedHead
  for (const event of events) {
    const { type, data, seq } = event ?? {}
    if (type === 'session/title' || type === 'session/title-llm-request') {
      const refs = data?.messageSeqs
      if (!Array.isArray(refs)) return `${type} at ${seq} messageSeqs is not an array`
      const seen = new Set()
      for (const ref of refs) {
        if (!Number.isSafeInteger(ref) || ref < 0 || ref >= seq) return `${type} at ${seq} has invalid messageSeqs reference ${String(ref)}`
        const source = events[ref]
        if (neutralizedSeqs.has(ref) || source?.type !== 'user/message' || source?.data?.source?.kind !== 'user') {
          return `${type} at ${seq} cites message ${ref} which is no longer a human user/message`
        }
        if (seen.has(ref)) return `${type} at ${seq} repeats messageSeqs reference ${ref}`
        seen.add(ref)
      }
      continue
    }
    if (type === 'compaction/prune' || type === 'compaction/summary') {
      const range = data?.shadowedRange
      const seqs = data?.shadowedSeqs
      if (!range || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || !Array.isArray(seqs)) {
        return `${type} at ${seq} has an invalid shadowed span`
      }
      const first = surface.indexOf(range.start)
      const last = surface.indexOf(range.end)
      const exact = first >= 0 && last >= first && surface.slice(first, last + 1).length === seqs.length
        && surface.slice(first, last + 1).every((node, index) => node === seqs[index])
      if (!exact) return `${type} at ${seq} shadowedSeqs no longer name an exact current surface span`
      if (protectedHead !== undefined && seqs.includes(protectedHead)) {
        return `${type} at ${seq} would shadow the protected system head`
      }
      continue
    }
    if (!['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'].includes(type)) continue
    const op = event.surfaceOp
    if (op === 'append') {
      if (type === 'system/message' && surface.length === 0) protectedHead = seq
      surface.push(seq)
      continue
    }
    const range = spanRangeOf(op)
    if (!range) return `${type} at ${seq} has an invalid surfaceOp`
    const first = surface.indexOf(range.start)
    const last = surface.indexOf(range.end)
    if (first < 0 || last < first) return `${type} at ${seq} replacement range is not on the current surface`
    const removed = surface.slice(first, last + 1)
    if (protectedHead !== undefined && removed.includes(protectedHead)) {
      if (type !== 'system/message' || removed.length !== 1) {
        return `${type} at ${seq} would shadow the protected system head`
      }
      protectedHead = seq
    }
    surface.splice(first, removed.length, seq)
  }
  return null
}

/**
 * Hard cap for expanding a single integer range (replace range or range-encoded
 * `sourceEventSeqs`). A crafted/corrupt range like `[0, 2_000_000_000]` would
 * otherwise allocate an unbounded array inside trueRestore / fold preparation
 * and OOM the whole DSH host before validation can reject the log.
 */
export const MAX_SEQ_RANGE_EXPANSION = 1_000_000

/** Expand a replace range into a consecutive integer sequence (fallback only when the carrier lacks provenance). */
export function expandSurfaceOpRange(op) {
  const start = Number.isSafeInteger(op?.startSeq) ? op.startSeq : Number.isSafeInteger(op?.start) ? op.start : null
  const end = Number.isSafeInteger(op?.endSeq) ? op.endSeq : Number.isSafeInteger(op?.end) ? op.end : null
  if (start === null || end === null || start < 0 || end < start) return []
  const count = end - start + 1
  if (!Number.isSafeInteger(count) || count > MAX_SEQ_RANGE_EXPANSION) {
    throw editorError(
      'range-too-large',
      `surfaceOp range ${start}..${end} expands to ${String(count)} seqs (cap ${MAX_SEQ_RANGE_EXPANSION}); refusing to allocate.`,
      { start, end, cap: MAX_SEQ_RANGE_EXPANSION },
    )
  }
  const out = []
  for (let seq = start; seq <= end; seq++) out.push(seq)
  return out
}

/**
 * On-disk storage shape `sourceEventSeqs` → in-memory **dense** sequence (C1).
 *
 * Why this step must exist: on disk sourceEventSeqs is **range-encoded**
 * (`[start,end]` pairs mixed with integers), while the kernel fold only accepts dense
 * non-negative safe integers — folding disk events directly throws
 * `session event "user/message" sourceEventSeqs must densely contain
 * non-negative safe integers` (measured on a live local v4 file). The official read
 * path does this expansion at the **single entry of the read layer**
 * (`decodeSeqRanges` + `normalizeEventSeqRanges` in `dsh-log-contract/lib/compat.js`,
 * whose comment states outright "downstream S5/S6 and the official `foldSurface` all
 * judge by dense integer sequences"). This does the **same thing** (isomorphic rules):
 * integers pass through as-is, `[s,e]` expands to s..e; when range encoding appears the
 * whole sequence must be strictly increasing, otherwise it is **returned as-is** and
 * fold is left to fail-loud on its own (rather than us silently "fixing" a malformed
 * log).
 * ⚠️ Used only for **fold input**; lines written back to disk keep their on-disk shape
 * (minimal rewrite).
 * @param {unknown} value - the event's sourceEventSeqs
 * @returns {unknown} dense array (returned as-is when no expansion is needed)
 */
export function normalizeStorageSeqRanges(value) {
  if (!Array.isArray(value)) return value
  const out = []
  let hasRange = false
  let expanded = 0
  for (const entry of value) {
    if (typeof entry === 'number') {
      expanded += 1
      if (expanded > MAX_SEQ_RANGE_EXPANSION) {
        throw editorError(
          'range-too-large',
          `sourceEventSeqs expands past ${MAX_SEQ_RANGE_EXPANSION} entries; refusing to process.`,
          { cap: MAX_SEQ_RANGE_EXPANSION },
        )
      }
      out.push(entry)
      continue
    }
    if (!Array.isArray(entry) || entry.length !== 2
      || !Number.isSafeInteger(entry[0]) || !Number.isSafeInteger(entry[1])
      || entry[0] < 0 || entry[1] < entry[0]) return value
    const width = entry[1] - entry[0] + 1
    if (!Number.isSafeInteger(width) || width <= 0) return value
    if (expanded + width > MAX_SEQ_RANGE_EXPANSION) {
      throw editorError(
        'range-too-large',
        `sourceEventSeqs range ${entry[0]}..${entry[1]} expands past ${MAX_SEQ_RANGE_EXPANSION} entries; refusing to allocate.`,
        { start: entry[0], end: entry[1], cap: MAX_SEQ_RANGE_EXPANSION },
      )
    }
    hasRange = true
    expanded += width
    for (let seq = entry[0]; seq <= entry[1]; seq++) out.push(seq)
  }
  if (!hasRange) return value
  for (let i = 1; i < out.length; i++) if (out[i] <= out[i - 1]) return value
  return out
}

/** Event view for fold input (storage shape → in-memory shape; see normalizeStorageSeqRanges). */
function foldViewOf(event) {
  if (!Array.isArray(event?.sourceEventSeqs)) return event
  const normalized = normalizeStorageSeqRanges(event.sourceEventSeqs)
  return normalized === event.sourceEventSeqs ? event : { ...event, sourceEventSeqs: normalized }
}

/** `seq → event` (in-line events; line order must equal seq order, otherwise fail-closed). */
function eventsOfLines(lines) {
  const events = []
  for (let i = 1; i < lines.length; i++) {
    let parsed
    try {
      parsed = JSON.parse(lines[i].text)
    } catch (error) {
      throw editorError('log-damaged', `第 ${i + 1} 行不是合法 JSON(${String(error?.message ?? error)})——拒绝在无法完整解析的日志上做手术`, { line: i + 1 })
    }
    if (Number(parsed?.seq) !== events.length) {
      throw editorError(
        'log-layout-unsupported',
        `第 ${i + 1} 行的 seq=${String(parsed?.seq)} 与行位置 ${events.length} 不一致(分块行/交织日志)——本工具只支持"一行一事件且 seq==行序"的日志;拒绝猜测`,
        { line: i + 1, seq: parsed?.seq, expected: events.length },
      )
    }
    events.push(foldViewOf(parsed))
  }
  return events
}

/** Take surface nodes with the injected strict fold; when the strict fold throws wholesale, fall back to the mirror fold (same semantics as the adapter) and mark strict:false. */
function foldNodesOf(events, { fold, mirror }) {
  try {
    const folded = fold(events)
    if (Array.isArray(folded?.nodes)) return { nodes: folded.nodes, strict: true, error: null }
  } catch (error) {
    return { nodes: mirror(events), strict: false, error: String(error?.message ?? error) }
  }
  return { nodes: mirror(events), strict: false, error: 'fold 未返回 nodes(退回镜像折)' }
}

/** Default lsof probe: `lsof -nP -t <file>`. Exit code 1 = no holders (normal); lsof missing ⇒ available:false (fail-closed). */
function defaultLsof(file) {
  try {
    const out = execFileSync('lsof', ['-nP', '-t', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { available: true, holders: String(out).split('\n').map((s) => s.trim()).filter(Boolean) }
  } catch (error) {
    if (error?.code === 'ENOENT') return { available: false, holders: [] }
    if (error?.status === 1 || error?.code === 1) return { available: true, holders: [] }
    return { available: false, holders: [], error: String(error?.message ?? error) }
  }
}

/**
 * Default backup root: `<pluginDataHome>/dsh-simple-chat-edit/true-restore-backups/<YYYYMMDD>/`
 * — **not under `sessions/`** (hard requirement: outside the session directory), sharing the
 * same origin as the session base, so backups follow whenever $DSH_HOME changes (tests
 * point it at a sandbox tmp, never the live home).
 * @param {Date} [now]
 * @returns {string}
 */
export function defaultBackupRoot(now = new Date()) {
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
  return join(pluginDataHome(), 'dsh-simple-chat-edit', 'true-restore-backups', stamp)
}

/**
 * Create the "true restore" executor (log-level shadow reversal).
 *
 * @param {object} [deps]
 * @param {(events: object[]) => {nodes: number[]}} [deps.fold] - strict fold (default: the adapter's surfaceFoldOf)
 * @param {(events: object[]) => number[]} [deps.mirror] - mirror fold (fallback when the strict fold fails)
 * @param {(file: string) => {available: boolean, holders: string[]}} [deps.lsof] - occupancy probe (test injection)
 * @param {() => string} [deps.backupRoot] - backup directory (default defaultBackupRoot())
 * @param {() => Date} [deps.now]
 * @param {(line: string) => void} [deps.log]
 * @returns {{restore: (args: object) => Promise<object>}}
 */
export function createTrueRestore({ fold = surfaceFoldOf, mirror = mirrorSurfaceNodeSeqs, lsof = defaultLsof, backupRoot = () => defaultBackupRoot(), now = () => new Date(), log = () => {} } = {}) {
  /**
   * Truly restore one marker (neutralize its two segments).
   * @param {object} args
   * @param {string} args.file - absolute path of the session log
   * @param {number} args.carrierSeq - carrier (user/message + replace) seq
   * @param {number|null} [args.auditSeq] - paired audit (compaction/prune) seq
   * @param {number[]} [args.shadowedSeqs] - shadowed node seqs (validity rules)
   * @param {string} [args.sessionId]
   * @param {boolean} [args.running] - target session has an in-flight round (running/stopping/queued) ⇒ reject
   * @param {string} [args.runningReason] - source of the in-flight rule (running-reply / stopping / queued),
   *   only used to make the actionable reason more precise (default = generic running message)
   * @param {boolean} [args.dryRun] - dry-run only, no disk write
   */
  async function restore(args) {
    const file = typeof args?.file === 'string' ? args.file : ''
    const carrierSeq = Number(args?.carrierSeq)
    const wantAudit = Number.isSafeInteger(Number(args?.auditSeq)) ? Number(args.auditSeq) : null
    const shadowedSeqs = Array.isArray(args?.shadowedSeqs)
      ? [...new Set(args.shadowedSeqs.filter((s) => Number.isSafeInteger(s) && s >= 0))]
      : []
    const sessionId = String(args?.sessionId ?? '')
    const dryRun = args?.dryRun === true
    if (file === '' || !Number.isSafeInteger(carrierSeq) || carrierSeq < 0) {
      throw editorError('bad-request', 'trueRestore needs { file, carrierSeq }')
    }
    // ── Gate ① the backup directory must land outside the session directory ────────────────────────────────────
    const backupDir = String(backupRoot() ?? '')
    if (backupDir === '' || resolve(backupDir) === resolve(file) || resolve(file).startsWith(`${resolve(backupDir)}/`)) {
      throw editorError('bad-request', `备份目录必须与会话文件分离(备份 ${backupDir} / 会话 ${file})`)
    }
    // ── Read disk + frame-level parse ────────────────────────────────────────────────────
    if (!existsSync(file)) throw editorError('session-file-not-found', `会话文件不存在:${file}`, { file })
    const before = readFileSync(file)
    const { frames, texts, lines } = decodeLogFrames(before)
    const events = eventsOfLines(lines)
    // ── Locate the two segments (idempotence first) ─────────────────────────────────────────────────
    const carrierEvent = events[carrierSeq]
    if (!carrierEvent) throw editorError('target-not-found', `日志里没有 seq=${carrierSeq} 的事件`, { carrierSeq })
    // Provenance always goes by **disk** (the host's in-memory view may have had top-level provenance stripped by the event pipeline):
    //   paired audit = first item of sourceEventSeqs and its line is indeed compaction/prune;
    //   shadowed set = sourceEventSeqs minus the audit first item; when provenance is unavailable, fall back to expanding by surfaceOp range.
    const cited = Array.isArray(carrierEvent.sourceEventSeqs)
      ? carrierEvent.sourceEventSeqs.filter((s) => Number.isSafeInteger(s) && s >= 0)
      : []
    const auditFromDisk = cited.length > 0 && events[cited[0]]?.type === 'compaction/prune' ? cited[0] : null
    const auditSeq = wantAudit !== null ? wantAudit : auditFromDisk
    const auditEvent = auditSeq !== null ? events[auditSeq] : null
    // Idempotence gate (checked before carrier shape): carrier **and** paired audit both already neutralized ⇒ zero writes.
    // (Do not early-return on half-neutralized state; fall through to the write path below to complete it; the idempotent state is not a replace carrier anyway, so it must be checked first.)
    if (isNeutralizedEvent(carrierEvent) && (auditSeq === null || isNeutralizedEvent(auditEvent))) {
      return {
        ok: true, alreadyRestored: true, zeroWrite: true, file, sessionId,
        carrierSeq, auditSeq, markerId: String(carrierEvent.data?.id ?? ''),
        frames: { total: frames.length, rewritten: [] },
      }
    }
    if (!isReplaceCarrier(carrierEvent)) {
      throw editorError('target-not-a-carrier', `seq=${carrierSeq} 不是遮蔽载体(user/message + replace),实际 ${String(carrierEvent.type)}/surfaceOp=${JSON.stringify(carrierEvent.surfaceOp ?? null)}——只有载体决定遮蔽,拒绝改写`, { carrierSeq })
    }
    const carrierId = String(carrierEvent.data?.id ?? '')
    if (MARKER_ID_PREFIXES.some((prefix) => carrierId.startsWith(`${prefix}-reply-rewrite-`))) {
      throw editorError(
        'target-not-restorable',
        `seq=${carrierSeq} 是「改写回复」载体:它后面还跟着重写的 assistant 轮次与 step/turn 信封,单独中和载体+审计会留下孤儿回复。请改用回滚/重新编辑,不能做日志级真正恢复。`,
        { carrierSeq, markerId: carrierId },
      )
    }
    const derivedShadowed = cited.length > 0
      ? cited.filter((s) => s !== auditSeq)
      : expandSurfaceOpRange(carrierEvent.surfaceOp)
    const shadowed = shadowedSeqs.length > 0 ? shadowedSeqs : derivedShadowed
    const carrierLine = lines[carrierSeq + 1]
    if (!carrierLine) {
      throw editorError('target-not-on-its-own-line', `seq=${carrierSeq} 的载体不在独立行上(分块行?)——拒绝改写`, { carrierSeq })
    }
    let auditLine = null
    if (auditSeq !== null) {
      if (!auditEvent) throw editorError('target-not-found', `日志里没有配对审计 seq=${auditSeq}`, { auditSeq })
      if (!isNeutralizedEvent(auditEvent) && auditEvent.type !== 'compaction/prune') {
        throw editorError('target-not-paired', `seq=${auditSeq} 不是配对审计段(compaction/prune),实际 ${String(auditEvent.type)}——拒绝改写`, { auditSeq })
      }
      auditLine = lines[auditSeq + 1]
      if (!auditLine) {
        throw editorError('target-not-on-its-own-line', `seq=${auditSeq} 的审计段不在独立行上(分块行?)——拒绝改写`, { auditSeq })
      }
    }
    // ── Fold dry-run (before any write; two hard rules) ───────────────────────────────────
    const afterEvents = events.map((event, seq) => {
      if (seq === carrierSeq) return neutralizeMarkerEvent(event)
      if (auditSeq !== null && seq === auditSeq) return neutralizeMarkerEvent(event)
      return event
    })
    const foldBefore = foldNodesOf(events, { fold, mirror })
    const foldAfter = foldNodesOf(afterEvents, { fold, mirror })
    const afterSet = new Set(foldAfter.nodes)
    const stillHidden = shadowed.filter((seq) => !afterSet.has(seq))
    const nodeLine = (result) => ({
      nodes: result.nodes.length,
      first: result.nodes.length > 0 ? result.nodes[0] : null,
      last: result.nodes.length > 0 ? result.nodes[result.nodes.length - 1] : null,
      strict: result.strict,
      ...(result.error ? { foldError: result.error } : {}),
    })
    const surface = { before: nodeLine(foldBefore), after: nodeLine(foldAfter), restored: shadowed.length - stillHidden.length, shadowedTotal: shadowed.length, stillHidden }
    // Never trade a log the kernel can fold for one it cannot: if the strict fold
    // accepted the log before and rejects it after neutralization (e.g. a later
    // replace still names the carrier as a range endpoint), the host would refuse
    // to reopen the session. The mirror fold is only a reporting aid, not a licence.
    if (foldBefore.strict && !foldAfter.strict) {
      throw editorError(
        'restore-would-corrupt',
        `Neutralizing seq ${carrierSeq} would make the log unfoldable for the host (${foldAfter.error}); restore the later marker that depends on it first.`,
        { carrierSeq, foldError: foldAfter.error },
      )
    }
    if (shadowed.length > 0 && stillHidden.length > 0) {
      const errors = []
      for (let seq = carrierSeq + 1; seq < afterEvents.length; seq++) {
        const op = afterEvents[seq]?.surfaceOp
        const cited = Array.isArray(afterEvents[seq]?.sourceEventSeqs) ? afterEvents[seq].sourceEventSeqs : null
        if (!op) continue
        const covers = stillHidden.some((target) => cited !== null && cited.includes(target))
        if (covers) errors.push(seq)
      }
      throw editorError(
        'restore-re-shadowed',
        `中和后目标区间仍被更晚的标记遮蔽(seq ${stillHidden.join(', ')} 不在面上,被更晚的 replace 覆盖${errors.length > 0 ? `:seq ${errors.slice(0, 5).join(', ')}` : ''})——请先真正恢复更晚那枚标记`,
        { carrierSeq, stillHidden, covering: errors },
      )
    }
    // V4 relationship invariants that foldSurface does not check but the host
    // validates when the session is next loaded: a neutralized carrier must not
    // leave a later compaction/summary span dangling or a session/title citing a
    // non-user event. This matters especially in forked sessions, whose inherited
    // history is re-scanned before child events.
    const rewriteViolation = rewriteRelationshipViolation(afterEvents, new Set([
      carrierSeq,
      ...(auditSeq !== null ? [auditSeq] : []),
    ]))
    if (rewriteViolation !== null) {
      throw editorError(
        'restore-would-corrupt',
        `Neutralizing seq ${carrierSeq} would violate host log relationships (${rewriteViolation}); restore later dependent markers or compacted ranges first.`,
        { carrierSeq, reason: rewriteViolation },
      )
    }
    // ── Gate ② occupancy (torn already intercepted at the decode stage) ───────────────────────────────
    if (dryRun !== true) {
      const probe = lsof(file)
      if (probe.available !== true) {
        throw editorError('lsof-unavailable', `无法确认会话文件是否被进程持有(lsof 不可用${probe.error ? `:${probe.error}` : ''})——占用闸 fail-closed,拒绝执行`, { file })
      }
      if (probe.holders.length > 0) {
        throw editorError('session-held', `会话文件正被进程持有(PID ${probe.holders.join(', ')})——请先关闭占用它的进程/切走该会话再恢复`, { file, holders: probe.holders })
      }
    }
    // ── Gate ② in-flight round (the only session-state rejection reason) ──────────
    // Ordered after the occupancy gate and before the disk write: the rule comes from the host's session/agent surface (running/stopping/queued),
    // unrelated to "which session the user is viewing".
    if (args?.running === true) {
      const reason = String(args?.runningReason ?? '')
      const detail = reason === 'stopping-reply'
        ? '该会话的回复正在收尾(stopping)'
        : reason === 'queued-turn'
          ? '该会话还有排队中的轮次(inbox 未清空)'
          : '该会话正在回复(轮次进行中)'
      throw editorError(
        'session-running',
        `${detail}——请先停止当前回复(点会话里的停止按钮/等它停稳)再执行「真正恢复」;在飞轮次会与本工具的日志改写并发,追加可能丢失`,
        { sessionId, reason: reason || 'running-reply' },
      )
    }
    // ── Frame-level minimal rewrite ──────────────────────────────────────────────────────
    const replacements = new Map([
      [carrierSeq + 1, neutralizeMarkerEvent(carrierEvent)],
      ...(auditSeq !== null ? [[auditSeq + 1, neutralizeMarkerEvent(auditEvent)]] : []),
    ])
    const rewrittenFrames = new Set()
    const firstFrameLines = texts[0].split('\n')
    firstFrameLines.pop() // trailing empty string (frame ends with \n)
    // Current DSH hosts require frame 0 to be exactly the single header line
    // (assertZstdHeaderFrame). Legacy/single-frame logs kept header and
    // events in one frame; split that frame on rewrite so the result is
    // listable/readable by the host instead of silently disappearing from
    // session/list.
    const needsHeaderFrameSplit = firstFrameLines.length > 1
    const outputFrameCount = frames.length + (needsHeaderFrameSplit ? 1 : 0)
    const outBuffers = []
    frames.forEach((frame, index) => {
      const touched = [...replacements.keys()].filter((lineIdx) => lines[lineIdx]?.frame === index)
      const frameLines = texts[index].split('\n')
      frameLines.pop() // trailing empty string (frame ends with \n)
      if (index === 0) {
        if (frameLines.length === 0) {
          throw editorError('log-damaged', '会话日志首帧缺少会话头行')
        }
        for (const lineIdx of touched) {
          const inFrame = lines[lineIdx].inFrame
          if (typeof inFrame !== 'number' || frameLines[inFrame] !== lines[lineIdx].text) {
            throw editorError('internal', `帧内定位目标行失败(line ${lineIdx + 1} @ frame ${index})`, { line: lineIdx + 1, frame: index })
          }
          frameLines[inFrame] = JSON.stringify(replacements.get(lineIdx))
        }
        if (needsHeaderFrameSplit || touched.length > 0) {
          const headerLine = frameLines.shift()
          outBuffers.push(compressFrame(`${headerLine}\n`))
          if (frameLines.length > 0) outBuffers.push(compressFrame(`${frameLines.join('\n')}\n`))
          rewrittenFrames.add(index)
          return
        }
        // Valid header-only frame and no target inside it: leave bytes untouched.
        outBuffers.push(before.subarray(frame.start, frame.end))
        return
      }
      if (touched.length === 0) {
        outBuffers.push(before.subarray(frame.start, frame.end))
        return
      }
      for (const lineIdx of touched) {
        const inFrame = lines[lineIdx].inFrame
        if (typeof inFrame !== 'number' || frameLines[inFrame] !== lines[lineIdx].text) {
          throw editorError('internal', `帧内定位目标行失败(line ${lineIdx + 1} @ frame ${index})`, { line: lineIdx + 1, frame: index })
        }
        frameLines[inFrame] = JSON.stringify(replacements.get(lineIdx))
      }
      outBuffers.push(compressFrame(`${frameLines.join('\n')}\n`))
      rewrittenFrames.add(index)
    })
    const next = Buffer.concat(outBuffers)
    log(`simple-chat-edit: trueRestore 预演通过(seq ${carrierSeq}${auditSeq !== null ? `/${auditSeq}` : ''}):面节点 ${surface.before.nodes}→${surface.after.nodes},恢复 ${surface.restored}/${surface.shadowedTotal},重压帧 [${[...rewrittenFrames].join(',')}]/${frames.length}`)
    if (dryRun === true) {
      return {
        ok: true, dryRun: true, zeroWrite: true, file, sessionId, carrierSeq, auditSeq,
        frames: { total: outputFrameCount, inputTotal: frames.length, rewritten: [...rewrittenFrames], bytesBefore: before.length, bytesAfter: next.length },
        surface,
      }
    }
    // ── Backup (outside the session directory) ──────────────────────────────────────────────────
    const stamp = now().toISOString().replace(/[:.]/g, '-')
    mkdirSync(backupDir, { recursive: true })
    const backupPath = join(backupDir, `${file.split('/').pop() ?? 'session'}-${stamp}.backup`)
    copyFileSync(file, backupPath)
    const backupSize = statSync(backupPath).size
    if (backupSize !== before.length) {
      throw editorError('backup-failed', `备份大小不符(备份 ${backupSize} ≠ 原文件 ${before.length})——零写入中止`, { backupPath })
    }
    // ── Atomic replace: temp file → rename ────────────────────────────────────────
    const tmpPath = `${file}${TRUE_RESTORE_TMP_SUFFIX}`
    try {
      writeFileSync(tmpPath, next)
      renameSync(tmpPath, file)
    } catch (error) {
      try { if (existsSync(tmpPath)) unlinkSync(tmpPath) } catch { /* Cleanup failure does not mask the main error */ }
      throw editorError('write-failed', `写入会话文件失败(${String(error?.message ?? error)})——原文件未改动`, { file, backupPath })
    }
    // ── Post-write verification (mandatory; any failure ⇒ byte-level rollback from backup) ──────────────────────
    const verify = verifyWritten({ file, before, next, lines, frameCount: outputFrameCount, events, carrierSeq, auditSeq, shadowed, fold, mirror })
    if (verify.ok !== true) {
      let rolledBack = false
      try {
        copyFileSync(backupPath, file)
        rolledBack = Buffer.compare(readFileSync(file), before) === 0
      } catch (error) {
        log(`simple-chat-edit: trueRestore 回滚失败:${String(error?.message ?? error)}`)
      }
      throw editorError(
        'verify-failed',
        `写后校验失败(${verify.reason})——已${rolledBack ? '' : '尝试'}用备份回滚(${rolledBack ? '字节级一致' : '回滚未确认,请手工用备份恢复'}):${backupPath}`,
        { file, backupPath, rolledBack, ...verify.details },
      )
    }
    return {
      ok: true, alreadyRestored: false, zeroWrite: false, file, sessionId, carrierSeq, auditSeq,
      markerId: String(carrierEvent.data?.id ?? ''),
      backupPath,
      frames: { total: outputFrameCount, inputTotal: frames.length, rewritten: [...rewrittenFrames], bytesBefore: before.length, bytesAfter: next.length },
      surface,
      verify,
    }
  }

  /** Post-write verification: re-read and decompress frame by frame + line-by-line byte comparison + fold replay. */
  function verifyWritten({ file, before, next, lines, frameCount, events, carrierSeq, auditSeq, shadowed, fold, mirror }) {
    let disk
    try {
      disk = readFileSync(file)
    } catch (error) {
      return { ok: false, reason: `重读失败:${String(error?.message ?? error)}` }
    }
    const decoded = (() => {
      try { return { value: decodeLogFrames(disk) } } catch (error) { return { error: String(error?.message ?? error) } }
    })()
    if (decoded.error) return { ok: false, reason: `重读后帧结构/解压失败:${decoded.error}` }
    const after = decoded.value
    // ① zero bad frames + expected frame count + host-required header-only frame 0
    if (after.frames.length === 0) return { ok: false, reason: '重读后 0 帧(坏帧)' }
    if (after.frames.length !== frameCount) {
      return { ok: false, reason: `帧数变了(${frameCount} → ${after.frames.length})`, details: { framesBefore: frameCount, framesAfter: after.frames.length } }
    }
    if (after.texts[0] !== `${lines[0].text}\n`) {
      return { ok: false, reason: '重读后首帧不是恰好一行会话头(宿主会跳过此会话)' }
    }
    // ② line count unchanged (⇒ seq space unchanged, no seq collisions)
    if (after.lines.length !== lines.length) {
      return { ok: false, reason: `行数变了(${lines.length} → ${after.lines.length}):seq 空间必须逐字不变`, details: { linesBefore: lines.length, linesAfter: after.lines.length } }
    }
    // ③ target two lines: neutralized + **seq preserved** + **data preserved verbatim** (only the envelope changes); all other lines byte-identical
    const targets = new Set([carrierSeq + 1, ...(auditSeq !== null ? [auditSeq + 1] : [])])
    for (let i = 0; i < lines.length; i++) {
      if (targets.has(i)) {
        let parsed
        try { parsed = JSON.parse(after.lines[i].text) } catch { return { ok: false, reason: `第 ${i + 1} 行中和后不是合法 JSON` } }
        if (!isNeutralizedEvent(parsed)) return { ok: false, reason: `第 ${i + 1} 行未中和(surfaceOp/sourceEventSeqs 仍在或 type 不符)` }
        if (parsed.seq !== i - 1) return { ok: false, reason: `第 ${i + 1} 行的 seq 被改动(${String(parsed.seq)} ≠ ${i - 1})——seq 空间必须逐字不变` }
        if (JSON.stringify(parsed.data) !== JSON.stringify(events[i - 1]?.data)) {
          return { ok: false, reason: `第 ${i + 1} 行的 data 被改动(中和只允许改信封:type/ignorable,删 surfaceOp/sourceEventSeqs)` }
        }
        continue
      }
      if (after.lines[i].text !== lines[i].text) return { ok: false, reason: `第 ${i + 1} 行被意外改动(非目标行必须逐字节不动)` }
    }
    // ④ fold-replay proof
    const afterEvents = (() => {
      try { return { value: eventsOfLines(after.lines) } } catch (error) { return { error: String(error?.message ?? error) } }
    })()
    if (afterEvents.error) return { ok: false, reason: `重读后事件序列不可用:${afterEvents.error}` }
    const foldBefore = foldNodesOf(events, { fold, mirror })
    const foldAfter = foldNodesOf(afterEvents.value, { fold, mirror })
    const afterSet = new Set(foldAfter.nodes)
    const missing = shadowed.filter((seq) => !afterSet.has(seq))
    if (missing.length > 0) return { ok: false, reason: `折叠重放证明失败:恢复后仍有 ${missing.join(', ')} 不在面上`, details: { missing } }
    const verifyViolation = rewriteRelationshipViolation(afterEvents.value, new Set([carrierSeq, ...(auditSeq !== null ? [auditSeq] : [])]))
    if (verifyViolation !== null) return { ok: false, reason: `写后关系校验失败:${verifyViolation}`, details: { reason: verifyViolation } }
    const wasShadowed = shadowed.filter((seq) => !new Set(foldBefore.nodes).has(seq))
    return {
      ok: true,
      framesChecked: after.frames.length,
      // Rule names correspond strictly to the rules (do not write a vague "bytesEqual": the target two lines
      // **are supposed to change**; byte-identity is only promised for **the other lines**).
      unchangedLinesByteEqual: true,
      targetLinesNeutralized: targets.size,
      seqPreserved: true,
      dataPreserved: true,
      lineCount: after.lines.length,
      surfaceBefore: { nodes: foldBefore.nodes.length, first: foldBefore.nodes[0] ?? null, last: foldBefore.nodes[foldBefore.nodes.length - 1] ?? null, strict: foldBefore.strict },
      surfaceAfter: { nodes: foldAfter.nodes.length, first: foldAfter.nodes[0] ?? null, last: foldAfter.nodes[foldAfter.nodes.length - 1] ?? null, strict: foldAfter.strict },
      shadowedBefore: wasShadowed.length,
      restoredAfter: shadowed.length - missing.length,
      seqGap: false, // Line count unchanged ⇒ seq space unchanged (and the target line's seq preservation is asserted line-by-line above)
      bytesBefore: before.length,
      bytesAfter: disk.length,
      expectedBytes: next.length,
    }
  }

  return { restore }
}

export { defaultLsof as __defaultLsof }
