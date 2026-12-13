---
name: gempt-chore
description: >-
  Use GemPT Chore tier (free/fast utility model via Magpie) for log
  compression, summarization, or classification via gpt_ask or gempt_ask.
---

# /gempt-chore — Chore 免费旁路档

本回合使用 **`chore`**（免费高速 Utility 模型，用于日志提纯、摘要、粗分类或格式整理）：

1. 用 `gpt_ask(tier="chore", ...)`（Magpie `gempt_ask`）。仅作咨询，仓库修改仍由配对 Codex 执行；要求返回高密度要点或分类表。
2. 无任务文本时，询问需处理的文件或内容。
