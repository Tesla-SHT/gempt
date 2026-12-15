import { createHiveView, graphSnapshot, isHiveWorker, renderMentions, replayDelay, exportGraphGif } from "../swarm-visuals.js";
import { errorText, locale } from "../../magpie_plugin/ui/i18n.js";
import { tr } from "./i18n.js";
import { groupWorkersByThreads, node } from "./board.js";

const list = value => Array.isArray(value) ? value : [];
const complete = item => item?.done === true || ["done", "completed", "finished"].includes(item?.state ?? item?.status);

export function hiveThreads(overview) {
  const view = overview.view?.json ?? overview.view;
  const streams = new Map(list(view?.workstreams).filter(stream => stream?.id).map(stream => [String(stream.id), stream]));
  const workers = overview.roster.filter(isHiveWorker);
  const roster = new Set(workers.map(worker => worker.name));
  const narrated = list(view?.threads).filter(thread => thread?.title).map(thread => ({
    ...thread, streams: list(thread.workstreams).map(id => streams.get(String(id))).filter(Boolean),
  })).filter(thread => thread.streams.some(task => list(task.owners).some(name => roster.has(name))));
  const threads = narrated.length ? narrated : list(overview.swarm?.threads);
  const groups = groupWorkersByThreads(threads, workers);
  return groups.filter(group => !group.isDefault && !group.isOther).map((group, index) => {
    const thread = threads[index];
    const tasks = narrated.length ? thread.streams : [];
    for (const task of list(thread?.tasks)) {
      if (task && typeof task === "object") {
        const owner = String(task.worker || task.name || "").trim();
        if (roster.has(owner)) tasks.push({ ...task, owners: [owner] });
      }
    }
    const assigned = new Set(tasks.flatMap(task => list(task.owners)));
    for (const worker of group.workers) {
      if (!assigned.has(worker.name)) tasks.push({ owners: [worker.name] });
    }
    return {
      id: "thread:" + group.id, title: group.title, goal: group.goal,
      tasks: tasks.map(task => ({ owners: list(task.owners), done: complete(thread) || complete(task) })),
    };
  });
}

export function swarmGraph(ctx) {
  async function loadFullGraph() {
    const version = ctx.selectionVersion;
    if (ctx.loadingGraph || !ctx.historyCursor?.hasMore) return;
    ctx.loadingGraph = true;
    ctx.$("swarm-full-graph").disabled = true;
    try {
      while (version === ctx.selectionVersion && ctx.subtab === "graph" && ctx.historyCursor?.hasMore) {
        const oldOffset = ctx.historyCursor.offset;
        if (!await ctx.loadHistory() || ctx.historyCursor.offset >= oldOffset) break;
      }
      if (version === ctx.selectionVersion && ctx.subtab === "graph") renderGraph();
    } finally {
      ctx.loadingGraph = false;
      ctx.$("swarm-full-graph").disabled = false;
    }
  }

  function graphData() {
    const view = ctx.overview.view?.json ?? ctx.overview.view;
    const key = JSON.stringify([ctx.selectedSwarmId, ctx.boardRevision, ctx.overview.roster, ctx.overview.channels,
      ctx.overview.system_attention, ctx.overview.swarm, view?.threads, view?.workstreams]);
    if (key !== ctx.graphKey) {
      const rows = ctx.messages();
      // Recipient resolution took place on each source board before the merge.
      ctx.snapshot = graphSnapshot(ctx.overview, ctx.fused() ? [] : rows);
      if (ctx.fused()) ctx.snapshot.messages = rows.filter((message) => !message.control).map((message) =>
        ({ ...message, viaChannel: message.via_channel || [] }));
      ctx.graphKey = key;
      ctx.graphDrawKey = "";
    }
    return ctx.snapshot;
  }

  function graphOptions() {
    return {
      step: ctx.step, expandAll: ctx.$("swarm-expand").checked, hideInactive: ctx.$("swarm-hide-inactive").checked,
      real: ctx.$("swarm-pace").value === "real", speed: Number(ctx.$("swarm-speed").value),
    };
  }

  function renderGraph() {
    const data = graphData(), posts = data.messages, n = posts.length;
    if (ctx.step !== null) ctx.step = Math.min(ctx.step, n);
    const current = ctx.step === null ? null : posts[ctx.step - 1];
    const options = graphOptions(), isHive = ctx.graphMode === "hive";
    ctx.$("swarm-full-graph").hidden = !ctx.historyCursor?.hasMore;
    ctx.$("swarm-export").hidden = isHive;
    ctx.$("swarm-hive-view").hidden = !isHive; ctx.$("swarm-mentions-wrap").hidden = isHive;
    for (const btn of document.querySelectorAll("[data-graph-mode]")) btn.setAttribute("aria-pressed", String(btn.dataset.graphMode === ctx.graphMode));
    ctx.$("swarm-hide-label").hidden = ctx.$("swarm-expand-label").hidden = isHive;
    const scrubber = ctx.$("swarm-scrubber"); scrubber.max = n; scrubber.value = ctx.step ?? n;
    ctx.put("swarm-step", (ctx.step ?? n) + " / " + n);
    ctx.put("swarm-play", ctx.playing ? "Ⅱ" : "▶");
    ctx.$("swarm-play").title = tr(ctx.playing ? "暂停" : "播放"); ctx.$("swarm-play").setAttribute("aria-label", ctx.$("swarm-play").title);
    ctx.$("swarm-play").disabled = !n; ctx.$("swarm-prev").disabled = (ctx.step ?? n) === 0; ctx.$("swarm-next").disabled = (ctx.step ?? n) >= n;
    ctx.$("swarm-live").setAttribute("aria-pressed", String(ctx.step === null));
    const svg = ctx.$("swarm-mentions-svg");
    const key = JSON.stringify([ctx.graphKey, locale(), ctx.graphMode, ctx.step, options.expandAll, options.hideInactive, svg.clientWidth]);
    if (key === ctx.graphDrawKey) return;
    ctx.graphDrawKey = key;
    if (isHive) {
      ctx.hive ??= createHiveView(ctx.$("swarm-hive-view"));
      const seq = ctx.step === null ? null : current?.seq || 0;
      ctx.hive.update(data, hiveThreads(ctx.overview), seq);
    } else renderMentions(svg, data, options);
    const legend = isHive ? [["progress", "任务完成度"], ["beam", "最近消息"], ["waiting", "等待回复"]] :
      [["direct", "直接提及"], ["waiting", "群发或频道提及"], ["ring", "未指定接收者"]];
    ctx.$("swarm-legend").replaceChildren(...legend.map(([kind, label]) => {
      const item = node("span"); item.append(node("i", "", "sw-key-" + kind), document.createTextNode(tr(label))); return item;
    }));
    const caption = ctx.$("swarm-replay-caption");
    const post = ctx.step === null ? posts.at(-1) : current;
    if (post) caption.replaceChildren(ctx.citation(post.seq), node("strong", "@" + post.agent), node("span", post.text));
    else caption.textContent = tr(n ? "回放起点" : "消息板暂无消息");
  }

  function stopReplay() { clearTimeout(ctx.replayTimer); ctx.playing = false; }

  function seek(value) { stopReplay(); ctx.step = value; renderGraph(); }

  function scheduleStep() {
    const posts = graphData().messages;
    if (ctx.step >= posts.length) { stopReplay(); renderGraph(); return; }
    const { real, speed } = graphOptions();
    ctx.replayTimer = setTimeout(() => { ctx.step++; renderGraph(); scheduleStep(); }, replayDelay(posts, ctx.step, real, speed));
  }

  async function exportReplay() {
    if (ctx.exporting || !ctx.overview || ctx.graphMode !== "mentions") return;
    const version = ctx.selectionVersion, btn = ctx.$("swarm-export");
    ctx.exporting = true; btn.disabled = true; btn.textContent = tr("导出中…");
    try {
      const { dataUrl, filename } = await exportGraphGif(graphData(), {
        ...graphOptions(), width: ctx.$("swarm-sub-graph").clientWidth,
        onProgress: n => { btn.textContent = tr("导出中 {0}%", n); },
      });
      if (version !== ctx.selectionVersion || !ctx.active || ctx.subtab !== "graph" || ctx.graphMode !== "mentions") return;
      const dialog = node("dialog");
      dialog.id = "swarm-gif-modal";
      dialog.setAttribute("aria-labelledby", "swarm-gif-title");
      const title = node("h2", tr("关系图回放")); title.id = "swarm-gif-title";
      const img = node("img"); img.id = "swarm-gif-preview"; img.src = dataUrl; img.alt = tr("提及关系动画");
      const actions = node("form", "", "sw-tool-row"); actions.method = "dialog";
      const download = node("a", tr("下载 GIF"), "btn-primary");
      download.id = "swarm-download"; download.href = dataUrl; download.download = filename;
      const open = node("button", tr("在新窗口打开"), "btn-ghost");
      open.type = "button";
      open.onclick = () => {
        const preview = window.open("", "_blank");
        if (!preview) return;
        const image = preview.document.createElement("img");
        image.alt = img.alt; image.src = dataUrl; image.style.maxWidth = "100%";
        preview.document.title = title.textContent;
        preview.document.body.append(image);
        preview.opener = null;
      };
      const close = node("button", tr("关闭"), "btn-ghost"); close.autofocus = true;
      actions.append(download, open, close); dialog.append(title, img, actions);
      dialog.addEventListener("close", () => dialog.remove(), { once: true });
      ctx.$("swarm-panel").append(dialog);
      btn.disabled = false; btn.focus({ preventScroll: true });
      dialog.showModal();
    } catch (e) { ctx.showToast?.(errorText(e.message)); }
    finally { ctx.exporting = false; btn.disabled = false; btn.textContent = tr("导出提及 GIF"); }
  }

  return { loadFullGraph, graphData, graphOptions, renderGraph, stopReplay, seek, scheduleStep, exportReplay };
}
