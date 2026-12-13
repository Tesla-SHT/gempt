import { tr, locale, localizedFormat, errorText } from '../i18n.js';
import { EFFORT_HINTS, EFFORT_LABELS, EFFORT_NAMES, SANDBOX_HINTS, SANDBOX_NAMES } from './console-constants.js';
import { orderRunFamily, formatRootRunTotals } from './run-family.js';
import { consolePreference } from './console-preferences.js';
import { createEconomicsPanel } from './console-economics.js';

export function consoleOverview(ctx) {
  const economics = createEconomicsPanel(ctx);
function formatRunMeta(run) {
    if (run.remote_turn_unconfirmed) return tr('远端终态未确认');
    if (run.verification === 'passed') return tr('已通过');
    if (run.verification === 'failed' || run.state === 'failed') return tr('失败');
    if (run.state === 'waiting_gemini') return tr('等待 Gemini');
    if (run.state === 'interrupted') return tr('已中止');
    if (run.state === 'running' || run.state === 'queued') return tr('进行中');
    if (run.state === 'finished') return tr('已完成');
    if (run.state === 'outcome_unknown') return tr('状态未知');
    return run.state || tr('已记录');
  }

function renderActiveRoute(state) {
    ctx.$('active-tier-effort').textContent = ctx.formatEffortLabel(state.mcp_effort, state.auto_effort);
    ctx.$('active-slash-btn').hidden = !state.clients?.antigravity_installed;
  }

function renderReadiness(state) {
    const clients = state.clients || {};

    const chipMcp = ctx.$('chip-mcp');
    const chipMcpVal = ctx.$('chip-mcp-val');
    if (chipMcp && chipMcpVal) {
      if (clients.native_tools_registered) {
        chipMcp.dataset.tone = 'ok';
        const agentCount = Array.isArray(clients.native_tools_agents) ? clients.native_tools_agents.length : 0;
        chipMcpVal.textContent = agentCount > 0 ? tr("已自动同步 {0} 端", agentCount) : tr('Magpie 自动托管');
      } else if (clients.magpie_mcp_registered) {
        chipMcp.dataset.tone = 'ok';
        chipMcpVal.textContent = tr('Magpie MCP 已接入');
      } else {
        chipMcp.dataset.tone = 'neutral';
        chipMcpVal.textContent = tr('复制独立配置');
      }
    }

    const chipAgy = ctx.$('chip-agy');
    const paths = clients.agy_install;
    const setup = ctx.$('agy-setup');
    const install = ctx.$('agy-install');
    const link = ctx.$('agy-install-link');
    setup.hidden = !paths || !(ctx.transport.installAgy || ctx.transport.installPage);
    chipAgy.disabled = setup.hidden;
    if (!paths) {
      chipAgy.dataset.tone = clients.antigravity_installed ? 'ok' : 'neutral';
      ctx.$('chip-agy-val').textContent = clients.antigravity_installed ? tr('插件已安装') : tr('未安装');
      return;
    }
    const current = paths.installed_version || '—';
    const bundled = paths.bundled_version;
    const ready = clients.antigravity_installed && current === bundled;
    if (ready) {
      chipAgy.dataset.tone = 'ok';
      ctx.$('chip-agy-val').textContent = tr('已安装 v{0}', current);
      ctx.$('agy-setup-title').textContent = tr('Antigravity 插件已就绪（v{0}）', current);
      install.textContent = tr('重新安装 / 修复');
    } else if (clients.antigravity_installed) {
      chipAgy.dataset.tone = 'warn';
      ctx.$('chip-agy-val').textContent = tr('可更新 v{0}', bundled);
      ctx.$('agy-setup-title').textContent = tr('更新 Antigravity 插件到 v{0}（当前 {1}）', bundled, current);
      install.textContent = tr('一键更新到 v{0}', bundled);
    } else {
      chipAgy.dataset.tone = 'neutral';
      ctx.$('chip-agy-val').textContent = setup.hidden ? tr('未安装') : tr('未安装 · 去安装');
      ctx.$('agy-setup-title').textContent = tr('启用 Antigravity 集成');
      install.textContent = tr('一键安装 Antigravity 插件');
    }
    ctx.$('agy-target').textContent = paths.target;
    ctx.$('agy-bin').textContent = paths.bin_dir;
    install.hidden = !ctx.transport.installAgy;
    install.disabled = ctx.installingAgy;
    install.classList.toggle('is-ready', ready);
    link.classList.toggle('is-ready', ready);
    link.hidden = ctx.$('agy-copy-link').hidden = !ctx.transport.installPage;
    if (ctx.transport.installPage) {
      link.href = ctx.transport.installPage;
      link.textContent = tr('{0}（独立控制台）', install.textContent);
    }
  }

function renderActivity(state) {
    economics.render(state);
    const weekly = ctx.$('weekly-activity');
    if (weekly) {
      weekly.hidden = !state.activity_7d;
      if (state.activity_7d) {
        const { cache_hit_rate, bypass_count } = state.activity_7d;
        weekly.textContent = tr("近 7 天 · 委派提示缓存命中率 {0} · 旁路 {1} 轮",
          cache_hit_rate == null ? tr('暂无数据') : ctx.cacheRateText(cache_hit_rate), bypass_count);
      }
    }
    const list = ctx.$('activity-list');
    const count = ctx.$('activity-count');
    if (!list || !count) return;

    const runs = orderRunFamily(state.recent_runs || []).map((run) => ({
      depth: run.depth,
      tone: run.remote_turn_unconfirmed ? 'err'
        : run.verification === 'passed' ? 'ok'
        : (run.state === 'failed' || run.verification === 'failed' ? 'err' : 'neutral'),
      text: tr("执行 · {0} · {1}", ctx.titleCaseTier(run.tier || 'exec'), run.title || run.cwd_name || run.run_id.slice(0, 8)),
      meta: [formatRunMeta(run), formatRootRunTotals(run.root_totals)].filter(Boolean).join(' · '),
      runId: run.run_id, sessionId: run.session_id,
    }));
    const sessions = (state.recent_sessions || []).map((sess) => {
      const agentTag = sess.agent ? ` · ${sess.agent}` : '';
      return {
        tone: 'ok',
        text: `${sess.mode === 'exec' ? tr('执行') : tr('咨询')} · ${ctx.titleCaseTier(sess.tier || 'sonnet')}${agentTag} · ${sess.title || sess.cwd_name || tr('GPT 任务')}`,
        meta: tr("{0} 轮", Math.max(1, Math.floor((sess.turns || 0) / 2))),
        sessionId: sess.session_id, hasLive: sess.has_live_run,
      };
    });
    const rows = [...runs, ...sessions].slice(0, 5);
    const totals = state.activity_totals;
    count.textContent = totals ? tr("{0} 个请求 · {1} 个会话 · {2} 次运行", ctx.number(totals.requests), ctx.number(totals.sessions), ctx.number(totals.runs)) : '—';
    list.replaceChildren();

    if (!rows.length) {
      const li = document.createElement('li');
      li.className = 'recent-empty';
      li.textContent = tr('暂无最近委派记录。');
      list.appendChild(li);
      return;
    }

    for (const item of rows) {
      const li = document.createElement('li');
      li.className = 'recent-row';
      if (item.depth) li.dataset.helper = 'true';

      const left = document.createElement('span');
      left.className = 'recent-left';
      const dot = document.createElement('span');
      dot.className = 'recent-dot';
      dot.dataset.tone = item.tone;
      dot.setAttribute('aria-hidden', 'true');
      const linked = item.runId || item.hasLive;
      const text = ctx.node(linked ? 'button' : 'span', 'recent-text', item.text);
      if (linked) {
        text.type = 'button';
        text.onclick = () => ctx.navigate('live', { id: item.runId, sessionId: item.sessionId, focus: true });
      }
      left.append(dot, text);

      const meta = document.createElement('span');
      meta.className = 'recent-meta';
      meta.textContent = item.meta;

      li.append(left, meta);
      list.appendChild(li);
    }
  }

function renderLiveOverview(state) {
    const server = state.app_server;
    const runners = Array.isArray(state.runners) ? state.runners : [];
    const hasAnyRunner = state.has_any_runner ?? runners.some((r) => r.available);
    const codexMissing = state.codex_cli_available === false;
    const isMissingCodexMsg = Boolean(server?.error && /未找到\s*Codex\s*CLI|Codex CLI not found/i.test(server.error));
    const unavailable = appServerUnavailable(server);
    ctx.$('chip-app-server').disabled = restartDisabled(state);
    ctx.$('chip-app-server').title = ctx.controlsReadOnly ? tr('嵌入式只读视图') : '';
    ctx.$('chip-app-server').dataset.tone = (server?.error && !isMissingCodexMsg) ? 'warn' : server?.running ? 'ok' : 'neutral';
    if (!ctx.restartInFlight && !ctx.restartConfirmPending) {
      ctx.$('chip-app-server-val').textContent = codexMissing && !server?.running
        ? tr('未安装 Codex')
        : unavailable ? tr('未运行 · 在 Magpie 启动')
        : server?.error ? tr('异常 · 点此重启')
        : server?.running ? tr('运行中 · 重启')
        : tr('未运行 · 启动');
    }
    const error = ctx.$('app-server-error');
    const showRealError = Boolean(server?.error && !isMissingCodexMsg);
    error.textContent = showRealError ? errorText(server.error) : '';
    error.hidden = !showRealError;

    const zeroGuide = ctx.$('zero-cli-guide');
    if (zeroGuide) {
      const showZeroGuide = runners.length > 0 && !hasAnyRunner;
      zeroGuide.hidden = !showZeroGuide;
      if (showZeroGuide) {
        zeroGuide.textContent = tr('尚未检测到执行 CLI — 咨询（gpt_ask）仍可正常使用。安装任一受支持 CLI（如 npm install -g @openai/codex 或 npm install -g opencode-ai）即可启用自主执行与 Swarm。');
      }
    }

    const runs = state.active_runs || [];
    const list = ctx.$('active-run-list');
    ctx.$('active-runs').hidden = !runs.length;
    const focused = list.contains(document.activeElement) ? document.activeElement : null;
    const focusedRunId = focused?.closest('[data-run-id]')?.dataset.runId;
    let restoreFocus;
    list.replaceChildren(...orderRunFamily(runs).map((run) => {
      const row = ctx.node('li', 'active-run');
      if (run.depth) row.dataset.helper = 'true';
      row.dataset.runId = run.run_id;
      const info = ctx.node('div', 'active-run-info');
      const head = ctx.node('div', 'active-run-meta');
      const title = ctx.node('strong', '', run.title || tr('GPT 任务'));
      title.title = run.cwd || '';
      const status = runState(run);
      const phase = run.progress?.phase;
      const phaseLabel = tr(ctx.phases[phase]) || phase;
      head.append(statusBadge(run), title);
      if (run.root_totals) info.append(head, preview('run-preview', formatRootRunTotals(run.root_totals)));
      if (phaseLabel && phaseLabel !== (tr(ctx.statuses[status]) || status)) {
        head.append(ctx.node('span', 'run-phase', phaseLabel));
      }
      const elapsed = ctx.node('span', 'run-elapsed', runElapsed(run.started_at || run.created_at));
      elapsed.hidden = !elapsed.textContent;
      head.append(elapsed);
      if (!run.root_totals) info.append(head);
      const command = run.progress?.recent_commands?.at(-1);
      const snippet = (typeof command === 'string' ? command : command?.command) || run.progress?.last_message;
      if (snippet) info.append(preview('run-preview', snippet));
      const question = pendingQuestion(run)?.question;
      if (question) info.append(preview('run-question', question));
      if (run.remote_turn_unconfirmed) {
        info.append(preview('run-question', tr('远端回合终态未确认：请勿同会话盲目并发派发，可点击「中止确认」向远端补发中断。')));
      }
      const actions = ctx.node('div', 'active-run-actions');
      const detail = ctx.button(tr('查看详情'));
      detail.dataset.runAction = 'detail';
      detail.onclick = () => ctx.navigate('live', { id: run.run_id, sessionId: run.session_id, focus: true });
      const interrupt = interruptButton(run, run.remote_turn_unconfirmed ? tr('中止确认') : tr('中止'));
      actions.append(detail, interrupt);
      row.append(info, actions);
      if (run.run_id === focusedRunId) restoreFocus = focused.dataset.runAction === 'detail' ? detail : interrupt;
      return row;
    }));
    restoreFocus?.focus({ preventScroll: true });
  }

async function refreshRunState() {
    if (!ctx.visible || ctx.activeTab !== 'overview' || ctx.runStateFetch) return;
    const abort = ctx.runStateFetch = new AbortController();
    try {
      const data = await ctx.transport.getRunState({ signal: abort.signal });
      if (abort.signal.aborted) return;
      if (ctx.latestState) ctx.latestState = { ...ctx.latestState, ...data };
      renderLiveOverview(data);
    } catch (error) {
      if (!abort.signal.aborted) ctx.$('active-run-list').title = errorText(error.message);
    } finally {
      if (ctx.runStateFetch === abort) ctx.runStateFetch = null;
    }
  }

function runState(record) {
    return record?.state || record?.status;
  }

function isActiveRun(record) {
    return ctx.activeRunStates.has(runState(record));
  }

function statusBadge(record) {
    const status = runState(record);
    const unconfirmed = Boolean(record?.remote_turn_unconfirmed);
    const badge = ctx.node('span', 'activity-status', unconfirmed ? tr('远端终态未确认') : (tr(ctx.statuses[status]) || status));
    badge.dataset.status = status;
    if (unconfirmed) {
      badge.dataset.unconfirmed = 'true';
      badge.title = tr('远端回合可能仍在运行，请等待当前回合结束');
      badge.style.color = 'var(--activity-amber, var(--gp-warn))';
      badge.style.fontWeight = '600';
    }
    if (record.retried) badge.append(tr(' · 重试'));
    return badge;
  }

function pendingQuestion(run) {
    return runState(run) === 'waiting_gemini' ? run.pending_tool_call?.arguments : null;
  }

async function findRunRequest(runId, signal) {
    const { items } = await ctx.transport.listActivity('requests', { run_id: runId }, { signal });
    return items.find((request) => request.run_id === runId);
  }

function interruptButton(run, label) {
    const control = ctx.button(label, 'activity-link run-interrupt');
    control.dataset.runAction = 'interrupt';
    if (ctx.controlsReadOnly) {
      control.disabled = true;
      control.title = tr('嵌入式只读视图');
      return control;
    }
    if (!run.can_interrupt) {
      control.disabled = true;
      control.title = run.control_reason === 'waiting_for_turn' ? tr('等待执行器启动当前轮') : tr('当前回合无法中止');
      return control;
    }
    const id = run.run_id;
    control.disabled = ctx.interrupts.has(id);
    control.onclick = async () => {
      if (ctx.interrupts.has(id)) return;
      ctx.interrupts.add(id);
      control.disabled = true;
      try {
        await ctx.transport.runAction('interrupt_run', { run_id: id });
        ctx.showToast(run.remote_turn_unconfirmed ? tr('已发送中断确认请求') : tr('已发送中止请求'));
      } catch (err) {
        ctx.showToast(tr("中止失败 · {0}", errorText(err.message)), 'error');
      } finally {
        ctx.interrupts.delete(id);
        control.disabled = false;
        await Promise.all([ctx.refreshState(), ctx.refreshActivityView(ctx.activityViews[ctx.activeTab])]);
      }
    };
    return control;
  }

function runElapsed(time) {
    const start = typeof time === 'number' ? time * 1000 : Date.parse(time);
    return Number.isFinite(start) ? ctx.duration(Math.max(0, (Date.now() - start) / 1000)) : '';
  }

function preview(className, value) {
    const line = ctx.node('p', className, value.replace(/\s+/g, ' ').trim());
    line.title = line.textContent;
    return line;
  }

function appServerUnavailable(server) {
    return ctx.transport.appServerObserveOnly && !server?.pid;
  }

function restartDisabled(state) {
    return ctx.controlsReadOnly || ctx.restartInFlight || appServerUnavailable(state?.app_server)
      || (state?.codex_cli_available === false && !state?.app_server?.running);
  }

function clearRestartConfirm() {
    ctx.restartConfirmPending = false;
    if (ctx.restartConfirmTimer) {
      clearTimeout(ctx.restartConfirmTimer);
      ctx.restartConfirmTimer = null;
    }
  }

async function restartAppServerAction() {
    if (restartDisabled(ctx.latestState)) return;
    const chip = ctx.$('chip-app-server');
    const val = ctx.$('chip-app-server-val');
    const force = ctx.restartConfirmPending;
    clearRestartConfirm();
    ctx.restartInFlight = true;
    if (chip) chip.disabled = true;
    if (val) val.textContent = tr('重启中…');
    try {
      await ctx.transport.runAction('restart_app_server', { force });
      ctx.showToast(tr('共享 Codex app-server 已重启'));
      await ctx.refreshState({ manual: false });
    } catch (err) {
      if (err.status === 409 && err.data?.active_runs && !force) {
        ctx.restartConfirmPending = true;
        if (val) val.textContent = tr('再点强制重启');
        ctx.showToast(err.message || tr('当前有运行中任务，再点一次将强制重启 Codex 服务'), 'error');
        ctx.restartConfirmTimer = setTimeout(() => {
          clearRestartConfirm();
          if (ctx.latestState) renderLiveOverview(ctx.latestState);
        }, 5000);
        return;
      }
      ctx.showToast(tr("重启失败: {0}", errorText(err.message)), 'error');
      await ctx.refreshState({ manual: false });
    } finally {
      ctx.restartInFlight = false;
      if (chip) chip.disabled = restartDisabled(ctx.latestState);
    }
  }

  return { formatRunMeta, renderActiveRoute, renderReadiness, renderActivity, renderLiveOverview, refreshRunState, runState, isActiveRun, statusBadge, pendingQuestion, findRunRequest, interruptButton, runElapsed, preview, appServerUnavailable, restartDisabled, clearRestartConfirm, restartAppServerAction };
}
