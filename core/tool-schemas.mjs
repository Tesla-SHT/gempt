import { WORKLOAD } from './assets.mjs';
import { CLI_CHOICES, VALID_EFFORTS } from './config.mjs';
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
const qualityGateProperties = {
  verify_cmd: { type: 'string' },
  max_verify_retries: { type: 'integer', minimum: 0, maximum: 10 },
  owned_paths: { type: 'array', items: { type: 'string' } },
};
const effortProperties = {
  reasoning_effort: { type: 'string', enum: [...VALID_EFFORTS] },
  effort: { type: 'string', enum: [...VALID_EFFORTS] },
};

export const TOOLS = [
  tool('gpt_run',
    "Start a paired CLI. Use run_command(WaitMsBeforeAsync=500, NotificationTimeoutSeconds=1800) for wait_command. Full: gempt-wait --full <run_id>. workspace='share' isolates edits. Autopilot starts one GPT lead.",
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
      wait_sec: { type: 'number', minimum: 0, maximum: 10, description: 'Inline receipt wait, 0-10s. background skips wait.' },
      background: { type: 'boolean' },
      ...qualityGateProperties,
    }, ['goal']),
  tool('gpt_ask',
    "Consult GPT synchronously. Use tier='chore' for summaries. Autopilot permits short, attachment-free asks.",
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
    'Inspect, steer or interrupt runs. Interrupting a lead reclaims helpers. Panel: sidecar://gempt/gempt_live/',
    {
      action: { type: 'string', enum: ['status', 'steer', 'interrupt', 'reply', 'restart_server'], default: 'status' },
      force: { type: 'boolean', description: 'restart_server with active Codex runs.' },
      full: { type: 'boolean', default: false, description: 'Single-run status: full msg. Compact terminal receipt by default.' },
      run_id: { type: 'string', pattern: '^[0-9a-f]{32}$' },
      session_id: { type: 'string', description: 'Consult session_id.' },
      message: { type: 'string', description: 'Steer text or reply answer.' },
      call_id: { type: 'string', description: 'Reply to pending ask_gemini call.' },
      host_conversation_id: { type: 'string', description: 'Antigravity conversation for status.' },
      scope: { type: 'string', enum: ['session', 'all'], default: 'session' },
    }),
  tool('gpt_swarm',
    'Manage Swarm workers and handoffs in Balanced and Delegate. Autopilot leads use board_swarm and board_join.',
    {
      action: { type: 'string', enum: ['title', 'plan', 'add', 'status', 'model', 'models', 'kill', 'channel'], default: 'status' },
      all: { type: 'boolean' },
      swarm_id: { type: 'string' },
      host_conversation_id: hostConversation,
      cwd: { type: 'string' },
      gemini_family: geminiFamily,
      title: { type: 'string' },
      name: { type: 'string', description: 'Worker name/base: [a-z0-9_-], max 24 chars.' },
      op: { type: 'string', enum: ['create', 'archive', 'subscribe', 'unsubscribe', 'list'] },
      channel: { type: 'string' },
      channels: { type: 'array', items: { type: 'string' } },
      targets: { type: 'array', items: { type: 'string' } },
      topic: { type: 'string' },
      role: { type: 'string', enum: ['worker', 'narrator', 'monitor', 'scout', 'integrator', 'verifier'] },
      fork: { type: 'string' },
      brief: { type: 'string' },
      cli: { type: 'string', enum: [...CLI_CHOICES] },
      model: { type: 'string' },
      tier: { type: 'string' },
      access,
      workspace: { type: 'string', enum: ['inherit', 'share', 'branch'], default: 'inherit',
        description: 'share: git worktree. branch: independent clone.' },
      n: { type: 'integer', minimum: 1, maximum: 32 },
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
      ...qualityGateProperties,
      depends_on: { type: 'array', items: { type: 'string' } },
      ...effortProperties,
    }),
  tool('gpt_board',
    'Shared swarm board. Posts auto-deliver via steer/warm-wake/reply. wait returns zero-poll `gempt-wait --board`. Read exact seqs or read/wait strictly after since.',
    {
      action: { type: 'string', enum: ['post', 'read', 'wait', 'roster'], default: 'read' },
      swarm_id: { type: 'string' },
      host_conversation_id: hostConversation,
      cwd: { type: 'string', description: 'Workspace for swarm lookup.' },
      channel: { type: 'string', description: 'Post/read/wait channel. Read "*" for all.' },
      status: { type: 'boolean' },
      request_id: { type: 'string' },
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
