# Changelog

All notable changes to GemPT are documented here.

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

[1.0.0]: https://github.com/Tesla-SHT/gempt/releases/tag/v1.0.0
[0.11.2]: https://github.com/Tesla-SHT/gempt/releases/tag/v0.11.2
[0.11.1]: https://github.com/Tesla-SHT/gempt/releases/tag/v0.11.1
