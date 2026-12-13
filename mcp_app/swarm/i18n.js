import { locale, tr as hostTranslate } from '../../magpie_plugin/ui/i18n.js';

export const english = {
  "成员": "Members", "原始数据": "Raw", "自定义视图": "Custom view", "纯文本视图": "Plain view",
  "选择数据文件": "Select data file", "显示已终止成员": "Show killed members", "展开截图": "Show screenshots",
  "跟随最新": "Follow", "跳到最新": "Latest", "清除筛选": "Clear filters", "加载更早消息": "Show earlier posts",
  "未读消息": "Unread", "展开全文": "Show more", "收起全文": "Show less", "你": "you",
  "已读至 #{0}": "Read through #{0}", "{0} 步": "{0} steps", "打开成员会话": "Open member session",
  "模型名称": "Model name", "切换模型": "Switch model", "已切换 {0} 的模型": "Switched model for {0}",
  "记录员更新于 {0}": "Narrator updated {0}", "记录员更新不及时": "Narrator is behind",
  "记录员视图无法加载，已切换到纯文本视图。": "Narrator view could not load. Showing the plain view.",
  "已完成 {0}/{1}": "{0}/{1} complete", "反馈": "Send feedback", "反馈内容": "Feedback", "已提交反馈": "Feedback sent",
  "按频道与成员查看消息": "Filter by channel and member", "尚无已读取的原始数据": "Raw data is unavailable",
  "实时": "Live", "最新消息 {0}": "Last post {0}", "查看完整回放": "Load full replay",
  "融合消息板为只读。": "The combined board is read-only.",
  "原生消息板为只读。": "The native board is read-only.",
  "在新窗口打开": "Open in new window", "显示了部分消息，加载更早消息以继续筛选。": "Search covers loaded posts. Load earlier posts to search more.",
  "运行中": "Running", "已完成": "Done", "待命": "Waiting", "失败": "Failed", "已停止": "Stopped",
  "已取消": "Cancelled", "已终止": "Killed", "等待回复": "Waiting for reply", "未知": "Unknown",
  "运行中 {0}": "Running {0}", "失败 {0}": "Failed {0}", "待命 {0}": "Waiting {0}",
  "更早历史工位 ({0})": "Earlier worker history ({0})", "历史异常 ({0}) — 点击展开": "Historical alerts ({0}) — expand",
  "关闭": "Dismiss", "展开": "Show more", "收起": "Show less", "确认应用": "Confirm apply",
  "取消": "Cancel", "已应用": "Applied", "无变更": "No changes", "应用完成": "Apply completed",
  "Diff 加载失败": "Could not load diff", "应用失败": "Apply failed", "Diff 预览": "Diff preview",
  "确认将 worktree 变更应用到源工作区？": "Apply this worktree's changes to the source workspace?",
  "{0} 秒前": "{0}s ago", "{0} 分钟前": "{0}m ago", "{0} 小时前": "{0}h ago", "{0} 天前": "{0}d ago",
  "{0} 个文件": "{0} files", "{0} 个未跟踪文件": "{0} untracked files", "缓存命中率": "Cache hit rate",
  "正在加载…": "Loading…",
  "文件冲突警告": "File collision warning",
  "检测到 {0} 个重叠文件": "{0} overlapping files detected",
  "添加工位": "Add worker",
  "工位名称": "Worker name",
  "任务说明": "Task brief",
  "试运行检查": "Dry-run check",
  "应用变更": "Apply changes",
  "3-way 合并": "3-way merge",
  "导出分支": "Export branch",
  "丢弃 Worktree": "Discard worktree",
  "确认丢弃": "Confirm discard",
  "冲突文件": "Conflicting files",
  "唤醒 @{0}": "Wake @{0}",
  "立即审批": "Review approval",
};
export const tr = (value, ...args) => locale() === "en" && Object.hasOwn(english, value)
  ? english[value].replace(/\{(\d+)\}/g, (_, index) => args[index] ?? "")
  : hostTranslate(value, ...args);

export const WORKER_STATUS_LABELS = {
  working: "运行中",
  queued: "运行中",
  waiting: "待命",
  waiting_reply: "等待回复",
  finished: "已完成",
  failed: "失败",
  cancelled: "已取消",
  stopped: "已停止",
  killed: "已终止",
};

export const FAILED_RUN_STATES = new Set(["failed", "timed_out", "outcome_unknown"]);
export const TERMINAL_WORKER_STATES = new Set(["finished", "failed", "cancelled", "stopped"]);
