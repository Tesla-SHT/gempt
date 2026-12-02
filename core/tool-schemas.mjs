import { WORKLOAD } from './assets.mjs';
import { CLI_CHOICES } from './config.mjs';
import { LAUNCHER_TOOLS, LAUNCHER_URI } from './mcp-app.mjs';

function tool(name, description, properties, required) {
  return { name, description, inputSchema: { type: 'object', properties, additionalProperties: false,
    ...(required ? { required } : {}) },
    ...(LAUNCHER_TOOLS.includes(name) ? { _meta: { ui: { resourceUri: LAUNCHER_URI } } } : {}) };
}

export const timeoutSchema = { type: ['number', 'null'], minimum: 0,
  description: 'Seconds excluding waiting_gemini. Omit for config. 0/null: unlimited (default).' };
export const outputTokensSchema = { type: ['integer', 'null'], minimum: 1,
  description: 'Null uses the model limit.' };

const geminiFamily = { ...WORKLOAD.schema.properties.gemini_family,
  description: 'Native or swarm coordinator family (see brief). Omit if unknown. Tier overrides.' };
const hostConversation = { type: 'string', description: 'Antigravity chat ID.' };
const access = { type: 'string', enum: ['change', 'inspect'], default: 'change',
  description: 'change: edit/test. inspect: read-only.' };

export const TOOLS = [
  tool('gpt_run',
    "Run a paired coding CLI. Returns run_id, session_id and wait_command. Execute it via run_command(WaitMsBeforeAsync=500) for a compact receipt. Details: `gempt-wait --full <run_id>`. Use workspace='share' for parallel edits, session_id to resume.",
    {
      goal: { type: 'string', description: 'Objective, constraints and checks.' },
      cwd: { type: 'string', description: 'Required if no host workspace root.' },
      gemini_family: geminiFamily,
      host_conversation_id: hostConversation,
      access,
      workspace: { type: 'string', enum: ['inherit', 'share'], default: 'inherit',
        description: 'share creates/reuses a session-bound git worktree.' },
      cli: { type: 'string', enum: [...CLI_CHOICES] },
      session_id: { type: 'string' },
      title: { type: 'string' },
      tier: { type: 'string', description: 'Codex tier.' },
      timeout_sec: timeoutSchema,
      wait_sec: { type: 'number', minimum: 0, maximum: 10, description: 'Inline terminal receipt wait. Overrides GEMPT_GPT_RUN_SYNC_SEC (default 0). background=true skips wait.' },
      background: { type: 'boolean' },
    }, ['goal']),
  tool('gpt_ask',
    "Ask paired GPT synchronously for reasoning or review. GPT reads file_paths directly. Use tier='chore' for fast, free summaries.",
    {
      goal: { type: 'string' },
      max_output_tokens: outputTokensSchema,
      file_paths: { type: 'array', items: { type: 'string' } },
      cwd: { type: 'string', description: 'Base for relative workspace paths.' },
      gemini_family: geminiFamily,
      host_conversation_id: hostConversation,
      tier: { type: 'string', enum: ['chore', 'sonnet', 'opus', 'fable'], description: 'chore: utility model. Others: legacy.' },
      session_id: { type: 'string', description: 'Resume consult.' },
    }, ['goal']),
  tool('gpt_ctl',
    'Control runs or list status by scope. GemPT panel: sidecar://gempt/gempt_live/',
    {
      action: { type: 'string', enum: ['status', 'steer', 'interrupt', 'reply', 'restart_server'], default: 'status' },
      force: { type: 'boolean', description: 'restart_server with active Codex runs.' },
      full: { type: 'boolean', default: false, description: 'Single-run status: full msg. Compact terminal receipt by default.' },
      run_id: { type: 'string', pattern: '^[0-9a-f]{32}$' },
      message: { type: 'string', description: 'Steer text or reply answer.' },
      call_id: { type: 'string', description: 'Reply to pending ask_gemini call.' },
      host_conversation_id: { type: 'string', description: 'Antigravity conversation for status.' },
      scope: { type: 'string', enum: ['session', 'all'], default: 'session' },
    }),
  tool('gpt_swarm',
    'Shell-free swarm control. Set title, plan goal/threads, add workers, list roster (status), switch a waiting worker (model + reason), or kill a worker.',
    {
      action: { type: 'string', enum: ['title', 'plan', 'add', 'status', 'model', 'models', 'kill', 'channel'], default: 'status' },
      all: { type: 'boolean', description: 'models: all configured tiers/runners.' },
      swarm_id: { type: 'string', description: 'Defaults to host conversation or workspace swarm.' },
      host_conversation_id: hostConversation,
      cwd: { type: 'string' },
      gemini_family: geminiFamily,
      title: { type: 'string' },
      name: { type: 'string', description: 'Worker name/base: [a-z0-9_-], max 24 chars.' },
      op: { type: 'string', enum: ['create', 'archive', 'subscribe', 'unsubscribe', 'list'] },
      channel: { type: 'string' },
      channels: { type: 'array', items: { type: 'string' }, description: 'Initial channel subscriptions.' },
      targets: { type: 'array', items: { type: 'string' }, description: 'Members to (un)subscribe.' },
      topic: { type: 'string' },
      role: { type: 'string', enum: ['worker', 'narrator', 'monitor'] },
      fork: { type: 'string', description: 'Inherit recent context from this member.' },
      brief: { type: 'string', description: 'add: public board assignment.' },
      cli: { type: 'string', enum: [...CLI_CHOICES], description: 'Defaults to execution.default_cli.' },
      model: { type: 'string', description: 'Pin/switch to model ID.' },
      tier: { type: 'string', description: 'Codex tier.' },
      access,
      workspace: { type: 'string', enum: ['inherit', 'share', 'branch'], default: 'inherit',
        description: 'share: git worktree. branch: independent clone.' },
      n: { type: 'integer', minimum: 1, maximum: 32, description: 'add: identical workers named <name>-1..n.' },
      tasks: { description: 'add: task string array for <name>-1..k. plan: object mapping worker names to summaries.' },
      goal: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          line: { type: 'string' },
        },
        additionalProperties: false,
      },
      threads: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            goal: { type: 'string' },
            tasks: { type: 'array', items: { type: 'string' } },
          },
          additionalProperties: true,
        },
      },
      reason: { type: 'string' },
      timeout_sec: timeoutSchema,
    }),
  tool('gpt_board',
    'Shared swarm board. Posts auto-deliver via steer/warm-wake/reply. wait returns zero-poll `gempt-wait --board`. Read exact seqs or read/wait strictly after since.',
    {
      action: { type: 'string', enum: ['post', 'read', 'wait', 'roster'], default: 'read' },
      swarm_id: { type: 'string' },
      host_conversation_id: hostConversation,
      cwd: { type: 'string', description: 'Workspace for swarm lookup.' },
      channel: { type: 'string', description: 'Post/read/wait channel. Read "*" for all.' },
      status: { type: 'boolean', description: 'Read member status table.' },
      request_id: { type: 'string', description: 'Reuse when retrying a post.' },
      from: { type: 'string', description: 'coordinator (default), human or worker.' },
      kind: { type: 'string', enum: ['message', 'brief', 'question', 'summary', 'system', 'error'],
        description: 'Default: message.' },
      text: { type: 'string' },
      since: { type: 'integer', minimum: 0 },
      seqs: { type: 'array', items: { type: 'integer' } },
      limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Default: 20.' },
      mentions_only: { type: 'boolean', default: true, description: 'wait: false adds --all-messages.' },
      reply_to_seq: { type: 'integer' },
    }),
];
