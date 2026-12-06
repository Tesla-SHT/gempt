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
    const key=JSON.stringify([ctx.selectedSwarmId,ctx.boardRevision,ctx.overview.roster,ctx.overview.channels,ctx.overview.system_attention,ctx.overview.swarm]);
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

function hiveGroups(seq) {
    const groups=groupWorkersByThreads(ctx.overview.swarm.threads,ctx.overview.roster);
    const threads=groups.filter(g=>!g.isDefault && !g.isOther).map(g=>({id:"thread:"+g.id,title:g.title,goal:g.goal,names:g.workers.map(w=>w.name)}));
    let channelsAtStep = ctx.registry();
    if (seq != null) {
      const history = ctx.messages();
      const past = history.filter(m => m.seq <= seq);
      const index = past.length - 1;
      const members = ctx.overview.roster.map(w => ({
        name: w.name,
        channels: effectiveChannels(w.role, channelsAt(w.name, w.channels, history)[index], w.name),
      }));
      channelsAtStep = channelRegistry(past).map(c => ({
        ...c, members: members.filter(w => w.channels.includes("*") || w.channels.includes(c.name)).map(w => w.name),
      }));
    }
    const channels = channelsAtStep.filter(c => !c.archived && c.name !== "main").map(c => ({
      id: "channel:" + c.name, title: "#" + c.name, goal: c.topic, names: (c.members || []).filter(n => n !== "coordinator"),
    }));
    const result=[...threads,...channels];
    const assigned=new Set(result.flatMap(g=>g.names));
    const rest=ctx.overview.roster.filter(w=>!assigned.has(w.name) && w.name!=="coordinator");
    if (result.length && rest.length) result.push({id:"other",title:tr("其他工位"),names:rest.map(w=>w.name)});
    return result;
  }

function graphOptions() {
    return {step:ctx.step,expandAll:ctx.$("swarm-expand").checked,hideInactive:ctx.$("swarm-hide-inactive").checked,
      real:ctx.$("swarm-pace").value==="real",speed:Number(ctx.$("swarm-speed").value)};
  }

function renderGraph() {
    const data=graphData(), posts=data.messages, n=posts.length;
    if (ctx.step!==null) ctx.step=Math.min(ctx.step,n);
    const current=ctx.step===null ? null : posts[ctx.step-1];
    const options=graphOptions(), isHive=ctx.graphMode==="hive";
    ctx.$("swarm-full-graph").hidden = !ctx.historyCursor?.hasMore;
    ctx.$("swarm-export").hidden = isHive;
    ctx.$("swarm-hive-view").hidden=!isHive;ctx.$("swarm-mentions-wrap").hidden=isHive;
    for(const btn of document.querySelectorAll("[data-graph-mode]")) btn.setAttribute("aria-pressed",String(btn.dataset.graphMode===ctx.graphMode));
    ctx.$("swarm-hide-label").hidden=ctx.$("swarm-expand-label").hidden=isHive;
    const scrubber=ctx.$("swarm-scrubber");scrubber.max=n;scrubber.value=ctx.step ?? n;
    ctx.put("swarm-step",(ctx.step ?? n)+" / "+n);
    ctx.put("swarm-play",ctx.playing ? "Ⅱ" : "▶");
    ctx.$("swarm-play").title=tr(ctx.playing ? "暂停" : "播放");ctx.$("swarm-play").setAttribute("aria-label",ctx.$("swarm-play").title);
    ctx.$("swarm-play").disabled=!n;ctx.$("swarm-prev").disabled=(ctx.step ?? n)===0;ctx.$("swarm-next").disabled=(ctx.step ?? n)>=n;
    ctx.$("swarm-live").setAttribute("aria-pressed",String(ctx.step===null));
    const svg=ctx.$("swarm-mentions-svg");
    const key=JSON.stringify([ctx.graphKey,locale(),ctx.graphMode,ctx.step,options.expandAll,options.hideInactive,svg.clientWidth]);
    if(key===ctx.graphDrawKey) return;
    ctx.graphDrawKey=key;
    if(isHive) {
      ctx.hive ??= createHiveView(ctx.$("swarm-hive-view"));
      const seq = ctx.step === null ? null : current?.seq || 0;
      ctx.hive.update(data, hiveGroups(seq), seq);
    } else renderMentions(svg,data,options);
    const legend=isHive ? [["progress","任务完成度"],["beam","最近消息"],["waiting","等待回复"]] :
      [["direct","直接提及"],["waiting","群发或频道提及"],["ring","未指定接收者"]];
    ctx.$("swarm-legend").replaceChildren(...legend.map(([kind,label])=>{
      const item=node("span"); item.append(node("i","","sw-key-"+kind),document.createTextNode(tr(label)));return item;
    }));
    const caption=ctx.$("swarm-replay-caption");
    const post=ctx.step===null ? posts.at(-1) : current;
    if(post) caption.replaceChildren(ctx.citation(post.seq),node("strong","@"+post.agent),node("span",post.text));
    else caption.textContent=tr(n ? "回放起点" : "消息板暂无消息");
  }

function stopReplay() {clearTimeout(ctx.replayTimer);ctx.playing=false;}

function seek(value) {stopReplay();ctx.step=value;renderGraph();}

function scheduleStep() {
    const posts=graphData().messages;
    if(ctx.step>=posts.length) {stopReplay();renderGraph();return;}
    const {real,speed}=graphOptions();
    ctx.replayTimer=setTimeout(()=>{ctx.step++;renderGraph();scheduleStep();},replayDelay(posts,ctx.step,real,speed));
  }

async function exportReplay() {
    if(ctx.exporting || !ctx.overview || ctx.graphMode !== "mentions") return;
    const version=ctx.selectionVersion, btn=ctx.$("swarm-export");
    ctx.exporting=true;btn.disabled=true;btn.textContent=tr("导出中…");
    try {
      const {dataUrl,filename}=await exportGraphGif(graphData(),{...graphOptions(),width:ctx.$("swarm-sub-graph").clientWidth,
        onProgress:n=>{btn.textContent=tr("导出中 {0}%",n);}});
      if(version!==ctx.selectionVersion || !ctx.active || ctx.subtab!=="graph" || ctx.graphMode !== "mentions") return;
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
    } catch(e) {ctx.showToast?.(errorText(e.message));}
    finally {ctx.exporting=false;btn.disabled=false;btn.textContent=tr("导出提及 GIF");}
  }

  return { loadFullGraph, graphData, hiveGroups, graphOptions, renderGraph, stopReplay, seek, scheduleStep, exportReplay };
}
