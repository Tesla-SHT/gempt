---
name: gempt-workflow
description: Write and run dynamic programmable cross-harness workflow scripts via `gpt_swarm(action="workflow")` or `gempt workflow run`: orchestrate Codex, Claude Code, Gemini CLI, OpenCode, Pi, and Magpie models with `phase`, `log`, `harness`/`agent`, `ask`, `parallel`, `pipeline`, `handoff`, `merge`, `git`, and `trajectory`. Use when the orchestration logic itself is code (loops, ping-pong reviews, multi-harness races, conditional failover, or staged fan-out) instead of a fixed hardcoded pipeline.
---

# Dynamic Cross-Harness Workflows (`gempt-workflow`)

Instead of locking into a hardcoded collaboration template, write a short async JS script (inline `script` or `script_path`) and run it via:

- **MCP**: `gpt_swarm(action="workflow", script="...", description="...", args={...}, cwd="...", wait_sec=0..10)`
- **CLI**: `gempt workflow run <script.mjs> --cwd <dir> --args-json '{"..."}' --description "..." [--wait]`

Top-level `await` is supported with zero imports. All primitives are injected into the script scope.
When the workflow takes longer than `wait_sec`, it returns `{ run_id, wait_command }` — wait for completion using `run_command(CommandLine=wait_command, WaitMsBeforeAsync=500, NotificationTimeoutSeconds=1800)`.

## Primitives

| Primitive | Behavior |
| :--- | :--- |
| `phase(name)` | Starts a named phase; logs and harness runs group under it in the GemPT sidecar UI. |
| `log(...args)` | Appends a structured line to `Logs:` and live UI. |
| `print(...args)` / `console.log(...)` | Writes to the workflow `Output:` section. |
| `harness(spec)` / `agent(spec)` | Defines a cross-harness worker (`cli`: `'codex' \| 'claude' \| 'gemini' \| 'opencode' \| 'pi' \| ...`, `model`, `effort`, `role`, `workspace`: `'inherit' \| 'share'`, `access`: `'change' \| 'inspect'`, `prompt`, `schema`, `verify_cmd`, `owned_paths`, `cwd`). Lazy: nothing runs until awaited or called. |
| `ask(spec, schema?)` | Fast synchronous consult or multi-model consultation (`mode: 'consult' \| 'consensus' \| 'challenge' \| 'codereview'`, `models`, `tier`, `file_paths`, `schema`). |
| `parallel(items, fn?)` | Runs all items concurrently and returns results in item order. **Fail-fast**: if one fails, sibling runs in that `parallel()` scope are automatically interrupted. |
| `pipeline(items, fn)` | Runs `fn(item, index)` sequentially and returns results in item order. |
| `handoff(fromNode, opts?)` | Builds a branch-resilient `HandoffPacket` (with per-file Git blob-hash validation) to transfer work cleanly to a different CLI harness. |
| `git.diff(target?)` / `git.status(target?)` | Reads real diff/status from a harness worktree or primary repo. |
| `merge(target, { verify_cmd, three_way, keep })` | Creates a rollback-safe checkpoint, applies the worktree into `CWD`, runs optional `verify_cmd`, and rolls back automatically on verification failure. |
| `trajectory({ last, types, tools })` | Reads prior host conversation steps recorded before the workflow started. |

Globals: `args`, `CWD`, `WORKFLOW_ID`, `CONVERSATION_ID`, `WORKSPACES`.

## Single-Use vs Stateful Multi-Turn Harnesses

- **Single-use**: `const files = await harness({ cli: 'gemini', access: 'inspect', prompt: 'List files', schema: { type: 'array', items: { type: 'string' } } });`
- **Stateful multi-turn** (keeps `session_id` and isolated `worktree` across turns):
  ```js
  const coder = harness({ cli: 'codex', role: 'Builder', workspace: 'share' });
  await coder.run('Implement the fix');
  await coder.run('Address reviewer blockers');
  ```
- Ephemeral `'share'` worktrees are automatically cleaned up when the workflow finishes (or on `await coder.close()`), unless `coder.keep()` or `merge(coder, { keep: true })` is called.

## Structured `schema` Enforcement

Pass any JSON Schema object (or JSON string) as `schema`:
- **Codex (`app-server`)**: enforces natively via `turn/start.outputSchema`.
- **Claude Code**: enforces natively via `--json-schema` when supported by the installed CLI.
- **All other CLIs / fallback**: injects a `<gempt_result_json>` contract, validates the parsed result, and runs 1 hot-session `repair` turn on the same `session_id` if malformed.

## Patterns You Can Compose Dynamically

### 1. Dual-Harness Critique + Ping-Pong Convergence
```js
phase('Plan & Critique');
const [planA, planB] = await parallel([
  harness({ cli: 'codex', access: 'inspect', prompt: 'Draft refactor plan', schema: { type: 'string' } }),
  harness({ cli: 'claude', access: 'inspect', prompt: 'Draft refactor plan', schema: { type: 'string' } }),
]);
const plan = await ask({ goal: `Synthesize the strongest plan:\nA:\n${planA}\nB:\n${planB}` });

phase('Implement & Review Loop');
const coder = harness({ cli: 'codex', role: 'Builder', workspace: 'share' });
await coder.run(`Implement:\n${plan}`);
const reviewer = harness({ cli: 'claude', role: 'Reviewer', access: 'inspect', cwd: coder.worktree });

for (let round = 1; round <= 3; round++) {
  const verdict = await reviewer.run(`Adversarially review:\n${git.diff(coder)}`, {
    type: 'object',
    properties: { approved: { type: 'boolean' }, blockers: { type: 'array', items: { type: 'string' } } },
    required: ['approved', 'blockers'],
  });
  log(`Round ${round}: approved=${verdict.approved}, blockers=${verdict.blockers.length}`);
  if (verdict.approved) break;
  await coder.run(`Fix blockers:\n${verdict.blockers.join('\n')}`);
}
await merge(coder, { verify_cmd: 'npm test' });
```

### 2. Cross-Harness Failover Handoff
```js
const primary = harness({ cli: 'codex', workspace: 'share' });
try {
  await primary.run('Refactor auth middleware');
  await merge(primary, { verify_cmd: 'npm test' });
} catch (err) {
  log(`Primary failed (${err.message}); handing off to Claude in same worktree`);
  const backup = harness({ cli: 'claude', cwd: primary.worktree });
  await backup.run(`Take over and finish:\n${handoff(primary, { reason: err.message })}`);
  await merge(primary, { verify_cmd: 'npm test' });
}
```
