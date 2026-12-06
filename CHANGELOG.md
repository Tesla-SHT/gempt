# Changelog

All notable changes to GemPT are documented here.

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

[1.0.1]: https://github.com/Tesla-SHT/gempt/releases/tag/v1.0.1
[1.0.0]: https://github.com/Tesla-SHT/gempt/releases/tag/v1.0.0
[0.11.2]: https://github.com/Tesla-SHT/gempt/releases/tag/v0.11.2
[0.11.1]: https://github.com/Tesla-SHT/gempt/releases/tag/v0.11.1
