import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { normalizeApprovalPolicy, resolveSessionsDir } from './config.mjs';
import { runDirectory, TERMINAL_STATES, updateRunState } from './runs-io.mjs';
import { atomicJson, resolvePath, withLockSync, withinPath } from './state.mjs';

export const VALID_APPROVAL_DECISIONS = Object.freeze(['approve_once', 'allow_pattern', 'deny']);

const DESTRUCTIVE_COMMAND_RULES = [
  {
    id: 'rm_rf',
    risk: 'critical',
    summary: 'Recursive forced deletion command',
    pattern: /(?:^|[;&|(\s])(?:sudo\s+)?rm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\b[^\n]*--force|--force\b[^\n]*--recursive|-[a-zA-Z]*r\b[^\n]*-[a-zA-Z]*f|-[a-zA-Z]*f\b[^\n]*-[a-zA-Z]*r)/i,
  },
  {
    id: 'rm_rf',
    risk: 'critical',
    summary: 'Recursive forced deletion command',
    pattern: /(?:^|[;&|(\s])(?:Remove-Item\b[^\n]*(?:-Recurse\b[^\n]*-Force|-Force\b[^\n]*-Recurse)|rmdir\s+\/s\s+\/q|rd\s+\/s\s+\/q)/i,
  },
  {
    id: 'git_force_push',
    risk: 'critical',
    summary: 'Force push to remote Git repository',
    pattern: /(?:^|[;&|(\s])git\s+(?:-C\s+\S+\s+)?push\b[^\n]*(?:--force(?:-with-lease)?\b|\s-f\b|\s\+[A-Za-z0-9_./-]+)/i,
  },
  {
    id: 'git_hard_reset',
    risk: 'high',
    summary: 'Destructive Git working tree reset or clean',
    pattern: /(?:^|[;&|(\s])git\s+(?:-C\s+\S+\s+)?(?:reset\s+--hard\b|clean\s+-[a-zA-Z]*f[a-zA-Z]*d|clean\s+-[a-zA-Z]*d[a-zA-Z]*f|checkout\s+--\s+\.)/i,
  },
  {
    id: 'destructive_sql',
    risk: 'critical',
    summary: 'Destructive SQL statement (DROP / TRUNCATE / unbounded DELETE)',
    pattern: /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE\s+TABLE)\b/i,
  },
  {
    id: 'destructive_sql',
    risk: 'high',
    summary: 'Unbounded SQL DELETE statement without WHERE clause',
    pattern: /\bDELETE\s+FROM\s+[A-Za-z0-9_."`[\]-]+\s*(?:;|$)/i,
  },
  {
    id: 'system_destructive',
    risk: 'critical',
    summary: 'Destructive disk or filesystem command',
    pattern: /(?:^|[;&|(\s])(?:mkfs(?:\.[a-z0-9]+)?\b|dd\s+if=|chmod\s+-R\s+777\s+\/|:\(\)\s*\{)/i,
  },
];

function normalizeSlash(value) {
  return String(value || '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
}

function globToRegExp(pattern) {
  const escaped = normalizeSlash(pattern)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('**/', '@@GLOBSTAR_SLASH@@')
    .replaceAll('**', '@@GLOBSTAR@@')
    .replaceAll('*', '[^/]*')
    .replaceAll('?', '[^/]')
    .replaceAll('@@GLOBSTAR_SLASH@@', '(?:.*/)?')
    .replaceAll('@@GLOBSTAR@@', '.*');
  return new RegExp(`^${escaped}$`, process.platform === 'win32' ? 'i' : '');
}

function matchesOwnedPath(relPath, patterns) {
  const cleanPath = normalizeSlash(relPath);
  if (!cleanPath) return true;
  for (const rawPattern of patterns) {
    const pattern = normalizeSlash(rawPattern).replace(/\/+$/, '');
    if (!pattern) continue;
    if (pattern === '*' || pattern === '**' || pattern === '.') return true;
    if (pattern.includes('*') || pattern.includes('?')) {
      if (globToRegExp(pattern).test(cleanPath)) return true;
    } else if (cleanPath === pattern || cleanPath.startsWith(pattern + '/')) {
      return true;
    }
  }
  return false;
}

function normalizeCandidatePaths(operation) {
  const list = [];
  if (typeof operation?.path === 'string' && operation.path) list.push(operation.path);
  for (const collection of [operation?.paths, operation?.files]) {
    if (!Array.isArray(collection)) continue;
    for (const item of collection) {
      if (typeof item === 'string' && item) list.push(item);
    }
  }
  return [...new Set(list)];
}

function toRelativePath(filePath, cwd) {
  if (!cwd) return normalizeSlash(filePath);
  try {
    const resolvedCwd = resolvePath(cwd);
    const resolvedTarget = isAbsolute(filePath) ? resolvePath(filePath) : resolvePath(resolve(resolvedCwd, filePath));
    if (!withinPath(resolvedTarget, resolvedCwd)) return null;
    return normalizeSlash(relative(resolvedCwd, resolvedTarget));
  } catch {
    return normalizeSlash(filePath);
  }
}

function deriveSuggestedPattern(operation, matchedRules) {
  const command = typeof operation?.command === 'string' ? operation.command.trim() : '';
  const targetPath = typeof operation?.path === 'string' ? operation.path.trim() : '';
  if (command) {
    const tokens = command.split(/\s+/).filter(Boolean);
    if (tokens.length >= 2) return `${tokens[0]} ${tokens[1]} *`;
    if (tokens.length === 1) return `${tokens[0]} *`;
  }
  if (targetPath) return normalizeSlash(targetPath);
  if (matchedRules.length) return `rule:${matchedRules[0]}`;
  return String(operation?.kind || 'operation');
}

/**
 * Classify a proposed agent operation for destructive risk, owned_paths
 * boundary violations, or explicit permission escalation.
 */
export function classifyOperation(operation = /** @type {Record<string, any>} */ ({})) {
  const kind = String(operation?.kind || (operation?.command ? 'command' : operation?.path || operation?.paths?.length ? 'file_write' : 'operation')).trim();
  const command = Array.isArray(operation.command) ? operation.command.join(' ')
    : typeof operation.command === 'string' ? operation.command.trim() : '';
  const candidatePaths = normalizeCandidatePaths(operation);
  const primaryPath = candidatePaths[0] || '';
  const ownedPaths = Array.isArray(operation?.ownedPaths ?? operation?.owned_paths)
    ? (operation.ownedPaths ?? operation.owned_paths).filter((p) => typeof p === 'string' && p.trim())
    : [];

  const reasons = [];
  const matchedRules = [];
  let risk = kind === 'read' || kind === 'inspect' ? 'safe' : 'moderate';
  let destructive = false;
  let outOfScope = false;
  let escalation = false;

  const raiseRisk = (level) => {
    const rank = { safe: 0, moderate: 1, high: 2, critical: 3 };
    if ((rank[level] ?? 0) > (rank[risk] ?? 0)) risk = level;
  };

  if (command) {
    for (const rule of DESTRUCTIVE_COMMAND_RULES) {
      if (rule.pattern.test(command)) {
        destructive = true;
        raiseRisk(rule.risk);
        if (!matchedRules.includes(rule.id)) matchedRules.push(rule.id);
        if (!reasons.includes(rule.summary)) reasons.push(rule.summary);
      }
    }
  }

  if (operation.destructive || (kind === 'publish' && operation.verify_cmd)) {
    destructive = true;
    raiseRisk('high');
    matchedRules.push(kind === 'publish' ? 'publish_risk' : 'destructive_change');
    reasons.push(operation.verify_cmd ? 'Runs a host verification command' : 'Deletes or replaces files');
  }

  if (ownedPaths.length && candidatePaths.length) {
    const violations = [];
    for (const filePath of candidatePaths) {
      const rel = toRelativePath(filePath, operation?.cwd);
      if (rel === null || !matchesOwnedPath(rel, ownedPaths)) {
        violations.push(filePath);
      }
    }
    if (violations.length) {
      outOfScope = true;
      raiseRisk('high');
      matchedRules.push('outside_owned_paths');
      reasons.push(`Write outside owned_paths: ${violations.slice(0, 5).join(', ')}`);
    }
  }

  if (
    operation?.escalation === true
    || kind === 'escalation'
    || Boolean(operation?.additionalPermissions)
    || Boolean(operation?.networkApprovalContext)
    || Boolean(operation?.permissions)
  ) {
    escalation = true;
    raiseRisk('high');
    matchedRules.push('permission_escalation');
    reasons.push(operation?.reason ? String(operation.reason) : 'Explicit permission escalation requested');
  }

  const summary = typeof operation?.summary === 'string' && operation.summary.trim()
    ? operation.summary.trim()
    : reasons[0]
      || (command ? `Run command: ${command.slice(0, 140)}` : primaryPath ? `Modify path: ${primaryPath}` : `Operation: ${kind}`);

  return {
    kind,
    risk,
    destructive,
    outOfScope,
    escalation,
    reasons,
    matchedRules,
    command,
    path: primaryPath,
    paths: candidatePaths,
    signature: command || candidatePaths.length ? JSON.stringify([kind, operation.command || '', command ? operation.cwd : null,
      [...new Set(candidatePaths.map((path) => resolve(operation.cwd || '.', path)))].sort()]) : null,
    suggestedPattern: deriveSuggestedPattern(operation, matchedRules),
    summary,
  };
}

export { classifyOperation as classifyOperationRisk };

export function matchesAllowlist(operation, allowlist = [], classification = null) {
  if (!Array.isArray(allowlist) || !allowlist.length) return null;
  const cls = classification || classifyOperation(operation);
  if (cls.kind === 'publish' || cls.destructive || cls.outOfScope || cls.escalation || !cls.signature) return null;
  return allowlist.find((entry) => entry?.signature === cls.signature && inScope(entry, operation)) || null;
}

/**
 * Evaluate whether an operation is allowed or requires interactive human approval
 * under the configured approval_policy ("auto" | "gate_destructive" | "strict").
 */
export function evaluateApproval({ policy = 'auto', operation = {}, allowlist = [] } = /** @type {Record<string, any>} */ ({})) {
  const normalizedPolicy = normalizeApprovalPolicy(policy) ?? 'auto';
  const classification = classifyOperation(operation);

  if (normalizedPolicy === 'auto') {
    return { action: 'allow', policy: normalizedPolicy, reason: 'policy_auto', classification };
  }

  const allowMatch = matchesAllowlist(operation, allowlist, classification);
  if (allowMatch) {
    return { action: 'allow', policy: normalizedPolicy, reason: 'allowlisted', matched_entry: allowMatch, classification };
  }

  if (normalizedPolicy === 'gate_destructive') {
    if (classification.destructive || classification.outOfScope || classification.escalation) {
      return { action: 'require_approval', policy: normalizedPolicy, reason: classification.matchedRules[0] || 'gated', classification };
    }
    return { action: 'allow', policy: normalizedPolicy, reason: 'non_destructive', classification };
  }

  // strict: require approval for any non-safe operation (mutating / command / escalation / destructive)
  if (classification.risk === 'safe' && !classification.destructive && !classification.outOfScope && !classification.escalation) {
    return { action: 'allow', policy: normalizedPolicy, reason: 'safe_operation', classification };
  }
  return { action: 'require_approval', policy: normalizedPolicy, reason: classification.matchedRules[0] || 'strict_policy', classification };
}

function allowlistFilePath(sessionsDir) {
  return join(resolveSessionsDir(sessionsDir), 'approvals', 'allowlist.json');
}

function readAllowlistStore(filePath) {
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    return Array.isArray(raw?.entries) ? raw.entries : [];
  } catch {
    return [];
  }
}

function inScope(entry, { sessionId, cwd }) {
  if (entry.scope === 'session') return typeof sessionId === 'string' && Boolean(sessionId.trim()) && entry.session_id === sessionId;
  return ['workspace', 'cwd'].includes(entry.scope) && Boolean(entry.cwd && entry.cwd === cwd);
}

export function readApprovalAllowlist({ sessionsDir, sessionId = null, cwd = null } = /** @type {Record<string, any>} */ ({})) {
  const file = allowlistFilePath(sessionsDir);
  if (!existsSync(file)) return [];
  const entries = readAllowlistStore(file);
  return entries.filter((entry) => {
    if (!entry || typeof entry.pattern !== 'string' || !entry.pattern.trim()) return false;
    return inScope(entry, { sessionId, cwd });
  });
}

export function addApprovalAllowlistEntry({
  sessionsDir,
  sessionId = null,
  cwd = null,
  pattern,
  kind = null,
  signature = null,
  operation = null,
  scope = 'session',
} = /** @type {Record<string, any>} */ ({})) {
  const cleanPattern = typeof pattern === 'string' ? pattern.trim() : '';
  if (!cleanPattern) throw Object.assign(new Error('Approval allowlist pattern must be a non-empty string.'), { status: 400 });
  if (!inScope({ scope, session_id: sessionId, cwd }, { sessionId, cwd })) return null;
  signature ??= operation ? classifyOperation(operation).signature : null;
  const file = allowlistFilePath(sessionsDir);
  mkdirSync(join(resolveSessionsDir(sessionsDir), 'approvals'), { recursive: true });
  return withLockSync(`${file}.lock`, () => {
    const entries = readAllowlistStore(file);
    const existing = entries.find((entry) => entry.pattern === cleanPattern
      && entry.scope === scope && entry.signature === signature && inScope(entry, { sessionId, cwd }));
    if (existing) return existing;
    const record = {
      id: `allow_${randomUUID().replaceAll('-', '').slice(0, 12)}`,
      pattern: cleanPattern,
      ...(kind ? { kind } : {}),
      scope, signature,
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(cwd ? { cwd } : {}),
      created_at: new Date().toISOString(),
    };
    entries.push(record);
    const bounded = entries.slice(-500);
    atomicJson(file, { version: 1, entries: bounded });
    return record;
  });
}

export function approvalDecisionPath(runDir, approvalId) {
  if (typeof approvalId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(approvalId)) {
    throw Object.assign(new Error('Invalid approval_id.'), { status: 400 });
  }
  return join(runDir, `approval-${approvalId}.decision.json`);
}

export function readApprovalDecision(runDir, approvalId) {
  const file = approvalDecisionPath(runDir, approvalId);
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed?.id === approvalId && VALID_APPROVAL_DECISIONS.includes(parsed.decision)) {
      return parsed;
    }
  } catch { /* Not yet decided. */ }
  return null;
}

export function pendingApprovalRecord(operation, cls = classifyOperation(operation)) {
  return {
    id: `apr_${randomUUID().replaceAll('-', '').slice(0, 12)}`,
    kind: cls.kind,
    summary: cls.summary,
    command: cls.command || null,
    path: cls.path || null,
    ...(cls.kind !== 'publish' ? { paths: cls.paths, signature: cls.signature } : {}),
    ...(cls.kind === 'publish' ? { receipt_id: operation.receipt_id, patch_sha256: operation.patch_sha256,
      base_head_before: operation.base_head_before, files: operation.files, verify_cmd: operation.verify_cmd,
      target_cwd: operation.target_cwd, export_branch: operation.export_branch } : {}),
    risk: cls.risk,
    reasons: cls.reasons,
    suggested_pattern: cls.suggestedPattern,
    created_at: new Date().toISOString(),
  };
}

export function createPendingApproval(runId, operation, { sessionsDir, classification = null } = /** @type {Record<string, any>} */ ({})) {
  const pending = pendingApprovalRecord(operation, classification || classifyOperation(operation));
  const now = pending.created_at;
  const dir = runDirectory(runId, sessionsDir);
  const stateFile = join(dir, 'state.json');
  updateRunState(stateFile, (latest) => {
    if (latest.pending_approval || TERMINAL_STATES.has(latest.state)) {
      throw Object.assign(new Error('Approval already pending or run finished.'), { status: 409 });
    }
    return {
      ...latest, state: 'waiting_approval', pending_approval: pending, waiting_since: now,
      progress: { ...latest.progress, phase: 'waiting_approval', updated_at: now },
    };
  }, { sessionsDir });
  return pending;
}

export function resolvePendingApproval(runId, {
  approval_id,
  decision,
  pattern,
  feedback,
  scope = 'session',
} = /** @type {Record<string, any>} */ ({}), { sessionsDir } = /** @type {Record<string, any>} */ ({})) {
  if (!VALID_APPROVAL_DECISIONS.includes(decision)) {
    throw Object.assign(
      new Error(`Invalid approval decision '${String(decision ?? '')}'. Expected one of: ${VALID_APPROVAL_DECISIONS.join(', ')}.`),
      { status: 400 },
    );
  }
  const dir = runDirectory(runId, sessionsDir);
  let result;
  updateRunState(join(dir, 'state.json'), (record) => {
    if (record.run_id !== runId) throw Object.assign(new Error('Run ID mismatch.'), { status: 409 });
    result = settleApproval(record, dir, { approval_id, decision, pattern, feedback, sessionsDir, scope });
    return record;
  }, { sessionsDir });
  return result;
}

function settleApproval(record, dir, { approval_id, decision, pattern, feedback, sessionsDir, scope }) {
  const runId = record.run_id;
  const pending = record.pending_approval;
  if (record.state !== 'waiting_approval' || !pending?.id || existsSync(approvalDecisionPath(dir, pending.id))) {
    throw Object.assign(new Error('Run has no pending approval request.'), { status: 409 });
  }
  if (approval_id !== pending.id) {
    throw Object.assign(new Error(`Pending approval ID mismatch (expected '${pending.id}').`), { status: 409 });
  }

  const effectivePattern = decision === 'allow_pattern'
    ? String(pattern || pending.suggested_pattern || pending.command || pending.path || '').trim()
    : '';
  if (decision === 'allow_pattern' && !effectivePattern) {
    throw Object.assign(new Error('A non-empty pattern is required for allow_pattern.'), { status: 400 });
  }

  let allowEntry = null;
  const allowlistBlocked = pending.kind === 'publish' || ['high', 'critical'].includes(pending.risk);
  if (decision === 'allow_pattern' && !allowlistBlocked) {
    allowEntry = addApprovalAllowlistEntry({
      sessionsDir,
      sessionId: record.session_id || null,
      cwd: record.cwd || null,
      pattern: effectivePattern,
      kind: pending.kind,
      signature: pending.signature,
      scope,
    });
  }

  const decidedAt = new Date().toISOString();
  const cleanFeedback = typeof feedback === 'string' ? feedback.trim().slice(0, 4000) : '';
  const decisionRecord = {
    id: pending.id,
    run_id: runId,
    decision,
    ...(effectivePattern ? { pattern: effectivePattern } : {}),
    ...(cleanFeedback ? { feedback: cleanFeedback } : {}),
    decided_at: decidedAt,
  };

  atomicJson(approvalDecisionPath(dir, pending.id), decisionRecord);
  const history = Array.isArray(record.approval_history) ? record.approval_history.slice(-49) : [];
  history.push({ ...decisionRecord, summary: pending.summary, kind: pending.kind, risk: pending.risk });
  Object.assign(record, {
    state: 'running', pending_approval: null, waiting_since: null,
    last_approval_decision: decisionRecord, approval_history: history,
    progress: { ...record.progress, phase: 'running', updated_at: decidedAt },
  });

  return {
    ok: true,
    run_id: runId,
    approval_id: pending.id,
    decision,
    ...(effectivePattern ? { pattern: effectivePattern } : {}),
    ...(allowEntry ? { allowlist_entry: allowEntry } : {}),
    ...(cleanFeedback ? { feedback: cleanFeedback } : {}),
    decided_at: decidedAt,
  };
}
