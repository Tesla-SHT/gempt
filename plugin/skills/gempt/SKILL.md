---
name: gempt
description: >-
  Orchestrate GPT/Codex from Antigravity via Gemini family pairings and a free utility channel.
  Use when configuring gempt, deciding whether to delegate reasoning or coding to GPT/Codex,
  drafting structured Gemini-to-GPT task packets, steering multi-turn GPT/Codex sessions, or
  translating dense Astra/Sol outputs for the user.
---

# gempt — Gemini × GPT 协作编排手册

GemPT v1.0.2 使用 Node.js（`>= 22.13.0`）。Antigravity 的 `gempt_gempt` MCP 提供 `gpt_swarm`、`gpt_board`、`gpt_run`、`gpt_ask`、`gpt_ctl`，支持 11 种可插拔执行 CLI（`codex` / `opencode` / `claude` / `gemini` / `pi` / `cursor` / `kimi` / `grok` / `kilo` / `copilot` / `qoder`）以及按 Hydrogen、Neon、Carbon 家族配对 Magpie 模型。

> 启用本插件时，`rules/AGENTS.md` 会常驻生效。Magpie 面板的 6 档工作分工控制工作区预算、编排权与原生子代理策略。并发模式 `routing_policy.concurrency` 控制 Swarm 活动工位数和助手深度。

按并发模式和任务范围选工位。Gemini 澄清目标、核对返回的证据，并向用户简报结果。

---

## 1. 首次配置

运行 `gempt discover` 检查 Magpie 网关、可用模型和执行 CLI，再用 `gempt init` 保存配置、`gempt status` 验证。在 Magpie 的 **Plugins → GemPT → 概览** 中设置工作分工、并发模式、模型配对、思考强度与执行权限。连接与高级设置可测试网关并设置超时。

## 2. 工具选择与思考强度

### 模式选择

在 assist 下，摸清大仓、跨 2–3 个以上文件追调用链、翻长日志/账本或做纯只读审查时优先交给 GPT，使用单个 `gpt_run(access="inspect", workspace="inherit")`。在 copilot、balanced、delegate、autopilot 下，交给 GPT 编辑文件或运行测试的任务使用 `gpt_run(access="change", workspace="inherit")`，让一个工位完成勘查、修改与验证。已知 1–5 个文件的纯只读审查用同步 `gpt_ask(file_paths)`，只回传紧凑结论与文件行号。四层全权档把工作区审查交给单个 `inspect` 老大，只保留无附件短咨询。

| 并发模式 | 活动工位上限 | `max_depth` | 派单方式 |
| :--- | :--- | :--- | :--- |
| `solo` | 1 | 0 | 用 `gpt_run` 或单个 `gpt_swarm` 工位合并勘查、修改和测试。 |
| `auto`（默认） | 3 | 1 | 默认一个工位在同一线程勘查、修改、跑测试，复用热缓存。仅在独立模块可并行或高风险需独立复核时拆 2–3 个工位。 |
| `parallel` | 6 | 1 | 可独立推进的工作按文件或领域分出 2–4 个工位。协同分工与执行托管中，Gemini 可直接用 `gpt_swarm`。四层全权由老大用 `board_swarm` 派工。 |

`max_depth` 为 1 时工位可再加一层助手。用户明确要求「请并行开多个工位」时，本轮可超出配置的活动工位上限，`solo` 也可加一层助手。下一轮恢复配置的限制。

用 `gpt_ctl` 的 `status`、`steer`、`interrupt`、`reply` 控制现有任务，或在侧边栏查看执行流。[打开 GemPT](sidecar://gempt/gempt_live/)

派单时按所需能力选 `access`。只有预期不编辑文件、不运行测试的纯只读调查使用 `access="inspect"`（禁止配 `workspace="share"`）。balanced、delegate、autopilot 下可能编辑文件或运行测试/命令的任务使用 `gpt_run(access="change", workspace="inherit")`，多路并发写入同一 Git 仓库时使用 `access="change"` + `workspace="share"`（基于已提交 `HEAD` 检出，工作区未提交改动不会随行）。

### Coordinator 防误操作护栏

- **按范围扩编。** 先选能完成目标的最小工位数，明确每个工位负责的文件或领域。职责名称可帮助识别工位，任务单应写清交付、约束和验收。勿拆成 `cat` / `ls` 等命令中转。
- **按风险复核。** 协同分工与执行托管默认同工位读改验到底，以复用线程内缓存（命中目标 96%+）。高风险需独立 `verifier` 时，用 `@peer [handoff]` 交接，发现问题直接交回原作者。
- **交接只写证据。** 给出变更路径、验收命令与结果、剩余风险，用 `#seq` 引用已有上下文。避免长篇复述随工位数成倍放大输出，Gemini 最后向用户汇报结论和必要证据。

### 6 档工作分工

- **关闭 GemPT（`gemini`，0%）**。Gemini 和原生子代理处理任务。现有 GPT 任务可查看或中止。
- **轻量协助（`assist`，约 15%，10–20%）**。Gemini 自由读写和运行命令。GPT 可咨询，每回合另有一次 `inspect` + `inherit`。
- **双写协编（`copilot`，约 35%，25–40%）**。Gemini 继续组织任务，保留写入与原生子代理。GPT 可以接手重探索、大块改动或验证，Gemini 读取和命令预算随份额调整。
- **协同分工（`balanced`，约 50%，45–55%）**。共享编排。Gemini 每轮基准两次定点读取、一条非元数据命令和一次通用原生子代理操作。GPT 负责工作区写入。
- **执行托管（`delegate`，约 80%，75–85%）**。共享编排。GPT 负责探查、写入和非元数据命令，Gemini 仍可直接管理多工位。
- **四层全权（`autopilot`，约 92%，90% 以上）**。人类通过 Gemini 单点对接一个 GPT 老大。老大自己完成紧凑任务，必要时通过 `board_swarm(action="add")` 派独立工位，用 `board_join` 或 `gempt-wait --children <run_id>` 等齐并核验。Gemini 保留短咨询和宿主验收。

`browser` 与 `image-generator` 始终可用。执行托管与四层全权的其余原生子代理关闭。用户明示 `自己改`、`自己查`、`自己跑` 或 `skip GemPT` 时，解除本回合的相关门控。比率按未缓存输入加输出计算。

手下归入根任务的会话和用量，继承父工位权限与沙箱。`solo`、`auto`、`parallel` 分别允许 1/3/6 个活跃工位与 0/1/1 层手下，唤醒同样检查配额。父任务退出或中止时回收活动手下。

### Gemini 配对与思考强度

调用 `gpt_ask` 或 `gpt_run` 时沿用当前 Gemini 家族。已知时可传 `gemini_family`。回执记录 `paired:<family>`、实际模型和思考强度。日志提纯、摘要与粗分类使用 `/gempt-chore`，由 `gpt_ask(tier="chore")` 调用高速模型。

- **思考强度纪律（默认开启「智能」`auto_effort: true`）**：
  1. **默认智能定档 + 模型安全边界**：新配置默认开启 `auto_effort`（页面「智能」），首轮按任务风险在 `low..xhigh` 间自动确定，并受内置及自定义 `routing_policy.model_effort_profiles` 约束（例如 `step/*`、`stepthesis/*` 自动封顶 `high`，避免 `xhigh` 过思考/退化；`astra` 保底 `high`）；`resume` 续跑锁定原强度，严禁中途加码。
  2. **失败升级必开新线程**：首轮失败、超时或未验证通过时，省略 `session_id` 重开线程，可显式传 `effort` 调整档位。
  3. **禁用 `ultra` 与高强度子代理扇出**：默认配置与自动定档最高止步 `xhigh`，避免并发高思考导致配额雪崩。
- **模型思考强度调研与实践校准**：
  1. **首遇/换模先调研**：看到会话启动横幅中的配对模型（`model=...`）属于新模型或尚未校准的模型时，先简短调研其支持的思考强度枚举、官方/社区推荐档位，以及高档位是否容易过思考、空输出或指令遵循退化。
  2. **按档派单、实践中验证**：默认走「智能」定档（或在有明确依据时对新线程传 `effort`），结合回执中的 `tokens_per_sec`、`reasoning_tokens`、命令失败率、耗时与成稿质量实测对比不同档位表现。
  3. **发现退化即调档并沉淀**：若实测某模型在高档位反而不如低一档（如 `step` 在 `xhigh` 易退化而 `high` 更稳），立即在新线程降档，并将校准结论写入 `routing_policy.model_effort_profiles`（或记忆）供后续自动生效。

固定强度保存在 `routing_policy.mcp_effort`。Astra 至少用 `medium`。

---

## 3. Gemini → GPT Task Packet Protocol（给 GPT 下任务单规范）

调用工具时把已知背景、约束、验收命令和回报格式写进 `goal`。支持咨询附件的档位可用 `file_paths` 附上要审阅的文件。执行时提供 `cwd` 与 `access`，并发改写同一 Git 仓库时用 `access="change"` + `workspace="share"`。

给出已核实的路径、符号和报错，明确哪些接口必须保留。执行任务可在目标中给出独立的测试命令，例如 `node --test tests/test_core_node.mjs`，并要求回报实际结果和剩余风险。

详细好坏示例见 [task-packet-examples.md](./references/task-packet-examples.md)。

---

### 会话 Swarm

普通 `gpt_run` 和 `gpt_swarm` 共用会话工作台。Autopilot 老大使用专属工作台，侧栏展示父子工位和根任务用量。单工位显示任务卡；增加工位、收到消息或需要回复时自动展开。

- 协同分工与执行托管可直接用 `gpt_swarm(action="title"|"plan"|"add"|"status"|"model"|"kill", cli?, ...)` 规划与拉起多 CLI 工位（不消耗 AGY 原生外壳 token），并行写入用 `workspace="share"` 自动创建 worktree。
- 用 `gpt_board(action="post"|"read"|"wait"|"roster")` 在共享 SQLite 消息板上协同与自动唤醒。通过 `run_command(WaitMsBeforeAsync=500, NotificationTimeoutSeconds=600)` 执行返回的 `gempt-wait --board <swarm_id>`。
- 可通过 `cli` 参数或控制台 `execution.default_cli` 选择 `auto`（按模型亲和匹配已安装 CLI）或任意 11 种受支持 CLI。当 `execution.default_cli` 锁定为具体 CLI（非 `auto`）时，禁止传不同 `cli` 私自换壳，遇到 CLI 报错立即停下向人类汇报。
- **角色工位（按需启用）**：
  - `role="monitor"`（如 `gpt_swarm(action="add", name="monitor", role="monitor", brief="watch stalls")`）：零 LLM 进程，由守护循环每 3 分钟及发帖后巡检停摆并在消息板 `@target [stall]` 提醒唤醒。
  - `role="narrator"`（如 `gpt_swarm(action="add", name="narrator", role="narrator", brief="maintain overview")`）：只读工位，监听消息板并调用 `board_publish_view` 持续更新侧栏 Overview 卡片。
- **消息板与模式边界**：
  - 显式 Swarm 工位与 Autopilot 老大接入 GemPT SQLite 消息板。`codex` / `claude` / `opencode` 支持原生板工具，其余 CLI 可携带本轮身份使用 `gempt board` 发帖、等齐和管理自己的手下。
  - 原生 AGY `/swarm`（`board.jsonl`）与 GemPT（`swarm.sqlite`）各自独立、不跨侧唤醒，侧栏混合视图为只读投影。
- **提示词缓存纪律（对齐原生 Swarm）**：
  - **热上下文分叉**：新工位需继承某成员已读代码与推理时传 `fork="<member>"`（同 CLI/模型下 Codex 走原生 `thread/fork`、Claude 走 `--resume --fork-session`，其余场景自动回退板贴摘要）。
  - 仅在并行 fork 多 worktree 时前置短只读 `scout`（`workspace="inherit"`），再以 `fork="scout"` 派出 `access="change", workspace="share"` 的原生分叉。父线程超过 120k token 时优先摘要交接。
  - **同批同模型与共享前缀**：同批 `n` 副本或 `tasks` 分片默认沿用同一配对模型、把公共上下文写进共享 `brief`（引擎会自动把静态协议与共享 `brief` 前置、把工位身份与个人切片后置）；仅配额耗尽或用户指定时用 `action="model"` 原地切换。
  - **克制唤醒与引用**：`@name` 是唤醒门铃而非 CC（点对点交接勿顺手 `@coordinator`），旧帖一律用 `#seq` 引用勿复制粘贴；多领域并行时用 `action="channel"` 分区保持 `main` 安静。
  - **`gpt_ask` 文件前缀复用**：同一批 `file_paths` 会前置到 `Goal` 之前（Responses 路径附带确定性 `prompt_cache_key`），多次审阅同一组文件时保持 `file_paths` 集合稳定可提高前缀命中率。

手动使用 AGY `/swarm` 时，工位沿用相同工作分工。在工位中执行 `gempt run --cwd "$PWD" --workspace inherit --host <coordinator_id> --title <name> --goal -`，随后运行返回的 `wait_command`。

## 4. AI-to-AI Steering & Review Loop（内部纠偏闭环）

1. `gpt_run` 的 `wait_command` 原样通过 `run_command(WaitMsBeforeAsync=500, NotificationTimeoutSeconds=1800)` 后台等待唤醒，`--board` 按上节等待。等待心跳在 stderr，stdout 返回 JSON。等待结果给出 `reply_command` 时，替换 `<answer>` 并执行，再运行等待命令。工具回复可用 `gempt reply-tool RUN_ID CALL_ID "答复"`、`gempt reply-tool RUN_ID CALL_ID --text "答复"`（`--message` 同义），或用 `-` 从 stdin 读取原文。只有一个待回复工具调用时可省略 `CALL_ID`，使用 `gempt reply-tool RUN_ID --text "答复"`。也可用 `gpt_ctl` 的 `action="reply"` 接续原回合。
   - 核对实际文件、命令和结果。证据不足时安排有针对性的独立复核。
2. **发现漏项、逻辑漏洞或测试未过**：
   - 不要把半成品甩给人类；带着具体技术证据和返回的 `session_id` 继续追问/返工。
   - **硬上限**：同一子任务内部 AI-to-AI 拉扯不超过配置中的 `max_internal_rounds`（默认 3 轮）。超过上限仍未收敛，或出现需要产品/架构拍板的取舍、破坏性操作、渠道报错/额度耗尽，立即停下向人类汇报。

---

## 5. Human-Friendly Handoff（向人类翻译汇报）

向用户汇报时：
- **先给结论**（做成了什么 / 发现什么根因），用人话讲清影响。
- **附实测证据**（改了哪些文件、跑了什么命令、通过情况，以及本次使用了哪个 `tier` / 实际模型）。
- **隐藏或翻译生涩细节**：把长篇底层推演浓缩成 2~5 条可操作要点；只有用户追问底层证明或需要做架构抉择时才展开细节。
