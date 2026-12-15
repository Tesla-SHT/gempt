import { tr, trAction, locale, localizedFormat, errorText } from '../i18n.js';
import { EFFORT_HINTS, EFFORT_LABELS, EFFORT_NAMES, SANDBOX_HINTS, SANDBOX_NAMES } from './console-constants.js';
import { orderRunFamily, formatRootRunTotals } from './run-family.js';
import { consolePreference } from './console-preferences.js';

export function workSplitStatus(state) {
  const { effective, source, global } = state.work_split_scope || { effective: state.work_split, source: 'global' };
  const label = mode => tr(state.work_profiles?.[mode]?.label || mode);
  return {
    active: state.can_scope_conversation ? tr('此对话生效：{0}', label(effective)) : tr('当前生效：{0}', label(effective)),
    source: source === 'profile' ? tr('预设') : source === 'conversation' ? tr('对话覆盖') : tr('全局默认'),
    global: source === 'global' ? '' : tr('全局默认：{0}', label(global)),
  };
}

export function consolePolicy(ctx) {
function titleCaseTier(id) {
    if (!id) return 'Sonnet';
    if (id === 'mcp') return 'MCP';
    if (id === 'paired') return tr('Gemini 配对');
    if (id.startsWith('paired:')) return tr("{0} 配对", titleCaseTier(id.slice(7)));
    return id.charAt(0).toUpperCase() + id.slice(1);
  }

function formatEffortLabel(effort, auto) {
    if (auto) return tr('智能思考');
    const raw = String(effort || 'medium').trim().toLowerCase();
    return tr(EFFORT_LABELS[raw]) || tr("思考：{0}", raw);
  }

function humanizeModel(rawId) {
    const id = String(rawId || '').trim();
    if (!id) return tr('未知模型');
    const tail = id.includes('/') ? id.slice(id.indexOf('/') + 1) : id;
    return tail
      .replace(/^gpt-/i, 'GPT-')
      .replace(/^gemini-/i, 'Gemini ')
      .replace(/\bhydrogen\b/gi, 'Hydrogen')
      .replace(/\bneon\b/gi, 'Neon')
      .replace(/\bargon\b/gi, 'Argon')
      .replace(/\bcarbon\b/gi, 'Carbon')
      .replace(/\bsol\b/gi, 'Sol')
      .replace(/\bastra\b/gi, 'Astra')
      .replace(/\bterra\b/gi, 'Terra')
      .replace(/\bluna\b/gi, 'Luna')
      .replace(/\bdeepseek\b/gi, 'DeepSeek')
      .replace(/-?flash\b/gi, ' Flash')
      .replace(/-v(\d)/gi, ' V$1');
  }

function renderSetupBanner(state) {
    const banner = ctx.$('setup-banner');
    const textEl = ctx.$('setup-banner-text');
    const btn = ctx.$('init-sub-btn');
    if (!banner || !textEl || !btn) return;

    const reachable = Boolean(state.magpie?.reachable);
    const configured = Boolean(state.configured);

    if (!reachable) {
      banner.hidden = true;
      btn.hidden = true;
      return;
    }

    if (configured && state.magpie.models?.length) {
      banner.hidden = true;
      btn.hidden = true;
      return;
    }

    banner.hidden = false;
    if (!state.mcp_default_model) {
      banner.dataset.tone = 'warn';
      textEl.textContent = state.magpie.models?.length ? tr('请选择下属模型。') : tr('请在 Magpie 接入模型后刷新。');
      btn.hidden = true;
    } else {
      banner.dataset.tone = 'ready';
      textEl.textContent = tr('默认下属模型：{0}', state.mcp_default_model);
      btn.hidden = false;
      btn.disabled = ctx.settingsReadOnly;
    }
  }

function renderWorkSplit(state) {
    const profiles = state.work_profiles;
    if (!profiles) return;
    const status = workSplitStatus(state);
    ctx.$('work-label').textContent = state.scope === 'global' ? tr('工作分工 · 正在编辑全局默认') : tr('工作分工 · 正在编辑此对话');
    ctx.$('work-active').textContent = status.active;
    ctx.$('work-source').textContent = status.source;
    ctx.$('work-global').textContent = status.global;
    ctx.$('work-global').hidden = !status.global;
    const follow = ctx.$('work-follow-global');
    follow.hidden = !state.can_scope_conversation || !['conversation', 'profile'].includes(state.work_split_scope?.source);
    follow.disabled = settingDisabled(state, 'work_split');
    follow.textContent = trAction('跟随全局');
    const list = ctx.$('work-options');
    if (!list.children.length) {
      for (const [id, profile] of Object.entries(profiles)) {
        const isOff = id === 'gemini';
        const label = document.createElement('label');
        label.className = 'work-option';
        label.title = tr(profile.detail || '');
        label.classList.toggle('is-off', isOff);
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'work_split';
        radio.value = id;
        const title = document.createElement('strong');
        title.textContent = tr(profile.label);
        const weight = document.createElement('small');
        weight.textContent = tr(profile.subtitle || '');
        label.append(radio, title, weight);
        list.append(label);
      }
    }
    for (const radio of list.querySelectorAll('input')) {
      radio.checked = radio.value === state.work_split;
      radio.disabled = settingDisabled(state, radio.name);
    }
    renderExecutionCli(state);
    renderPairings(state);
    const ordinary = profiles[state.work_split];
    const workDetail = ctx.$('work-detail');
    workDetail.textContent = tr(ordinary?.detail || '');
  }

function renderPairings(state) {
    const list = ctx.$('pairing-options');
    const models = state.magpie?.text_models || state.magpie?.models || [];
    const unavailable = new Set(state.magpie?.unavailable_models || []);
    for (const [family, current] of Object.entries(state.pairings || {})) {
      let select = list.querySelector(`[name="pair-${family}"]`);
      if (!select) {
        const label = document.createElement('label');
        label.textContent = family.charAt(0).toUpperCase() + family.slice(1);
        select = document.createElement('select');
        select.name = 'pair-' + family;
        select.dataset.family = family;
        label.append(select);
        list.append(label);
      }
      const defaultModel = state.mcp_default_model;
      const defaultLabel = defaultModel ? tr("默认模型 · {0}", humanizeModel(defaultModel)) : tr('默认模型');
      const choices = [[defaultLabel, 'default', false], ...models.map((id) => [id, id, false])];
      if (current !== 'default' && !models.includes(current)) {
        const suffix = unavailable.has(current) ? tr('（不可用）') : tr('（未检测到）');
        choices.push([current + suffix, current, true]);
      }
      const key = JSON.stringify(choices);
      if (select.dataset.key !== key) {
        select.dataset.key = key;
        select.replaceChildren(...choices.map(([label, value, stale]) => {
          const option = new Option(label, value);
          if (stale) {
            option.disabled = true;
            option.hidden = true;
          }
          return option;
        }));
      }
      select.value = current;
      select.disabled = ctx.settingsReadOnly || !ctx.scopeReady || choices.length < 2 || ctx.pendingSettings.has(select.name);
    }
    ctx.$('pairing-hint').textContent = models.length
      ? tr('从 Magpie 选择下属模型。Swarm 跟随协调者的配对。')
      : tr('Magpie 暂未返回模型列表。已有配对仍可恢复为默认模型。');
  }

function renderExecutionCli(state) {
    const select = ctx.$('execution-cli');
    const hint = ctx.$('execution-cli-hint');
    if (!select) return;
    const runners = Array.isArray(state.runners) ? state.runners : [];
    const current = state.execution?.default_cli || 'auto';
    const installedCount = runners.filter((r) => r.available).length;
    const autoLabel = installedCount > 0
      ? tr('自动匹配（按模型亲和 · {0}/{1} 可用）', installedCount, runners.length)
      : tr('自动匹配（尚未安装执行 CLI）');
    const options = [new Option(autoLabel, 'auto')];
    for (const r of runners) {
      const badge = r.available ? tr('已安装') : tr('未安装');
      options.push(new Option(`${r.label} (${r.id}) · ${badge}`, r.id));
    }
    const key = JSON.stringify([locale(), current, runners.map((r) => [r.id, r.available, r.path])]);
    if (select.dataset.key !== key) {
      select.dataset.key = key;
      select.replaceChildren(...options);
    }
    select.value = current;
    select.disabled = settingDisabled(state, select.name);
    if (hint) {
      if (current === 'auto') {
        if (installedCount === 0) {
          hint.textContent = tr('未检测到执行 CLI — 咨询（gpt_ask）仍可正常使用。安装任一受支持的 CLI 后即可自主执行。');
        } else {
          const names = runners.filter((r) => r.available).map((r) => r.id).join(', ');
          hint.textContent = tr('按模型自动选择已安装 CLI（可用：{0}）', names);
        }
      } else {
        const picked = runners.find((r) => r.id === current);
        if (picked?.available) {
          const caps = picked.capabilities || {};
          hint.textContent = [tr('{0} 已就绪 · {1}', picked.label, picked.path),
            caps.readOnly && caps.readOnly !== 'none' && tr('只读模式 {0}', caps.readOnly),
            caps.effort && tr('推理强度'), caps.fork && tr('原生分叉'), caps.resume && tr('恢复会话'),
          ].filter(Boolean).join(' · ');
        } else if (picked) {
          hint.textContent = tr('{0} 尚未安装 · 安装命令：{1}', picked.label, picked.install_hint);
        } else {
          hint.textContent = '';
        }
      }
    }
  }

function renderConcurrency(state) {
    const profiles = state.concurrency_profiles;
    ctx.$('concurrency-controls').hidden = !profiles;
    if (!profiles) return;

    const list = ctx.$('concurrency-options');
    if (!list.children.length) {
      for (const id of Object.keys(profiles)) {
        const radio = ctx.node('input', 'seg-radio sr-only');
        radio.type = 'radio';
        radio.name = 'concurrency';
        radio.id = `concurrency-${id}`;
        radio.value = id;
        radio.setAttribute('aria-describedby', 'concurrency-detail');
        const label = ctx.node('label', 'seg-label');
        label.htmlFor = radio.id;
        const option = ctx.node('span', 'seg-option');
        option.append(radio, label);
        list.append(option);
      }
    }

    const gemptOff = state.work_split === 'gemini';
    const assistOnly = state.work_split === 'assist';
    const disabled = gemptOff || assistOnly || settingDisabled(state, 'concurrency');
    for (const radio of list.querySelectorAll('input')) {
      radio.checked = radio.value === state.concurrency;
      radio.disabled = disabled;
      radio.nextElementSibling.textContent = tr(profiles[radio.value].label);
    }
    const detail = gemptOff
      ? tr('重新开启 GemPT 后恢复此并发设置。')
      : assistOnly
        ? tr('每回合最多一次只读检查。')
        : tr(profiles[state.concurrency]?.detail || '');
    const hint = ctx.$('concurrency-detail');
    if (hint.textContent !== detail) hint.textContent = detail;
  }

function settingDisabled(state, name) {
    return ctx.settingsReadOnly || !ctx.scopeReady || !state.configured || ctx.pendingSettings.has(name);
  }

function renderControls(state) {
    if (ctx.scopeReady) ctx.profileBar.render(state);
    renderWorkSplit(state);
    renderConcurrency(state);

    ctx.currentDefaultSandbox = state.default_sandbox || 'workspace-write';
    for (const radio of ctx.root.querySelectorAll('input[name="default_sandbox"]')) {
      radio.checked = radio.value === ctx.currentDefaultSandbox;
      radio.disabled = settingDisabled(state, radio.name);
    }
    const sbxHint = ctx.$('sandbox-hint');
    sbxHint.textContent = tr(SANDBOX_HINTS[ctx.currentDefaultSandbox]) || ctx.currentDefaultSandbox;
    ctx.$('exec-diagnostic').hidden = state.tools?.exec_enabled !== false;

    ctx.currentEffortChoice = state.auto_effort ? 'auto' : state.mcp_effort || 'medium';
    for (const radio of ctx.root.querySelectorAll('input[name="active_effort"]')) {
      radio.checked = radio.value === ctx.currentEffortChoice;
      radio.disabled = settingDisabled(state, radio.name);
    }
    const effHint = ctx.$('effort-hint');
    if (effHint) {
      effHint.textContent = tr(EFFORT_HINTS[ctx.currentEffortChoice]) || formatEffortLabel(ctx.currentEffortChoice);
    }

    const tier = ctx.$('default-tier');
    const tierIds = (state.tiers || []).map(({ id }) => id);
    const key = tierIds.join(',');
    if (tier.dataset.key !== key) {
      tier.dataset.key = key;
      tier.replaceChildren(...tierIds.map((id) => new Option(titleCaseTier(id), id)));
    }
    tier.value = state.default_tier;
    tier.disabled = !tier.options.length || settingDisabled(state, tier.name);
  }

async function installAgyAction() {
    if (!ctx.transport.installAgy || ctx.installingAgy) return;
    ctx.installingAgy = true;
    ctx.$('agy-install').disabled = true;
    const result = ctx.$('agy-install-result');
    result.hidden = false;
    result.textContent = tr('正在安装…');
    try {
      const installed = await ctx.transport.installAgy();
      const message = installed.installed ? tr('已安装。请在 Antigravity 中打开新会话；若未出现，请重启客户端。') : tr('安装未全部完成，可重试。');
      result.textContent = [message, ...(installed.warnings || [])].join(' ');
      await ctx.refreshState({ replace: true });
    } catch (error) {
      result.textContent = errorText(error.message);
    } finally {
      ctx.installingAgy = false;
      ctx.$('agy-install').disabled = false;
    }
  }

async function activateSubscriptionConfig() {
    const btn = ctx.$('init-sub-btn');
    if (ctx.settingsReadOnly || btn.disabled) return;
    btn.disabled = true;
    try {
      await ctx.transport.runAction('init');
      ctx.showToast(tr('已启用全客户端共享配置'));
    } catch (err) {
      ctx.showToast(tr("启用失败: {0}", errorText(err.message)), 'error');
    } finally {
      if (btn) btn.disabled = false;
      await ctx.refreshState();
    }
  }

async function updateSetting(groupName, payload, previousValue, successText, action) {
    if (ctx.settingsReadOnly || ctx.pendingSettings.has(groupName)) return;
    const revision = ctx.selection.revision;
    if (!ctx.scopeReady || !ctx.selection.isCurrent(revision)) { void ctx.refreshState({ replace: true }); return; }
    payload = { ...payload, scope: groupName === 'default_sandbox' ? 'global' : ctx.selection.value };
    const controls = [...ctx.root.querySelectorAll(`[name="${groupName}"]`)];
    ctx.pendingSettings.add(groupName);
    for (const control of controls) control.disabled = true;
    ctx.syncHasFallbackClasses();
    try {
      const state = await (action ? ctx.transport.runAction(action, payload) : ctx.transport.saveSettings(payload));
      if (!ctx.selection.isCurrent(revision)) return;
      if (state?.magpie && ctx.visible && ctx.activeTab === 'overview') {
        ctx.renderState(state);
        ctx.renderLiveOverview(state);
      } else {
        await ctx.refreshState({ replace: true });
      }
      if (groupName === 'work_split') void ctx.refreshRatio();
      ctx.showToast(successText);
    } catch (err) {
      if (!ctx.selection.isCurrent(revision)) return;
      for (const control of controls) {
        if (control.type === 'radio') control.checked = control.value === String(previousValue);
        else control.value = previousValue;
      }
      ctx.showToast(tr("设置失败: {0}", errorText(err.message)), 'error');
    } finally {
      ctx.pendingSettings.delete(groupName);
      if (ctx.latestState) renderControls(ctx.latestState);
      ctx.syncHasFallbackClasses();
      await ctx.refreshState();
    }
  }

function copyMcpConfig() {
    const jsonText = ctx.latestState?.mcp_snippet?.json;
    if (!jsonText) {
      ctx.showToast(tr('MCP 配置尚未就绪，请先刷新状态'), 'error');
      return;
    }
    ctx.copyText(jsonText, tr('已复制独立 MCP JSON 配置（仅非 Magpie 托管客户端需要）'));
  }

function copyRulesConfig() {
    const rulesText = ctx.latestState?.rules_snippet;
    if (!rulesText) {
      ctx.showToast(tr('协作规则尚未就绪，请先刷新状态'), 'error');
      return;
    }
    ctx.copyText(rulesText, tr('已复制协作规则（贴入 CLAUDE.md / AGENTS.md 等全局规则）'));
  }

  return { titleCaseTier, formatEffortLabel, humanizeModel, renderSetupBanner, renderWorkSplit, renderPairings, renderExecutionCli, renderConcurrency, settingDisabled, renderControls, installAgyAction, activateSubscriptionConfig, updateSetting, copyMcpConfig, copyRulesConfig };
}
