import { tr } from '../magpie_plugin/ui/i18n.js';
import { isImeComposing } from './composer-input.js';

export function isEditableTarget(target) {
  if (!target || typeof target !== 'object') return false;
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  if (typeof target.closest === 'function' && target.closest('input, textarea, select, [contenteditable="true"]')) {
    return true;
  }
  return false;
}

export function rankPaletteItems(items = [], query = '') {
  const list = Array.isArray(items) ? items : [];
  const q = String(query || '').trim().toLowerCase();
  if (!q) return list;
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored = [];
  for (const item of list) {
    const label = String(item?.label || '').toLowerCase();
    const subtitle = String(item?.subtitle || '').toLowerCase();
    const keywords = String(item?.keywords || '').toLowerCase();
    const combined = `${label} ${subtitle} ${keywords}`;
    if (!tokens.every((token) => combined.includes(token))) continue;
    let score = 0;
    if (label === q) score += 100;
    else if (label.startsWith(q)) score += 60;
    else if (label.includes(q)) score += 30;
    else score += 10;
    if (item.kind === 'tab') score += 5;
    scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((entry) => entry.item);
}

function el(tag, text = '', className = '') {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function mountShortcuts({
  target = globalThis.window,
  rootContainer = globalThis.document?.body,
  getContext = () => ({}),
  getPaletteItems = () => [],
  onFocusSearch,
  onMoveSelection,
  onOpenSelected,
  onEscape,
} = {}) {
  let paletteOpen = false;
  let activeIndex = 0;
  let filteredItems = [];
  let priorFocus = null;

  let overlay = null;
  let searchInput = null;
  let resultsList = null;
  let emptyHint = null;

  function ensurePaletteDom() {
    if (overlay || !rootContainer || typeof document === 'undefined') return overlay;
    overlay = el('div', '', 'shortcut-palette');
    overlay.id = 'shortcut-palette';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.hidden = true;

    const panel = el('div', '', 'shortcut-palette-panel');
    const header = el('div', '', 'shortcut-palette-head');
    searchInput = el('input', '', 'steer-input shortcut-palette-input');
    searchInput.id = 'shortcut-palette-input';
    searchInput.type = 'search';
    searchInput.autocomplete = 'off';
    const closeBtn = el('button', 'Esc', 'btn-ghost shortcut-palette-close');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => closePalette());
    header.append(searchInput, closeBtn);

    resultsList = el('ul', '', 'shortcut-palette-list');
    resultsList.setAttribute('role', 'listbox');
    emptyHint = el('p', '', 'shortcut-palette-empty');
    emptyHint.hidden = true;

    panel.append(header, resultsList, emptyHint);
    overlay.append(panel);

    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) closePalette();
    });

    searchInput.addEventListener('input', () => {
      activeIndex = 0;
      renderPaletteList();
    });

    searchInput.addEventListener('keydown', (event) => {
      if (isImeComposing(event)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        closePalette();
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (filteredItems.length) {
          activeIndex = (activeIndex + 1) % filteredItems.length;
          renderPaletteList();
        }
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (filteredItems.length) {
          activeIndex = (activeIndex - 1 + filteredItems.length) % filteredItems.length;
          renderPaletteList();
        }
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        const item = filteredItems[activeIndex];
        if (item) executeItem(item);
      }
    });

    rootContainer.append(overlay);
    return overlay;
  }

  function executeItem(item) {
    closePalette({ restoreFocus: false });
    try { item.onSelect?.(); } catch { /* Ignore command execution error. */ }
  }

  function renderPaletteList() {
    if (!overlay) return;
    const allItems = getPaletteItems() || [];
    filteredItems = rankPaletteItems(allItems, searchInput?.value || '');
    if (activeIndex >= filteredItems.length) activeIndex = Math.max(0, filteredItems.length - 1);
    emptyHint.textContent = tr('No matching commands or tasks');
    emptyHint.hidden = filteredItems.length > 0;
    resultsList.replaceChildren(...filteredItems.slice(0, 40).map((item, idx) => {
      const li = el('li', '', 'shortcut-palette-item');
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', String(idx === activeIndex));
      const btn = el('button', '', 'shortcut-palette-btn');
      btn.type = 'button';
      if (idx === activeIndex) btn.dataset.active = 'true';
      const kindTag = el('span', item.badge || item.kind || '', 'shortcut-palette-kind');
      const label = el('span', item.label || '', 'shortcut-palette-label');
      btn.append(kindTag, label);
      if (item.subtitle) btn.append(el('span', item.subtitle, 'shortcut-palette-sub'));
      btn.addEventListener('click', () => executeItem(item));
      li.append(btn);
      return li;
    }));
  }

  function openPalette() {
    ensurePaletteDom();
    if (!overlay) return;
    priorFocus = typeof document !== 'undefined' ? document.activeElement : null;
    paletteOpen = true;
    activeIndex = 0;
    overlay.hidden = false;
    overlay.setAttribute('aria-label', tr('Quick jump'));
    if (searchInput) {
      searchInput.value = '';
      searchInput.placeholder = tr('Jump to task, swarm, or tab…');
      searchInput.setAttribute('aria-label', tr('Quick jump'));
    }
    renderPaletteList();
    searchInput?.focus?.();
  }

  function closePalette({ restoreFocus = true } = {}) {
    if (!paletteOpen) return;
    paletteOpen = false;
    if (overlay) overlay.hidden = true;
    if (restoreFocus && priorFocus && typeof priorFocus.focus === 'function') {
      priorFocus.focus();
    }
    priorFocus = null;
  }

  function handleKeyDown(event) {
    if (!event || isImeComposing(event)) return;
    const key = event.key;
    const lower = typeof key === 'string' ? key.toLowerCase() : '';

    if ((event.metaKey || event.ctrlKey) && !event.altKey && lower === 'k') {
      event.preventDefault?.();
      if (paletteOpen) closePalette();
      else openPalette();
      return;
    }

    if (paletteOpen) {
      if (key === 'Escape') {
        event.preventDefault?.();
        closePalette();
      }
      return;
    }

    if (key === 'Escape') {
      if (isEditableTarget(event.target)) {
        event.target?.blur?.();
        return;
      }
      if (onEscape?.()) event.preventDefault?.();
      return;
    }

    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (isEditableTarget(event.target)) return;

    const ctx = getContext() || {};
    if (ctx.appTab && ctx.appTab !== 'live') return;

    if (key === '/') {
      event.preventDefault?.();
      onFocusSearch?.();
      return;
    }

    if (ctx.viewMode === 'list' && !ctx.drawerOpen) {
      if (key === 'j' || key === 'ArrowDown') {
        event.preventDefault?.();
        onMoveSelection?.(1);
      } else if (key === 'k' || key === 'ArrowUp') {
        event.preventDefault?.();
        onMoveSelection?.(-1);
      } else if (key === 'Enter') {
        if (onOpenSelected?.()) event.preventDefault?.();
      }
    }
  }

  target?.addEventListener?.('keydown', handleKeyDown);

  return {
    openPalette,
    closePalette,
    isPaletteOpen: () => paletteOpen,
    handleKeyDown,
    destroy() {
      target?.removeEventListener?.('keydown', handleKeyDown);
      overlay?.remove?.();
      overlay = null;
    },
  };
}
