import { tr, locale, localizedFormat, errorText } from '../i18n.js';
import { EFFORT_HINTS, EFFORT_LABELS, EFFORT_NAMES, SANDBOX_HINTS, SANDBOX_NAMES } from './console-constants.js';
import { orderRunFamily, formatRootRunTotals } from './run-family.js';
import { consolePreference } from './console-preferences.js';

export function consoleActivityList(ctx) {
function setActivityFacets(view, facets) {
    for (const select of view.list.querySelectorAll('[data-filter]')) {
      const key = select.dataset.filter;
      const picked = select.value;
      const options = new Map((facets[key] || [])
        .filter(({ value }) => key !== 'status' || !['failed', 'retried'].includes(value))
        .map(({ value, count }) => [value, count]));
      if (picked && !options.has(picked)) options.set(picked, 0);
      select.replaceChildren(select.options[0], ...Array.from(options, ([value, count]) => {
        const option = new Option(`${ctx.filterLabel(key, value)} · ${ctx.number(count)}`, value);
        option.title = value;
        return option;
      }));
      select.value = picked;
      select.classList.toggle('is-set', Boolean(picked));
    }
  }

function closeActivityDetail(view, restore = true) {
    const open = view.open;
    if (!open) return;
    open.abort?.abort();
    view.open = null;
    view.detail.hidden = true;
    view.detail.replaceChildren();
    view.list.hidden = false;
    if (!restore) return;
    const row = [...view.results.querySelectorAll('[data-activity-id]')]
      .find((row) => row.dataset.activityId === open.id);
    (row || ctx.$(`tab-${view.kind}`)).focus({ preventScroll: true });
    ctx.scrollTarget.scrollTo(0, open.scroll);
  }

async function loadActivityDetail(view, refresh = false) {
    if (!ctx.visible || ctx.activeTab !== view.kind) return;
    const open = view.open;
    open.abort?.abort();
    const abort = open.abort = new AbortController();
    const body = view.detail.querySelector('.activity-detail-body');
    body.setAttribute('aria-busy', 'true');
    try {
      const fetchDetail = (id) => ctx.transport.getActivity(view.kind, id, { signal: abort.signal });
      let data;
      try {
        data = await fetchDetail(open.id);
      } catch (error) {
        if (error.status !== 404 || !open.runId || abort.signal.aborted) throw error;
        // A finished run can move into its session's numbered turn.
        const request = await ctx.findRunRequest(open.runId, abort.signal);
        if (!request || request.id === open.id) throw error;
        open.id = request.id;

        data = await fetchDetail(open.id);
      }
      if (abort.signal.aborted) return;
      open.syncedAt = Date.now();
      open.refreshError = '';
      if (view.kind === 'requests' && data.run_id) open.runId = data.run_id;
      const rendered = JSON.stringify(data);
      if (open.rendered === rendered && !body.querySelector('button:disabled')) return;
      open.rendered = rendered;
      open.data = data;
      renderActivityDetail(view, data);
    } catch (err) {
      if (abort.signal.aborted) return;
      if (refresh && open.rendered) {
        open.refreshError = err.message;
        return;
      }
      open.rendered = null;
      open.data = null;
      const retry = ctx.button(tr('重试'));
      retry.onclick = () => loadActivityDetail(view);
      body.replaceChildren(ctx.node('p', 'activity-empty', tr("读取详情失败（{0}）", errorText(err.message))), retry);
    } finally {
      if (!abort.signal.aborted) {
        open.abort = null;
        body.removeAttribute('aria-busy');
        ctx.renderSyncStatus();
        ctx.syncLivePoll();
      }
    }
  }

function renderActivityDetail(view, data) {
    const body = view.detail.querySelector('.activity-detail-body');
    const session = view.kind === 'sessions';
    const run = session ? data.turns.findLast(ctx.isActiveRun) || data : data;
    const head = ctx.node('header', 'activity-detail-head');
    head.append(ctx.node('h2', '', data.title || (session ? tr('GPT 会话') : tr('请求详情'))));
    if (ctx.runState(run)) head.append(ctx.statusBadge(run));
    const focusedInterrupt = body.contains(document.activeElement)
      && document.activeElement.dataset.runAction === 'interrupt';
    const interrupt = run.run_id && (['running', 'waiting_gemini'].includes(ctx.runState(run)) || run.remote_turn_unconfirmed)
      ? ctx.interruptButton(run, run.remote_turn_unconfirmed ? tr('尝试中止确认') : tr('中止当前轮')) : null;
    if (interrupt) head.append(interrupt);
    if (session) {
      const exportButton = ctx.button(tr('导出 Markdown'));
      exportButton.onclick = () => ctx.exportSession(data);
      head.append(exportButton);
    }
    const expanded = new Set([...body.querySelectorAll('details[open]')].map((details) => details.dataset.event));
    body.replaceChildren(head, ...ctx.renderRunProgress(run), ...(session ? ctx.renderSessionDetail(data) : [ctx.renderTurn(data)]));
    for (const details of body.querySelectorAll('details[data-event]')) details.open = expanded.has(details.dataset.event);
    if (focusedInterrupt) (interrupt || view.detail.querySelector('.activity-back')).focus({ preventScroll: true });
  }

function openActivityDetail(view, id) {
    view.open?.abort?.abort();
    const runId = /^run-([a-f0-9]{32})$/.exec(id)?.[1];
    view.open = { id, linkId: id, runId, scroll: ctx.root.scrollTop };
    const back = ctx.button(view.kind === 'requests' ? tr('‹ 请求') : tr('‹ 会话'), 'activity-link activity-back');
    back.onclick = () => ctx.navigateActivityTab(view.kind);
    const body = ctx.node('div', 'activity-detail-body');
    body.append(ctx.node('p', 'activity-empty', view.kind === 'sessions' ? tr('正在读取会话…') : tr('正在读取请求…')));
    view.detail.replaceChildren(back, body);
    view.list.hidden = true;
    view.detail.hidden = false;
    ctx.scrollTarget.scrollTo(0, 0);
    back.focus({ preventScroll: true });
    void loadActivityDetail(view);
  }

function activityQuery(view) {
    const query = new URLSearchParams({ q: view.list.querySelector('.activity-search').value.trim() });
    if (view.range !== 'all') query.set('range', view.range);
    for (const select of view.list.querySelectorAll('[data-filter]')) {
      if (select.value && select.dataset.filter !== 'status') query.set(select.dataset.filter, select.value);
    }
    if (view.status) query.set('status', view.status);
    return query;
  }

async function loadActivityList(view, offset = 0, append = false, refresh = false) {
    if (!ctx.visible || ctx.activeTab !== view.kind) return;
    view.listFetch?.abort();
    const abort = view.listFetch = new AbortController();
    const limit = refresh && view.kind === 'sessions' ? Math.max(ctx.activityPageSize, view.items.length) : ctx.activityPageSize;
    const query = activityQuery(view);
    query.set('offset', offset);
    query.set('limit', Math.min(100, limit));
    const pagers = view.list.querySelectorAll('[data-page]');
    for (const control of pagers) control.disabled = true;
    view.results.setAttribute('aria-busy', 'true');
    if (!view.loaded) view.results.replaceChildren(ctx.node('div', 'activity-empty', tr('正在读取记录…')));
    try {
      const fetchPage = () => ctx.transport.listActivity(view.kind, {
        ...Object.fromEntries(query),
        offset: Number(query.get('offset')), limit: Number(query.get('limit')),
      }, { signal: abort.signal });
      const data = await fetchPage();
      // Preserve the expanded session list when refreshing live rows.
      while (data.items.length < Math.min(limit, data.total - offset) && !abort.signal.aborted) {
        query.set('offset', offset + data.items.length);
        query.set('limit', Math.min(100, limit - data.items.length));
        const next = await fetchPage();
        if (!next.items.length) break;
        data.items.push(...next.items);
      }
      if (abort.signal.aborted) return;
      if (offset > 0 && data.total <= offset && !append) {
        return loadActivityList(view, Math.max(0, Math.ceil(data.total / ctx.activityPageSize) - 1) * ctx.activityPageSize, false, refresh);
      }
      view.loaded = true;
      view.offset = data.offset;
      view.total = data.total;
      view.page = { data, query, end: view.offset + data.items.length };
      renderActivityList(view, append);
      view.syncedAt = Date.now();
      view.refreshError = '';
    } catch (err) {
      if (abort.signal.aborted) return;
      if (refresh && view.loaded) {
        view.refreshError = err.message;
        for (const control of pagers) control.disabled = control.dataset.page === 'newer' ? view.offset <= 0
          : view.kind === 'requests' && view.offset + view.items.length >= view.total;
        return;
      }
      const retry = ctx.button(tr('重试'));
      // Rebuild the first page if a failed load replaced its rows.
      retry.onclick = () => loadActivityList(view);
      const error = ctx.node('div', 'activity-empty', tr("读取记录失败（{0}） ", errorText(err.message)));
      error.append(retry);
      view.results.replaceChildren(error);
      view.loaded = false;
      view.page = null;
      view.refreshError = '';
    } finally {
      if (!abort.signal.aborted) {
        view.listFetch = null;
        view.results.removeAttribute('aria-busy');
        ctx.renderSyncStatus();
        ctx.syncLivePoll();
      }
    }
  }

function renderActivityList(view, append = false, replaceItems = true) {
    const { data, query, end } = view.page;
    const pagers = view.list.querySelectorAll('[data-page]');
    const focusedId = view.results.contains(document.activeElement) && document.activeElement.dataset.activityId;
    if (append) {
      const drawn = new Set(view.items.map((row) => row.id));
      const next = data.items.filter((row) => !drawn.has(row.id));
      view.items.push(...next);
      view.results.append(...next.map((session) => ctx.sessionRow(view, session)));
    } else {
      if (replaceItems) view.items = data.items;
      if (!view.items.length) {
        const filtered = query.get('q') || [...query.keys()].some((key) => !['q', 'offset', 'limit'].includes(key));
        const message = view.kind === 'requests' ? (filtered ? tr('没有符合这些筛选条件的请求。') : tr('暂无请求。'))
          : (filtered ? tr('没有匹配的会话。') : tr('暂无会话。'));
        view.results.replaceChildren(ctx.node('div', 'activity-empty', message));
      } else if (view.kind === 'requests') {
        ctx.renderLedger(view);
      } else {
        view.results.replaceChildren(...view.items.map((session) => ctx.sessionRow(view, session)));
      }
    }
    if (focusedId) {
      const row = [...view.results.querySelectorAll('[data-activity-id]')]
        .find((row) => row.dataset.activityId === focusedId);
      row?.focus({ preventScroll: true });
    }
    setActivityFacets(view, data.facets);
    ctx.renderActivitySummary(view, data);
    if (view.kind === 'requests') {
      const pager = view.list.querySelector('.activity-pager');
      pager.hidden = data.total <= ctx.activityPageSize;
      pager.querySelector('span').textContent = tr("第 {0}–{1} 条，共 {2} 条", ctx.number(view.offset + 1), ctx.number(end), ctx.number(data.total));
      pagers[0].disabled = view.offset <= 0;
      pagers[1].disabled = end >= data.total;
    } else {
      pagers[0].hidden = end >= data.total;
      pagers[0].textContent = tr("显示另外 {0} 个", ctx.number(Math.min(data.total - end, ctx.activityPageSize)));
      pagers[0].disabled = false;
    }
  }

function refreshActivityView(view) {
    if (!ctx.visible || !view || ctx.activeTab !== view.kind) return;
    return view.open ? loadActivityDetail(view, true)
      : loadActivityList(view, view.kind === 'requests' ? view.offset : 0, false, true);
  }

  return { setActivityFacets, closeActivityDetail, loadActivityDetail, renderActivityDetail, openActivityDetail, activityQuery, loadActivityList, renderActivityList, refreshActivityView };
}
