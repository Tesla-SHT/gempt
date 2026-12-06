import { tr, locale, localizedFormat, errorText } from '../i18n.js';
import { EFFORT_HINTS, EFFORT_LABELS, EFFORT_NAMES, SANDBOX_HINTS, SANDBOX_NAMES } from './console-constants.js';
import { orderRunFamily, formatRootRunTotals } from './run-family.js';
import { consolePreference } from './console-preferences.js';

export function consoleActivityFormat(ctx) {
function node(tag, cls = '', value = '') {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    el.textContent = value;
    return el;
  }

function number(value, compact = false) {
    return value == null ? '—' : (compact ? ctx.compactNumber : ctx.exactNumber).format(value);
  }

function svgEl(tag, attrs = {}) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  }

function relativeTime(value) {
    const ms = Date.parse(value || '');
    if (!Number.isFinite(ms)) return '';
    const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diff < 60) return tr('刚刚');
    if (diff < 3600) return tr("{0} 分钟前", Math.floor(diff / 60));
    if (diff < 86400) return tr("{0} 小时前", Math.floor(diff / 3600));
    return tr("{0} 天前", Math.floor(diff / 86400));
  }

function level4(value, max) {
    if (!value || value <= 0 || !max || max <= 0) return 0;
    const ratio = value / max;
    if (ratio >= 0.72) return 4;
    if (ratio >= 0.44) return 3;
    if (ratio >= 0.18) return 2;
    return 1;
  }

function makeSegGroup(options, activeVal, onPick, label) {
    const seg = node('div', 'activity-segment');
    seg.setAttribute('role', 'group');
    if (label) seg.setAttribute('aria-label', label);
    for (const [val, text] of options) {
      const btn = button(text, '');
      btn.setAttribute('aria-pressed', String(val === activeVal));
      btn.onclick = () => onPick(val);
      seg.append(btn);
    }
    return seg;
  }

function duration(sec) {
    if (sec == null) return '—';
    if (sec < 1) return `${number(Math.round(sec * 1000))} ms`;
    if (sec < 60) return `${number(Math.round(sec * 10) / 10)} s`;
    if (sec < 3600) return tr("{0} 分 {1} 秒", Math.floor(sec / 60), Math.floor(sec % 60));
    return tr("{0} 小时 {1} 分", Math.floor(sec / 3600), Math.floor(sec / 60) % 60);
  }

function when(value) {
    return value ? ctx.dateTime.format(new Date(value)) : '—';
  }

function button(label, cls = 'activity-link') {
    const el = node('button', cls, label);
    el.type = 'button';
    return el;
  }

function filterLabel(key, value) {
    if (key === 'mode') return tr(ctx.modes[value]) || value;
    if (key === 'status') return tr(ctx.statuses[value]) || value;
    if (key === 'tier') return value && ctx.titleCaseTier(value);
    return value;
  }

function renderHeadCost(view, costUsd, unpricedText) {
    const host = view.list.querySelector('[data-head-cost]');
    if (!host) return;
    host.replaceChildren();
    if (costUsd != null) {
      host.append(node('b', '', ctx.shortCost(costUsd, Boolean(unpricedText))));
    }
    if (unpricedText) {
      host.append(node('span', '', unpricedText));
    }
  }

function makeRichKpi({ label, value, unit = '', sub = null, valueClass = '', topFirst = false, title = '', barRatio = null }) {
    const tile = node('div', 'activity-kpi');
    const lbl = node('span', 'kpi-label', label);
    const val = node('div', valueClass ? `kpi-val ${valueClass}` : 'kpi-val');
    val.title = title || value;
    val.append(node('span', '', value));
    if (unit) val.append(node('span', 'kpi-unit', unit));
    if (topFirst) tile.append(val, lbl);
    else tile.append(lbl, val);
    if (barRatio != null) {
      const track = node('div', 'kpi-bar-track');
      const fill = node('div', 'kpi-bar-fill');
      fill.style.width = `${Math.max(0, Math.min(100, Math.round(barRatio * 100)))}%`;
      track.append(fill);
      tile.append(track);
    }
    if (sub) {
      if (sub instanceof Node) tile.append(sub);
      else tile.append(node('div', 'kpi-sub', sub));
    }
    return tile;
  }

  return { node, number, svgEl, relativeTime, level4, makeSegGroup, duration, when, button, filterLabel, renderHeadCost, makeRichKpi };
}
