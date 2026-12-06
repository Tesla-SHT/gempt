# Changelog

All notable changes to GemPT are documented here.

## [1.0.2] - 2026-12-06

### 全 CLI 最新版本实机对齐与新特性支持

完成本机 11 个最新官方 CLI（`codex 0.174.0`、`opencode v2.4.5`、`claude 2.1.337`、`gemini 0.72.0`、`pi 0.73.1`、`step 0.1.9`、`kilo 7.8.40`、`kimi 2.9.0`、`copilot 1.0.121`、`cursor 2026.12.04`、`qoder 1.1.106`）端到端实机试用，并一次性补齐暴露出的协议断层与新版特性：

- **OpenCode v2.4.5（`@opencode/cli`）完整双版本兼容**：
  - 自动探测 v1（`/global/health`）与 v2（`/openapi.json` / `/api/session` JSON，防 SPA HTML 假阳性），并自动为本地 `opencode serve` 生成 Basic Auth 密码；
  - 完整适配 v2 `/api/session`、`/api/session/:id/prompt`（`delivery: "steer"`）、`/api/session/:id/interrupt`、`/api/session/:id/permission/:req/reply`、`DELETE /api/session/:id/form/:id`、`/api/event`（`session.text.delta` / `session.usage.updated` / `session.execution.succeeded` 等）及 `v2PermissionRules`；
  - 更新 `installHint` 为 `npm install -g @opencode/cli`，并在能力探测支持时自动开启 `--pure` / `--standalone`；真机实测 `opencode v2.4.5` 冷启 `967ms`、热池复用 **`54ms`**。
- **Claude Code `2.1.337` 最新特性接入**：
  - `danger-full-access` 在非 root 环境自动映射 `--permission-mode bypassPermissions`；
  - 能力探测后自动开启 `--permission-prompts none`（非交互永不弹死权限窗）、`--exclude-dynamic-system-prompt-sections`（提升跨任务 Prompt Cache 命中率）、`--forward-subagent-text`（透传内部子代理输出）与 `--no-chrome`；真机实测全链路 **`416ms`**。
- **Gemini CLI `0.72.0` 信任目录修复**：默认注入 `GEMINI_CLI_TRUST_WORKSPACE=true`，根治新版 headless 模式下未信任目录直接退出码 1 的问题（真机实测 **`1,470ms`** PASS）。
- **Pi `0.73.1` RPC 输出去重**：追踪当前活跃 `activeMessageId`，根治无 `message.id` 的 `message_update` 帧导致正文重复拼接 6 次的问题（真机实测 **`1,247ms`** 零重复 PASS）。
- **声明式 CLI 最新版参数对齐**：
  - **Kilo Code `7.8.40`**：探测 `run --format json` 新架构并补全 `data.part.text` / `data.part.tokens` 解析，已真机端到端 PASS；
  - **Kimi Code `2.9.0`**：更新安装提示为官方脚本，适配 `-p <prompt>` / `-S <id>`，修复首轮传不存在 UUID 报 session not found 及 `--prompt` 与 `--auto` 冲突；
  - **Copilot `1.0.121`**：补全 `-p`、`--trust-folder`、`--allow-all`、`--no-auto-update` 与官方 BYOK 环境变量（`COPILOT_PROVIDER_*`）；
  - **Cursor `2026.12.04`**：补全 `CURSOR_API_ENDPOINT`、`--stream-partial-output`、`--trust`、`--force`；
  - **Qoder `1.1.106`**：补全 `--reasoning-effort` 与 `accept_edits` / `bypass_permissions` 权限模式映射。

### Upgrade / 升级

```bash
magpie plugin add github:Tesla-SHT/gempt#v1.0.2
npx --yes github:Tesla-SHT/gempt#v1.0.2 install-agy
```

## [1.0.1] - 2026-12-06

### 修复与优化（OpenCode CLI & Claude Code CLI 响应性根治）

- **OpenCode 权限死锁根治（P0）**：为全部沙箱模式（`read-only` / `workspace-write` / `danger-full-access`）生成完整显式 headless 权限表；修复嵌套权限对象（如 `skill: { '*': 'deny' }`）未展开导致真实 `opencode 1.19.6` `POST /session` 返回 `400 BadRequest` 的问题；SSE 解析接管 `permission.asked` / `question.asked`，按策略自动通过 `/permission/:id` 与 `/question/:id/reject` 应答，杜绝非交互无限挂死。
- **OpenCode 常驻共享 Server Pool（P1）**：未显式指定 `OPENCODE_SERVER_URL` 时，按 `(binary, cwd, config, env)` 指纹分片跨轮复用热 `opencode serve` 进程（带 idle TTL 自动回收、运行期进程退出秒级感知、共享 server 中断不误杀）；实测真实 `opencode 1.19.6` 二次请求端到端耗时由 **2,173ms 降至 42ms**。
- **OpenCode fallback 结构化错误透出（P2）**：`opencode run --format json` 完整解析 `type: "error"` 事件，在 `stderr` 为空时仍透出精确错误名与详情。
- **Claude Code 逐字流式输出（P1）**：能力探测后自动启用 `--include-partial-messages`，监听 `message_start` 与 `content_block_delta` 实时推送 `text_delta`，过滤 `input_json_delta` 防止工具 JSON 污染正文，并在最终 `assistant` 帧按消息 ID 精确去重。
- **Claude Code 无关 MCP 启动隔离（P1）**：默认启用 `--strict-mcp-config` 仅注入必需的 `gempt_board` MCP（可通过 `GEMPT_CLAUDE_INHERIT_MCP=1` 放开继承），消除拉起无关用户 MCP 带来的冷启动拖慢（真机实测 `Claude Code 2.1.332` 全链路 **469ms**）。

### Upgrade / 升级

```bash
magpie plugin add github:Tesla-SHT/gempt#v1.0.1
npx --yes github:Tesla-SHT/gempt#v1.0.1 install-agy
```

## [1.0.0] - 2026-12-06

### 本版亮点

- **六档比例分工与四层 Autopilot 编排**：新增 `copilot` 档位，按 GPT 未缓存输入与输出占比在 `gemini` / `assist` / `copilot` / `balanced` / `delegate` / `autopilot` 间分配工作。`Human → Gemini → GPT Lead → GPT Workers` 支持 `board_join`、子任务等待、回执与用量沿血缘汇总，父任务退出或中止时回收活动子任务；侧栏展示父子层级。
- **按会话路由与托管实例隔离**：会话级路由策略和命名预设避免不同会话互相污染；托管 Codex Desktop/CLI 实例相互隔离，并回收不兼容的 `app-server`。
- **可插拔 CLI 与双向控制**：Pi / Step RPC runners 接入统一 registry；Claude 支持 duplex steering，Gemini 支持 Board MCP。统一恢复、状态、中止与回复语义。
- **核心架构与存储 overhaul**：引入 SQLite 索引运行仓库，修复并发与竞态、消息板投递、索引持久化和中断回收语义；拆分 UI 与工具模块。
- **Evolution Round 套件**：验证门禁与 `owned_paths`、DAG `depends_on` 编排、ACP / stdio-duplex 传输、熔断器、死运行 / zombie 回收、fresh-cache v2，以及概览页状态计数、历史折叠与告警重构。
- **R1–R8 性能与缓存自改进**：双侧提示缓存键共享、热会话复用、runner 探测短路与能力缓存、窗口化 Token 占比视图、批量等待、零污染动态元数据及更紧凑的等待回执。
- **工程硬化**：隔离零失败测试套件、HTTP E2E、生成资产 lint、bundle 守卫与 `npm run typecheck`。

### Upgrade / 升级

```bash
magpie plugin add github:Tesla-SHT/gempt#v1.0.0
npx --yes github:Tesla-SHT/gempt#v1.0.0 install-agy
```

## [0.11.2] - 2026-12-01

- Per-conversation routing profiles and named presets.
- Codex Desktop/CLI compatibility and managed instance isolation.

## [0.11.1] - 2026-12-01

- Four two-way hard-gated work-split modes and 11 pluggable execution CLIs.
- Native thread forks, isolated Git worktrees, Board handoffs, and the unified Swarm / Hive workbench.

[1.0.2]: https://github.com/Tesla-SHT/gempt/releases/tag/v1.0.2
[1.0.1]: https://github.com/Tesla-SHT/gempt/releases/tag/v1.0.1
[1.0.0]: https://github.com/Tesla-SHT/gempt/releases/tag/v1.0.0
[0.11.2]: https://github.com/Tesla-SHT/gempt/releases/tag/v0.11.2
[0.11.1]: https://github.com/Tesla-SHT/gempt/releases/tag/v0.11.1
