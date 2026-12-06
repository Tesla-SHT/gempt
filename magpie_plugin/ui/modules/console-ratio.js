import { tr, locale, localizedFormat, errorText } from '../i18n.js';
import { EFFORT_HINTS, EFFORT_LABELS, EFFORT_NAMES, SANDBOX_HINTS, SANDBOX_NAMES } from './console-constants.js';
import { orderRunFamily, formatRootRunTotals } from './run-family.js';
import { consolePreference } from './console-preferences.js';

export function consoleRatio(ctx) {
function formatCompactTokens(n) {
    const num = Number(n || 0);
    if (!Number.isFinite(num) || num <= 0) return '0';
    if (locale() === 'en') return ctx.number(num, true);
    if (num >= 1e8) return tr("{0} 亿", (num / 1e8).toFixed(2));
    if (num >= 1e4) {
      const w = num / 1e4;
      return w >= 100 ? tr("{0} 万", Math.round(w)) : tr("{0} 万", w.toFixed(1));
    }
    return num.toLocaleString('en-US');
  }

function selectRatioRange(range) {
    if (!Object.hasOwn(ctx.RATIO_RANGE_TITLES, range) || range === ctx.ratioRange) return;
    ctx.ratioRange = range;
    consolePreference(ctx.RATIO_RANGE_STORAGE_KEY, range);
    updateRatioRangeControls();
    void refreshRatio();
  }

function updateRatioRangeControls() {
    for (const button of ctx.$('token-ratio-ranges')?.querySelectorAll('button') || []) {
      button.setAttribute('aria-pressed', String(button.dataset.ratioRange === ctx.ratioRange));
    }
  }

async function refreshRatio() {
    if (!ctx.visible || ctx.activeTab !== 'overview') return;
    ctx.ratioFetch?.abort();
    const abort = ctx.ratioFetch = new AbortController();
    const revision = ctx.selection.revision;
    try {
      const ratio = await ctx.transport.getRatio(ctx.ratioRange, { signal: abort.signal, scope: ctx.selection.value });
      if (!abort.signal.aborted && ctx.selection.isCurrent(revision)) ctx.renderTokenRatio(ratio);
    } catch {
      if (!abort.signal.aborted && ctx.selection.isCurrent(revision)) {
        ctx.$('token-ratio-card').hidden = false;
        ctx.$('token-ratio-title').textContent = tr(ctx.RATIO_RANGE_TITLES[ctx.ratioRange]);
        ctx.$('token-ratio-badge').textContent = tr('读取失败');
      }
    } finally {
      if (ctx.ratioFetch === abort) ctx.ratioFetch = null;
    }
  }

  return { formatCompactTokens, selectRatioRange, updateRatioRangeControls, refreshRatio };
}
