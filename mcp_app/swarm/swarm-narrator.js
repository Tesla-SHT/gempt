import { formatRootRunTotals, orderRunFamily } from "../../magpie_plugin/ui/app.js";
import { BOARD_WINDOW, boardGroup, historyQuery, memberGroups, normalizeMessage, selectBoardRows, snapshotQuery, unreadBoundary } from "../swarm-view-state.js";
import { channelsAt, channelRegistry, effectiveChannels } from "../../core/swarm-channels.mjs";
import { createBeeAvatar, createHiveView, graphSnapshot, renderMentions, replayDelay, exportGraphGif } from "../swarm-visuals.js";
import { errorText, locale, localizedFormat } from "../../magpie_plugin/ui/i18n.js";
import { bindFormSubmit } from "../../magpie_plugin/ui/form.js";
import { icon } from "../icons.js";
import { linkTarget } from "../live-state.js";
import { english, tr, WORKER_STATUS_LABELS } from "./i18n.js";
import {
  clampAttentionText, compareOverviewWorkers, formatWorkerElapsed, isImplicitFinishedWorker,
  isOverviewWorkerActive, overviewStatusSummary, overviewWorkerContent, overviewWorkerTimestamp,
  partitionOverviewWorkers, splitSystemAttention, systemAttentionKey, workerVisualState,
} from "./overview.js";
import { boundedDiffPreview, worktreeActionPath, worktreeDiffStat } from "./worktree.js";
import {
  KIND_LABELS, agentPaletteIndex, basename, compactSwarmView, groupWorkersByThreads, node,
  senderDisplayName, tokenizeBoardText,
} from "./board.js";

export function swarmNarrator(ctx) {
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
    const bridge = { "--background": "--bg", "--foreground": "--fg", "--muted-foreground": "--muted-ink",
      "--border": "--line", "--card": "--surface", "--primary": "--info" };
    const tokens = Object.fromEntries(Object.entries(bridge).map(([host, local]) =>
      [host, style.getPropertyValue(host).trim() || style.getPropertyValue(local).trim()]));
    const prefersDark = matchMedia("(prefers-color-scheme: dark)").matches;
    const scheme = document.documentElement.dataset.theme || (prefersDark ? "dark" : "light");
    return { tokens, scheme };
  }

function removeNarratorFrame() {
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
    const date = ctx.formatStamp(model?.updated_at || view?.jsonMtime);
    const stale = narrator?.stale ?? Boolean(narrator && ctx.overview.head - Math.max(model?.as_of_seq || 0, narrator.last_read_seq || 0) >= 10
      && narrator.state !== "working");
    ctx.put("swarm-narrator-status", [narrator?.name, date && tr("记录员更新于 {0}", date),
      stale && tr("记录员更新不及时"), ctx.narratorFailure && tr("记录员视图无法加载，已切换到纯文本视图。")].filter(Boolean).join(" · "));
    const template = typeof view?.html === "string" && new TextEncoder().encode(view.html).length <= 65536 ? view.html : "";
    const key = template && (view.htmlKey || template);
    if (ctx.narratorFailure && body.dataset.failedKey !== key) ctx.narratorFailure = false;
    mode.hidden = !template;
    mode.textContent = tr(ctx.narratorRequested && !ctx.narratorFailure ? "纯文本视图" : "自定义视图");
    if (template && ctx.narratorRequested && !ctx.narratorFailure && ctx.active) {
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
      removeNarratorFrame();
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
    removeNarratorFrame();
    const canFeedback = !ctx.opaqueWriteBlocked && narrator?.origin !== "native" && view?.origin !== "native";
    const plainKey = JSON.stringify([locale(), model, canFeedback]);
    if (body.dataset.key === plainKey && body.childElementCount) return;
    body.dataset.key = plainKey;
    body.replaceChildren();
    if (!model) return;
    if (model.headline) body.append(node("p", model.headline, "sw-narrator-headline"));
    for (const name of ["attention", "workstreams", "milestones", "risks"]) {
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
        if (canFeedback && typeof item.id === "string") {
          const feedback = node("button", tr("反馈"), "btn-ghost");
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
    const valid = typeof id === "string" && /^[a-z0-9-]{1,40}$/.test(id)
      && ["attention", "workstreams", "milestones", "risks"].some(key =>
        Array.isArray(ctx.narratorLastGood?.[key]) && ctx.narratorLastGood[key].some(item => item?.id === id));
    if (!valid) return;
    if (ctx.overview?.narrator?.origin === "native" || ctx.overview?.view?.origin === "native") return;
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
