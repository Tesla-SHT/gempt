import { tr, locale, localizedFormat, errorText } from '../i18n.js';
import { EFFORT_HINTS, EFFORT_LABELS, EFFORT_NAMES, SANDBOX_HINTS, SANDBOX_NAMES } from './console-constants.js';
import { orderRunFamily, formatRootRunTotals } from './run-family.js';
import { consolePreference } from './console-preferences.js';

export function consoleActivityAnalytics(ctx) {
function renderRequestAnalytics(data) {
    const analytics = data.analytics;
    const chartCard = ctx.$('requests-chart-card');
    const speedCard = ctx.$('requests-speed-card');
    const heatCard = ctx.$('requests-heatmap-card');
    if (!analytics) {
      chartCard.hidden = speedCard.hidden = heatCard.hidden = true;
      return;
    }

    // 1. Trend Chart + Right Breakdown Panel
    const buckets = analytics.buckets || [];
    const dimItemsRaw = analytics.breakdowns?.[ctx.reqUi.dim] || [];
    const metricVal = (item) => {
      if (ctx.reqUi.metric === 'cost') return item.cost_usd || 0;
      if (ctx.reqUi.metric === 'requests') return item.requests || 0;
      if (ctx.reqUi.metric === 'speed') return item.avg_speed || 0;
      return item.total_tokens ?? item.tokens ?? 0;
    };
    const formatMetric = (v) => {
      if (ctx.reqUi.metric === 'cost') return ctx.shortCost(v);
      if (ctx.reqUi.metric === 'requests') return `${ctx.number(Math.round(v))}`;
      if (ctx.reqUi.metric === 'speed') return `${ctx.number(Math.round(v))} tok/s`;
      return ctx.number(v, true);
    };
    const dimItems = [...dimItemsRaw].sort((a, b) => metricVal(b) - metricVal(a) || b.requests - a.requests);
    const colorOf = new Map(dimItems.map((item, idx) => [item.name, ctx.CHART_PALETTE[idx % ctx.CHART_PALETTE.length]]));

    chartCard.hidden = false;
    chartCard.replaceChildren();
    const chartHead = ctx.node('div', 'analytics-head');
    const headLeft = ctx.node('div', 'analytics-head-left');
    headLeft.append(
      ctx.makeSegGroup([['tokens', 'Token'], ['cost', tr('费用')], ['requests', tr('请求')], ['speed', tr('速度')]], ctx.reqUi.metric, (v) => {
        ctx.reqUi.metric = v;
        renderRequestAnalytics(data);
      }, tr('指标')),
      ctx.makeSegGroup([['bar', tr('柱状')], ['line', tr('折线')]], ctx.reqUi.chartType, (v) => {
        ctx.reqUi.chartType = v;
        renderRequestAnalytics(data);
      }, tr('图表类型')),
    );
    const headRight = ctx.node('div', 'analytics-head-right');
    headRight.append(
      ctx.node('span', 'analytics-sub', tr('拆分维度')),
      ctx.makeSegGroup([['model', tr('模型')], ['model_provider', tr('模型 · 供应商')], ['provider', tr('供应商')], ['tier', tr('档位')]], ctx.reqUi.dim, (v) => {
        ctx.reqUi.dim = v;
        renderRequestAnalytics(data);
      }, tr('拆分维度')),
    );
    chartHead.append(headLeft, headRight);
    chartCard.append(chartHead);

    const split = ctx.node('div', 'trend-split');
    const chartWrap = ctx.node('div', 'trend-chart-wrap');
    const bucketTotal = (b) => {
      if (ctx.reqUi.metric === 'cost') return b.cost_usd || 0;
      if (ctx.reqUi.metric === 'requests') return b.requests || 0;
      if (ctx.reqUi.metric === 'speed') return b.avg_speed || 0;
      return b.tokens || 0;
    };
    const maxY = Math.max(0, ...buckets.map(bucketTotal));
    if (!buckets.length || maxY <= 0) {
      chartWrap.append(ctx.node('div', 'trend-empty', tr('当前时段暂无趋势数据')));
    } else {
      const W = 680;
      const H = 220;
      const padL = 54;
      const padR = 12;
      const padT = 14;
      const padB = 26;
      const plotW = W - padL - padR;
      const plotH = H - padT - padB;
      const svg = ctx.svgEl('svg', { class: 'trend-svg', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'xMidYMid meet' });
      const niceMax = maxY * 1.12;
      for (let i = 0; i <= 4; i += 1) {
        const y = padT + (plotH * i) / 4;
        const val = niceMax * (1 - i / 4);
        svg.append(ctx.svgEl('line', { class: 'trend-grid-line', x1: padL, x2: W - padR, y1: y, y2: y }));
        const txt = ctx.svgEl('text', { class: 'trend-axis-text', x: padL - 6, y: y + 3, 'text-anchor': 'end' });
        txt.textContent = formatMetric(val);
        svg.append(txt);
      }

      const n = buckets.length;
      const stepX = plotW / Math.max(1, n);
      const barW = Math.max(4, Math.min(28, stepX * 0.62));
      const labelEvery = Math.max(1, Math.ceil(n / 10));

      if (ctx.reqUi.chartType === 'line' || ctx.reqUi.metric === 'speed') {
        const pts = [];
        buckets.forEach((b, idx) => {
          const v = bucketTotal(b);
          const x = padL + stepX * idx + stepX / 2;
          const y = padT + plotH - (v / niceMax) * plotH;
          if (v > 0 || ctx.reqUi.metric !== 'speed') pts.push([x, y, b, v]);
        });
        if (pts.length) {
          const d = pts.map(([x, y], idx) => `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
          svg.append(ctx.svgEl('path', { d, fill: 'none', stroke: 'var(--chart-line, #4338ca)', 'stroke-width': 2.2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
          for (const [x, y, b, v] of pts) {
            const c = ctx.svgEl('circle', { cx: x.toFixed(1), cy: y.toFixed(1), r: 3.5, fill: 'var(--chart-dot, #312e81)', class: 'trend-bar-seg' });
            const title = ctx.svgEl('title');
            title.textContent = `${b.label} · ${formatMetric(v)}`;
            c.append(title);
            svg.append(c);
          }
        }
      } else {
        const orderedNames = dimItems.map((d) => d.name);
        buckets.forEach((b, idx) => {
          const dimMap = b.by_dim?.[ctx.reqUi.dim] || {};
          const x = padL + stepX * idx + (stepX - barW) / 2;
          let accY = 0;
          for (const name of orderedNames) {
            const entry = dimMap[name];
            if (!entry) continue;
            const v = ctx.reqUi.metric === 'cost' ? entry.cost_usd : ctx.reqUi.metric === 'requests' ? entry.requests : entry.tokens;
            if (!v || v <= 0) continue;
            const h = (v / niceMax) * plotH;
            const y = padT + plotH - accY - h;
            accY += h;
            const rect = ctx.svgEl('rect', {
              class: 'trend-bar-seg',
              x: x.toFixed(1),
              y: y.toFixed(1),
              width: barW.toFixed(1),
              height: Math.max(1.5, h).toFixed(1),
              rx: 2,
              fill: colorOf.get(name) || ctx.CHART_PALETTE[0],
            });
            const tip = ctx.svgEl('title');
            tip.textContent = `${b.label} · ${name} · ${formatMetric(v)}`;
            rect.append(tip);
            svg.append(rect);
          }
        });
      }

      buckets.forEach((b, idx) => {
        if (idx % labelEvery !== 0 && idx !== n - 1) return;
        const x = padL + stepX * idx + stepX / 2;
        const txt = ctx.svgEl('text', { class: 'trend-axis-text', x: x.toFixed(1), y: H - 6, 'text-anchor': 'middle' });
        txt.textContent = b.label;
        svg.append(txt);
      });
      chartWrap.append(svg);
    }

    const legend = ctx.node('div', 'trend-legend');
    const totalMetricSum = dimItems.reduce((acc, item) => acc + metricVal(item), 0);
    const maxLegendVal = Math.max(0, ...dimItems.map(metricVal));
    if (!dimItems.length) {
      legend.append(ctx.node('div', 'analytics-sub', tr('暂无拆分维度数据')));
    } else {
      for (const item of dimItems) {
        const val = metricVal(item);
        const color = colorOf.get(item.name) || ctx.CHART_PALETTE[0];
        const share = totalMetricSum > 0 && ctx.reqUi.metric !== 'speed' ? val / totalMetricSum : null;
        const row = ctx.node('div', 'legend-item');
        const top = ctx.node('div', 'legend-top');
        const nameWrap = ctx.node('div', 'legend-name-wrap');
        const dot = ctx.node('span', 'legend-dot');
        dot.style.background = color;
        const nameEl = ctx.node('span', 'legend-name', item.name);
        nameEl.title = item.name;
        nameWrap.append(dot, nameEl);
        top.append(nameWrap, ctx.node('span', 'legend-val', formatMetric(val)));

        const barTrack = ctx.node('div', 'legend-bar-track');
        const barFill = ctx.node('div', 'legend-bar-fill');
        barFill.style.background = color;
        barFill.style.width = `${maxLegendVal > 0 ? Math.max(2, Math.round((val / maxLegendVal) * 100)) : 0}%`;
        barTrack.append(barFill);

        const meta = ctx.node('div', 'legend-meta');
        const parts = [tr("{0} 个请求", ctx.number(item.requests)), `${ctx.number(item.total_tokens, true)} token`];
        if (item.avg_speed != null) parts.push(tr("{0} token/秒 · {1} 次计时", ctx.number(Math.round(item.avg_speed)), ctx.number(item.timed_speed_count)));
        if (item.avg_ttft_ms != null) parts.push(tr("首字 {0}", ctx.msText(item.avg_ttft_ms)));
        if (item.cache_hit_rate != null) parts.push(tr("命中率 {0}", ctx.percent2.format(item.cache_hit_rate)));
        if (share != null) parts.push(`${Math.round(share * 100)}%`);
        meta.textContent = parts.join(' · ');
        if (item.failed > 0) {
          meta.append(' · ', ctx.node('span', 'is-err', tr("{0} 次失败", ctx.number(item.failed))));
        }
        row.append(top, barTrack, meta);
        legend.append(row);
      }
    }
    split.append(chartWrap, legend);
    chartCard.append(split);

    // 2. Model Speed Leaderboard
    const speedRows = analytics.speed_board?.[ctx.reqUi.speedDim] || [];
    speedCard.hidden = !speedRows.length && !(analytics.speed_board?.model?.length || analytics.speed_board?.provider?.length);
    if (!speedCard.hidden) {
      speedCard.replaceChildren();
      const sHead = ctx.node('div', 'analytics-head');
      const sLeft = ctx.node('div', 'analytics-head-left');
      sLeft.append(ctx.node('h3', 'analytics-title', tr('模型速度')));
      const sRight = ctx.node('div', 'analytics-head-right');
      sRight.append(ctx.makeSegGroup([['model', tr('模型')], ['provider', tr('供应商')]], ctx.reqUi.speedDim, (v) => {
        ctx.reqUi.speedDim = v;
        renderRequestAnalytics(data);
      }, tr('速度维度')));
      sHead.append(sLeft, sRight);
      speedCard.append(sHead);

      const list = ctx.node('div', 'speed-list');
      const maxSpd = Math.max(1, ...speedRows.map((r) => r.avg_speed || 0));
      for (const r of speedRows) {
        const row = ctx.node('div', 'speed-row');
        const nm = ctx.node('span', 'speed-name', r.name);
        nm.title = r.name;
        const track = ctx.node('div', 'speed-track');
        const fill = ctx.node('div', 'speed-fill');
        fill.style.width = `${Math.max(4, Math.round(((r.avg_speed || 0) / maxSpd) * 100))}%`;
        track.append(fill);
        row.append(
          nm,
          track,
          ctx.node('span', 'speed-num', tr("{0} token/秒", ctx.number(Math.round(r.avg_speed)))),
          ctx.node('span', 'speed-muted', r.avg_ttft_ms != null ? ctx.msText(r.avg_ttft_ms) : '—'),
          ctx.node('span', 'speed-muted', ctx.number(r.timed_count)),
        );
        list.append(row);
      }
      speedCard.append(list);
    }

    // 3. 53-Week Usage Heatmap
    const hm = analytics.heatmap_53w;
    heatCard.hidden = !hm?.days?.length;
    if (!heatCard.hidden) {
      heatCard.replaceChildren();
      const hHead = ctx.node('div', 'analytics-head');
      const hLeft = ctx.node('div', 'analytics-head-left');
      const hTitleWrap = ctx.node('div');
      hTitleWrap.append(ctx.node('h3', 'analytics-title', tr('用量热力图')), ctx.node('span', 'analytics-sub', tr('最近 53 周的每日用量')));
      hLeft.append(hTitleWrap);
      const hRight = ctx.node('div', 'analytics-head-right');
      hRight.append(ctx.makeSegGroup([['tokens', 'Token'], ['requests', tr('请求')], ['cost', tr('费用')]], ctx.reqUi.heatmapMetric, (v) => {
        ctx.reqUi.heatmapMetric = v;
        renderRequestAnalytics(data);
      }, tr('热力图指标')));
      hHead.append(hLeft, hRight);
      heatCard.append(hHead);

      const hmVal = (d) => ctx.reqUi.heatmapMetric === 'requests' ? d.requests : ctx.reqUi.heatmapMetric === 'cost' ? d.cost_usd : d.tokens;
      const hmFmt = (d) => ctx.reqUi.heatmapMetric === 'requests' ? tr("{0} 个请求", ctx.number(d.requests))
        : ctx.reqUi.heatmapMetric === 'cost' ? ctx.shortCost(d.cost_usd) : `${ctx.number(d.tokens, true)} token`;
      const maxHm = Math.max(0, ...hm.days.map(hmVal));
      if (maxHm <= 0) {
        heatCard.append(ctx.node('div', 'activity-empty', tr('当前指标暂无用量')));
        return;
      }
      const weeks = Math.ceil(hm.days.length / 7);

      const scroll = ctx.node('div', 'heatmap-scroll');
      const inner = ctx.node('div', 'heatmap-inner');
      const months = ctx.node('div', 'heatmap-months');
      months.style.gridTemplateColumns = `repeat(${weeks}, 15px)`;
      let lastMonth = '';
      for (let w = 0; w < weeks; w += 1) {
        const d = hm.days[w * 7];
        const nextD = hm.days[(w + 1) * 7];
        const m = d ? Number(d.date.slice(5, 7)) : 0;
        const nextM = nextD ? Number(nextD.date.slice(5, 7)) : 0;
        const skipEdge = w === 0 && nextM && nextM !== m;
        const label = !skipEdge && m && String(m) !== lastMonth ? tr("{0}月", m) : '';
        if (m) lastMonth = String(m);
        months.append(ctx.node('span', '', label));
      }
      const weekdays = ctx.node('div', 'heatmap-weekdays');
      for (let i = 0; i < 7; i += 1) {
        weekdays.append(ctx.node('span', '', [0, 2, 4, 6].includes(i) ? tr(ctx.WEEKDAYS[i]) : ''));
      }
      const grid = ctx.node('div', 'heatmap-grid');
      for (const d of hm.days) {
        const cell = ctx.node('span', 'hm-cell');
        cell.dataset.lv = String(ctx.level4(hmVal(d), maxHm));
        cell.title = tr("{0} · {1} · {2} 次", d.date, hmFmt(d), ctx.number(d.requests));
        grid.append(cell);
      }
      inner.append(months, weekdays, grid);
      scroll.append(inner);
      heatCard.append(scroll);
      requestAnimationFrame(() => { scroll.scrollLeft = scroll.scrollWidth; });

      const foot = ctx.node('div', 'heatmap-foot');
      const scale = ctx.node('div', 'heatmap-scale');
      scale.append(ctx.node('span', '', tr('少')));
      for (let lv = 0; lv <= 4; lv += 1) {
        const c = ctx.node('span', 'hm-cell');
        c.dataset.lv = String(lv);
        scale.append(c);
      }
      scale.append(ctx.node('span', '', tr('多')));
      foot.append(scale);
      heatCard.append(foot);
    }
  }

function renderRankCard(title, rows) {
    const card = ctx.node('section', 'analytics-card');
    const head = ctx.node('div', 'analytics-head');
    head.append(ctx.node('h3', 'analytics-title', title));
    card.append(head);
    const list = ctx.node('div', 'rank-list');
    const visible = rows.slice(0, 6);
    const maxTok = Math.max(1, ...visible.map((r) => r.total_tokens || 0));
    if (!visible.length) {
      list.append(ctx.node('div', 'analytics-sub', tr('暂无数据')));
    } else {
      for (const r of visible) {
        const row = ctx.node('div', 'rank-row');
        const nm = ctx.node('span', 'rank-name', r.name);
        nm.title = r.cwd || r.name;
        const track = ctx.node('div', 'rank-track');
        const fill = ctx.node('div', 'rank-fill');
        fill.style.width = `${Math.max(4, Math.round(((r.total_tokens || 0) / maxTok) * 100))}%`;
        track.append(fill);
        row.append(
          nm,
          track,
          ctx.node('span', 'rank-tok', ctx.number(r.total_tokens, true)),
          ctx.node('span', 'rank-cost', ctx.shortCost(r.cost_usd)),
        );
        list.append(row);
      }
    }
    card.append(list);
    if (rows.length > 6) {
      card.append(ctx.node('div', 'rank-more', tr("还有 {0} 个", ctx.number(rows.length - 6))));
    }
    return card;
  }

function renderSessionAnalytics(view, data) {
    const analytics = data.analytics;
    const gridTop = ctx.$('sessions-grid');
    const gridBottom = ctx.$('sessions-grid-bottom');
    if (!analytics || !data.total) {
      gridTop.hidden = gridBottom.hidden = true;
      return;
    }
    gridTop.hidden = gridBottom.hidden = false;

    // Card 1 & 2: Projects + Models
    const projCard = renderRankCard(tr('项目'), analytics.projects || []);
    const modCard = renderRankCard(tr('模型'), analytics.models || []);

    // Card 3: Hour Matrix (7x24)
    const hourCard = ctx.node('section', 'analytics-card');
    const hHead = ctx.node('div', 'analytics-head');
    hHead.append(ctx.node('h3', 'analytics-title', tr('按时段')), ctx.node('span', 'analytics-sub', analytics.hour_matrix?.tz || tr('本地时区')));
    hourCard.append(hHead);
    const hmWrap = ctx.node('div', 'hour-matrix-wrap');
    const matrix = analytics.hour_matrix?.matrix || [];
    const counts = analytics.hour_matrix?.counts || [];
    const maxH = analytics.hour_matrix?.max || 0;
    for (let d = 0; d < 7; d += 1) {
      const row = ctx.node('div', 'hour-matrix-row');
      row.append(ctx.node('span', 'hour-day-label', tr(ctx.WEEKDAYS[d])));
      const cells = ctx.node('div', 'hour-cells');
      for (let h = 0; h < 24; h += 1) {
        const v = matrix[d]?.[h] || 0;
        const c = counts[d]?.[h] || 0;
        const cell = ctx.node('span', 'hour-cell');
        cell.dataset.lv = String(ctx.level4(v, maxH));
        cell.title = tr("{0} {1}:00 · {2} 次 · {3} token", tr(ctx.WEEKDAYS[d]), String(h).padStart(2, '0'), ctx.number(c), ctx.number(v, true));
        cells.append(cell);
      }
      row.append(cells);
      hmWrap.append(row);
    }
    const ticks = ctx.node('div', 'hour-ticks');
    ticks.append(ctx.node('span', '', ''), ctx.node('span', '', '0'), ctx.node('span', '', '6'), ctx.node('span', '', '12'), ctx.node('span', '', '18'));
    hmWrap.append(ticks);
    hourCard.append(hmWrap);
    const hFoot = ctx.node('div', 'heatmap-foot');
    if (analytics.hour_matrix?.busiest_label) {
      hFoot.append(ctx.node('span', '', tr("最忙：{0}", analytics.hour_matrix.busiest_label)));
    }
    const hScale = ctx.node('div', 'heatmap-scale');
    hScale.append(ctx.node('span', '', tr('少')));
    for (let lv = 0; lv <= 4; lv += 1) {
      const c = ctx.node('span', 'hm-cell');
      c.dataset.lv = String(lv);
      hScale.append(c);
    }
    hScale.append(ctx.node('span', '', tr('多')));
    hFoot.append(hScale);
    hourCard.append(hFoot);

    // Card 4: Top Sessions
    const topCard = ctx.node('section', 'analytics-card');
    const tHead = ctx.node('div', 'analytics-head');
    tHead.append(
      ctx.node('h3', 'analytics-title', tr('最耗会话')),
      ctx.makeSegGroup([['tokens', 'Token'], ['cost', tr('费用')], ['active', tr('活跃')]], ctx.sessUi.topMetric, (v) => {
        ctx.sessUi.topMetric = v;
        renderSessionAnalytics(view, data);
      }, tr('排序指标')),
    );
    topCard.append(tHead);
    const topKey = ctx.sessUi.topMetric === 'cost' ? 'by_cost' : ctx.sessUi.topMetric === 'active' ? 'by_active' : 'by_tokens';
    const topRows = analytics.top_sessions?.[topKey] || [];
    const topList = ctx.node('div', 'top-sess-list');
    for (const s of topRows) {
      const row = ctx.button('', 'top-sess-row');
      const icon = ctx.node('span', 'activity-session-icon', s.mode === 'exec' ? '>_' : '≡');
      icon.setAttribute('aria-hidden', 'true');
      const body = ctx.node('span', 'top-sess-body');
      const title = ctx.node('span', 'top-sess-title', s.title);
      title.title = s.title;
      const meta = ctx.node('span', 'top-sess-meta', [s.project, tr(ctx.modes[s.mode]), s.model, ctx.relativeTime(s.updated_at)].filter(Boolean).join(' · '));
      body.append(title, meta);
      const valText = ctx.sessUi.topMetric === 'cost' ? ctx.shortCost(s.cost_usd)
        : ctx.sessUi.topMetric === 'active' ? ctx.duration(s.active_sec) : ctx.number(s.total_tokens, true);
      row.append(icon, body, ctx.node('span', 'top-sess-val', valText));
      row.onclick = () => ctx.navigateActivityTab('sessions', false, s.id);
      topList.append(row);
    }
    topCard.append(topList);

    gridTop.replaceChildren(projCard, modCard, hourCard, topCard);

    // Bottom Card 5: Session Shapes Histogram
    const shapeCard = ctx.node('section', 'analytics-card');
    const shHead = ctx.node('div', 'analytics-head');
    const shLeft = ctx.node('div', 'analytics-head-left');
    shLeft.append(
      ctx.node('h3', 'analytics-title', tr('会话形态')),
      ctx.makeSegGroup([['turns', tr('轮次')], ['duration', tr('时长')], ['commands', tr('命令')]], ctx.sessUi.shapeMetric, (v) => {
        ctx.sessUi.shapeMetric = v;
        renderSessionAnalytics(view, data);
      }, tr('形态维度')),
    );
    shHead.append(shLeft, ctx.node('span', 'analytics-sub', tr("{0} 个会话", ctx.number(analytics.shapes?.total_sessions || 0))));
    shapeCard.append(shHead);

    const bins = analytics.shapes?.[ctx.sessUi.shapeMetric] || [];
    const maxBin = Math.max(1, ...bins.map((b) => b.count || 0));
    const hist = ctx.node('div', 'hist-bars');
    for (const b of bins) {
      const col = ctx.node('div', 'hist-col');
      col.append(ctx.node('span', 'hist-count', b.count ? ctx.number(b.count) : '0'));
      const barWrap = ctx.node('div', 'hist-bar-wrap');
      const bar = ctx.node('div', 'hist-bar');
      bar.style.height = b.count ? `${Math.max(8, Math.round((b.count / maxBin) * 100))}%` : '3px';
      bar.style.opacity = b.count ? '1' : '0.25';
      barWrap.append(bar);
      col.append(barWrap, ctx.node('span', 'hist-label', b.label));
      hist.append(col);
    }
    shapeCard.append(hist);

    // Bottom Card 6: Top Commands / Tools
    const toolCard = ctx.node('section', 'analytics-card');
    const tlHead = ctx.node('div', 'analytics-head');
    const toolsData = analytics.top_tools || { total_calls: 0, unique_count: 0, items: [] };
    tlHead.append(
      ctx.node('h3', 'analytics-title', tr('常用命令 / 工具')),
      ctx.node('span', 'analytics-sub', tr("{0} 次调用 · {1} 种", ctx.number(toolsData.total_calls), ctx.number(toolsData.unique_count))),
    );
    toolCard.append(tlHead);
    const tlList = ctx.node('div', 'tool-list');
    if (!toolsData.items.length) {
      tlList.append(ctx.node('div', 'analytics-sub', tr('当前筛选范围内暂无命令调用记录')));
    } else {
      const maxCalls = Math.max(1, ...toolsData.items.map((t) => t.calls));
      for (const item of toolsData.items.slice(0, 6)) {
        const box = ctx.node('div', 'tool-item');
        const top = ctx.node('div', 'tool-top');
        const track = ctx.node('div', 'rank-track');
        const fill = ctx.node('div', 'rank-fill');
        fill.style.width = `${Math.max(4, Math.round((item.calls / maxCalls) * 100))}%`;
        track.append(fill);
        top.append(ctx.node('span', 'tool-name', item.name), track, ctx.node('span', 'tool-count', ctx.number(item.calls)));
        const metaParts = [tr("{0} 个会话", ctx.number(item.sessions)), `${Math.round(item.share * 100)}%`];
        if (item.projects?.length) metaParts.push(item.projects.join(', '));
        box.append(top, ctx.node('div', 'tool-meta', metaParts.join(' · ')));
        tlList.append(box);
      }
    }
    toolCard.append(tlList);

    gridBottom.replaceChildren(shapeCard, toolCard);
  }

function renderActivitySummary(view, data) {
    const s = data.summary || {};
    if (view.kind === 'requests') {
      ctx.renderHeadCost(view, s.cost_usd, s.unpriced_count > 0 ? tr("{0} 次调用未计价", ctx.number(s.unpriced_count)) : '');
      const tokSub = tr("输入 {0} · 输出 {1} · 缓存 {2}", ctx.number(s.input_tokens, true), ctx.number(s.output_tokens, true), ctx.number(s.cache_read_tokens, true));

      const reqSub = ctx.node('div', 'kpi-sub');
      const reqLines = [];
      if (s.failed > 0) {
        const line = ctx.node('div');
        line.append(ctx.node('span', 'is-err', tr("{0} 次失败", ctx.number(s.failed))));
        if (s.success_rate != null) line.append(tr(" · 成功 {0}", ctx.percent.format(s.success_rate)));
        reqLines.push(line);
      } else if (s.success_rate != null) {
        reqLines.push(ctx.node('div', '', tr("成功率 {0}", ctx.percent.format(s.success_rate))));
      }
      if (s.retried > 0) reqLines.push(ctx.node('div', '', tr("{0} 次重试", ctx.number(s.retried))));
      if (s.interrupted > 0) reqLines.push(ctx.node('div', '', tr("{0} 次已中止", ctx.number(s.interrupted))));
      if (!reqLines.length && s.elapsed_sec != null) reqLines.push(ctx.node('div', '', tr("总耗时 {0}", ctx.duration(s.elapsed_sec))));
      reqSub.append(...reqLines);

      const costSub = s.unpriced_count > 0 ? tr("{0} 次调用未计价", ctx.number(s.unpriced_count)) : tr('按关联网关费率估算');
      const speedVal = s.avg_speed != null ? tr("{0} token/秒", ctx.number(Math.round(s.avg_speed))) : '—';
      const speedUnit = s.timed_speed_count > 0 ? tr("{0} 次计时", ctx.number(s.timed_speed_count)) : '';
      const ttftSub = s.avg_ttft_ms != null
        ? tr("首字平均 {0} · {1} 次计时", ctx.msText(s.avg_ttft_ms), ctx.number(s.timed_ttft_count))
        : (s.elapsed_sec != null ? tr("总耗时 {0}", ctx.duration(s.elapsed_sec)) : tr('暂无首字计时'));

      view.stats.replaceChildren(
        ctx.makeRichKpi({ label: 'Token', value: ctx.number(s.total_tokens, true), title: ctx.number(s.total_tokens), sub: tokSub }),
        ctx.makeRichKpi({ label: tr('请求'), value: ctx.number(data.total), sub: reqSub }),
        ctx.makeRichKpi({ label: tr('费用'), value: ctx.shortCost(s.cost_usd, s.unpriced_count > 0), valueClass: 'is-cost', title: ctx.costText(s.cost_usd), sub: costSub }),
        ctx.makeRichKpi({
          label: tr('缓存命中率'),
          value: s.cache_hit_rate != null ? ctx.percent2.format(s.cache_hit_rate) : '—',
          barRatio: s.cache_hit_rate ?? 0,
        }),
        ctx.makeRichKpi({ label: tr('输出速度'), value: speedVal, unit: speedUnit, sub: ttftSub }),
      );
      renderRequestAnalytics(data);
    } else {
      ctx.renderHeadCost(view, s.cost_usd, s.unpriced_models > 0 ? tr("{0} 个模型未计价", ctx.number(s.unpriced_models)) : '');
      if (view.summary) {
        view.summary.textContent = view.items.length < data.total
          ? tr("显示 {0} 个中的 {1} 个", ctx.number(data.total), ctx.number(view.items.length)) : tr("{0} 个会话", ctx.number(data.total));
      }
      const sessSub = s.median_tokens != null
        ? tr("中位 {0} · p90 {1}", ctx.number(s.median_tokens, true), ctx.number(s.p90_tokens, true))
        : tr("{0} 轮调用", ctx.number(s.requests));
      const tokSub = tr("输入 {0} · 输出 {1}", ctx.number(s.input_tokens, true), ctx.number(s.output_tokens, true));
      const costSub = s.unpriced_models > 0 ? tr("{0} 个模型未计价", ctx.number(s.unpriced_models)) : tr('按关联网关费率估算');
      const cacheSub = s.cache_hit_rate != null ? tr("命中率 {0}", ctx.percent2.format(s.cache_hit_rate)) : tr('暂无缓存统计');
      const activeSub = s.active_days > 0 ? tr("共 {0} 天", ctx.number(s.active_days)) : '—';
      const projSub = s.top_project ? tr("{0} 占 {1}%", s.top_project, Math.round((s.top_project_share || 0) * 100)) : '—';

      view.stats.replaceChildren(
        ctx.makeRichKpi({ topFirst: true, label: tr('会话数'), value: ctx.number(data.total), sub: sessSub }),
        ctx.makeRichKpi({ topFirst: true, label: 'TOKEN', value: ctx.number(s.total_tokens, true), title: ctx.number(s.total_tokens), sub: tokSub }),
        ctx.makeRichKpi({ topFirst: true, label: tr('费用'), value: ctx.shortCost(s.cost_usd, s.unpriced_models > 0), title: ctx.costText(s.cost_usd), sub: costSub }),
        ctx.makeRichKpi({ topFirst: true, label: tr('缓存读取'), value: ctx.number(s.cache_read_tokens, true), title: ctx.number(s.cache_read_tokens), sub: cacheSub }),
        ctx.makeRichKpi({ topFirst: true, label: tr('活跃时长'), value: ctx.duration(s.active_sec ?? s.elapsed_sec), sub: activeSub }),
        ctx.makeRichKpi({ topFirst: true, label: tr('项目'), value: ctx.number(s.projects ?? s.workspaces), sub: projSub }),
      );
      renderSessionAnalytics(view, data);
    }
  }

function renderLedger(view) {
    const table = ctx.node('table', 'activity-ledger');
    const head = table.createTHead().insertRow();
    for (const [label, cls] of ctx.ledgerColumns) {
      const th = ctx.node('th', cls, label);
      th.scope = 'col';
      head.append(th);
    }
    const body = table.createTBody();
    for (const r of view.items) {
      const row = body.insertRow();
      row.tabIndex = 0;
      row.dataset.activityId = r.id;
      row.title = r.title;
      const open = () => ctx.navigateActivityTab(view.kind, false, r.id);
      row.onclick = () => { if (!String(window.getSelection())) open(); };
      row.onkeydown = (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        open();
      };
      const add = (value, title) => {
        const td = row.insertCell();
        td.className = ctx.ledgerColumns[row.cells.length - 1][1];
        if (value instanceof Node) td.append(value);
        else {
          td.textContent = value || '—';
          if (!value || value === '—') td.classList.add('faint');
        }
        if (title) td.title = title;
        return td;
      };
      const token = (value) => add(ctx.number(value, true), ctx.number(value));
      add(ctx.when(r.timestamp), r.timestamp);
      const agent = ctx.node('span', 'ledger-agent', r.agent || 'GemPT');
      agent.append(ctx.node('span', 'activity-badge', tr(ctx.modes[r.mode])));
      add(agent, r.title);
      add(r.requested_model, r.requested_model);
      add(ctx.providerText(r), ctx.providerText(r));
      add(r.sent_model, r.sent_model);
      const served = ctx.node('span', 'ledger-agent', r.model || '—');
      if (r.tier) served.append(ctx.node('span', 'activity-badge', ctx.titleCaseTier(r.tier)));
      add(served, r.model);
      add(r.reasoning_effort);
      token(r.usage.input_tokens);
      token(r.usage.output_tokens);
      token(r.usage.cache_write_tokens);
      token(r.usage.cache_read_tokens);
      add(ctx.cacheRateText(r.usage.cache_hit_rate));
      add(ctx.costText(r.cost_usd));
      add(ctx.msText(r.ttft_ms));
      const elapsed = add(ctx.duration(r.elapsed_sec), r.elapsed_sec == null ? '' : `${ctx.number(r.elapsed_sec)} s`);
      if (r.elapsed_sec != null) {
        elapsed.dataset.latency = r.elapsed_sec <= 10 ? 'fast' : r.elapsed_sec <= 30 ? 'slow' : 'long';
      }
      add(ctx.speedText(r.tokens_per_sec));
      add(ctx.statusBadge(r));
    }
    view.results.replaceChildren(table);
  }

  return { renderRequestAnalytics, renderRankCard, renderSessionAnalytics, renderActivitySummary, renderLedger };
}
