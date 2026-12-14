import { createScopeSelection, mountProfileBar } from '../form.js';
import { mountAdvancedSettings } from '../advanced-settings.js';
import { tr, locale, localizedFormat, errorText } from '../i18n.js';
import { EFFORT_HINTS, EFFORT_LABELS, EFFORT_NAMES, SANDBOX_HINTS, SANDBOX_NAMES } from './console-constants.js';
import { mountThemeControls } from '../../../mcp_app/theme.js';
import { consolePreference } from './console-preferences.js';
import { consoleRatio } from './console-ratio.js';
import { consolePolicy } from './console-policy.js';
import { consoleOverview } from './console-overview.js';
import { consoleActivityFormat } from './console-activity-format.js';
import { consoleActivityAnalytics } from './console-activity-analytics.js';
import { consoleSessions } from './console-sessions.js';
import { consoleActivityList } from './console-activity-list.js';

// Shared Console controller. Host adapters provide transport and host integration.
export { consolePreference };
export function mountConsole(root, transport, {
  onState, navigate, showToast, copyText, onLanguage, refreshGateway,
  RATIO_RANGE_TITLES: ratioRangeTitles, renderTokenRatio: renderTokenRatioFn, renderState: renderStateFn,
} = {}) {
  const RATIO_RANGE_TITLES = ratioRangeTitles;
  const POLL_MS = 15000;
  const LIVE_POLL_MS = 2800;
  const RATIO_RANGE_STORAGE_KEY = 'gempt-ratio-range';
  const SUPPORTS_HAS = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('selector(:has(*))');
  const $ = (id) => root.querySelector(`#${id}`);
  const settingsReadOnly = Boolean(transport.settingsReadOnly);
  const controlsReadOnly = Boolean(transport.controlsReadOnly);
  if (settingsReadOnly) {
    $('settings-read-only').hidden = false;
    $('settings-standalone').href = transport.installPage;
    $('settings-copy-link').onclick = () => copyText(transport.installPage);
  }
  const themeControls = mountThemeControls({ navigate });
  const scrollTarget = root;
  let visible = false;
  const pendingSettings = new Set();
  const selection = createScopeSelection(() => transport.conversation?.());
  let scopeReady = false;
  const profileBar = mountProfileBar($, { tr, readOnly: settingsReadOnly,
    changeScope(next) {
      selection.select(next);
      invalidatePolicy();
      stateFetch?.abort();
      ratioFetch?.abort();
      void refreshState({ replace: true });
      void refreshRatio();
    },
    async changeProfile(data, scope = selection.value) {
      const revision = selection.revision;
      if (!scopeReady || !selection.isCurrent(revision)) { void refreshState({ replace: true }); return; }
      try {
        const result = await transport.changeProfile({ ...data, scope });
        if (!selection.isCurrent(revision)) return;
        await refreshState({ replace: true });
        if (!selection.isCurrent(revision)) return;
        void refreshRatio();
        showToast(tr('策略已保存'));
        return result;
      } catch (error) {
        if (selection.isCurrent(revision)) showToast(tr('设置失败: {0}', errorText(error.message)), 'error');
      }
    },
  });
  function invalidatePolicy() {
    scopeReady = false;
    profileBar.reset();
    if (latestState) renderControls(latestState);
  }

  function syncConversation() {
    if (!selection.syncConversation()) return;
    invalidatePolicy();
    stateFetch?.abort();
    ratioFetch?.abort();
  }
  let installingAgy = false;
  const advanced = mountAdvancedSettings($, { transport, showToast, onLanguage, refreshGateway,
    refresh: () => refreshState({ replace: true }), init: () => activateSubscriptionConfig() });

  let latestState = null;
  let stateFetch = null;
  let stateSyncedAt = null;
  let stateRefreshError = '';
  let currentDefaultSandbox = 'workspace-write';
  let currentEffortChoice = 'high';
  let ratioRange = readStoredRatioRange();
  let ratioFetch;
  let latestRatio;
  let runStateFetch;

  function readStoredRatioRange() {
    const saved = consolePreference(RATIO_RANGE_STORAGE_KEY);
    return Object.hasOwn(RATIO_RANGE_TITLES, saved) ? saved : '24h';
  }

  function syncHasFallbackClasses() {
    if (SUPPORTS_HAS) return;
    for (const opt of root.querySelectorAll('.seg-option')) {
      const radio = opt.querySelector('.seg-radio');
      opt.classList.toggle('is-checked', Boolean(radio?.checked));
      opt.classList.toggle('is-disabled', Boolean(radio?.disabled));
    }
  }

  const renderTokenRatio = (rolling) => renderTokenRatioFn(rolling, {
    $, tr, formatCompactTokens,
    get latestRatio() { return latestRatio; },
    set latestRatio(value) { latestRatio = value; },
  });

  function renderState(state) {
    return renderStateFn(state, {
      $, root, tr, onState, renderSetupBanner, renderControls, advanced,
      renderReadiness, renderActiveRoute, renderActivity, syncHasFallbackClasses, markUiReady,
      get latestState() { return latestState; },
      set latestState(value) { latestState = value; },
    });
  }

  let gatewayStatus;

  function patchGatewayStatus({ overview, ui, ...magpie }) {
    gatewayStatus = { ...overview, magpie };
    if (!latestState || latestState.magpie.url !== magpie.url) return;
    latestState = { ...latestState, ...gatewayStatus };
    if (!visible || activeTab !== 'overview') return;
    renderSetupBanner(latestState);
    renderPairings(latestState);
    advanced.render(latestState);
    renderReadiness(latestState);
    renderActiveRoute(latestState);
    syncHasFallbackClasses();
    renderSyncStatus();
  }

  function markUiReady() {
    if (root.classList.contains('gp-ready')) return;
    requestAnimationFrame(() => requestAnimationFrame(() => root.classList.add('gp-ready')));
  }

  function renderSyncStatus() {
    const view = activityViews[activeTab];
    const activity = view?.open || view;
    const magpie = latestState?.magpie;
    const offline = magpie?.reachable === false;
    let message = '';
    if (!view && stateRefreshError) {
      message = stateSyncedAt
        ? tr("概览数据已过期 · 上次同步 {0} · {1}", dateTime.format(stateSyncedAt), errorText(stateRefreshError))
        : tr("加载概览失败 · {0}", errorText(stateRefreshError));
    } else if (!view && offline) {
      message = tr('Magpie 离线 · 请检查本地 Magpie 是否已启动');
      if (stateSyncedAt) message += tr(" · 上次同步 {0}", dateTime.format(stateSyncedAt));
    } else if (activity?.refreshError) {
      const label = view.kind === 'requests' ? tr('请求') : tr('会话');
      message = tr("{0}数据已过期 · 上次同步 {1} · {2}", label, dateTime.format(activity.syncedAt), errorText(activity.refreshError));
    }

    $('overview').toggleAttribute('data-state-unavailable', Boolean(stateRefreshError && !latestState));
    const banner = $('sync-banner');
    const announcement = $('sync-announcement');
    if (announcement.textContent !== message) {
      announcement.textContent = message;
      $('sync-message').textContent = message;
    }
    if (!message && document.activeElement === $('sync-retry')) document.getElementById('refresh-btn')?.focus();
    banner.hidden = !message;
  }

  function createTimeoutSignal(ms, parentSignal) {
    if (typeof AbortSignal?.timeout === 'function' && (!parentSignal || typeof AbortSignal?.any === 'function')) {
      const t = AbortSignal.timeout(ms);
      return { signal: parentSignal ? AbortSignal.any([parentSignal, t]) : t, cleanup() {} };
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort(parentSignal.reason);
    if (parentSignal) {
      if (parentSignal.aborted) {
        controller.abort(parentSignal.reason);
        return { signal: controller.signal, cleanup() {} };
      }
      parentSignal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      controller.abort(Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' }));
    }, ms);
    return {
      signal: controller.signal,
      cleanup() {
        clearTimeout(timer);
        parentSignal?.removeEventListener('abort', onAbort);
      },
    };
  }

  async function refreshState({ replace = false } = {}) {
    syncConversation();
    const revision = selection.revision;
    if (!visible || activeTab !== 'overview' || (stateFetch && !replace)) return;
    stateFetch?.abort();
    const abort = stateFetch = new AbortController();
    const previousGatewayStatus = gatewayStatus;
    const { signal, cleanup } = createTimeoutSignal(POLL_MS, abort.signal);
    try {
      let data = await transport.getState({ signal, scope: selection.value });
      if (abort.signal.aborted || !selection.isCurrent(revision)) return;
      if (!data?.magpie) throw new Error(tr('状态响应格式无效'));
      if (gatewayStatus?.magpie.url === data.magpie.url
          && (gatewayStatus !== previousGatewayStatus || data.magpie.reachable === null)) {
        data = { ...data, ...gatewayStatus };
      }
      selection.accept(data.scope);
      scopeReady = true;
      renderState(data);
      renderLiveOverview(data);
      if (data.magpie.reachable) stateSyncedAt = Date.now();
      stateRefreshError = '';
      renderSyncStatus();
    } catch (err) {
      if (!abort.signal.aborted && selection.isCurrent(revision)) {
        stateRefreshError = err.name === 'TimeoutError' ? '连接超时' : err.message;
        renderSyncStatus();
      }
    } finally {
      cleanup();
      if (stateFetch === abort) {
        stateFetch = null;
        markUiReady();
        syncLivePoll();
      }
    }
  }

  // Ledger and session presentation adapted from Magpie's usage-page.js (MIT).
  const activityTabs = ['overview', 'requests', 'sessions'];
  const activityPageSize = 25;
  const activityViews = Object.fromEntries(['requests', 'sessions'].map((kind) => {
    const list = $(`${kind}-list`);
    return [kind, {
      kind, list, detail: $(`${kind}-detail`), results: list.querySelector('.activity-results'),
      summary: list.querySelector('.activity-summary-line'), stats: list.querySelector('.activity-stats'),
      offset: 0, items: [], status: '', range: 'all', total: 0, loaded: false, listFetch: null, open: null,
    }];
  }));
  const modes = { consult: '咨询', exec: '执行' };
  const statuses = {
    succeeded: '成功', finished: '成功', failed: '失败', retried: '重试', running: '运行中', queued: '排队中',
    waiting_gemini: '等待 Gemini', waiting_approval: '等待审批', interrupted: '已中止', outcome_unknown: '状态未知', canceled: '已取消',
  };
  const phases = { ...statuses, connecting: '正在连接执行服务', completed: '已完成' };
  const activeRunStates = new Set(['queued', 'running', 'waiting_gemini', 'waiting_approval']);
  const interrupts = new Set();
  const checks = { passed: '已通过', failed: '失败', unverified: '未验证', not_requested: '未要求' };
  const exactNumber = localizedFormat(Intl.NumberFormat, { maximumFractionDigits: 3 });
  const compactNumber = localizedFormat(Intl.NumberFormat, { notation: 'compact', maximumFractionDigits: 1 });
  const dollar = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 8 });
  const percent = localizedFormat(Intl.NumberFormat, { style: 'percent', maximumFractionDigits: 1 });
  const dateTime = localizedFormat(Intl.DateTimeFormat, { dateStyle: 'short', timeStyle: 'medium', hour12: false });
  let activeTab = 'overview';
  let liveTimer = null;

  const compactDollar = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const microDollar = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 4, maximumFractionDigits: 4 });
  const percent2 = localizedFormat(Intl.NumberFormat, { style: 'percent', minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const CHART_PALETTE = ['var(--chart-c1, #4338ca)', 'var(--chart-c2, #0e7490)', 'var(--chart-c3, #047857)', 'var(--chart-c4, #b45309)', 'var(--chart-c5, #be185d)', 'var(--chart-c6, #6d28d9)', 'var(--chart-c7, #c2410c)', 'var(--chart-c8, #0f766e)'];
  const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  const reqUi = { metric: 'tokens', chartType: 'bar', dim: 'model', speedDim: 'model', heatmapMetric: 'tokens' };
  const sessUi = { topMetric: 'tokens', shapeMetric: 'turns' };
  let activityRefreshMs = 0;
  let activityRefreshTimer = null;

  const shortCost = (value, plus = false) => {
    if (value == null) return '—';
    const text = Math.abs(value) >= 0.01 || value === 0 ? compactDollar.format(value) : microDollar.format(value);
    return plus ? `${text}+` : text;
  };
  const costText = (value) => value == null ? '—' : dollar.format(value);
  const cacheRateText = (value) => value == null ? '—' : percent.format(value);
  const speedText = (value) => value == null ? '—' : `${number(Math.round(value))} tok/s`;
  const msText = (value) => value == null ? '—' : duration(value / 1000);
  const providerText = (row) => row.provider_accounts || [row.provider, row.account].filter(Boolean).join(' · ');

  let restartConfirmTimer = null;
  let restartConfirmPending = false;
  let restartInFlight = false;

  const ledgerColumns = [
    [tr('时间'), 'when'], ['Agent', 'agent'], [tr('请求模型'), 'model mobile-extra'], [tr('供应商 · 账号'), 'provider mobile-extra'],
    [tr('发送模型'), 'model optional'], [tr('响应模型'), 'model'], [tr('推理强度'), 'optional'], [tr('输入'), 'num'],
    [tr('输出'), 'num'], [tr('缓存写入'), 'num optional'], [tr('缓存读取'), 'num optional'], [tr('缓存命中率'), 'num wide'],
    [tr('费用'), 'num'], ['TTFT', 'num wide'], [tr('耗时'), 'num'], [tr('速度'), 'num'], [tr('状态'), ''],
  ];

  const commandText = (entries) => entries.map((entry) => typeof entry === 'string' ? entry : [
    entry?.command, entry?.exit_code == null ? '' : tr("退出码 {0}", entry.exit_code), entry?.output,
  ].filter(Boolean).join('\n')).join('\n\n');

  const eventTitle = (event) => ({
    reasoning: tr('思考过程摘要'),
    agent_message: event.phase === 'final_answer' ? tr('最终回复') : tr('中间消息'),
    command: event.exit_code == null ? tr('命令') : tr("命令 · 退出码 {0}", event.exit_code),
    files: tr("触及文件 · {0}", event.count ?? 0),
    ask_gemini: `ask_gemini · ${({ pending: tr('等待回复'), resolved: tr('已回复'), completed: tr('已完成'),
      inProgress: tr('进行中'), failed: tr('失败') })[event.status] || event.status || tr('已记录')}`,
  })[event.type];

  function syncLivePoll() {
    const active = visible && activeTab === 'overview' && latestState?.active_runs?.length;
    if (!active || document.visibilityState !== 'visible') {
      clearTimeout(liveTimer);
      liveTimer = null;
    } else if (liveTimer === null) {
      liveTimer = setTimeout(async () => {
        liveTimer = null;
        if (activeTab === 'overview' && document.visibilityState === 'visible') await refreshRunState();
        syncLivePoll();
      }, LIVE_POLL_MS);
    }
  }

  function setTab(tab, { id } = {}) {
    const previous = activeTab;
    const wasVisible = visible;
    visible = tab !== 'live';
    activeTab = tab;
    if (tab !== previous) {
      if (previous === 'overview') {
        stateFetch?.abort();
        stateFetch = null;
        ratioFetch?.abort();
        runStateFetch?.abort();
      }
      if (activityViews[previous]) {
        activityViews[previous].listFetch?.abort();
        closeActivityDetail(activityViews[previous], false);
      }
      scrollTarget.scrollTo(0, 0);
    }
    for (const name of activityTabs) $(name).hidden = name !== tab;
    if (!visible) {
      syncLivePoll();
      return;
    }
    const view = activityViews[tab];
    if (view && id) {
      if (view.open?.linkId !== id) openActivityDetail(view, id);
    } else if (view) {
      const hadDetail = Boolean(view.open);
      closeActivityDetail(view, tab === previous);
      if (!view.loaded || hadDetail) void refreshActivityView(view);
    } else {
      if (!latestState || !wasVisible || previous !== tab) {
        void refreshState();
        void refreshRatio();
      }
    }
    markUiReady();
    renderSyncStatus();
    syncLivePoll();
  }

  function navigateActivityTab(tab, focus = false, id) {
    navigate(tab, { id, focus });
  }

  const ctx = {
    $,
    CHART_PALETTE,
    RATIO_RANGE_STORAGE_KEY,
    RATIO_RANGE_TITLES,
    WEEKDAYS,
    activeRunStates,
    get activeTab() { return activeTab; },
    set activeTab(value) { activeTab = value; },
    activityPageSize,
    activityViews,
    cacheRateText,
    checks,
    commandText,
    compactNumber,
    controlsReadOnly,
    copyText,
    costText,
    get currentDefaultSandbox() { return currentDefaultSandbox; },
    set currentDefaultSandbox(value) { currentDefaultSandbox = value; },
    get currentEffortChoice() { return currentEffortChoice; },
    set currentEffortChoice(value) { currentEffortChoice = value; },
    dateTime,
    eventTitle,
    exactNumber,
    get installingAgy() { return installingAgy; },
    set installingAgy(value) { installingAgy = value; },
    interrupts,
    get latestState() { return latestState; },
    set latestState(value) { latestState = value; },
    ledgerColumns,
    modes,
    msText,
    navigate,
    navigateActivityTab,
    pendingSettings,
    percent,
    percent2,
    phases,
    profileBar,
    providerText,
    get ratioFetch() { return ratioFetch; },
    set ratioFetch(value) { ratioFetch = value; },
    get ratioRange() { return ratioRange; },
    set ratioRange(value) { ratioRange = value; },
    refreshState,
    renderState,
    renderSyncStatus,
    renderTokenRatio,
    reqUi,
    get restartConfirmPending() { return restartConfirmPending; },
    set restartConfirmPending(value) { restartConfirmPending = value; },
    get restartConfirmTimer() { return restartConfirmTimer; },
    set restartConfirmTimer(value) { restartConfirmTimer = value; },
    get restartInFlight() { return restartInFlight; },
    set restartInFlight(value) { restartInFlight = value; },
    root,
    get runStateFetch() { return runStateFetch; },
    set runStateFetch(value) { runStateFetch = value; },
    get scopeReady() { return scopeReady; },
    set scopeReady(value) { scopeReady = value; },
    scrollTarget,
    selection,
    sessUi,
    settingsReadOnly,
    shortCost,
    showToast,
    speedText,
    statuses,
    syncHasFallbackClasses,
    syncLivePoll,
    transport,
    get visible() { return visible; },
    set visible(value) { visible = value; },
  };
  Object.assign(ctx,
    consoleRatio(ctx),
    consolePolicy(ctx),
    consoleOverview(ctx),
    consoleActivityFormat(ctx),
    consoleActivityAnalytics(ctx),
    consoleSessions(ctx),
    consoleActivityList(ctx),
  );
  const {
    activateSubscriptionConfig, activityQuery, appServerUnavailable, button, clearRestartConfirm, closeActivityDetail, copyButton, copyMcpConfig, copyRulesConfig, detailLine, detailLink, detailText, downloadActivity, duration, eventText, exportSession, filterLabel, findRunRequest, formatCompactTokens, formatEffortLabel, formatRunMeta, humanizeModel, installAgyAction, interruptButton, isActiveRun, level4, loadActivityDetail, loadActivityList, makeRichKpi, makeSegGroup, node, number, openActivityDetail, pendingQuestion, preview, refreshActivityView, refreshRatio, refreshRunState, relativeTime, renderActiveRoute, renderActivity, renderActivityDetail, renderActivityList, renderActivitySummary, renderConcurrency, renderControls, renderExecutionCli, renderGatewayRequests, renderHeadCost, renderLedger, renderLiveOverview, renderPairings, renderRankCard, renderReadiness, renderRequestAnalytics, renderRunProgress, renderSessionAnalytics, renderSessionDetail, renderSetupBanner, renderTimeline, renderTurn, renderWorkSplit, restartAppServerAction, restartDisabled, runElapsed, runState, selectRatioRange, sessionRow, setActivityFacets, settingDisabled, statusBadge, svgEl, titleCaseTier, updateRatioRangeControls, updateSetting, usageText, when,
  } = ctx;

  for (const link of root.querySelectorAll('[data-activity-tab]')) {
    link.onclick = (event) => {
      event.preventDefault();
      navigateActivityTab(link.dataset.activityTab, true);
    };
  }
  root.addEventListener('keydown', (event) => {
    const view = activityViews[activeTab];
    if (event.key === 'Escape' && view?.open) navigateActivityTab(view.kind);
  });
  function syncActivityAutoRefresh() {
    clearInterval(activityRefreshTimer);
    activityRefreshTimer = null;
    if (activityRefreshMs > 0) {
      activityRefreshTimer = setInterval(() => {
        if (!visible || document.visibilityState !== 'visible') return;
        const view = activityViews[activeTab];
        if (view && !view.listFetch && !view.open?.abort) void refreshActivityView(view);
      }, activityRefreshMs);
    }
  }

  for (const view of Object.values(activityViews)) {
    const search = view.list.querySelector('.activity-search');
    let debounce;
    search.oninput = () => {
      clearTimeout(debounce);
      view.listFetch?.abort();
      for (const control of view.list.querySelectorAll('[data-page]')) control.disabled = true;
      debounce = setTimeout(() => loadActivityList(view), 180);
    };
    const ranges = view.kind === 'requests'
      ? [['today', tr('今天')], ['24h', tr('24 小时')], ['7d', tr('7 天')], ['30d', tr('30 天')], ['all', tr('全部')]]
      : [['today', tr('今天')], ['7d', tr('7 天')], ['30d', tr('30 天')], ['90d', tr('90 天')], ['all', tr('全部')]];
    const rangeControls = ranges.map(([range, label]) => {
      const control = button(label);
      control.setAttribute('aria-pressed', String(range === view.range));
      control.onclick = () => {
        clearTimeout(debounce);
        view.range = range;
        for (const rangeButton of rangeControls) rangeButton.setAttribute('aria-pressed', String(rangeButton === control));
        void loadActivityList(view);
      };
      return control;
    });
    view.list.querySelector('[data-range-controls]').replaceChildren(...rangeControls);
    const autoSelect = view.list.querySelector('[data-auto-refresh]');
    if (autoSelect) {
      autoSelect.onchange = () => {
        activityRefreshMs = Math.max(0, Number(autoSelect.value) || 0);
        for (const other of root.querySelectorAll('[data-auto-refresh]')) other.value = String(activityRefreshMs);
        syncActivityAutoRefresh();
      };
    }
    const statusControls = view.list.querySelectorAll('button[data-status]');
    const statusSelect = view.list.querySelector('[data-filter="status"]');
    const setStatus = (status) => {
      view.status = status;
      for (const control of statusControls) {
        control.setAttribute('aria-pressed', String(control.dataset.status === status));
      }
    };
    for (const select of view.list.querySelectorAll('[data-filter]')) {
      select.onchange = () => {
        clearTimeout(debounce);
        select.classList.toggle('is-set', Boolean(select.value));
        if (select === statusSelect) setStatus(select.value);
        void loadActivityList(view);
      };
    }
    for (const control of statusControls) {
      control.onclick = () => {
        clearTimeout(debounce);
        if (statusSelect) {
          statusSelect.value = '';
          statusSelect.classList.remove('is-set');
        }
        setStatus(control.dataset.status);
        void loadActivityList(view);
      };
    }
    for (const control of view.list.querySelectorAll('[data-page]')) {
      control.onclick = () => {
        clearTimeout(debounce);
        const page = control.dataset.page;
        const offset = page === 'more' ? view.items.length
          : Math.max(0, view.offset + (page === 'newer' ? -1 : 1) * activityPageSize);
        void loadActivityList(view, offset, page === 'more');
      };
    }
  }
  const exportCsv = root.querySelector('[data-export-csv]');
  exportCsv.onclick = async () => {
    exportCsv.disabled = true;
    try {
      const query = Object.fromEntries(activityQuery(activityViews.requests));
      const { csv } = await transport.listActivity('requests', { ...query, format: 'csv' });
      downloadActivity('gempt-requests.csv', new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    } catch (error) {
      showToast(tr("导出失败（{0}）", errorText(error.message)), 'error');
    } finally {
      exportCsv.disabled = false;
    }
  };

  root.addEventListener('change', (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) return;
    if (!latestState) return;
    if (target.name === 'work_split') {
      updateSetting(target.name, { [target.name]: target.value }, latestState[target.name], tr('工作分工已保存，下次派单生效'));
    } else if (target.name === 'default_cli') {
      void updateSetting('default_cli', { default_cli: target.value }, latestState?.execution?.default_cli || 'auto', tr('执行 CLI 已保存，下次派单生效'));
    } else if (target.name === 'concurrency' && !target.disabled) {
      void updateSetting('concurrency', { concurrency: target.value }, latestState.concurrency, tr('GPT 并发度已保存，下次派单生效'));
    } else if (target.name === 'default_tier') {
      void updateSetting(target.name, { tier: target.value }, latestState.default_tier,
        tr('默认档位已切为 {0}', titleCaseTier(target.value)), 'tier');
    } else if (target.dataset.family) {
      const family = target.dataset.family;
      updateSetting(target.name, { pairing: { family, model: target.value } }, latestState.pairings[family], tr('配对已保存，下个新任务生效'));
    } else if (target.name === 'default_sandbox') {
      const label = tr(SANDBOX_NAMES[target.value]) || target.value;
      updateSetting('default_sandbox', { default_sandbox: target.value }, currentDefaultSandbox, tr("Codex 执行权限已切为{0}", label));
    } else if (target.name === 'active_effort') {
      const payload = target.value === 'auto'
        ? { auto_effort: true }
        : { auto_effort: false, mcp_effort: target.value };
      const label = tr(EFFORT_NAMES[target.value]) || target.value;
      const toastMsg = target.value === 'auto'
        ? tr('已开启智能定档（low..xhigh，续跑锁档）')
        : tr("思考强度已切为{0}", label);
      updateSetting('active_effort', payload, currentEffortChoice, toastMsg);
    }
  });

  root.addEventListener('click', (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest('button') : null;
    if (!btn) return;
    if (btn.dataset.ratioRange) {
      selectRatioRange(btn.dataset.ratioRange);
      return;
    }
    if (btn.id === 'sync-retry') {
      void refresh();
      return;
    }
    if (btn.id === 'init-sub-btn') {
      activateSubscriptionConfig();
      return;
    }
    if (btn.id === 'chip-agy') {
      $('agy-setup').scrollIntoView({ block: 'center' });
      (transport.installAgy ? $('agy-install') : $('agy-install-link')).focus({ preventScroll: true });
      return;
    }
    if (btn.id === 'agy-install') {
      void installAgyAction();
      return;
    }
    if (btn.id === 'agy-copy-link' && transport.installPage) {
      copyText(transport.installPage);
      return;
    }
    if (btn.id === 'copy-mcp-btn' || btn.id === 'chip-mcp') {
      copyMcpConfig();
      return;
    }
    if (btn.id === 'copy-rules-btn') {
      copyRulesConfig();
      return;
    }
    if (btn.id === 'chip-app-server') {
      restartAppServerAction();
      return;
    }
    const copyVal = btn.getAttribute('data-copy');
    if (copyVal) {
      copyText(copyVal);
    }
  });

  async function refresh() {
    if (!visible) return;
    if (activeTab === 'overview') await Promise.all([refreshState(), refreshRatio()]);
    else await refreshActivityView(activityViews[activeTab]);
  }

  document.addEventListener('visibilitychange', () => {
    if (visible && document.visibilityState === 'visible') void refresh();
    syncLivePoll();
  });
  updateRatioRangeControls();
  setInterval(() => {
    if (visible && activeTab === 'overview' && document.visibilityState === 'visible') void refresh();
  }, POLL_MS);
  function renderLanguage() {
    if (latestState) {
      $('work-options').replaceChildren();
      renderState(latestState);
      renderLiveOverview(latestState);
    }
    if (activeTab === 'overview' && latestRatio) renderTokenRatio(latestRatio);
    for (const view of Object.values(activityViews)) {
      if (view.page) renderActivityList(view, false, false);
      if (view.open) {
        view.detail.querySelector('.activity-back').textContent = view.kind === 'requests' ? tr('‹ 请求') : tr('‹ 会话');
        if (view.open.data) renderActivityDetail(view, view.open.data);
      }
    }
    themeControls.updateLabels(); renderSyncStatus();
  }

  return { setTab, refresh, patchGatewayStatus, renderLanguage,
    refreshConversation() { syncConversation(); void refreshState({ replace: true }); void refreshRatio(); } };
}
