import { locale } from "../../magpie_plugin/ui/i18n.js";
import { bindFormSubmit } from "../../magpie_plugin/ui/form.js";
import { icon } from "../icons.js";
import { linkTarget } from "../live-state.js";
import { tr } from "./i18n.js";
import { basename, node } from "./board.js";
import { workerTimeMs } from "./overview.js";

const bi = (zh, en) => locale() === "en" ? en : zh;
const sections = ["attention", "workstreams", "milestones", "risks"];
const validCardId = id => typeof id === "string" && /^[a-z0-9-]{1,40}$/.test(id);
const idleLimit = 60_000;

export function narratorStatus(overview, now = Date.now(), model = overview.view?.json) {
  const narrator = overview.narrator;
  const alert = (overview.system_attention || overview.systemAttention || overview.attention || []).find(item =>
    item && !item.historical && (item.agent ?? item.member) === narrator?.name && ["quota", "error"].includes(item.kind));
  const raw = overview.narratorState || narrator?.state || narrator?.status || "absent";
  const paused = ["paused", "stopped", "failed"].includes(raw) || (raw === "waiting" && (alert || narrator?.quota_paused_seq));
  const state = paused ? "paused" : raw;
  const quota = narrator?.reason === "quota" || narrator?.failure?.kind === "quota" || narrator?.quota_paused_seq || alert?.kind === "quota";
  const reason = paused ? (quota ? "quota" : "error") : "";
  const detail = narrator?.detail || narrator?.failure?.text || alert?.detail || alert?.text || narrator?.error || "";
  const seq = value => Number.isSafeInteger(value) && value > 0 ? value : 0;
  const read = Math.max(seq(model?.as_of_seq), seq(narrator?.last_read_seq));
  const lag = Math.max(0, seq(overview.head) - read);
  const touched = Number(narrator?.transcriptMtime) || workerTimeMs(narrator?.updated_at || overview.view?.jsonMtime || model?.updated_at);
  const idle = touched ? Math.max(0, now - touched) : 0;
  const watching = Boolean(model && narrator && state !== "working" && lag > 0);
  const stale = watching && (narrator.stale === true || lag >= 10 || idle > idleLimit);
  const recheckMs = watching && !stale && touched ? idleLimit - idle + 1 : 0;
  return { state, reason, detail, read, lag, stale, recheckMs };
}

export function narratorFeedbackPrefix(model, id) {
  if (!validCardId(id)) return "";
  const known = sections.some(key => Array.isArray(model?.[key]) && model[key].some(item => item?.id === id));
  return known ? `user feedback on card ${id}: ` : "";
}

export function narratorCopyOnly(overview, writeBlocked = false) {
  const { source, narrator, view } = overview;
  if (source === "native" || narrator?.origin === "native" || view?.origin === "native") return true;
  return source === "hybrid" && (writeBlocked || narrator?.origin !== "gempt");
}

export function swarmNarrator(ctx) {
  let idleTimer;

  function readFrame(item) {
    if (!item.path || item.restricted_reason) return Promise.resolve(null);
    const key = JSON.stringify([item.path, item.seq ?? null]);
    const cached = ctx.frameRequests.get(key);
    if (cached) return cached;
    const request = ctx.read("frame", { swarm_id: ctx.selectedSwarmId, path: item.path, format: "dataurl" })
      .then(ctx.frameDataUrl, () => null);
    ctx.frameRequests.set(key, request);
    if (ctx.frameRequests.size > 24) ctx.frameRequests.delete(ctx.frameRequests.keys().next().value);
    void request.then(data => { if (!data && ctx.frameRequests.get(key) === request) ctx.frameRequests.delete(key); });
    return request;
  }

  async function previewFrame(item) {
    const version = ctx.selectionVersion, request = ++ctx.frameSelection;
    const data = await readFrame(item);
    if (version !== ctx.selectionVersion || request !== ctx.frameSelection || !ctx.active) return;
    if (!data) { openScreenshot(item); return; }
    ctx.put("swarm-frame-caption", item.caption || basename(item.path));
    const img = ctx.$("swarm-frame-preview");
    img.src = data; img.alt = item.caption || basename(item.path);
    ctx.$("swarm-frame-dialog").showModal();
  }

  function renderFrameThumbnails() {
    const version = ctx.selectionVersion;
    for (const chip of ctx.$("swarm-screenshots-list").querySelectorAll("[data-frame]")) {
      const path = chip.dataset.frame;
      const seq = Number(chip.dataset.seq) || null;
      if (chip.dataset.loaded) continue;
      chip.dataset.loaded = "true";
      void readFrame({ path, seq }).then(data => {
        if (!data || !chip.isConnected || version !== ctx.selectionVersion) return;
        const image = node("img");
        image.src = data; image.alt = ""; image.loading = "lazy";
        chip.prepend(image);
      });
    }
  }

  function openScreenshot(item) {
    const target = item.restricted_reason ? null : item.file_uri
      ? linkTarget(item.file_uri, null, { approved: true })
      : linkTarget(item.path, ctx.sidecar ? null : ctx.overview?.swarm?.cwd);
    if (target?.kind === "file" && ctx.sidecar?.ui?.toggleAuxPane && item.file_uri) {
      ctx.sidecar.ui.toggleAuxPane({ tabType: "fileView", uri: item.file_uri });
      return;
    }
    if (target?.kind === "file" && !ctx.sidecar && ctx.openLink) {
      void ctx.openLink(target, item.path);
      return;
    }
    void ctx.copy(item.path, tr("已复制路径。"));
  }

  function makeScreenshotChip(item) {
    const btn = node("button", "", "file-chip swarm-shot-chip");
    btn.type = "button";
    btn.title = item.path;
    btn.append(icon("image"), node("span", basename(item.path)));
    btn.addEventListener("click", () => void previewFrame(item));
    return btn;
  }

  function narratorTheme() {
    const style = getComputedStyle(ctx.panel);
    const bridge = {
      "--background": "--bg", "--foreground": "--fg", "--muted-foreground": "--muted-ink",
      "--border": "--line", "--card": "--surface", "--primary": "--info",
    };
    const tokens = Object.fromEntries(Object.entries(bridge).map(([host, local]) =>
      [host, style.getPropertyValue(host).trim() || style.getPropertyValue(local).trim()]));
    const prefersDark = matchMedia("(prefers-color-scheme: dark)").matches;
    const scheme = document.documentElement.dataset.theme || (prefersDark ? "dark" : "light");
    return { tokens, scheme };
  }

  function removeNarratorFrame() {
    clearTimeout(idleTimer);
    clearTimeout(ctx.narratorWatchdog);
    ctx.narratorFrame?.remove();
    ctx.narratorFrame = null;
    ctx.narratorFrameKey = ctx.narratorData = null;
  }

  function narratorFallback() {
    ctx.narratorFailure = true;
    removeNarratorFrame();
    renderNarrator();
  }

  function renderNarratorStatus() {
    clearTimeout(idleTimer);
    if (!ctx.overview) return;
    const { narrator, view } = ctx.overview;
    const model = ctx.narratorLastGood;
    const { state, reason, detail, read, lag, stale, recheckMs } = narratorStatus(ctx.overview, Date.now(), model);
    if (ctx.active && recheckMs) idleTimer = setTimeout(renderNarratorStatus, recheckMs);
    const date = ctx.formatStamp(model?.updated_at || view?.jsonMtime);
    const status = ctx.$("swarm-narrator-status");
    const key = JSON.stringify([locale(), narrator?.name, state, reason, detail, read, lag, stale, date, ctx.narratorFailure]);
    if (status.dataset.key === key) return;
    status.dataset.key = key;
    status.replaceChildren();
    const badge = (type, text) => {
      const label = node("span", text, "sw-narrator-badge");
      label.dataset.state = type;
      status.append(label);
      return label;
    };
    if (narrator) {
      status.append(node("span", narrator.name));
      if (state === "working") badge(state, bi("更新中", "Updating"));
      if (state === "waiting") badge(state, bi("监听中", "Watching"));
      if (state === "killed") badge(state, tr("已终止"));
      if (state === "paused") {
        const warning = badge(state, reason === "quota" ? bi("配额不足，已暂停", "Paused · Quota") : bi("出错，已暂停", "Paused · Error"));
        warning.dataset.reason = reason;
        if (detail) status.append(node("span", detail, "sw-narrator-notice"));
      }
      if (stale) badge("stale", tr("记录员更新不及时"));
    }
    const cursor = narrator && bi(`已读至 #${read} · 落后 ${lag} 条`, `Read #${read} · ${lag} ${lag === 1 ? "post" : "posts"} behind`);
    const freshness = [cursor, date && tr("记录员更新于 {0}", date)].filter(Boolean).join(" · ");
    if (freshness) status.append(node("span", freshness, "sw-narrator-freshness"));
    if (ctx.narratorFailure) status.append(node("span", tr("记录员视图无法加载，已切换到纯文本视图。"), "sw-narrator-notice"));
  }

  function renderNarrator() {
    const root = ctx.$("swarm-narrator"), body = ctx.$("swarm-narrator-body"), mode = ctx.$("swarm-narrator-mode");
    const view = ctx.overview?.view;
    const json = view?.json ?? (view?.headline || view?.workstreams ? view : null);
    if (json && typeof json === "object" && !Array.isArray(json)) ctx.narratorLastGood = json;
    else if (!view?.jsonError) ctx.narratorLastGood = null;
    const model = ctx.narratorLastGood;
    const narrator = ctx.overview?.narrator;
    root.hidden = !model && !narrator && !view?.html;
    if (root.hidden) { removeNarratorFrame(); return; }
    const template = typeof view?.html === "string" && new TextEncoder().encode(view.html).length <= 65536 ? view.html : "";
    const key = template && (view.htmlKey || template);
    if (ctx.narratorFailure && body.dataset.failedKey !== key) ctx.narratorFailure = false;
    mode.hidden = !template;
    mode.textContent = tr(ctx.narratorRequested && !ctx.narratorFailure ? "纯文本视图" : "自定义视图");
    const custom = template && ctx.narratorRequested && !ctx.narratorFailure && ctx.active;
    if (!custom || ctx.narratorFrameKey !== key) removeNarratorFrame();
    renderNarratorStatus();
    if (custom) {
      const dataModel = model || {};
      const meta = { head: ctx.overview.head, narrator, members: ctx.overview.roster.map(({ name, role, state }) => ({ name, role, status: state })) };
      const data = JSON.stringify([dataModel, meta]);
      if (ctx.narratorFrame && ctx.narratorFrameKey === key) {
        if (ctx.narratorData !== data) {
          ctx.narratorFrame.contentWindow?.postMessage({ type: "DATA_UPDATE", view: dataModel, meta }, "*");
          ctx.narratorData = data;
          clearTimeout(ctx.narratorWatchdog);
          ctx.narratorWatchdog = setTimeout(narratorFallback, 3000);
        }
        return;
      }
      body.replaceChildren();
      const frame = node("iframe");
      frame.title = tr("自定义视图");
      frame.setAttribute("sandbox", "allow-scripts");
      frame.referrerPolicy = "no-referrer";
      const nonce = document.querySelector("script[nonce]")?.nonce;
      frame.srcdoc = ctx.buildNarratorSrcdoc(template, dataModel, meta, narratorTheme(), nonce);
      ctx.narratorFrame = frame;
      ctx.narratorFrameKey = key;
      ctx.narratorData = data;
      body.dataset.failedKey = key;
      let loads = 0;
      frame.addEventListener("load", () => { if (++loads > 1 && ctx.narratorFrame === frame) narratorFallback(); });
      body.append(frame);
      ctx.narratorWatchdog = setTimeout(narratorFallback, 3000);
      return;
    }
    const copyOnly = narratorCopyOnly(ctx.overview, ctx.opaqueWriteBlocked);
    const canFeedback = copyOnly || !ctx.opaqueWriteBlocked;
    const plainKey = JSON.stringify([locale(), model, canFeedback, copyOnly]);
    if (body.dataset.key === plainKey && body.childElementCount) return;
    body.dataset.key = plainKey;
    body.replaceChildren();
    if (!model) return;
    if (model.headline) body.append(node("p", model.headline, "sw-narrator-headline"));
    for (const name of sections) {
      if (!Array.isArray(model[name]) || !model[name].length) continue;
      const group = node("div", "", "sw-narrator-items");
      const heading = { attention: "需要关注", workstreams: "线程", milestones: "里程碑", risks: "风险" };
      group.append(node("h3", tr(heading[name])));
      for (const item of model[name].slice(0, 30)) {
        if (!item || typeof item !== "object") continue;
        const row = node("p", item.title || item.text || "");
        if (item.why || item.note) row.append(document.createTextNode(" · " + (item.why || item.note)));
        for (const ref of Array.isArray(item.refs) ? item.refs.slice(0, 12) : []) {
          if (Number.isSafeInteger(ref?.seq) && ref.seq > 0 && ref.seq <= ctx.overview.head) row.append(ctx.citation(ref.seq));
        }
        if (canFeedback && validCardId(item.id)) {
          const feedback = node("button", copyOnly ? bi("复制反馈前缀", "Copy feedback prefix") : tr("反馈"), "btn-ghost");
          feedback.type = "button";
          feedback.onclick = () => requestFeedback(item.id);
          row.append(feedback);
        }
        group.append(row);
      }
      body.append(group);
    }
    if (model.feedback_ack?.text) body.append(node("p", model.feedback_ack.text));
  }

  function narratorAction(action) {
    const target = action?.target;
    if (action?.type === "board_post" && Number.isSafeInteger(Number(target)) && Number(target) <= ctx.overview.head) {
      void ctx.jumpTo(Number(target));
    } else if (action?.type === "open_conv" && typeof target === "string") {
      const member = ctx.overview.roster.find(({ name }) => name === target);
      ctx.memberJump(member)?.();
    } else if (action?.type === "url" && typeof target === "string") {
      try {
        const url = new URL(target);
        const hosts = ["docs.google.com", ...(Array.isArray(ctx.overview.urlHosts) ? ctx.overview.urlHosts : [])];
        if (url.protocol === "https:" && !url.username && !url.password
          && hosts.some(host => url.hostname === host || url.hostname.endsWith("." + host))) {
          window.open(url.href, "_blank", "noopener,noreferrer");
        }
      } catch { /* Ignore malformed destinations. */ }
    } else if (action?.type === "file" && typeof target === "string" && Object.hasOwn(ctx.overview.allowedFiles || {}, target)) {
      const uri = ctx.overview.allowedFiles[target];
      if (typeof uri === "string" && uri.startsWith("file://")) ctx.sidecar?.ui?.toggleAuxPane?.({ tabType: "fileView", uri });
    }
  }

  function requestFeedback(id) {
    const prefix = narratorFeedbackPrefix(ctx.narratorLastGood, id);
    if (!prefix || !ctx.overview) return;
    if (narratorCopyOnly(ctx.overview, ctx.opaqueWriteBlocked)) {
      void ctx.copy(prefix, bi("已复制反馈前缀，请粘贴到协调者会话并补充反馈。", "Feedback prefix copied. Paste it in the coordinator chat and add your feedback."));
      return;
    }
    if (ctx.opaqueWriteBlocked) { ctx.showToast?.(tr("嵌入式只读视图")); return; }
    const swarmId = ctx.selectedSwarmId, feedbackScope = ctx.scope;
    const dialog = node("dialog", "", "sw-feedback-dialog");
    const form = node("form", "", "sw-tool-row");
    const field = node("textarea"); field.required = true; field.maxLength = 2000;
    field.setAttribute("aria-label", tr("反馈内容"));
    const submit = node("button", tr("反馈"), "btn-primary");
    const dismiss = node("button", tr("取消"), "btn-ghost"); dismiss.type = "button";
    dismiss.onclick = () => dialog.close();
    form.append(field, submit, dismiss);
    bindFormSubmit(form, submit, async () => {
      const text = field.value.trim();
      if (!text || ctx.selectedSwarmId !== swarmId || submit.disabled) return;
      submit.disabled = true;
      try {
        await ctx.transport.swarm("feedback", { swarm_id: swarmId, scope: feedbackScope, target_id: id, text });
        dialog.close();
        ctx.showToast?.(tr("已提交反馈"));
      } catch (error) { ctx.handleWriteError(error); }
      finally { submit.disabled = false; }
    });
    dialog.append(form);
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    ctx.panel.append(dialog);
    dialog.showModal();
  }

  return { readFrame, previewFrame, renderFrameThumbnails, openScreenshot, makeScreenshotChip, narratorTheme, removeNarratorFrame, narratorFallback, renderNarrator, narratorAction, requestFeedback };
}
