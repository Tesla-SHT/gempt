import { tr, locale, localizedFormat } from '../i18n.js';

export function orderRunFamily(items, select = (item) => item) {
  const ids = new Set(items.map((item) => select(item).run_id).filter(Boolean));
  const children = new Map();
  const roots = [];
  for (const item of items) {
    const parentId = select(item).parent_run_id;
    if (!ids.has(parentId)) roots.push(item);
    else {
      const siblings = children.get(parentId) || [];
      siblings.push(item);
      children.set(parentId, siblings);
    }
  }
  return roots.flatMap((item) => [item, ...(children.get(select(item).run_id) || [])]);
}

export function formatRootRunTotals(totals) {
  if (!totals) return '';
  const tokens = localizedFormat(Intl.NumberFormat).format(totals.fresh_tokens);
  return tr('{0} 未缓存 Token · 手下 {1} · 运行中 {2} · 未完成 {3}', tokens, totals.helpers, totals.active, totals.failed);
}
