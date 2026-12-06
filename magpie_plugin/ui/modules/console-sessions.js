import { tr, locale, localizedFormat, errorText } from '../i18n.js';
import { EFFORT_HINTS, EFFORT_LABELS, EFFORT_NAMES, SANDBOX_HINTS, SANDBOX_NAMES } from './console-constants.js';
import { orderRunFamily, formatRootRunTotals } from './run-family.js';
import { consolePreference } from './console-preferences.js';

export function consoleSessions(ctx) {
function sessionRow(view, session) {
    const row = ctx.node('div', 'activity-session-entry');
    const summary = ctx.button('', 'activity-session-row');
    summary.dataset.activityId = session.id;
    const icon = ctx.node('span', 'activity-session-icon', session.mode === 'exec' ? '>_' : '≡');
    icon.setAttribute('aria-hidden', 'true');
    const who = ctx.node('span', 'activity-session-who');
    const title = ctx.node('strong', '', session.title || tr('GPT 任务'));
    title.title = session.title;
    const meta = ctx.node('small', '', [session.model, ctx.filterLabel('tier', session.tier), ctx.when(session.updated_at)].filter(Boolean).join(' · '));
    const folder = ctx.node('span', 'session-folder', session.cwd);
    folder.title = session.cwd;
    meta.title = [meta.textContent, session.cwd].filter(Boolean).join(' · ');
    if (session.cwd) meta.append(folder);
    who.append(title, meta);
    const tokens = ctx.node('span', 'activity-session-num');
    tokens.append(ctx.node('b', '', ctx.number(session.usage.total_tokens, true)));
    if (session.usage.total_tokens != null) {
      tokens.title = `${ctx.number(session.usage.total_tokens)} token`;
      tokens.append(ctx.node('small', '', tr("输入 {0} · 输出 {1}", ctx.number(session.usage.input_tokens, true), ctx.number(session.usage.output_tokens, true))));
    }
    const arrow = ctx.node('span', 'activity-session-go', '›');
    arrow.setAttribute('aria-hidden', 'true');
    summary.append(icon, who, ctx.node('span', 'activity-badge', tr(ctx.modes[session.mode])));
    if (ctx.isActiveRun(session) || session.state === 'interrupted') summary.append(ctx.statusBadge(session));
    summary.append(tokens,
      ctx.node('span', 'activity-session-turns', tr("{0} 轮", ctx.number(session.turn_count))), arrow);
    summary.onclick = () => ctx.navigateActivityTab(view.kind, false, session.id);
    row.append(summary);
    if (session.live_run_id) {
      const live = ctx.button(tr('实时流 ›'));
      live.onclick = () => ctx.navigate('live', { id: session.live_run_id, sessionId: session.session_id, focus: true });
      row.append(live);
    }
    return row;
  }

function copyButton(value, label) {
    const copy = ctx.button(tr('复制'));
    copy.setAttribute('aria-label', tr("复制{0}", label));
    copy.onclick = () => ctx.copyText(value, tr("已复制{0}", label));
    return copy;
  }

function detailLine(list, label, value, copy = false, action) {
    if (value == null || value === '') return;
    const body = ctx.node('dd');
    if (value instanceof Node) body.append(value);
    else body.textContent = value;
    if (copy) body.append(' ', copyButton(value, label));
    if (action) body.append(' ', action);
    list.append(ctx.node('dt', '', label), body);
  }

function detailText(parent, label, value) {
    if (!value) return;
    const section = ctx.node('section', 'activity-detail-text');
    const head = ctx.node('header');
    head.append(ctx.node('h4', '', label), copyButton(value, label));
    section.append(head, ctx.node('pre', '', value));
    parent.append(section);
  }

function renderRunProgress(run) {
    const progress = run.progress;
    const question = ctx.pendingQuestion(run);
    if (!progress && !question) return [];
    const box = ctx.node('section', 'activity-detail-box');
    const info = ctx.node('dl', 'activity-detail-info');
    detailLine(info, tr('当前阶段'), tr(ctx.phases[progress?.phase]) || progress?.phase);
    box.append(info);
    const commands = progress?.recent_commands?.map((entry) => typeof entry === 'string' ? entry : [
      entry.command, entry.exit_code == null ? '' : tr("退出码 {0}", entry.exit_code),
    ].filter(Boolean).join('\n'));
    detailText(box, tr('最近命令'), commands?.join('\n\n'));
    detailText(box, tr('已触及文件'), progress?.touched_files?.join('\n'));
    detailText(box, tr('实时输出摘要'), progress?.last_message);
    if (question) {
      detailText(box, tr('等待 Gemini 回复'), [question.question, question.reason && tr("原因　{0}", question.reason),
        ...(question.media_paths || [])].filter(Boolean).join('\n'));
    }
    return box.querySelector('dt, pre') ? [box] : [];
  }

function usageText(usage) {
    return usage.total_tokens == null ? '—' : [
      `${ctx.number(usage.total_tokens)} token`, tr("输入 {0}", ctx.number(usage.input_tokens)), tr("输出 {0}", ctx.number(usage.output_tokens)),
      tr("缓存读取 {0}", ctx.number(usage.cache_read_tokens)), tr("缓存写入 {0}", ctx.number(usage.cache_write_tokens)),
      ...(usage.reasoning_tokens == null ? [] : [tr("推理 {0}", ctx.number(usage.reasoning_tokens))]),
    ].join(' · ');
  }

function detailLink(tab, id, label) {
    const link = ctx.node('a', 'activity-link', label);
    link.href = `#${tab}/${encodeURIComponent(id)}`;
    link.onclick = (event) => {
      event.preventDefault();
      ctx.navigate(tab, { id, focus: true });
    };
    return link;
  }

function eventText(event) {
    if (event.type === 'command') return [event.command, event.output].filter(Boolean).join('\n');
    if (event.type === 'files') return event.paths.join('\n');
    if (event.type === 'ask_gemini') {
      const args = event.arguments ?? {};
      return [args.question, args.reason, args.context, ...(args.media_paths || []), event.result].filter(Boolean).join('\n');
    }
    return event.text;
  }

function renderTimeline(turn) {
    if (!turn.timeline.length && !turn.timeline_truncated) return null;
    const section = ctx.node('section', 'activity-detail-text activity-trace');
    section.append(ctx.node('h4', '', tr('执行轨迹')));
    const list = ctx.node('ol', 'activity-events');
    for (const event of turn.timeline) {
      const item = ctx.node('li', 'activity-event');
      const title = ctx.eventTitle(event);
      if (event.type === 'reasoning' || event.type === 'command' || event.type === 'ask_gemini') {
        const details = ctx.node('details');
        details.dataset.event = `${turn.id}/${event.type}/${event.id}`;
        details.append(ctx.node('summary', '', title), ctx.node('pre', '', eventText(event)));
        item.append(details);
      } else {
        item.append(ctx.node('strong', '', title), ctx.node('pre', '', eventText(event)));
      }
      list.append(item);
    }
    section.append(list);
    if (turn.timeline_truncated) section.append(ctx.node('p', 'activity-muted', tr('仅显示可载入的近期事件。')));
    return section;
  }

function renderGatewayRequests(rows) {
    if (!rows.length) return null;
    const section = ctx.node('section', 'activity-detail-text');
    section.append(ctx.node('h4', '', tr("底层网关调用 · {0} 次", ctx.number(rows.length))));
    const wrap = ctx.node('div', 'ledger-wrap activity-gateway-wrap');
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', tr('底层网关调用明细'));
    const table = ctx.node('table', 'activity-ledger activity-gateway');
    const columns = [
      [tr('时间'), (r) => ctx.when(r.timestamp)], [tr('请求模型'), (r) => r.requested_model], [tr('发送模型'), (r) => r.sent_model],
      [tr('响应模型'), (r) => r.model], [tr('供应商 · 账号'), ctx.providerText], [tr('状态码'), (r) => r.status_code],
      ['TTFT', (r) => ctx.msText(r.ttft_ms)], [tr('耗时'), (r) => ctx.msText(r.duration_ms)],
      [tr('速度'), (r) => ctx.speedText(r.tokens_per_sec)], [tr('输入'), (r) => ctx.number(r.input_tokens)],
      [tr('输出'), (r) => ctx.number(r.output_tokens)], [tr('缓存读取'), (r) => ctx.number(r.cache_read_tokens)],
      [tr('缓存写入'), (r) => ctx.number(r.cache_write_tokens)], [tr('费用'), (r) => ctx.costText(r.cost_usd)],
    ];
    const header = table.createTHead().insertRow();
    for (const [label] of columns) {
      const th = ctx.node('th', '', label);
      th.scope = 'col';
      header.append(th);
    }
    const body = table.createTBody();
    for (const row of rows) {
      const tr = body.insertRow();
      for (const [, value] of columns) tr.insertCell().textContent = value(row) || '—';
    }
    wrap.append(table);
    section.append(wrap);
    return section;
  }

function renderTurn(r, heading) {
    const box = ctx.node('article', 'activity-detail-box');
    if (heading) {
      const head = ctx.node('header', 'activity-turn-head');
      head.append(ctx.node('h3', '', heading), detailLink('requests', r.id, tr('查看该轮请求 ›')));
      box.append(head);
    }
    const info = ctx.node('dl', 'activity-detail-info');
    const add = (label, value, copy = false) => detailLine(info, label, value, copy);
    add(tr('时间'), ctx.when(r.timestamp));
    add(tr('模式'), tr(ctx.modes[r.mode]));
    add(tr('状态'), ctx.statusBadge(r));
    if (r.remote_turn_unconfirmed) {
      add(tr('远端状态'), tr('远端终态未确认（请勿同会话盲目并发派发，可尝试中止以确认终态）'));
    }
    add('Agent', r.agent);
    add(tr('请求模型'), r.requested_model);
    add(tr('发送模型'), r.sent_model);
    add(tr('响应模型'), r.model);
    add(tr('供应商 · 账号'), ctx.providerText(r));
    add(tr('档位'), r.tier && ctx.titleCaseTier(r.tier));
    if (r.requested_effort && r.requested_effort !== r.applied_effort) {
      add(tr('请求的推理强度'), r.requested_effort);
      add(tr('实际推理强度'), r.applied_effort || tr('未应用'));
    } else {
      add(tr('推理强度'), r.applied_effort || r.reasoning_effort);
    }
    add(tr('执行方式'), r.transport);
    add(tr('只读模式'), r.applied_read_only);
    add(tr('耗时'), ctx.duration(r.elapsed_sec));
    add('TTFT', ctx.msText(r.ttft_ms));
    add(tr('速度'), ctx.speedText(r.tokens_per_sec));
    add(tr('费用'), ctx.costText(r.cost_usd));
    add('Token', usageText(r.usage));
    add(tr('文件夹'), r.cwd, true);
    detailLine(info, tr('会话 ID'), r.session_id, true, !heading && r.session_id
      ? detailLink('sessions', r.session_id, tr('查看所属会话 ›')) : null);
    detailLine(info, tr('运行 ID'), r.run_id, true, r.run_id
      ? detailLink('live', r.run_id, tr('查看实时流 ›')) : null);
    add(tr('原生会话 ID'), r.native_session_id, true);
    add(tr('验证'), tr(ctx.checks[r.verification.status]) || r.verification.status);
    box.append(info);
    detailText(box, tr('目标'), r.goal);
    if (r.prompt !== r.goal) detailText(box, tr('提示词'), r.prompt);
    if (!r.timeline.some((event) => event.type === 'agent_message' && event.phase === 'final_answer' && event.text === r.reply)) {
      detailText(box, r.reply_is_preview ? tr('回复预览') : tr('回复'), r.reply);
    }
    detailText(box, tr('错误'), r.error);
    detailText(box, tr('要求验证'), r.verification.requested);
    detailText(box, tr('验证检查'), ctx.commandText(r.verification.checks));
    if (!r.timeline.some((event) => event.type === 'command')) detailText(box, tr('执行的命令'), ctx.commandText(r.commands));
    const timeline = renderTimeline(r);
    if (timeline) box.append(timeline);
    const gateway = renderGatewayRequests(r.gateway_requests);
    if (gateway) box.append(gateway);
    return box;
  }

function renderSessionDetail(session) {
    const box = ctx.node('section', 'activity-detail-box');
    const info = ctx.node('dl', 'activity-detail-info');
    const latestRun = session.turns.findLast((turn) => turn.run_id);
    detailLine(info, tr('会话 ID'), session.session_id, true, latestRun
      ? detailLink('live', latestRun.run_id, tr('查看实时流 ›')) : null);
    detailLine(info, tr('文件夹'), session.cwd, true);
    detailLine(info, tr('模式'), tr(ctx.modes[session.mode]));
    detailLine(info, tr('时间'), session.created_at && session.created_at !== session.updated_at
      ? `${ctx.when(session.created_at)} – ${ctx.when(session.updated_at)}` : ctx.when(session.updated_at));
    detailLine(info, tr('轮次'), ctx.number(session.turn_count));
    detailLine(info, 'Token', usageText(session.usage));
    detailLine(info, tr('耗时'), ctx.duration(session.elapsed_sec));
    detailLine(info, tr('总费用'), ctx.costText(session.cost_usd));
    box.append(info);
    return [box, ...session.turns.map((turn) => renderTurn(turn, turn.turn == null
      ? tr('执行记录') : tr("第 {0} 轮", ctx.number(turn.turn))))];
  }

function downloadActivity(file, value) {
    const url = URL.createObjectURL(value);
    const link = document.createElement('a');
    link.href = url;
    link.download = file;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

function exportSession(session) {
    const inline = (value) => String(value ?? '—').replace(/\s*\r?\n\s*/g, ' ')
      .replace(/[\\`*_{}\[\]()#+.!<>|&~]/g, '\\$&');
    const textSection = (label, value) => {
      if (!value) return '';
      let fenceLength = 3;
      for (const [run] of value.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, run.length + 1);
      const fence = '`'.repeat(fenceLength);
      return `### ${label}\n\n${fence}text\n${value}\n${fence}\n\n`;
    };
    const meta = (label, value) => `- ${label}　${inline(value)}\n`;
    let markdown = `# ${inline(session.title || tr('GPT 会话'))}\n\n`
      + meta(tr('会话 ID'), session.session_id) + meta(tr('文件夹'), session.cwd || '—')
      + meta(tr('模式'), tr(ctx.modes[session.mode])) + meta(tr('模型'), session.model || '—')
      + meta(tr('创建'), ctx.when(session.created_at)) + meta(tr('更新'), ctx.when(session.updated_at))
      + meta(tr('轮次'), session.turn_count) + meta(tr('总费用'), ctx.costText(session.cost_usd)) + '\n';
    for (const turn of session.turns) {
      const events = (kind) => turn.timeline.filter((event) => event.type === kind);
      const loggedCommands = events('command');
      const commands = [...turn.commands, ...loggedCommands.filter((event) =>
        !turn.commands.some((prior) => (typeof prior === 'string' ? prior : prior.command) === event.command))];
      markdown += `## ${turn.turn == null ? tr('执行记录') : tr("第 {0} 轮", turn.turn)}\n\n`
        + meta(tr('请求 ID'), turn.id) + meta(tr('时间'), ctx.when(turn.timestamp)) + meta(tr('模型'), turn.model || '—')
        + meta(tr('状态'), tr(ctx.statuses[ctx.runState(turn)]) || ctx.runState(turn))
        + meta(tr('验证'), tr(ctx.checks[turn.verification.status]) || turn.verification.status || '—') + '\n'
        + textSection(tr('目标'), turn.goal) + textSection(tr('思考过程摘要'), events('reasoning').map(eventText).join('\n\n'))
        + textSection(tr('回复'), turn.reply || events('agent_message').map(eventText).join('\n\n'))
        + textSection(tr('命令'), ctx.commandText(commands)) + textSection(tr('要求验证'), turn.verification.requested)
        + textSection(tr('验证结果'), ctx.commandText(turn.verification.checks));
      if (turn.timeline_truncated) markdown += tr('部分轨迹已截断。\n\n');
    }
    downloadActivity(`${session.session_id}.md`, new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
  }

  return { sessionRow, copyButton, detailLine, detailText, renderRunProgress, usageText, detailLink, eventText, renderTimeline, renderGatewayRequests, renderTurn, renderSessionDetail, downloadActivity, exportSession };
}
