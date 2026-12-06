import { TIER_ORDER, VALID_EFFORTS } from '../../../core/config.mjs';

export const CONSULT_TIERS = ['chore', ...TIER_ORDER];
export const VALID_EFFORTS_SET = new Set(VALID_EFFORTS);
export const VALID_API_MODES = new Set(['responses', 'chat']);
export const SANDBOX_RANK = Object.freeze({ 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 });
export const EXEC_STRIP_ENV = [
  'CODEX_WINDOWS_REGISTERED_CORE',
  'CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY',
  'CODEX_APP_TOOLS_PIPE_PATH',
  'CODEX_SESSION_ID',
  'CODEX_THREAD_ID',
  'CODEX_TOOL_CALL_ID',
];
export const CONSULT_SYSTEM_PROMPT = [
  'You are a specialist GPT reasoning collaborator working behind Gemini (the human-facing orchestrator).',
  'Produce dense, precise, verifiable technical analysis rather than conversational filler.',
  'Cite exact file paths, line numbers, invariants, failure modes, and concrete verification steps.',
  'If provided evidence is insufficient to prove a claim, state the exact missing evidence explicitly.',
].join('\n');
