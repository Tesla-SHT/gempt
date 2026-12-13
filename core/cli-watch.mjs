import { GEMPT_VERSION, resolveSessionsDir } from './config.mjs';
import {
  createStyle, formatDuration, formatRelativeTime, padCell, stateBadge,
  supportsColor, truncateText,
} from './cli-format.mjs';
import { resolveLiveConsoleInfo } from './cli-doctor.mjs';
import { readRunCached, runSummary } from './live-service.mjs';
import { ACTIVE_STATES, pendingToolCalls, stateEntries } from './runs.mjs';
import { getBoardHead, listRoster, listSwarms } from './swarm-bus.mjs';

export async function collectWatchSnapshot({
  configPath,
  sessionsDir,
  magpieConfigDir,
  limit = 20,
  swarmLimit = 5,
  env = process.env,
} = {}) {
  const resolvedSessionsDir = resolveSessionsDir(sessionsDir || env.GEMPT_SESSIONS_DIR);
  const consoleInfo = resolveLiveConsoleInfo({ configPath, magpieConfigDir, env });

  const entries = stateEntries(resolvedSessionsDir);
  const runs = [];
  const activeRuns = [];
  const pendingAlerts = [];

  for (const entry of entries.slice(0, Math.max(limit * 2, 40))) {
    let record;
    try {
      record = readRunCached(entry.id, resolvedSessionsDir, { stat: entry.stat, readonly: true });
    } catch {
      continue;
    }
    const summary = runSummary(record, true);
    const pending = pendingToolCalls(record);
    const isActive = ACTIVE_STATES.has(record.state);
    const item = {
      ...summary,
      active: isActive,
      pending_calls: pending,
    };
    if (isActive) activeRuns.push(item);
    runs.push(item);
    for (const call of pending) {
      pendingAlerts.push({
        run_id: record.run_id,
        call_id: call.call_id,
        reason: call.arguments?.reason || '',
        question: call.arguments?.question || '',
        cli: summary.cli || 'codex',
        title: summary.title || '',
        reply_command: `gempt reply-tool ${record.run_id} ${call.call_id} "<answer>"`,
      });
    }
  }

  let swarms = [];
  try {
    const rawSwarms = await listSwarms({ limit: swarmLimit, sessionsDir: resolvedSessionsDir });
    swarms = await Promise.all((rawSwarms || []).map(async (sw) => {
      const swarmId = sw.id || sw.swarm_id;
      if (!swarmId) return null;
      let roster = [];
      let head = sw.head ?? 0;
      try {
        [roster, head] = await Promise.all([
          listRoster(swarmId, { includeKilled: false, sessionsDir: resolvedSessionsDir }),
          getBoardHead(swarmId, { sessionsDir: resolvedSessionsDir }),
        ]);
      } catch { roster = []; }
      return {
        swarm_id: swarmId,
        title: sw.title || sw.goal_title || '',
        head: Number(head) || 0,
        updated_at: sw.updated_at || null,
        roster: (roster || []).map((w) => ({
          name: w.name,
          state: w.state,
          cli: w.cli || 'codex',
          model: w.model || '',
          run_id: w.run_id || null,
          updated_at: w.updated_at || null,
        })),
      };
    })).then((list) => list.filter(Boolean));
  } catch {
    swarms = [];
  }

  return {
    version: GEMPT_VERSION,
    timestamp: new Date().toISOString(),
    console_url: consoleInfo.url,
    console_ipc_active: consoleInfo.ipc_detected,
    counts: {
      active: activeRuns.length,
      total_recent: runs.length,
      pending_alerts: pendingAlerts.length,
      swarms: swarms.length,
    },
    pending_alerts: pendingAlerts,
    active_runs: activeRuns,
    runs: runs.slice(0, limit),
    swarms,
  };
}

export function renderWatchFrame(snapshot, viewState = {}, {
  width = process.stdout.columns || 100,
  color = supportsColor(),
} = {}) {
  const st = createStyle(color);
  const cols = Math.max(60, Number(width) || 100);
  const hr = st.dim('─'.repeat(Math.min(cols, 120)));
  const activeOnly = Boolean(viewState.activeOnly);
  const displayedRuns = activeOnly ? (snapshot.active_runs || []) : (snapshot.runs || []);
  const selectedIndex = displayedRuns.length
    ? Math.max(0, Math.min(viewState.selectedIndex || 0, displayedRuns.length - 1))
    : 0;
  const showDetail = Boolean(viewState.showDetail) && displayedRuns.length > 0;

  const clock = snapshot.timestamp ? snapshot.timestamp.slice(11, 19) + 'Z' : '';
  const c = snapshot.counts || {};
  const lines = [];

  lines.push(
    `${st.bold(`GemPT Watch`)} ${st.dim(`v${snapshot.version || GEMPT_VERSION}`)}  `
    + `${st.cyan(`${c.active ?? 0} active`)} · `
    + `${(c.pending_alerts ?? 0) > 0 ? st.yellow(`${c.pending_alerts} ask_gemini`) : st.dim('0 alerts')} · `
    + `${st.dim(`${c.swarms ?? 0} swarm(s)`)}  `
    + `${st.dim(clock)}`,
  );
  lines.push(
    `${st.dim('Console:')} ${snapshot.console_url || 'http://127.0.0.1:3498/'} `
    + `${snapshot.console_ipc_active ? st.green('(live)') : st.dim('(stopped)')}  `
    + `${st.dim(`Filter: ${activeOnly ? 'active only' : 'active + recent'}`)}`,
  );
  lines.push(hr);

  // Pending ask_gemini alerts banner
  const alerts = snapshot.pending_alerts || [];
  if (alerts.length) {
    lines.push(st.bold(st.yellow(`! Pending ask_gemini Alerts (${alerts.length})`)));
    for (const alert of alerts.slice(0, 4)) {
      lines.push(
        `  ${st.yellow('▸')} ${st.cyan(alert.run_id.slice(0, 10))} `
        + `${st.bold(alert.call_id)} ${alert.reason ? st.dim(`[${alert.reason}]`) : ''}: `
        + `${truncateText(alert.question || '(awaiting reply)', Math.max(24, cols - 42))}`,
      );
      lines.push(`    ${st.dim('Reply:')} ${st.cyan(alert.reply_command)}`);
    }
    lines.push(hr);
  }

  // Runs list
  lines.push(st.bold(`Runs (${displayedRuns.length}${activeOnly ? ' active' : ' recent'})`));
  if (!displayedRuns.length) {
    lines.push(st.dim('  No runs found. Start one with `gempt run --goal "..."`'));
  } else {
    const maxRows = showDetail ? 8 : 14;
    const startIdx = Math.max(0, Math.min(selectedIndex - Math.floor(maxRows / 2), Math.max(0, displayedRuns.length - maxRows)));
    const visible = displayedRuns.slice(startIdx, startIdx + maxRows);
    const taskWidth = Math.max(20, cols - 58);
    lines.push(
      `  ${st.dim(padCell(' ', 2))}${st.bold(padCell('RUN', 11))} ${st.bold(padCell('STATE', 14))} `
      + `${st.bold(padCell('CLI', 9))} ${st.bold(padCell('TIME', 8))} ${st.bold('TASK')}`,
    );
    visible.forEach((run, offset) => {
      const idx = startIdx + offset;
      const isSelected = idx === selectedIndex;
      const pointer = isSelected ? st.cyan('❯') : ' ';
      const wtTag = run.worktree_path ? st.magenta(' [wt]') : '';
      const taskLabel = truncateText(run.title || run.goal || run.last_message || run.cwd || '', taskWidth);
      const rowText = `  ${pointer} ${st.cyan(padCell(String(run.run_id || '').slice(0, 10), 10))} `
        + `${padCell(stateBadge(run.state, st), 14)} `
        + `${padCell(truncateText(run.cli || 'codex', 9), 9)} `
        + `${padCell(formatDuration(run.elapsed_sec), 8)} `
        + `${taskLabel}${wtTag}`;
      lines.push(isSelected && color ? `\x1b[48;5;236m${rowText}\x1b[0m` : rowText);
    });
  }

  // Selected run detail drawer
  if (showDetail) {
    const sel = displayedRuns[selectedIndex];
    lines.push(hr);
    lines.push(`${st.bold('Selected Run')} ${st.cyan(sel.run_id)}  ${stateBadge(sel.state, st)}  ${st.dim(sel.model || sel.cli || '')}`);
    lines.push(`  ${st.dim('CWD:')}      ${truncateText(sel.cwd || '—', cols - 14)}`);
    if (sel.worktree_path) lines.push(`  ${st.dim('Worktree:')} ${truncateText(sel.worktree_path, cols - 14)}`);
    if (sel.last_command) lines.push(`  ${st.dim('Last cmd:')} ${truncateText(sel.last_command, cols - 14)}`);
    if (sel.last_message) lines.push(`  ${st.dim('Message:')}  ${truncateText(sel.last_message, cols - 14)}`);
    if (sel.error) lines.push(`  ${st.red('Error:')}    ${truncateText(sel.error, cols - 14)}`);
    const cmds = [`gempt logs ${sel.run_id} --follow`];
    if (sel.worktree_path) cmds.push(`gempt worktree diff ${sel.run_id}`);
    lines.push(`  ${st.dim('Inspect:')}  ${st.cyan(cmds.join('  |  '))}`);
  }

  // Swarm roster section
  const swarms = snapshot.swarms || [];
  lines.push(hr);
  lines.push(st.bold(`Swarm Roster (${swarms.length})`));
  if (!swarms.length) {
    lines.push(st.dim('  No recent swarms.'));
  } else {
    for (const sw of swarms.slice(0, 3)) {
      const roster = sw.roster || [];
      const activeWorkers = roster.filter((w) => ['working', 'waiting'].includes(w.state)).length;
      const shortSwarmId = truncateText(sw.swarm_id, 24);
      const swHeading = sw.title
        ? `${st.bold(truncateText(sw.title, Math.max(24, cols - 44)))} ${st.dim(`(${shortSwarmId}, #${sw.head}, ${activeWorkers}/${roster.length} active)`)}`
        : `${st.bold(shortSwarmId)} ${st.dim(`(#${sw.head}, ${activeWorkers}/${roster.length} active)`)}`;
      lines.push(`  ${swHeading}`);
      for (const worker of roster.slice(0, 6)) {
        lines.push(
          `    ${padCell(worker.name, 18)} ${padCell(stateBadge(worker.state, st), 10)} `
          + `${padCell(worker.cli || 'codex', 9)} ${st.dim(truncateText(worker.model || '—', 24))} `
          + `${st.dim(formatRelativeTime(worker.updated_at))}`,
        );
      }
      if (!roster.length) lines.push(`    ${st.dim('(no active workers)')}`);
    }
  }

  lines.push(hr);
  lines.push(st.dim('[q] quit  [r] refresh  [j/k or ↑/↓] select  [Enter] details  [a] active/all'));
  return lines.join('\n');
}

export async function runWatch({
  intervalMs = 1500,
  once = false,
  activeOnly = false,
  json = false,
  configPath,
  sessionsDir,
  magpieConfigDir,
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
} = {}) {
  const safeInterval = Math.max(250, Math.min(Number(intervalMs) || 1500, 60_000));
  const color = supportsColor(stdout, env);

  if (once || json || !stdout.isTTY) {
    const snapshot = await collectWatchSnapshot({ configPath, sessionsDir, magpieConfigDir, env });
    if (json) {
      stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
    } else {
      stdout.write(`${renderWatchFrame(snapshot, { activeOnly, selectedIndex: 0, showDetail: false }, { width: stdout.columns || 100, color })}\n`);
    }
    return 0;
  }

  const viewState = { selectedIndex: 0, showDetail: false, activeOnly: Boolean(activeOnly) };
  let latestSnapshot = null;
  let rendering = false;
  let stopped = false;

  const paint = () => {
    if (!latestSnapshot || stopped) return;
    const frame = renderWatchFrame(latestSnapshot, viewState, { width: stdout.columns || 100, color });
    stdout.write(`\x1b[H\x1b[2J${frame}\n`);
  };

  const refresh = async () => {
    if (rendering || stopped) return;
    rendering = true;
    try {
      latestSnapshot = await collectWatchSnapshot({ configPath, sessionsDir, magpieConfigDir, env });
      const list = viewState.activeOnly ? latestSnapshot.active_runs : latestSnapshot.runs;
      if (viewState.selectedIndex >= list.length) viewState.selectedIndex = Math.max(0, list.length - 1);
      paint();
    } finally {
      rendering = false;
    }
  };

  return new Promise((resolveDone) => {
    let timer = null;
    const cleanup = () => {
      if (stopped) return;
      stopped = true;
      if (timer) clearInterval(timer);
      if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
        try { stdin.setRawMode(false); } catch { /* ignore */ }
      }
      stdin.pause();
      stdin.off('data', onData);
      stdout.off('resize', paint);
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      stdout.write('\x1b[?25h\x1b[?1049l');
      resolveDone(0);
    };

    const onSignal = () => cleanup();
    const onData = (buf) => {
      const key = buf.toString('utf8');
      if (key === 'q' || key === 'Q' || key === '\u0003') {
        cleanup();
        return;
      }
      if (key === 'r' || key === 'R') {
        void refresh();
        return;
      }
      if (key === 'a' || key === 'A') {
        viewState.activeOnly = !viewState.activeOnly;
        viewState.selectedIndex = 0;
        paint();
        return;
      }
      if (key === '\r' || key === '\n') {
        viewState.showDetail = !viewState.showDetail;
        paint();
        return;
      }
      const list = viewState.activeOnly ? (latestSnapshot?.active_runs || []) : (latestSnapshot?.runs || []);
      if (key === 'j' || key === '\x1b[B') {
        if (list.length) viewState.selectedIndex = Math.min(list.length - 1, viewState.selectedIndex + 1);
        paint();
      } else if (key === 'k' || key === '\x1b[A') {
        if (list.length) viewState.selectedIndex = Math.max(0, viewState.selectedIndex - 1);
        paint();
      }
    };

    stdout.write('\x1b[?1049h\x1b[?25l');
    if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
      try { stdin.setRawMode(true); } catch { /* ignore */ }
    }
    stdin.resume();
    stdin.on('data', onData);
    stdout.on('resize', paint);
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    void refresh();
    timer = setInterval(() => { void refresh(); }, safeInterval);
  });
}
