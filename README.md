<div align="center">

# 🧭 dsh-simple-chat-edit

**Edit any message in place · delete a message · regenerate**, plus **write-safe** in-conversation versioning for DeepSeek Harness.

[![npm version](https://img.shields.io/npm/v/dsh-simple-chat-edit)](https://www.npmjs.com/package/dsh-simple-chat-edit)

**English** · [简体中文](./README.zh.md)

</div>

**Resend / regenerate** — Rewinding is not just "delete a message": DeepSeek Harness stores conversations in an append-only event log, so a delete only rewinds the context while changed **artifact files stay changed**. dsh-simple-chat-edit versions the conversation **and its artifacts** together, and keeps **every new rewind legal** — it cannot dirty the log, and new markers create **no token-meter pairing debt** (two-segment atomic pairs land by construction).

**Edit** — every message carries a pencil and a version ring `‹ 2/4 ›` in its native action row (hover, exactly like copy/timestamp). Click the pencil and the bubble itself becomes the edit field: submitting it rewinds the conversation to that point and re-sends the new text, so the chat looks like it simply restarted from there. 

**Delete** — The trash icon deletes a message — **only this message** or **everything from here on** — behind an explicit confirmation. Assistant replies carry their own pencil: their text and reasoning can be rewritten retroactively (tool calls, images and other structural blocks are left untouched, so an edit can never break the conversation).

## ⚡ One-minute install

```sh
dsh plugin --profile desktop add dsh-simple-chat-edit    # DSH Desktop
# or Web: dsh plugin --profile web add dsh-simple-chat-edit
# or from an unpacked checkout / ZIP:
#   dsh plugin --profile desktop add ~/plugins/dsh-simple-chat-edit
```

## ✨ Features

| Action | Where | What happens |
| --- | --- | --- |
| **🗑 Delete** | hover any assistant reply, or the row under any user message | Opens a **confirmation first** (destructive: this message and everything after it leaves the conversation). On confirm, if a turn is still running the plugin **pauses it first** through the official stop entry and waits (bounded); if the pause fails or times out the delete still continues, with a visible notice. The whole exchange round (the input **and** the agent's output, tool rows included) is then removed from both the model context and the conversation view; the input text is echoed into the composer so you can re-ask or re-edit immediately. A transient notice marks the rewind and disappears once you keep typing. |
| **↻ Regenerate** | hover any assistant reply | The reply (and everything after it) is rewound and hidden, then the original prompt is re-sent so the agent answers again. |
| **✎ Edit user message** | pencil in the row under any user message | The bubble becomes an edit field; the version ring `‹ n/m ›` shows which edit of that message you are looking at. Submitting stops the in-flight reply first (setting, on by default) and restarts the conversation from that message. |
| **✎ Edit assistant message** | pencil in an assistant reply's tail | Lists **every block of the turn** — each step's reasoning, text, images and tool calls — so you can **remove any element**; every element carries a keep checkbox, with **Select all / Unselect all** at the top. Text and reasoning can be rewritten. Tool calls can be removed but never rewritten. Saving is a **real rewrite**: the host re-carries the turn's original prompt verbatim and appends the edited reply, so the old reply and every step of that turn leave the model context. There is no "Restore original" — use a checkpoint in **Manage Edits** to go back. |
| **🗑 Delete message** | trash in the row under any user message, or in an assistant reply's tail | A confirmation dialog offers **Cancel** / **Only this message** / **Delete history from here**. The deleted range leaves the model context — but the delete itself is **not** the end: every delete leaves a checkpoint in **Manage Edits**, and its **Undo delete** action puts the messages back (see [Undoing a delete](#undoing-a-delete)). |

### Undoing a delete

|  | What |  |
| --- | --- | --- |
| 🔎 | **Tool-call audit** | the **Audit** button in Manage Edits opens a read-only archaeology view: pairing stats (calls / results / paired / orphans / pairing rate / output bytes / distinct commands) and the top commands, a **command regex search** over every tool call whose hits expand to show the paired output, and an **export zip** of the matched raw outputs (`manifest.json` + `outputs/*.txt`) with a minimum-size floor. This replaces the removed `retrace index` / `query --cmd` / `extract` CLI |
| 🗂 | **File versions + diff** | the **Files** button replays every `write` / `edit` in the session into a per-file version timeline; pick a base and a compare version and the dialog renders the line diff with +/− counts. This replaces the removed `retrace file-history` / `file-diff` CLI |
| 🕘 | **Unified restore list** | one **Manage Edits** tab in the conversation view — **change records and pre-operation file snapshots in ONE list**. Each row shows the round (when the log has it), type, time, message count, file-change badges, and old-vs-new input (collapsed by default; expanding a row fetches and shows the **full** captured text of that checkpoint in a scrollable box — quotes, not just the list digest); pushed live via `session/projection` (no polling), windowed for long histories, nested history browsable outline-style |
| ↩️ | **Undo delete** | on `delete` / `recall` checkpoints the row carries an **Undo delete** action: while the session is **idle**, the host's log-surgery (`unshadow`) puts back exactly what that delete removed, in place, without renumbering anything — undoing twice is a no-op. Reopen the session (or refresh) to see the restored messages; the host has no live reload, and the dialog says so. Busy-session refusals ("stop the running generation first") are surfaced verbatim |
| ↩️ | **Rollback** | **three-way choice: context-only / artifacts-only / both**, with a dry-run preview. Rollback is **always available**; when an entry has no file preimage only context rollback is selectable (the other two are disabled with a reason). A **confirm dialog** lists the round, messages removed, file actions and a risk note (export first). Preview refuses while the agent is running; preview/rollback failures are shown instead of failing silently; a rollback is itself a new checkpoint (`restore`) |
| ⤓ | **Export as…** | **read-only** zip of exactly that entry (`manifest.json` + the captured file preimages + the original text); it **never rolls anything back**. Uses the host preimage store when available, otherwise a manifest-only archive with a visible note |
| 🎛 | **Three fixed actions per row** | **Jump to conversation / Rollback / Export as…**, always in that order; an **older host** shows an explicit "upgrade and restart" notice instead of silently missing features |
| 🧬 | **External binding id (optional)** | a **read-only** per-session binding id for stable cross-view references; the plugin **does not generate identifiers, keeps no mapping table, and never renames or prefixes conversation titles** |
| 🧭 | **Jump-to-conversation** | one click from a checkpoint to that point in the conversation (auto-loads history, anchor highlight); when the point is out of the auto-load budget the reason is reported instead of nothing happening |
| 🧹 | **Bounded storage** | per conversation: newest 200 versions and 200 checkpoint records, newest 50 of which keep file preimages; a throttled background sweep prunes the rest (the log itself is never pruned) |

> **Rollback on a damaged log** is not silent: the host's strict replay is the authority, but a single malformed event (for example a malformed replace row written by a third party with range encoding) can poison the whole replay. In that case the rollback degrades to a mirror replay, logs both the degradation and the original error, and flags the result as `degraded` on the wire; if even the mirror cannot run you get a structured `replay-failed` error, not a generic `internal`.

## 📦 Installation

> **DSH version requirement:** `>=0.2.2-rc.2 <0.5.0-0` — the 0.2.2 through 0.4.x host lines (0.4 is verified against `0.4.0-alpha.1`), with `dsh-log-contract` `^0.3.52` and Node `>=20`.

### 1. Profile bundle (recommended)

The package declares a `dsh.bundle` manifest, so it installs through the official plugin path into any profile:

```sh
dsh plugin --profile <name> add dsh-simple-chat-edit
```

> ⚠️ **Restart required.** The install writes the new files and re-renders the profile composition, but a running app does **not** hot-reload bundles — quit and reopen **DSH Desktop** (or restart the `dsh` process for a standalone Web deployment) to load the plugin. To uninstall: `dsh plugin --profile <name> remove dsh-simple-chat-edit` (then restart again).

### 2. Manual install (no `dsh` CLI)

The same result with plain file edits and `pnpm` — exactly the steps `dsh plugin add` performs for you:

> **Downloaded this repo as a ZIP?** Unpack it somewhere stable (e.g. `~/plugins/dsh-simple-chat-edit`), then either `dsh plugin --profile desktop add ~/plugins/dsh-simple-chat-edit`, or follow the steps below with the dependency line pointing at the folder: `"dsh-simple-chat-edit": "file:~/plugins/dsh-simple-chat-edit"`.

1. Open the profile manifest (defaults: `<plugin data home>/profiles/desktop` on DSH Desktop, `<plugin data home>/profiles/web` for standalone Web — where `<plugin data home>` is `$DSH_HOME` when set, otherwise the **active session base** (`$DSH_HOME` and any base configured through `$DSH_SESSION_BASES`, falling back to `~/.dsh`); `~/.dsh/profiles` is only the pre-migration fallback) and add **both** the dependency and the bundle-layer entry:

    ```json
    {
        "dependencies": {
            "dsh-simple-chat-edit": "^0.6.4"
        },
        "dsh": {
            "profile": {
                "bundles": [
                    "@deepseek-ai/dsh-base",
                    "@deepseek-ai/dsh-web-app",
                    "dsh-simple-chat-edit"
                ]
            }
        }
    }
    ```

    (Keep whatever entries your profile already has; only add the two `dsh-simple-chat-edit` lines.)

2. Install inside the profile directory:

    ```sh
    cd "$DSH_HOME/profiles/<name>" && pnpm install   # or the active base you use
    ```

3. Restart DSH Desktop / the `dsh` process (see above).

For local development, point the dependency at a checkout instead of the registry: `"dsh-simple-chat-edit": "file:/path/to/dsh-simple-chat-edit"` — or let `dsh` do it: `dsh plugin --profile <name> add /path/to/dsh-simple-chat-edit`. For the latest commit without a release, add a git dependency using the repository URL from this package's `repository` field (pnpm syntax `"dsh-simple-chat-edit": "github:<owner>/dsh-simple-chat-edit"`) in the same `dependencies` block, then `pnpm install`.

### 3. npm package + composition (classic)

```sh
npm i dsh-simple-chat-edit
```

Add the package to the harness composition (`cordis.yml` of the app/deployment you use):

```yaml
- name: "dsh-simple-chat-edit"
```

The client half is picked up automatically from the package's `dsh.client` metadata and bundled into the Web client (a client-module rebuild happens automatically when the composition changes). The Host half registers the same-origin HTTP route `/api/plugins/simple-chat-edit/*` for the browser UI.

## 🧠 How it works

```
 durable transcript (append-only)          model context & view
 ┌─────────────────────────────────┐    ┌────────────────────┐
 │  … target message               │    │  … target message  │
 │      ↓ shadow span              │    │       ↓ rewind     │
 │  [target … last surface node]   │──▶│  (empty replace    │
 │      ↳ one replacement          │    │   = context cut)   │
 │        assistant/message (empty)│    └────────────────────┘
 │      ↳ optional original-input  │    agent.followup(new prompt)
 └─────────────────────────────────┘    → next turn rebuilds request
```

1. **Host core** (`lib/host-core.js`, zero runtime imports) locates the target message in the session's live surface, computes the shadow span `[message … last surface node]`, and appends one replacement `assistant/message` with an **empty** body — a valid surface node that derives to _no_ model message, so the LLM context simply rewinds.
2. **Resend / regenerate** additionally call `agent.followup(...)` with the (new) prompt text; the agent's next turn builds its request from the rewound `session.deriveMessages()`.
3. **Client** (`lib/client.js`) registers:
    - a `user-actions` conversation node under every user message (a resend/delete row with an inline editor); delete echoes the text into the composer,
    - the `recall-marker` node renderer: a **pure hide-injection** row — it renders nothing visible and only injects CSS hiding every shadowed message row from the flow, so an edit/delete reads as if the conversation truly started from the fork point (view and model context stay in sync; the upstream plugin's visible marker notice UI is intentionally gone),
    - the `simple-chat-edit` entry in the `conversation.chat.assistant-actions` strip (delete / regenerate),
    - the **Manage Edits** view and the plugin page under Plugins → dsh-simple-chat-edit.

> Two different layers are at play: the **durable transcript** (append-only; old events are never rewritten or deleted) and the **model-visible surface** (rewound by an appended replacement event). So the old events stay in the log as an audit trail — but they are **synchronized out of both the model context and the visible conversation**, and the view always reflects what the agent actually sees. Persistence, projections and the transcript remain consistent because the plugin only appends valid, typed session events. (**Undo delete** — the host's `unshadow` log surgery — is the one operation that does edit the log, and it does so in place, without renumbering sequences.)

## Listing

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information on that site.

## 🛠️ Development

```sh
# structure
lib/host-core.js       # transport-neutral host logic (no imports)
lib/index.js           # published Host: harness RPC + HTTP route
lib/client.js          # client SOURCE (React via import; pluggable transport)
lib/client.bundle.js   # BUILT client bundle — the self-registering loader entry
                       # (`window.__ModuleLoader__.load`) served by client-modules
scripts/build-client.mjs      # bundle lib/client.js → lib/client.bundle.js
cordis.patch.yml      # dsh.bundle profile patch layer
```

```sh
pnpm install          # install dev dependencies (esbuild); Node >= 22.13
pnpm check            # syntax-check the shipped sources (client, index, host-core)
pnpm build            # regenerate lib/client.bundle.js from lib/client.js
npm pack --dry-run    # verify the published file list
```

> ⚠️ **Generated files.** `lib/client.bundle.js` is a built artifact generated from `lib/client.js` — never edit it by hand. Run `pnpm build` before committing so the artifact matches its source.
