# GemPT — Antigravity Plugin (v0.11.2)

GemPT lets Gemini in Antigravity consult GPT models (`gpt_ask`), delegate repository inspection and coding tasks to Codex (`gpt_run`), and monitor or steer live runs in the **GemPT** side pane (`gpt_ctl`), routed through your local [Magpie](https://github.com/yetone/magpie) gateway.

Use **Plugins → GemPT** in Magpie to pair Hydrogen, Neon, and Carbon with any model listed by your Magpie gateway and set work split, concurrency, reasoning effort, and execution permissions. Single tasks and workers share the conversation’s Swarm workbench. Manual AGY `/swarm` workers can run `gempt run` under the same work split.

Work split targets GPT’s share of fresh tokens (uncached input + output). `gemini` (0%) blocks new dispatches and worker wakes. `assist` (~15%, band 10–20%) allows consultations and one `gpt_run(access="inspect", workspace="inherit")` per user turn. `balanced` (~50%, band 45–55%) allows two workspace reads, searches or listings and one non-metadata command per turn. GPT handles source edits. `delegate` (80% or more) assigns all workspace discovery, writes (including docs and config), and non-metadata commands to GPT. Bundle investigation, changes, and verification into one assignment and use `@peer [handoff]` for worker-to-worker reviews. Media, external skills, Antigravity brain artifacts and GemPT commands remain exempt. In balanced and delegate modes, users can override Gemini’s local gates for a turn with `自己改`, `自己查` or `自己跑`.

Work split controls when Gemini delegates and which tools it can use directly. The independent `routing_policy.concurrency` setting controls active GPT worker caps and helper depth (`max_depth`). `solo` allows 1 active worker and depth 0. `auto` (the default) allows 3 active workers and depth 1. Use 0–1 for localized work and 2–3 for parallelizable or high-risk work. `parallel` allows 6 active workers and depth 1. Proactively assign 2–4 workers for work that can proceed independently. An explicit request such as “use parallel workers” lifts the configured active worker cap for that turn and permits one level of helpers in `solo`.

Use synchronous `gpt_ask(file_paths)` for review of 1–5 known files. Give a localized change to `gpt_run` or one Swarm worker. For multi-worker assignments, use direct `@peer [handoff]` posts through `gpt_board` to complete verification and rework. Run `gpt_run`'s `wait_command` via `run_command(WaitMsBeforeAsync=500, NotificationTimeoutSeconds=1800)`. Use `600` for `--board`.

Generated wait commands use `gempt-wait --compact`. They include the final report, command exit codes, changed files and error tails. Running `gempt-wait RUN_ID` without the flag returns the full receipt. For a CLI inspection in assist mode, supply `--host CONVERSATION_ID` when the current workspace has no host binding.

## Prerequisites

1. **Node.js `>= 20.11.0`** available on `PATH`.
2. **Magpie `>= 0.1.1340`** running locally (default `http://127.0.0.1:3425`) with a signed-in ChatGPT/Codex subscription (or API fallback configured).
3. **Magpie-side GemPT plugin** installed — search for **GemPT** in the Magpie Plugin Marketplace or run `magpie plugin add github:Tesla-SHT/gempt#v0.11.2` (`gempt` is not yet published on the npm registry) — and **Codex CLI** (`@openai/codex`) installed if you use `gpt_run` for repository execution.
4. **Git** on `PATH` if you use `workspace="share"` for parallel isolated worktrees.

## Install & Upgrade

- **Magpie side**: install or update **GemPT** from the Magpie Plugin Marketplace, or run `magpie plugin add github:Tesla-SHT/gempt#v0.11.2`.
- **Antigravity side**: run `npx --yes github:Tesla-SHT/gempt#v0.11.2 install-agy` (or build a portable bundle locally with `npm run build:agy-plugin`).

## What This Bundle Includes

- **MCP Server (`gempt_gempt`)**: `gpt_run`, `gpt_ask`, `gpt_ctl`, `gpt_swarm`, and `gpt_board`. Open [GemPT](sidecar://gempt/gempt_live/) in Antigravity to switch between Live, Overview (including settings), Requests, and Sessions.
- **Slash Skills**: `/gempt` for orchestration and `/gempt-chore` for summaries and other utility consultations.
- **Work-Split Hooks & Rules**: `hooks.json` (`SessionStart`, `PreInvocation`, `PreToolUse`) and `rules/AGENTS.md`.
  > **Note:** `rules/AGENTS.md` remains active for Antigravity conversations whenever this plugin is enabled. Disable the plugin in Customizations to turn it off.

## Security & Permissions

- `gpt_run(access="inspect")` runs read-only and rejects `workspace="share"`.
- `gpt_run(access="change")` uses the Codex sandbox configured in `~/.config/gempt/config.json` (default `workspace-write`) and may optionally be bounded with `GEMPT_WORKSPACE_ROOT`.
- Full documentation, English/Chinese quick starts, upgrade/uninstall steps, and third-party license notices (`THIRD_PARTY_LICENSES.txt`) are available in the [GemPT repository](https://github.com/Tesla-SHT/gempt).
