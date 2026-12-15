import { TOOLS } from '../../../core/tool-schemas.mjs';
import { resolveConfigPath, resolveSessionsDir } from '../backend.mjs';

export function isExecEnabled(options = /** @type {Record<string, any>} */ ({}), env = process.env) {
  return options?.exec === true || String(env?.GEMPT_MAGPIE_TOOLS_EXEC || '') === '1';
}

export function callingAgent(callCtx) {
  const raw = callCtx?.agent;
  return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 40) : '';
}

export function createGemptTools({ options = /** @type {Record<string, any>} */ ({}), env = process.env, ...host } = /** @type {Record<string, any>} */ ({})) {
  return Object.fromEntries(TOOLS.filter(({ name }) => name.startsWith('gpt_')).map((tool) => {
    const { name, description, inputSchema } = tool;
    const key = name.slice(4);
    return [key, {
      description,
      args: inputSchema,
      async execute(args = /** @type {Record<string, any>} */ ({}), callCtx) {
        if (key === 'run' && args.access === 'inspect' && args.workspace === 'share') {
          throw new Error("workspace='share' is not allowed with read-only access ('inspect'); use workspace='inherit' for read-only inspection.");
        }
        if (key === 'run' && args.access !== 'inspect' && !isExecEnabled(options, env)) {
          throw new Error('Writable gempt_run is disabled. Enable the GemPT plugin option `exec: true`.');
        }
        if (key === 'swarm' && args.action === 'add' && args.access !== 'inspect' && !isExecEnabled(options, env)) {
          throw new Error('Writable gempt_swarm add is disabled. Enable the GemPT plugin option `exec: true`.');
        }
        const overrides = { ...host,
          ...(key === 'media' && !isExecEnabled(options, env) && !host.root && !env.GEMPT_WORKSPACE_ROOT && { root: process.cwd() }),
          configPath: resolveConfigPath(host.configPath || env.GEMPT_CONFIG),
          sessionsDir: resolveSessionsDir(host.sessionsDir || env.GEMPT_SESSIONS_DIR) };
        const { handleTool } = await import('../../../core/mcp-server.mjs');
        const result = await handleTool(name, args, env, overrides, callCtx);
        const receipt = JSON.parse(result.content[0].text);
        return result.isError ? { ...receipt, isError: true } : receipt;
      },
    }];
  }));
}

export function emptyReasoningBudgetWarning(reply, effort, maxTokens) {
  const reasoningTokens = reply?.usage?.reasoning_tokens ?? reply?.usage?.output_tokens_details?.reasoning_tokens
    ?? reply?.usage?.completion_tokens_details?.reasoning_tokens ?? 0;
  const truncatedForTokens = reply?.incomplete_details?.reason === 'max_output_tokens' || reply?.stop_reason === 'length'
    || (maxTokens != null && Number(reply?.usage?.output_tokens) >= maxTokens);
  return reply?.text?.trim() || !truncatedForTokens || (effort === 'none' && reasoningTokens <= 0) ? null
    : 'The visible response is empty because reasoning tokens exhausted max_output_tokens. Omit max_output_tokens, increase it, or use tier="chore" to reduce reasoning.';
}

export function selectExecSandbox({ access, sandboxConfig, sandboxCeiling }) {
  const unrestrictedInspect = !sandboxCeiling && sandboxConfig.unrestrictedInspect === true;
  return { sandbox: access === 'inspect' && !unrestrictedInspect ? 'read-only' : sandboxConfig.sandbox, unrestrictedInspect };
}
