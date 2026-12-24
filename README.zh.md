<div align="center">

# 🧭 dsh-simple-chat-edit

**原地编辑任意消息 · 删除消息 · 重新生成**，外加面向 DeepSeek Harness 的**写安全**会话内版本化。

[![npm version](https://img.shields.io/npm/v/dsh-simple-chat-edit)](https://www.npmjs.com/package/dsh-simple-chat-edit)

**简体中文** · [English](./README.md)

</div>

**重发 / 重新生成** —— 回退不只是「撤掉一条消息」：DeepSeek Harness 把对话存在 append-only 事件日志里，删除只回退上下文，改过的**产物文件不会自动还原**。dsh-simple-chat-edit 把对话**和它的产物**一起版本化，并保证**每一次新的回退都合法**——不会弄脏日志，新写入的 marker **不产生 token-meter 配对债**（两段原子对按构造即通过）。

**编辑** —— 每条用户消息的原生操作行里都有一支铅笔和一个版本环 `‹ 2/4 ›`（悬停显示，节奏与复制/时间戳完全一致）。点铅笔，气泡本身变成编辑框：提交后对话从这条重开并重发新文本，看起来就像聊天真的从那里重新开始。

**删除** —— 垃圾桶图标可删除消息——**只删这条**或**从这里删除历史**——前面有明确的确认框。助手回复也自带铅笔：正文与推理可回溯改写（工具调用、图片等结构块原样保留，编辑永远不会破坏对话结构）。

## ⚡ 一分钟安装

```sh
dsh plugin --profile desktop add dsh-simple-chat-edit    # DSH Desktop
# 或 Web：dsh plugin --profile web add dsh-simple-chat-edit
# 或从未打包的 checkout / ZIP：
#   dsh plugin --profile desktop add ~/plugins/dsh-simple-chat-edit
```

## ✨ 功能

| 操作 | 位置 | 行为 |
| --- | --- | --- |
| **🗑 删除** | 悬停任意助手回复，或任意用户消息下方的操作行 | **先弹确认**（破坏性操作：这条消息及其后全部内容将离开对话）。确认后，若仍有回合在跑，插件会先通过官方停止入口**暂停它**并有界等待；暂停失败或超时删除仍会继续，并给出可见提示。随后整个问答轮（输入**和** agent 的输出，含工具行）会同时从模型上下文与会话视图中移除；输入文本会回填到输入框，方便立即重问或重编辑。一条短暂的提示标记这次回退，继续输入后自动消失。 |
| **↻ 重新生成** | 悬停任意助手回复 | 该回复（及其后内容）被回退并隐藏，然后重发原始提问，让 agent 重新回答。 |
| **✎ 编辑用户消息** | 任意用户消息下方操作行里的铅笔 | 气泡变成编辑框；版本环 `‹ n/m ›` 显示当前看到的是这条消息的第几个版本。提交时先停止生成中的回复（设置项，默认开启），并从这条消息重启对话。 |
| **✎ 编辑助手消息** | 助手回复尾部的铅笔 | 列出**这个回合的每个块**——每一步的推理、文本、图片与工具调用——可以**移除任意元素**；每个元素都带保留勾选框，顶部有**全选 / 全不选**。正文与推理可改写；工具调用可移除但不可改写。保存是**真正的重写**：宿主原样重带该回合的原始提问，再追加编辑后的回复，旧回复与该回合的每一步都离开模型上下文。没有「恢复原文」——要回头请用 **编辑管理** 里的读档点。 |
| **🗑 删除消息** | 任意用户消息下方操作行里的垃圾桶，或助手回复尾部 | 确认框提供**取消** / **只删这条** / **从这里删除历史**。被删区间会离开模型上下文——但删除本身**不是终点**：每次删除都会在**编辑管理**里留下读档点，其 **撤销删除** 操作可以把消息放回来（见[撤销删除](#撤销删除)）。 |

### 撤销删除

|  | 内容 |  |
| --- | --- | --- |
| 🔎 | **工具调用审计** | 「编辑管理」里的 **审计** 按钮打开只读考古面板：配对统计（调用 / 结果 / 已配对 / 孤儿 / 配对率 / 输出字节 / 命令种类）与命令分布、对全部工具调用的 **命令正则搜索**（命中可展开看配对输出），以及把命中的原始工具导出 zip（`manifest.json` + `outputs/*.txt`，可设最小字节门槛）。替代已删除的 `retrace index` / `query --cmd` / `extract` CLI |
| 🗂 | **文件版本 + 差异** | **文件** 按钮把会话里每次 `write` / `edit` 重放成逐文件版本时间线；选一个基准版本和一个对比版本即可看到行级差异（+/− 统计）。替代已删除的 `retrace file-history` / `file-diff` CLI |
| 🕘 | **统一恢复列表** | 会话视图里一个 **编辑管理** 页签——**变更记录与操作前文件快照在同一张列表**。每行显示轮次（日志中有则显示）、类型、时间、消息数、文件改动徽标、新旧输入对照（默认折叠；展开一行会按需拉取并在可滚动框内显示该读档点的**完整**捕获文本，而不是列表里的摘要截断）；经 `session/projection` 实时推送（无轮询），长历史分窗加载，嵌套历史以大纲样式浏览 |
| ↩️ | **撤销删除** | `delete` / `recall` 读档点的行上带有 **撤销删除** 操作：会话**空闲**时，宿主的日志手术（`unshadow`）把该次删除移除的内容原位放回，不做任何重编号——重复撤销是无操作。需**重新打开会话**（或刷新页面）才能看到放回来的消息，宿主没有热重载，弹窗里会明说；会话繁忙的拒绝（如「请先停止生成」）原样展示 |
| ↩️ | **回退** | **三选一：仅上下文 / 仅产物 / 两者**，带干跑预览。回退**永远可用**；条目没有文件快照时只有上下文回退可选（其余两项禁用并说明原因）。**确认框**列出轮次、移除的消息、文件动作与风险提示（建议先导出）。agent 运行中预览会被拒绝；预览/回退失败会显示而非静默；回退本身也会成为新的读档点（`restore`） |
| ⤓ | **导出为…** | 该条目的**只读** zip（`manifest.json` + 捕获的文件快照 + 原始文本）；**绝不回退任何东西**。可用时使用宿主快照存储，否则生成仅含 manifest 的归档并给出可见说明 |
| 🎛 | **每行固定三动作** | **跳回会话 / 回退 / 导出为…**，顺序恒定；**较旧的宿主**会显示明确的「升级并重启」提示，而不是静默缺功能 |
| 🧬 | **外部绑定 id（可选）** | 每会话一个**只读**绑定 id，用于跨视图稳定引用；插件**不生成标识符、不维护映射表，也绝不重命名或加前缀会话标题** |
| 🧭 | **跳回会话** | 从读档点一键跳到对话中的那个位置（自动加载历史、锚点高亮）；目标点超出自动加载预算时报告原因而不是无声失败 |
| 🧹 | **有界存储** | 每会话：最新 200 个版本与 200 条读档记录，其中最新 50 条保留文件快照；后台限流清扫负责裁剪其余（日志本体永不裁剪） |

> **受损日志上的回退**不会静默：宿主的严格重放是权威，但单条畸形事件（例如第三方以区间编码写坏的 replace 行）就能毒化整个重放。此时回退降级为镜像重放，把降级与原错误都记入日志，并在返回中标记 `degraded`；若连镜像都无法运行，得到的是结构化的 `replay-failed` 错误，而不是笼统的 `internal`。

## 📦 安装

> **DSH 版本要求：** `>=0.2.2-rc.2 <0.5.0-0`——支持 0.2.2 至 0.4.x 宿主线（0.4 已针对 `0.4.0-alpha.1` 验证），并需 `dsh-log-contract` `^0.3.52` 与 Node `>=20`。

### 1. Profile bundle（推荐）

包内声明了 `dsh.bundle` manifest，因此走官方插件路径安装进任意 profile：

```sh
dsh plugin --profile <name> add dsh-simple-chat-edit
```

> ⚠️ **必须重启。** 安装会写入新文件并重渲染 profile 组合，但运行中的程序**不会热加载** bundle——请退出并重开 **DSH Desktop**（独立 Web 部署则重启 `dsh` 进程）以加载插件。卸载：`dsh plugin --profile <name> remove dsh-simple-chat-edit`（之后同样要重启）。

### 2. 手动安装（无 `dsh` CLI）

用普通文件编辑加 `pnpm` 得到同样结果——即 `dsh plugin add` 替你做的全部步骤：

> **下载的是 ZIP？** 解压到稳定位置（如 `~/plugins/dsh-simple-chat-edit`），然后 `dsh plugin --profile desktop add ~/plugins/dsh-simple-chat-edit`，或按下面步骤操作并把依赖行指向该目录：`"dsh-simple-chat-edit": "file:~/plugins/dsh-simple-chat-edit"`。

1. 打开 profile manifest（默认路径：DSH Desktop 为 `<plugin data home>/profiles/desktop`，独立 Web 为 `<plugin data home>/profiles/web`——其中 `<plugin data home>` 为设置了 `$DSH_HOME` 时的 `$DSH_HOME`，否则为**当前生效的 session base**（`$DSH_HOME` 与 `$DSH_SESSION_BASES` 里配置的 base，回落到 `~/.dsh`）；`~/.dsh/profiles` 只是迁移前的回落路径），把依赖和 bundle 层条目**两样**都加上：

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

    （保留 profile 已有条目，只加这两行 `dsh-simple-chat-edit`。）

2. 在 profile 目录内安装：

    ```sh
    cd "$DSH_HOME/profiles/<name>" && pnpm install   # 或你实际使用的那个 base
    ```

3. 重启 DSH Desktop / `dsh` 进程（见上）。

本地开发时，把依赖指向 checkout 而不是 registry：`"dsh-simple-chat-edit": "file:/path/to/dsh-simple-chat-edit"`——或让 `dsh` 代劳：`dsh plugin --profile <name> add /path/to/dsh-simple-chat-edit`。想在无 release 的情况下用最新提交，可在同一个 `dependencies` 块里用本包 `repository` 字段的仓库 URL 加 git 依赖（pnpm 语法 `"dsh-simple-chat-edit": "github:<owner>/dsh-simple-chat-edit"`），再 `pnpm install`。

### 3. npm 包 + composition（传统方式）

```sh
npm i dsh-simple-chat-edit
```

把本包加入 harness composition（所用 app/deployment 的 `cordis.yml`）：

```yaml
- name: "dsh-simple-chat-edit"
```

客户端半边由包内 `dsh.client` 元数据自动接管，并被打包进 Web client（composition 变化时 client-module 会自动重建）。宿主半边注册同源 HTTP 路由 `/api/plugins/simple-chat-edit/*` 供浏览器 UI 使用。

## 🧠 工作原理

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

1. **宿主核心**（`lib/host-core.js`，零运行时 import）在会话的实时 surface 中定位目标消息，算出 shadow 区间 `[message … last surface node]`，追加一条 body 为**空**的 replacement `assistant/message`——它是一个合法的 surface 节点，推导结果对模型**不产生**任何消息，于是 LLM 上下文就这样被回退。
2. **重发 / 重新生成**额外用（新）提示词调用 `agent.followup(...)`；agent 的下一回合基于回退后的 `session.deriveMessages()` 构造请求。
3. **客户端**（`lib/client.js`）注册：
    - 每条用户消息下方的 `user-actions` 会话节点（重发/删除行，内联编辑器）；删除会把文本回填输入框，
    - `recall-marker` 节点渲染器：一个**纯隐藏注入**行——它自身不渲染任何可见内容，只注入 CSS 把被遮蔽的消息行从消息流里隐藏，让编辑/删除看起来对话真的从分叉点重新开始（视图与模型上下文保持同步；上游插件的可见 marker 提示 UI 是有意去掉的），
    - `conversation.chat.assistant-actions` 条里的 `simple-chat-edit` 入口（删除 / 重新生成），
    - **编辑管理**视图，以及 Plugins → dsh-simple-chat-edit 下的插件页。

> 这里有两个不同的层在起作用：**持久转录**（append-only；旧事件永不被改写或删除）与**模型可见 surface**（由追加的 replacement 事件回退）。所以旧事件仍留在日志里作为审计痕迹——但它们被**同步地从模型上下文与可见会话中移出**，视图永远反映 agent 实际所见。持久化、投影与转录保持一致，因为插件只追加合法、有类型的会话事件。（**撤销删除**——宿主的 `unshadow` 日志手术——是唯一会编辑日志的操作，而且它原位修改、不重编号序列。）

## 收录授权

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

## 🛠️ 开发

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
pnpm install          # 安装开发依赖（esbuild）；Node >= 22.13
pnpm check            # 对发布源码做语法检查（client、index、host-core）
pnpm build            # 由 lib/client.js 重新生成 lib/client.bundle.js
npm pack --dry-run    # 核对将发布的文件清单
```

> ⚠️ **生成文件。** `lib/client.bundle.js` 是由 `lib/client.js` 生成的构建产物——绝不要手改。提交前先跑 `pnpm build`，保证产物与源码一致。
