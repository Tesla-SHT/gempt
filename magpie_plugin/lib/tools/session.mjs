import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { validateSessionId } from '../../../core/state.mjs';
import { outputTokensPerSec } from '../../../core/token-usage.mjs';
import { readJsonSafe, writeConfigAtomic } from '../backend.mjs';

export function nowIso() {
  return new Date().toISOString();
}

export function generateSessionId(mode) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `${mode}-${stamp}-${randomBytes(4).toString('hex')}`;
}

export function sessionPath(sessionsDir, sessionId) {
  return join(sessionsDir, `${validateSessionId(sessionId)}.json`);
}

export function loadSession(sessionsDir, sessionId) {
  const file = sessionPath(sessionsDir, sessionId);
  if (!existsSync(file)) return null;
  return readJsonSafe(file);
}

export function saveSession(sessionsDir, record) {
  const file = sessionPath(sessionsDir, record.session_id);
  const stamped = {
    ...record,
    created_at: record.created_at || nowIso(),
    updated_at: nowIso(),
  };
  const written = writeConfigAtomic(file, stamped);
  if (!written.ok) throw new Error(written.error);
  return file;
}

export function formatSummaryHeader({ mode, tier, model, effort, sessionId, elapsedSec, usage, extra = {} }) {
  const parts = [
    `mode=${mode}`,
    `tier=${tier}`,
    `model=${model}`,
    `effort=${effort || 'default'}`,
    `session_id=${sessionId}`,
    `elapsed=${elapsedSec.toFixed(2)}s`,
  ];
  const tokIn = usage?.input_tokens ?? usage?.prompt_tokens;
  const tokOut = usage?.output_tokens ?? usage?.completion_tokens;
  if (tokIn !== undefined || tokOut !== undefined) {
    parts.push(`tokens=in:${tokIn || 0}/out:${tokOut || 0}`);
  }
  const tps = outputTokensPerSec(usage, elapsedSec);
  if (tps != null) parts.push(`tps=${tps.toFixed(1)} tok/s`);
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null && v !== '') parts.push(`${k}=${v}`);
  }
  return `[${parts.join(' | ')}]`;
}