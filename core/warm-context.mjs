import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import {
  DEFAULT_MAX_PACKET_BYTES,
  MAX_PACKET_BYTES,
  fitUtf8Bytes,
  loadLatestHandoffPacket,
  renderHandoffPacketPrompt,
  saveHandoffPacket,
  validateHandoffPacket,
} from './handoff-packet.mjs';
import { visitJournal } from './run-journal.mjs';
import { atomicJson, resolvePath, withinPath } from './state.mjs';

export const LEGACY_WARM_CARD_MAX_BYTES = 1500;
export const WARM_CONTEXT_MAX_BYTES = DEFAULT_MAX_PACKET_BYTES;

const digest = (value) => createHash('sha256').update(value).digest('hex');
const bytes = (value) => Buffer.byteLength(JSON.stringify(value)) + 1;

function location({ hostId, cwd, sessionsDir }) {
  if (!hostId) return null;
  cwd = realpathSync(cwd);
  const [root, head] = execFileSync('git', ['rev-parse', '--show-toplevel', 'HEAD'], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000,
  }).trimEnd().split(/\r?\n/);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) return null;
  const sessions = resolvePath(sessionsDir);
  if (withinPath(sessions, root)) return null;
  const directory = join(sessions, 'warm-context');
  if (withinPath(directory, root)) return null;
  try {
    if (!lstatSync(directory).isDirectory()) return null;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const key = digest(JSON.stringify([hostId, cwd, head]));
  return { root, head, cwd, path: join(directory, `${key}.json`) };
}

function fingerprint(path, cwd) {
  if (!withinPath(path, cwd) || realpathSync(path) !== path) return null;
  const stat = statSync(path, { bigint: true });
  if (!stat.isFile() || stat.size > 1024n * 1024n) return null;
  return [String(stat.mtimeNs), digest(readFileSync(path))];
}

function journalPaths({ journalFile, threadId, turnId } = /** @type {Record<string, any>} */ ({}), cwd) {
  const paths = new Set();
  if (!journalFile || !threadId || !turnId) return paths;
  let fd;
  try {
    fd = openSync(journalFile, 'r');
    const size = fstatSync(fd).size;
    visitJournal(fd, size, Math.max(0, size - 256 * 1024), ({ method, params }) => {
      if (params?.threadId !== threadId || (params.turnId ?? params.turn?.id) !== turnId) return;
      const items = method === 'turn/completed' ? params.turn?.items : method === 'item/completed' ? [params.item] : [];
      for (const item of items || []) {
        if (item?.type !== 'commandExecution' || item.exitCode !== 0) continue;
        for (const action of item.commandActions || []) {
          if (action.type === 'read' && action.path && paths.size < 64) paths.add(resolve(cwd, item.cwd || '.', action.path));
        }
      }
    });
  } catch { /* Runners can return command receipts without a journal. */ }
  finally { if (fd !== undefined) closeSync(fd); }
  return paths;
}

function observations(commands, paths) {
  const tests = [];
  const files = new Set(paths);
  for (const { command, exit_code } of commands) {
    if (typeof command !== 'string' || !Number.isInteger(exit_code)) continue;
    const shell = command.replace(/^\S*(?:bash|zsh|sh)\s+-\w*c\s+(['"])([\s\S]*)\1$/, '$2').trim();
    if (shell.length <= 180 && /^(?:node +--test|npm +(?:run +)?test|pnpm +test|yarn +test|(?:python3? +-m +)?pytest|cargo +test|go +test)\b[\w ./@=:\\-]*$/u.test(shell)) {
      tests.push({ command: shell, exit: exit_code });
    }
    if (exit_code !== 0 || /(?:^|[;&|])\s*(?:cd|pushd)\b/.test(shell)) continue;
    const source = shell.slice(0, 8192);
    for (const match of source.matchAll(/\b(?:Path|open|readFileSync|writeFileSync|appendFileSync|readFile|writeFile)\(\s*(['"])([^'"\n]{1,256})\1/g)) {
      if (files.size < 64) files.add(match[2]);
    }
    for (const part of source.split(/&&|\|\||[;|\n]/)) {
      const reader = /^\s*(?:cat|nl|head|tail|sed|awk|grep|rg|less|more)\s+/.exec(part);
      if (!reader) continue;
      for (const match of part.slice(reader[0].length).matchAll(/(?:^|\s)(?:"([^"\n]+)"|'([^'\n]+)'|([^\s'"<>]+))/g)) {
        const token = match[1] ?? match[2] ?? match[3];
        if (!token.startsWith('-') && token.length <= 256 && files.size < 64) files.add(token);
      }
    }
  }
  return { files, tests: tests.slice(-8) };
}

function extractDecisionsFromReport(report) {
  if (typeof report !== 'string' || !report.trim()) return [];
  const out = [];
  for (const line of report.split(/\r?\n/)) {
    const clean = line.trim().replace(/^[-*•]\s*/, '');
    if (/\b(?:root cause|diagnosis|finding|decision|chosen|fixed)\b\s*[:—-]/i.test(clean)) {
      out.push(fitUtf8Bytes(clean, 240));
    }
    if (out.length >= 4) break;
  }
  return out;
}

export function saveWarmContext(scope, {
  text = '',
  lastMessage,
  commands = [],
  paths = [],
  goal = '',
  keyDecisions = [],
  openRisks = [],
  cli = null,
  model = null,
  sessionId = null,
  swarmId = null,
  ...journal
} = /** @type {Record<string, any>} */ ({})) {
  try {
    const target = location(scope);
    if (!target) return;
    const { files, tests } = observations(commands, [...paths, ...journalPaths(journal, target.cwd)]);
    const legacyBudget = Number.isSafeInteger(scope?.maxBytes) && scope.maxBytes > 0
      ? Math.min(MAX_PACKET_BYTES, scope.maxBytes)
      : LEGACY_WARM_CARD_MAX_BYTES;
    const card = { head: target.head, files: [], tests: tests.slice(-3), finding: '' };
    const report = lastMessage && text.endsWith(lastMessage) ? lastMessage : text.trim().slice(-2400);
    const diagnosis = report.search(/^[^\n]*\b(?:root cause|diagnosis|finding)\b\s*\**:/im);
    const legacyFindingCap = legacyBudget <= LEGACY_WARM_CARD_MAX_BYTES ? 440 : Math.min(1800, Math.floor(legacyBudget * 0.35));
    for (const char of report.slice(Math.max(0, diagnosis)).trim().slice(0, 1200)) {
      if (bytes(card.finding + char) > legacyFindingCap) break;
      card.finding += char;
    }
    while (bytes(card) > legacyBudget && card.tests.length) card.tests.shift();
    const observedRepoPaths = [];
    for (const candidate of files) {
      const path = resolve(target.cwd, candidate);
      let stamp;
      try { stamp = fingerprint(path, target.cwd); } catch { continue; }
      const name = relative(target.root, path).split(sep).join('/');
      if (!stamp) continue;
      if (!observedRepoPaths.includes(name)) observedRepoPaths.push(name);
      if (card.files.some(([file]) => file === name)) continue;
      card.files.push([name, ...stamp]);
      if (bytes(card) > legacyBudget) card.files.pop();
    }
    atomicJson(target.path, card);

    // Bridge to structured HandoffPacket store (up to 7 KB, per-file blob-hash validated across HEAD moves).
    const packetDecisions = [
      ...(Array.isArray(keyDecisions) ? keyDecisions : []),
      ...extractDecisionsFromReport(report),
    ];
    const packetRisks = [
      ...(Array.isArray(openRisks) ? openRisks : []),
      ...tests.filter((t) => t.exit !== 0).map((t) => `Failing command (exit ${t.exit}): ${t.command}`),
    ];
    saveHandoffPacket(scope.sessionsDir, {
      cwd: target.cwd,
      host_id: scope.hostId,
      session_id: scope.sessionId || sessionId || null,
      swarm_id: scope.swarmId || swarmId || null,
      from_cli: scope.cli || cli || null,
      from_model: scope.model || model || null,
      goal: goal || scope.goal || '',
      base_commit: target.head,
      touched_files: observedRepoPaths,
      verified_commands: tests.map(({ command, exit }) => ({
        cmd: command,
        ok: exit === 0,
        summary: `exit ${exit}`,
      })),
      key_decisions: packetDecisions,
      open_risks: packetRisks,
      summary: report.slice(Math.max(0, diagnosis)).trim() || report.trim(),
    }, { maxBytes: WARM_CONTEXT_MAX_BYTES });
  } catch { /* A cache write is optional for a completed turn. */ }
}

function readLegacyWarmCard(scope) {
  const target = location(scope);
  if (!target) return '';
  const maxCardBytes = Number.isSafeInteger(scope?.maxBytes) && scope.maxBytes > 0
    ? Math.min(MAX_PACKET_BYTES, scope.maxBytes)
    : LEGACY_WARM_CARD_MAX_BYTES;
  const stat = lstatSync(target.path);
  if (!stat.isFile() || stat.size > maxCardBytes) return '';
  const card = JSON.parse(readFileSync(target.path, 'utf8'));
  if (card.head !== target.head || !Array.isArray(card.files) || !Array.isArray(card.tests) || typeof card.finding !== 'string') return '';
  for (const [name, time, hash] of card.files) {
    const stamp = fingerprint(resolve(target.root, name), target.cwd);
    if (!stamp || stamp[0] !== time || stamp[1] !== hash) return '';
  }
  return ['## Warm Context Card', `HEAD ${card.head}. Prior observations for this workspace:`,
    ...(card.files.length ? [`Inspected or touched (repo-relative): ${card.files.map(([name]) => name).join(', ')}`] : []),
    ...card.tests.map(({ command, exit }) => `Test (exit ${exit}): ${command}`), card.finding,
    'The listed files still match their prior fingerprints. When the finding supplies the needed location and expression, edit directly without repeating the inspection. Verify the result.'].join('\n');
}

export function readWarmHandoffPacket(scope) {
  try {
    if (!scope?.sessionsDir || !scope?.cwd) return null;
    const packet = loadLatestHandoffPacket(scope.sessionsDir, {
      cwd: scope.cwd,
      ...(scope.hostId ? { hostId: scope.hostId } : {}),
      ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
      ...(scope.swarmId ? { swarmId: scope.swarmId } : {}),
      fallbackToRepo: Boolean(scope.fallbackToRepo),
    });
    if (!packet) return null;
    const validation = validateHandoffPacket(packet, scope.cwd);
    if (!validation.usable) return { packet, validation, prompt: '' };
    const prompt = renderHandoffPacketPrompt(packet, validation, {
      maxBytes: scope.maxBytes ?? MAX_PACKET_BYTES,
    });
    return { packet, validation, prompt };
  } catch {
    return null;
  }
}

export function readWarmHandoffContext(scope) {
  const found = readWarmHandoffPacket(scope);
  if (found?.validation?.usable && found.prompt) return found.prompt;
  try {
    return readLegacyWarmCard(scope);
  } catch {
    return '';
  }
}

export function readWarmContext(scope, options = /** @type {Record<string, any>} */ ({})) {
  try {
    const useHandoff = Boolean(
      options?.allowHeadDrift
      || options?.preferHandoff
      || scope?.allowHeadDrift
      || scope?.preferHandoff
      || scope?.sessionId
      || scope?.swarmId
      || scope?.handoff,
    );
    if (useHandoff) {
      const found = readWarmHandoffPacket(scope);
      if (found?.validation?.usable && found.prompt) return found.prompt;
    }
    return readLegacyWarmCard(scope);
  } catch {
    return '';
  }
}
