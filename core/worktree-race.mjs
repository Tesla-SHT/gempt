import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveSessionsDir } from './config.mjs';
import { estimateUsageCostUsd, roundUsd } from './pricing.mjs';
import { inferVerifyCommand } from './runs-gates.mjs';
import { atomicJson, resolvePath, validateSessionId } from './state.mjs';
import { normalizeUsage } from './token-usage.mjs';
import {
  applyShareWorktree, checkOwnedPaths, diffShareWorktree, discardShareWorktree, ensureShareWorktree,
} from './worktrees.mjs';

export const DEFAULT_RACE_CONCURRENCY = 4;
const VERIFY_OUTPUT_BYTES = 4096;
const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;

function nowIso() {
  return new Date().toISOString();
}

function tailOutput(value) {
  const text = Buffer.from(value || '').subarray(-VERIFY_OUTPUT_BYTES).toString('utf8');
  return text.replace(/[\uD800-\uDBFF]$/u, '');
}

export function generateRaceId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `race-${stamp}-${randomBytes(4).toString('hex')}`;
}

export function racesDirPath(sessionsDir) {
  return join(resolveSessionsDir(sessionsDir), 'races');
}

export function raceRecordPath(sessionsDir, raceId) {
  return join(racesDirPath(sessionsDir), `${validateSessionId(raceId)}.json`);
}

function sanitizeCandidateSlug(raw, index) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/\.+$/, '')
    .slice(0, 40);
  return cleaned || `cand-${index + 1}`;
}

function normalizeCandidates(rawCandidates) {
  if (!Array.isArray(rawCandidates) || rawCandidates.length === 0) {
    throw new Error('createWorktreeRace requires a non-empty `candidates` array.');
  }
  const seen = new Set();
  return rawCandidates.map((raw, idx) => {
    const obj = raw && typeof raw === 'object' ? raw : {};
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `cand-${idx + 1}`;
    if (seen.has(id)) {
      throw new Error(`Duplicate race candidate id '${id}'.`);
    }
    seen.add(id);
    return {
      id,
      slug: sanitizeCandidateSlug(id, idx),
      cli: typeof obj.cli === 'string' && obj.cli.trim() ? obj.cli.trim().toLowerCase() : 'auto',
      model: typeof obj.model === 'string' ? obj.model.trim() : '',
      effort: typeof obj.effort === 'string' ? obj.effort.trim().toLowerCase() : '',
      ...(obj.tier ? { tier: String(obj.tier).trim().toLowerCase() } : {}),
    };
  });
}

function parseUnifiedDiffStats(diffText) {
  const files = new Set();
  let insertions = 0;
  let deletions = 0;
  let inHunk = false;
  let isBinary = false;

  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      isBinary = false;
      const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      if (match?.[2]) files.add(match[2]);
      continue;
    }
    if (line.startsWith('GIT binary patch') || line.startsWith('Binary files ')) {
      isBinary = true;
      inHunk = false;
      continue;
    }
    if (line.startsWith('@@ ')) {
      inHunk = !isBinary;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) insertions += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1;
  }

  return {
    files: [...files],
    insertions,
    deletions,
  };
}

function summarizeWorktreeDiff(diffResult) {
  const tracked = parseUnifiedDiffStats(diffResult?.diff || '');
  const untrackedPatch = parseUnifiedDiffStats(diffResult?.untracked_diff || '');
  const untrackedFiles = Array.isArray(diffResult?.untracked_files) ? diffResult.untracked_files : [];
  const allFiles = [...new Set([...tracked.files, ...untrackedPatch.files, ...untrackedFiles])].sort();
  const insertions = tracked.insertions + untrackedPatch.insertions;
  const deletions = tracked.deletions + untrackedPatch.deletions;
  const linesChanged = insertions + deletions;
  const commitsAhead = Number(diffResult?.commits_ahead) || 0;
  return {
    files_changed: allFiles.length,
    tracked_files_changed: tracked.files.length,
    untracked_files: untrackedFiles,
    changed_files: allFiles,
    insertions,
    deletions,
    lines_changed: linesChanged,
    commits_ahead: commitsAhead,
    has_changes: allFiles.length > 0 || commitsAhead > 0 || Boolean(String(diffResult?.diff || '').trim()),
    stat: String(diffResult?.stat || '').trim(),
  };
}

function runCandidateVerify(verifyCmd, cwd, env, timeoutMs) {
  const raw = typeof verifyCmd === 'string' ? verifyCmd.trim() : '';
  if (!raw) return null;
  const command = raw.toLowerCase() === 'auto' ? (inferVerifyCommand(cwd) || '') : raw;
  if (!command) {
    return {
      command: null,
      ok: null,
      skipped: true,
      status: 'skipped_no_runner',
      exit_code: null,
      signal: null,
      output: '',
      elapsed_ms: 0,
    };
  }
  const t0 = Date.now();
  const res = spawnSync(command, {
    cwd,
    env,
    shell: true,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
  });
  const output = tailOutput(`${res.stdout || ''}${res.stderr || ''}${res.error?.message || ''}`);
  const ok = !res.error && res.status === 0;
  return {
    command,
    ok,
    skipped: false,
    status: ok ? 'passed' : 'failed',
    exit_code: res.status,
    signal: res.signal || null,
    output,
    elapsed_ms: Date.now() - t0,
  };
}

async function defaultCandidateExecutor({
  goal,
  candidate,
  cwd,
  sessionsDir,
  configPath,
  env,
}) {
  const { dispatchRun, waitForRun } = await import('./runs.mjs');
  const dispatchArgs = {
    goal,
    cwd,
    workspace: 'inherit',
    access: 'change',
    ...(candidate.cli && candidate.cli !== 'auto' ? { cli: candidate.cli } : {}),
    ...(candidate.model ? { model: candidate.model } : {}),
    ...(candidate.effort ? { effort: candidate.effort } : {}),
    ...(candidate.tier ? { tier: candidate.tier } : {}),
  };
  const dispatched = await dispatchRun(dispatchArgs, {
    sessionsDir,
    configPath,
    env,
    returnRecord: true,
  });
  const runId = dispatched?.run_id;
  if (!runId) {
    throw new Error(`Failed to dispatch run for race candidate '${candidate.id}'.`);
  }
  const finalRecord = await waitForRun(runId, { sessionsDir, configPath, env });
  const ok = finalRecord?.state === 'finished';
  return {
    ok,
    run_id: runId,
    session_id: finalRecord?.session_id || null,
    cli: finalRecord?.cli || candidate.cli,
    model: finalRecord?.model || candidate.model,
    text: finalRecord?.result?.text || '',
    usage: finalRecord?.result?.usage || finalRecord?.usage || {},
    ...(ok ? {} : { error: finalRecord?.error || `Run ended in state '${finalRecord?.state || 'unknown'}'.` }),
  };
}

async function runWithBoundedConcurrency(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(items.length || 1, Number(concurrency) || DEFAULT_RACE_CONCURRENCY));
  const results = new Array(items.length);
  let cursor = 0;
  const runWorker = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

function normalizeScoredCandidate(raw, index) {
  const id = String(raw?.id || `cand-${index + 1}`);
  const status = String(raw?.status || (raw?.completed === false || raw?.error ? 'failed' : 'completed'));
  const completed = raw?.completed !== undefined
    ? Boolean(raw.completed) && !raw?.error
    : (status === 'completed' && !raw?.error);

  let verifyPassed = null;
  if (typeof raw?.verify_passed === 'boolean') verifyPassed = raw.verify_passed;
  else if (typeof raw?.verification?.ok === 'boolean') verifyPassed = raw.verification.ok;
  else if (raw?.verify_status === 'passed') verifyPassed = true;
  else if (raw?.verify_status === 'failed' || raw?.verify_status === 'skipped_executor_failed') verifyPassed = false;

  const diff = raw?.diff && typeof raw.diff === 'object' ? raw.diff : {};
  const filesChanged = Math.max(0, Number(diff.files_changed ?? raw?.files_changed ?? 0) || 0);
  const insertions = Math.max(0, Number(diff.insertions ?? raw?.insertions ?? 0) || 0);
  const deletions = Math.max(0, Number(diff.deletions ?? raw?.deletions ?? 0) || 0);
  const linesChanged = Math.max(0, Number(diff.lines_changed ?? raw?.lines_changed ?? (insertions + deletions)) || 0);
  const cleanChecks = raw?.clean_checks !== undefined
    ? Boolean(raw.clean_checks)
    : (raw?.owned_paths_ok !== false);

  const usage = normalizeUsage(raw?.usage || {});
  const rawCost = raw?.cost_usd;
  const costUsd = rawCost != null && Number.isFinite(Number(rawCost)) && Number(rawCost) >= 0
    ? roundUsd(Number(rawCost))
    : estimateUsageCostUsd(usage, raw?.served_model || raw?.model || '');
  const elapsedMs = Number.isFinite(Number(raw?.elapsed_ms)) && Number(raw.elapsed_ms) >= 0
    ? Math.round(Number(raw.elapsed_ms))
    : 0;

  // Higher is better for verify_rank, completed_rank, clean_checks_rank.
  const verifyRank = verifyPassed === true ? 2 : (verifyPassed === null ? 1 : 0);
  const completedRank = completed ? 1 : 0;
  const cleanChecksRank = cleanChecks ? 1 : 0;
  const blastRadius = filesChanged * 100 + linesChanged;

  return {
    id,
    cli: String(raw?.cli || 'auto'),
    model: String(raw?.served_model || raw?.model || ''),
    effort: String(raw?.effort || ''),
    status,
    completed,
    verify_passed: verifyPassed,
    clean_checks: cleanChecks,
    files_changed: filesChanged,
    insertions,
    deletions,
    lines_changed: linesChanged,
    blast_radius: blastRadius,
    input_tokens: usage.input_tokens ?? 0,
    cached_input_tokens: usage.cached_input_tokens ?? 0,
    output_tokens: usage.output_tokens ?? 0,
    cost_usd: costUsd,
    elapsed_ms: elapsedMs,
    error: raw?.error ? String(raw.error) : null,
    _sort: {
      verifyRank,
      completedRank,
      cleanChecksRank,
      filesChanged,
      linesChanged,
      costUsd,
      elapsedMs,
    },
  };
}

function compareNormalizedCandidates(a, b) {
  // 1. verify_passed (passed > not_configured > failed)
  if (b._sort.verifyRank !== a._sort.verifyRank) return b._sort.verifyRank - a._sort.verifyRank;
  // 2. completed without error
  if (b._sort.completedRank !== a._sort.completedRank) return b._sort.completedRank - a._sort.completedRank;
  // 3. clean checks & minimal diff blast radius
  if (b._sort.cleanChecksRank !== a._sort.cleanChecksRank) return b._sort.cleanChecksRank - a._sort.cleanChecksRank;
  if (a._sort.filesChanged !== b._sort.filesChanged) return a._sort.filesChanged - b._sort.filesChanged;
  if (a._sort.linesChanged !== b._sort.linesChanged) return a._sort.linesChanged - b._sort.linesChanged;
  // 4. lower $USD cost & lower latency
  if (a._sort.costUsd !== b._sort.costUsd) return a._sort.costUsd - b._sort.costUsd;
  if (a._sort.elapsedMs !== b._sort.elapsedMs) return a._sort.elapsedMs - b._sort.elapsedMs;
  // Deterministic tie-breaker
  return a.id.localeCompare(b.id);
}

function computeTransparentScore(item, maxBlast, maxCost, maxElapsed) {
  let score = 0;
  // 50 pts for verification
  if (item.verify_passed === true) score += 50;
  else if (item.verify_passed === null) score += 25;
  // 20 pts for clean completion
  if (item.completed) score += 20;
  // 15 pts for clean checks + minimal blast radius
  if (item.clean_checks) {
    const blastPenalty = maxBlast > 0 ? (item.blast_radius / maxBlast) * 10 : 0;
    score += Math.max(5, 15 - blastPenalty);
  }
  // 10 pts for lower cost
  const costPenalty = maxCost > 0 ? (item.cost_usd / maxCost) * 10 : 0;
  score += Math.max(0, 10 - costPenalty);
  // 5 pts for lower latency
  const latencyPenalty = maxElapsed > 0 ? (item.elapsed_ms / maxElapsed) * 5 : 0;
  score += Math.max(0, 5 - latencyPenalty);
  return Number(Math.max(0, Math.min(100, score)).toFixed(2));
}

function buildRankReason(item, rank) {
  const parts = [];
  if (item.verify_passed === true) parts.push('verify passed');
  else if (item.verify_passed === false) parts.push('verify failed');
  else parts.push('verify n/a');

  if (!item.completed) parts.push(`error: ${item.error || 'failed'}`);
  else parts.push('completed');

  if (!item.clean_checks) parts.push('check violation');
  parts.push(`diff ${item.files_changed}f/+${item.insertions}/-${item.deletions}`);
  parts.push(`$${item.cost_usd.toFixed(6)}`);
  parts.push(`${item.elapsed_ms}ms`);
  return rank === 1 ? `Top ranked: ${parts.join(', ')}` : parts.join(', ');
}

export function scoreRaceCandidates(candidates = []) {
  const list = Array.isArray(candidates) ? candidates : [];
  const normalized = list.map((cand, idx) => normalizeScoredCandidate(cand, idx));
  normalized.sort(compareNormalizedCandidates);

  const maxBlast = Math.max(0, ...normalized.map((c) => c.blast_radius));
  const maxCost = Math.max(0, ...normalized.map((c) => c.cost_usd));
  const maxElapsed = Math.max(0, ...normalized.map((c) => c.elapsed_ms));

  const ranked = normalized.map((item, idx) => {
    const rank = idx + 1;
    const score = computeTransparentScore(item, maxBlast, maxCost, maxElapsed);
    const rankReason = buildRankReason(item, rank);
    const { _sort: _ignored, ...pub } = item;
    return {
      rank,
      ...pub,
      score,
      rank_reason: rankReason,
      score_breakdown: {
        verify_passed: item.verify_passed,
        completed: item.completed,
        clean_checks: item.clean_checks,
        files_changed: item.files_changed,
        lines_changed: item.lines_changed,
        blast_radius: item.blast_radius,
        cost_usd: item.cost_usd,
        elapsed_ms: item.elapsed_ms,
        rank_reason: rankReason,
      },
    };
  });

  const eligibleWinner = ranked.find((c) => c.completed && c.verify_passed !== false) || null;
  const winnerId = eligibleWinner ? eligibleWinner.id : null;
  const topCandidateId = ranked[0]?.id || null;

  const table = ranked.map((c) => ({
    rank: c.rank,
    id: c.id,
    cli: c.cli,
    model: c.model,
    effort: c.effort,
    status: c.status,
    completed: c.completed,
    verify_passed: c.verify_passed,
    clean_checks: c.clean_checks,
    files_changed: c.files_changed,
    insertions: c.insertions,
    deletions: c.deletions,
    lines_changed: c.lines_changed,
    input_tokens: c.input_tokens,
    output_tokens: c.output_tokens,
    cost_usd: c.cost_usd,
    elapsed_ms: c.elapsed_ms,
    score: c.score,
    rank_reason: c.rank_reason,
  }));

  const md = [
    '## Worktree Race Scorecard',
    '',
    '| Rank | Candidate | Model / CLI | Status | Verify | Diff (Files / +/-) | Cost ($USD) | Latency | Score | Notes |',
    '| :---: | :--- | :--- | :--- | :---: | :--- | :---: | :---: | :---: | :--- |',
  ];
  for (const row of table) {
    const modelCli = [row.model || '-', row.cli || 'auto', row.effort || ''].filter(Boolean).join(' / ');
    const verifyLabel = row.verify_passed === true ? 'PASS' : (row.verify_passed === false ? 'FAIL' : 'N/A');
    const diffLabel = `${row.files_changed}f (+${row.insertions}/-${row.deletions})`;
    const safeNotes = row.rank_reason.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
    md.push(`| #${row.rank} | \`${row.id}\` | ${modelCli} | ${row.status} | ${verifyLabel} | ${diffLabel} | $${row.cost_usd.toFixed(6)} | ${row.elapsed_ms}ms | ${row.score.toFixed(1)} | ${safeNotes} |`);
  }
  md.push('');
  if (winnerId) {
    md.push(`**Recommended Winner:** \`${winnerId}\` (${eligibleWinner.rank_reason})`);
  } else {
    md.push('**Recommended Winner:** None (no candidate completed cleanly with passing verification).');
  }

  return {
    ranked,
    ranking: ranked.map((c) => c.id),
    winner_id: winnerId,
    recommended_winner_id: winnerId,
    top_candidate_id: topCandidateId,
    table,
    markdown: md.join('\n'),
  };
}

export async function createWorktreeRace({
  cwd,
  goal,
  candidates,
  verifyCmd = '',
  sessionsDir,
  executor = null,
  concurrency = DEFAULT_RACE_CONCURRENCY,
  ownedPaths = null,
  pricingConfig = null,
  configPath = null,
  verifyTimeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  raceId: explicitRaceId = null,
  env = process.env,
} = /** @type {Record<string, any>} */ ({})) {
  const cleanGoal = typeof goal === 'string' ? goal.trim() : '';
  if (!cleanGoal) throw new Error('createWorktreeRace requires a non-empty `goal`.');
  const rawCwd = typeof cwd === 'string' ? cwd.trim() : '';
  if (!rawCwd) throw new Error('createWorktreeRace requires a `cwd` Git repository path.');
  const resolvedCwd = resolvePath(rawCwd);
  const resolvedSessionsDir = resolveSessionsDir(sessionsDir ?? env?.GEMPT_SESSIONS_DIR);
  const raceId = explicitRaceId ? validateSessionId(explicitRaceId) : generateRaceId();
  const normalizedCandidates = normalizeCandidates(candidates);
  const recordPath = raceRecordPath(resolvedSessionsDir, raceId);

  // 1. Provision N isolated share worktrees. Roll back cleanly if provisioning fails mid-way.
  const provisioned = [];
  try {
    for (const cand of normalizedCandidates) {
      const worktreeSessionId = validateSessionId(`${raceId}-${cand.slug}`);
      const wt = ensureShareWorktree(resolvedCwd, worktreeSessionId, env);
      provisioned.push({
        ...cand,
        worktree_session_id: worktreeSessionId,
        worktree_path: wt.worktree_root,
        worktree_cwd: wt.cwd,
        worktree_base_oid: wt.worktree_base_oid,
        source_repo: wt.source_repo,
        source_cwd: wt.source_cwd,
      });
    }
  } catch (err) {
    for (const item of provisioned) {
      try {
        discardShareWorktree(item.worktree_path, item.source_cwd, {
          sessionsDir: resolvedSessionsDir,
          env,
          allowActive: true,
        });
      } catch { /* ignore cleanup error */ }
    }
    throw err;
  }

  const createdAt = nowIso();
  const tRaceStart = Date.now();
  const sourceRepo = provisioned[0]?.source_repo || resolvedCwd;

  const initialRecord = {
    version: 1,
    race_id: raceId,
    status: 'running',
    goal: cleanGoal,
    cwd: resolvedCwd,
    source_repo: sourceRepo,
    source_cwd: provisioned[0]?.source_cwd || resolvedCwd,
    verify_cmd: typeof verifyCmd === 'string' ? verifyCmd.trim() : '',
    owned_paths: ownedPaths, config_path: configPath,
    created_at: createdAt,
    updated_at: createdAt,
    finished_at: null,
    elapsed_ms: 0,
    winner_id: null,
    recommended_winner_id: null,
    applied_at: null,
    apply_result: null,
    pruned_losers: [],
    candidates: provisioned.map((p) => ({
      id: p.id,
      cli: p.cli,
      model: p.model,
      effort: p.effort,
      worktree_session_id: p.worktree_session_id,
      worktree_path: p.worktree_path,
      worktree_cwd: p.worktree_cwd,
      worktree_base_oid: p.worktree_base_oid,
      source_repo: p.source_repo,
      source_cwd: p.source_cwd,
      status: 'running',
      completed: false,
    })),
    scorecard: null,
    comparison_markdown: '',
  };
  atomicJson(recordPath, initialRecord);

  const runExecutor = typeof executor === 'function' ? executor : defaultCandidateExecutor;

  // 2. Run all candidates in parallel with bounded concurrency.
  const candidateResults = await runWithBoundedConcurrency(provisioned, concurrency, async (cand) => {
    const startedAt = nowIso();
    const t0 = Date.now();
    let execOut = null;
    let execError = null;
    let completed = false;

    try {
      execOut = await runExecutor({
        raceId,
        goal: cleanGoal,
        candidate: {
          id: cand.id,
          cli: cand.cli,
          model: cand.model,
          effort: cand.effort,
          ...(cand.tier ? { tier: cand.tier } : {}),
        },
        worktreePath: cand.worktree_path,
        cwd: cand.worktree_cwd,
        sourceRepo: cand.source_repo,
        sourceCwd: cand.source_cwd,
        baseOid: cand.worktree_base_oid,
        verifyCmd,
        sessionsDir: resolvedSessionsDir,
        configPath,
        env,
      });
      if (execOut && typeof execOut === 'object' && execOut.ok === false) {
        execError = String(execOut.error || 'Candidate executor reported failure.');
        completed = false;
      } else {
        completed = true;
      }
    } catch (err) {
      execError = String(err?.message || err);
      completed = false;
    }

    // 3. Run verifyCmd inside candidate worktree.
    let verification = null;
    let verifyPassed = null;
    let verifyStatus = 'not_configured';
    if (typeof verifyCmd === 'string' && verifyCmd.trim()) {
      if (!completed) {
        verifyPassed = false;
        verifyStatus = 'skipped_executor_failed';
      } else {
        verification = runCandidateVerify(verifyCmd, cand.worktree_cwd, env, verifyTimeoutMs);
        verifyPassed = verification ? verification.ok : null;
        verifyStatus = verification ? verification.status : 'not_configured';
      }
    }

    // 4. Optional owned_paths check.
    let ownedPathsOk = true;
    let ownedPathsViolations = [];
    if (Array.isArray(ownedPaths) && ownedPaths.length) {
      try {
        const owned = checkOwnedPaths(cand.worktree_path, ownedPaths, cand.worktree_base_oid, env);
        ownedPathsOk = owned.ok;
        ownedPathsViolations = owned.violations || [];
      } catch (err) {
        ownedPathsOk = false;
        ownedPathsViolations = [String(err?.message || err)];
      }
    }

    // 5. Collect diff stats from isolated share worktree.
    let diffSummary = {
      files_changed: 0,
      tracked_files_changed: 0,
      untracked_files: [],
      changed_files: [],
      insertions: 0,
      deletions: 0,
      lines_changed: 0,
      commits_ahead: 0,
      has_changes: false,
      stat: '',
    };
    try {
      const rawDiff = diffShareWorktree(cand.worktree_path, cand.source_cwd, env, {
        baseOid: cand.worktree_base_oid,
        includeUntrackedPatch: true,
      });
      diffSummary = summarizeWorktreeDiff(rawDiff);
    } catch (err) {
      if (!execError) execError = `Failed to diff candidate worktree: ${err.message}`;
    }

    const elapsedMs = Date.now() - t0;
    const servedModel = String(execOut?.model || cand.model || '');
    const actualCli = String(execOut?.cli || cand.cli || 'auto');
    const usage = normalizeUsage(execOut?.usage || {});
    const costUsd = execOut?.cost_usd != null && Number.isFinite(Number(execOut.cost_usd)) && Number(execOut.cost_usd) >= 0
      ? roundUsd(Number(execOut.cost_usd))
      : estimateUsageCostUsd(usage, servedModel, pricingConfig);

    return {
      id: cand.id,
      cli: actualCli,
      model: cand.model,
      served_model: servedModel,
      effort: cand.effort,
      worktree_session_id: cand.worktree_session_id,
      worktree_path: cand.worktree_path,
      worktree_cwd: cand.worktree_cwd,
      worktree_base_oid: cand.worktree_base_oid,
      source_repo: cand.source_repo,
      source_cwd: cand.source_cwd,
      status: completed ? 'completed' : 'failed',
      completed,
      error: execError,
      text: typeof execOut === 'string' ? execOut : String(execOut?.text || execOut?.summary || ''),
      ...(execOut?.run_id ? { run_id: execOut.run_id } : {}),
      ...(execOut?.session_id ? { session_id: execOut.session_id } : {}),
      verification,
      verify_passed: verifyPassed,
      verify_status: verifyStatus,
      owned_paths_ok: ownedPathsOk,
      ...(ownedPathsViolations.length ? { owned_paths_violations: ownedPathsViolations } : {}),
      clean_checks: ownedPathsOk,
      diff: diffSummary,
      usage,
      cost_usd: costUsd,
      elapsed_ms: elapsedMs,
      started_at: startedAt,
      finished_at: nowIso(),
      worktree_pruned: false,
      worktree_pruned_at: null,
    };
  });

  // 6. Score & rank candidates deterministically.
  const scorecard = scoreRaceCandidates(candidateResults);
  const rankMap = new Map(scorecard.ranked.map((r) => [r.id, r]));
  const enrichedCandidates = candidateResults.map((cand) => {
    const scored = rankMap.get(cand.id);
    return {
      ...cand,
      rank: scored?.rank ?? null,
      score: scored?.score ?? 0,
      rank_reason: scored?.rank_reason ?? '',
      score_breakdown: scored?.score_breakdown ?? null,
    };
  });

  const finishedAt = nowIso();
  const anyCompleted = enrichedCandidates.some((c) => c.completed);
  const totalCostUsd = roundUsd(enrichedCandidates.reduce((acc, c) => acc + (Number(c.cost_usd) || 0), 0));

  const finalRecord = {
    ...initialRecord,
    status: anyCompleted ? 'completed' : 'failed',
    updated_at: finishedAt,
    finished_at: finishedAt,
    elapsed_ms: Date.now() - tRaceStart,
    total_cost_usd: totalCostUsd,
    recommended_winner_id: scorecard.recommended_winner_id,
    ranking: scorecard.ranking,
    candidates: enrichedCandidates,
    scorecard,
    comparison_markdown: scorecard.markdown,
  };
  atomicJson(recordPath, finalRecord);

  return {
    ...finalRecord,
    record_path: recordPath,
  };
}

export function getWorktreeRace(sessionsDir, raceId) {
  const resolvedSessionsDir = resolveSessionsDir(sessionsDir);
  const file = raceRecordPath(resolvedSessionsDir, raceId);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function listWorktreeRaces(sessionsDir) {
  const dir = racesDirPath(sessionsDir);
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const races = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, entry.name), 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.race_id) {
        races.push(parsed);
      }
    } catch {
      // Ignore malformed race files.
    }
  }
  races.sort((a, b) => {
    const tA = String(a.created_at || '');
    const tB = String(b.created_at || '');
    if (tB !== tA) return tB.localeCompare(tA);
    return String(b.race_id || '').localeCompare(String(a.race_id || ''));
  });
  return races;
}

export function applyRaceWinner({
  raceId,
  configPath, approval_policy, require_approval, owned_paths,
  winnerId = null,
  sessionsDir,
  cwd = null,
  threeWay = true,
  pruneLosers = true,
  pruneWinner = false,
  includeUntracked = true,
  checkOnly = false,
  exportBranch = null,
  env = process.env,
} = /** @type {Record<string, any>} */ ({})) {
  const resolvedSessionsDir = resolveSessionsDir(sessionsDir ?? env?.GEMPT_SESSIONS_DIR);
  const cleanRaceId = validateSessionId(raceId);
  const race = getWorktreeRace(resolvedSessionsDir, cleanRaceId);
  if (!race) {
    throw new Error(`Unknown worktree race '${cleanRaceId}'.`);
  }

  const chosenWinnerId = (typeof winnerId === 'string' && winnerId.trim())
    ? winnerId.trim()
    : (race.recommended_winner_id || race.scorecard?.winner_id || null);
  if (!chosenWinnerId) {
    throw new Error(`No winner specified and race '${cleanRaceId}' has no recommended winner.`);
  }

  const candidates = Array.isArray(race.candidates) ? race.candidates : [];
  const winner = candidates.find((c) => c.id === chosenWinnerId);
  if (!winner) {
    throw new Error(`Candidate '${chosenWinnerId}' not found in race '${cleanRaceId}'.`);
  }
  if (!winner.worktree_path) {
    throw new Error(`Winner candidate '${chosenWinnerId}' does not have an active worktree path.`);
  }

  const targetCwd = resolvePath(cwd || winner.source_cwd || race.source_cwd || race.cwd);
  const publication = applyShareWorktree(winner.worktree_path, targetCwd, {
    source_kind: 'worktree_race', race_id: cleanRaceId, run_id: winner.run_id,
    sessionsDir: resolvedSessionsDir, configPath: configPath || race.config_path,
    approval_policy, require_approval, owned_paths: race.owned_paths ?? owned_paths,
    threeWay,
    includeUntracked,
    checkOnly,
    exportBranch,
    baseOid: winner.worktree_base_oid || null,
    env,
  });

  const finish = (applyResult) => finishRaceApply({ applyResult, checkOnly, candidates, race, winner, targetCwd,
    resolvedSessionsDir, cleanRaceId, pruneLosers, pruneWinner, env });
  return publication?.then ? publication.then(finish) : finish(publication);
}

function finishRaceApply({ applyResult, checkOnly, candidates, race, winner, targetCwd,
  resolvedSessionsDir, cleanRaceId, pruneLosers, pruneWinner, env }) {
  const prunedLosers = [];
  const updatedCandidates = candidates.map((cand) => ({ ...cand }));
  const appliedAt = nowIso();

  if (!checkOnly) {
    for (const cand of updatedCandidates) {
      if (cand.id === winner.id) {
        cand.is_winner = true;
        if (pruneWinner && cand.worktree_path) {
          try {
            const res = discardShareWorktree(cand.worktree_path, targetCwd, {
              sessionsDir: resolvedSessionsDir,
              env,
            });
            cand.worktree_pruned = Boolean(res.discarded || res.missing);
            if (cand.worktree_pruned) cand.worktree_pruned_at = nowIso();
          } catch {
            // Keep winner metadata intact even if optional winner prune fails.
          }
        }
        continue;
      }
      cand.is_winner = false;
      if (pruneLosers && cand.worktree_path) {
        try {
          const res = discardShareWorktree(cand.worktree_path, targetCwd, {
            sessionsDir: resolvedSessionsDir,
            env,
          });
          const pruned = Boolean(res.discarded || res.missing);
          if (pruned) {
            cand.worktree_pruned = true;
            cand.worktree_pruned_at = nowIso();
          }
          prunedLosers.push({
            id: cand.id,
            worktree_path: cand.worktree_path,
            pruned,
            missing: Boolean(res.missing),
          });
        } catch (err) {
          prunedLosers.push({
            id: cand.id,
            worktree_path: cand.worktree_path,
            pruned: false,
            error: String(err?.message || err),
          });
        }
      }
    }

    const updatedRace = {
      ...race,
      status: 'applied',
      winner_id: winner.id,
      applied_at: appliedAt,
      updated_at: appliedAt,
      apply_result: applyResult,
      pruned_losers: prunedLosers,
      candidates: updatedCandidates,
    };
    const file = raceRecordPath(resolvedSessionsDir, cleanRaceId);
    mkdirSync(racesDirPath(resolvedSessionsDir), { recursive: true });
    atomicJson(file, updatedRace);

    return {
      ok: true,
      race_id: cleanRaceId,
      winner_id: winner.id,
      apply_result: applyResult,
      receipt_id: applyResult.receipt_id, publish_receipt: applyResult.publish_receipt,
      pruned_losers: prunedLosers,
      race: updatedRace,
    };
  }

  return {
    ok: true,
    race_id: cleanRaceId,
    winner_id: winner.id,
    check_only: true,
    apply_result: applyResult,
    pruned_losers: [],
    race,
  };
}
