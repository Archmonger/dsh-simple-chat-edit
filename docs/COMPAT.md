# Compatibility notes

> Consolidated host-compatibility notes. These describe **host-side changes**, not plugin defects.
> Current contract: DSH `>=0.2.2-rc.2 <0.5.0-0`（the 0.2.2 through 0.4.x host lines）, `dsh-log-contract ^0.3.52`（>=0.3.52 <0.4.0）, Node >= 20.
> 该范围同时写进 `engines.dsh`：宿主准入以它为准（`engines.dsh` 存在时 peerDependencies 不再参与判定）。0.1.7-rc.2 一代不再被准入——那一代没有 `auth` 准入控制，插件的 HTTP 路由会退化成仅 loopback 校验，存在 CSRF 面；代码路径仍在（被强制安装时优雅降级），但默认拒绝。

| Symptom | Cause (host-side) | What to do |
|---|---|---|
| Boot loop / recovery screen after a host upgrade | host removed an API the plugin used at boot | open a clean session, restart DSH; plugin degrades instead of blocking |
| Version/checkpoint list empty after upgrade | plugin data bundle not refreshed | `dsh plugin --profile <profile> add dsh-simple-chat-edit` |
| Title/rename behaves differently | automatic title path guarded differently by the host | rename manually; automatic bootstrap is off by default |
| Delete/edit reports a contract error | host tightened event shape rules | upgrade `dsh-simple-chat-edit` (it requires `dsh-log-contract >= 0.3.52`) and retry |

Exact error strings and historical details are kept in the project history (CHANGELOG), not in this table.

## Binary files in checkpoint / undo restore

The host file service exposes **text mutation primitives** (`writeText`, `patchText`, `deleteFile`, `moveFile`) across the supported host lines (0.2.2-rc.2 through 0.4.x). Byte reads exist (`readBytes`, `readByteRange`); `writeBytes` was added in the 0.2.3 line and is feature-detected by the restore path. On hosts without it (the 0.2.2 line) there is **no sanctioned byte write**.

Consequences (by design, never silent):

- On a host without `fs.writeBytes` (the 0.2.2 line), a preimage whose bytes are **not valid UTF-8** (or contain NUL) is reported per file as `failed` with reason **`binary-unsupported`**; the target file is **not** rewritten. If the *current* file is binary, the preview row is `skip` with the same reason.
- When `fs.writeBytes` exists (0.2.3+ hosts, including 0.3.x and 0.4.x), the restore path detects it and writes the exact original bytes (`status: "restored", via: "bytes"`); nothing else changes.
- **Escape hatch**: `restoreExport` bundles every preimage as base64 in the export ZIP (`files[].base64`), so binary files can be restored manually. The export is read-only and never touches the workspace.
