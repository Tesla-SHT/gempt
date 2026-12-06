import { mountConsole as mountConsoleImpl } from './modules/console-controller.js';

export { orderRunFamily, formatRootRunTotals } from './modules/run-family.js';
export { consolePreference } from './modules/console-controller.js';

  const RATIO_RANGE_TITLES = {
    '1h': '1 小时内未缓存 Token 占比',
    '6h': '6 小时内未缓存 Token 占比',
    today: '今天未缓存 Token 占比',
    '24h': '近 24h 未缓存 Token 占比',
    '7d': '近 7 天未缓存 Token 占比',
  };

  const RATIO_STATUS = {
    off: '已关闭',
    no_data: '暂无数据',
    warming_up: '样本积累中',
    on_target: '达标',
    under_target: '偏低',
    over_target: '偏高',
  };

  function renderTokenRatio(rolling, deps = globalThis) {
    const { $, tr, formatCompactTokens } = deps;
    const card = $('token-ratio-card');
    if (!card) return;
    deps.latestRatio = rolling;
    card.hidden = !rolling;
    if (!rolling) return;
    const primary = rolling.primary ?? rolling.session;
    const ratio = primary ?? rolling;
    const sessionPrimary = Boolean(primary && (primary.scope === 'host_conversation' || !rolling.primary));
    const globalTitle = tr('全局 · {0}', tr(RATIO_RANGE_TITLES[rolling.range]));
    const rangeTitle = sessionPrimary ? tr('当前会话未缓存 Token 占比') : globalTitle;
    const secondary = $('token-ratio-rolling');
    if (secondary) {
      secondary.hidden = !sessionPrimary;
      secondary.textContent = `${globalTitle} · GPT ${rolling.actual_gpt_share == null ? '—' : rolling.actual_gpt_share.toFixed(1) + '%'}`;
    }
    const title = $('token-ratio-title');
    if (title) title.textContent = rangeTitle;
    const badge = $('token-ratio-badge');
    const gptBar = $('token-ratio-gpt-bar');
    const gemBar = $('token-ratio-gem-bar');
    const tick = $('token-ratio-target-tick');
    const track = $('token-ratio-track');
    const gptText = $('token-ratio-gpt-text');
    const gemText = $('token-ratio-gem-text');
    const metaEl = $('token-ratio-meta');

    if (badge) {
      badge.textContent = tr(RATIO_STATUS[ratio.status]) || tr(RATIO_STATUS.no_data);
      badge.dataset.tone = { on_target: 'ok', under_target: 'attention', over_target: 'attention' }[ratio.status] || 'neutral';
    }
    const hasData = typeof ratio.actual_gpt_share === 'number' && ratio.combined_fresh > 0;
    const gptPct = hasData ? Math.max(0, Math.min(100, ratio.actual_gpt_share)) : 0;
    const gemPct = hasData ? Math.max(0, Math.min(100, 100 - gptPct)) : 0;

    if (gptBar) gptBar.style.width = `${gptPct}%`;
    if (gemBar) gemBar.style.width = `${gemPct}%`;
    if (tick) {
      tick.hidden = !Number.isFinite(ratio.target_gpt_share);
      if (!tick.hidden) tick.style.left = `${ratio.target_gpt_share}%`;
    }
    if (track) {
      track.setAttribute('aria-label', hasData
        ? tr("{0}，GPT 占 {1}%，Gemini 占 {2}%", rangeTitle, gptPct.toFixed(1), gemPct.toFixed(1))
        : tr("{0}，暂无未缓存 Token", rangeTitle));
    }

    if (gptText) {
      gptText.textContent = hasData
        ? tr("GPT / 委派 {0}% · {1}", gptPct.toFixed(1), formatCompactTokens(ratio.gpt_fresh_tokens))
        : tr('GPT 暂无数据');
      gptText.title = hasData && ratio.gpt_tokens != null ? tr("GPT 总 Token {0}（含缓存）", formatCompactTokens(ratio.gpt_tokens)) : '';
    }
    if (gemText) {
      gemText.textContent = hasData
        ? `Gemini ${gemPct.toFixed(1)}% · ${formatCompactTokens(ratio.gemini_fresh_tokens)}`
        : tr('Gemini 暂无数据');
    }
    if (metaEl) {
      metaEl.textContent = Number.isFinite(ratio.target_gpt_share)
        ? tr('目标 {0}%', ratio.target_gpt_share) : '';
      metaEl.title = sessionPrimary ? rangeTitle : tr('未缓存输入 + 输出。GPT 加权工作量 {0}%，含缓存总量 {1}%。',
        ratio.actual_gpt_work_share?.toFixed(1) ?? '—', ratio.actual_gpt_total_share?.toFixed(1) ?? '—');
    }
  }

  function renderState(state, deps = globalThis) {
    const {
      $, root, tr, onState, renderSetupBanner, renderControls, advanced,
      renderReadiness, renderActiveRoute, renderActivity, syncHasFallbackClasses, markUiReady,
    } = deps;
    if (!state) return;
    deps.latestState = state;
    onState?.(state);
    renderSetupBanner(state);
    renderControls(state);
    advanced.render(state);
    renderReadiness(state);

    renderActiveRoute(state);

    const choreModel = $('chore-model');
    const choreSub = $('chore-sub');
    if (state.utility) {
      if (choreModel) choreModel.textContent = state.utility.model;
      if (choreSub) {
        const parts = [tr('仅咨询')];
        if (state.utility.fallback_models?.length) parts.push(tr("+{0} 备用", state.utility.fallback_models.length));
        choreSub.textContent = parts.join(' · ');
      }
    }

    $('strip-agy-slash').hidden = !state.clients?.antigravity_installed;

    renderActivity(state);
    syncHasFallbackClasses();
    markUiReady();
  }

export function mountConsole(root, transport, options = {}) {
  return mountConsoleImpl(root, transport, {
    ...options,
    RATIO_RANGE_TITLES,
    renderTokenRatio,
    renderState,
  });
}
