import { tr } from "../magpie_plugin/ui/i18n.js";

export const THEME_STORAGE_KEY = "gempt-theme";
export const THEME_MODES = Object.freeze(["system", "light", "dark"]);

const SVG_NS = "http://www.w3.org/2000/svg";
const mounted = new WeakMap();

function safeStorage(storage) {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function normalizeThemeMode(value) {
  return THEME_MODES.includes(value) ? value : "system";
}

export function readStoredTheme(storage) {
  const store = safeStorage(storage);
  if (!store) return "system";
  try {
    return normalizeThemeMode(store.getItem(THEME_STORAGE_KEY));
  } catch {
    return "system";
  }
}

export function writeStoredTheme(mode, storage) {
  const clean = normalizeThemeMode(mode);
  const store = safeStorage(storage);
  if (!store) return false;
  try {
    if (clean === "system") store.removeItem(THEME_STORAGE_KEY);
    else store.setItem(THEME_STORAGE_KEY, clean);
    return true;
  } catch {
    return false;
  }
}

export function nextThemeMode(current) {
  const index = THEME_MODES.indexOf(normalizeThemeMode(current));
  return THEME_MODES[(index + 1) % THEME_MODES.length];
}

export function resolveEffectiveTheme(mode, matchMedia = globalThis.matchMedia) {
  const clean = normalizeThemeMode(mode);
  if (clean === "light" || clean === "dark") return clean;
  try {
    return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)")?.matches
      ? "dark"
      : "light";
  } catch {
    return "light";
  }
}

export function applyTheme(mode, { doc = globalThis.document, storage, matchMedia, persist = true } = {}) {
  const clean = normalizeThemeMode(mode);
  const root = doc?.documentElement;
  if (clean === "system") root?.removeAttribute("data-theme");
  else root?.setAttribute("data-theme", clean);
  let host = root?.dataset?.hostTheme;
  if (clean === "system" && root?.hasAttribute?.("data-sidecar") && root.style?.getPropertyValue("--background")) {
    const color = doc.defaultView?.getComputedStyle(doc.body).backgroundColor;
    const rgb = color?.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (rgb) host = (rgb[1] * .2126 + rgb[2] * .7152 + rgb[3] * .0722) < 128 ? "dark" : "light";
  }
  const effective = clean === "system" && ["light", "dark"].includes(host) ? host : resolveEffectiveTheme(clean, matchMedia);
  if (root) {
    if (root.dataset) {
      root.dataset.themeMode = clean;
      root.dataset.effectiveTheme = effective;
    }
    const panel = doc.getElementById?.("view-console");
    if (panel) panel.dataset.theme = effective;
  }
  if (persist) writeStoredTheme(clean, storage);
  return {
    mode: clean,
    effective,
  };
}

function themeModeLabel(mode) {
  if (mode === "light") return tr("浅色");
  if (mode === "dark") return tr("深色");
  return tr("跟随系统");
}

function themeTooltip(mode) {
  return tr("切换主题（当前：{0}）", themeModeLabel(mode));
}

function createThemeIcon(doc, mode) {
  const make = (tag, attrs) => {
    const el = typeof doc.createElementNS === "function"
      ? doc.createElementNS(SVG_NS, tag)
      : doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  };
  const svg = make("svg", {
    class: "icon",
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.5",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  });
  if (mode === "light") {
    svg.append(
      make("circle", { cx: "8", cy: "8", r: "3" }),
      make("path", { d: "M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1" }),
    );
  } else if (mode === "dark") {
    svg.append(
      make("path", { d: "M12.8 9.8A5.2 5.2 0 0 1 6.2 3.2a5.4 5.4 0 1 0 6.6 6.6Z" }),
    );
  } else {
    svg.append(
      make("rect", { x: "2", y: "2.5", width: "12", height: "8.5", rx: "1.4" }),
      make("path", { d: "M5.5 13.5h5M8 11v2.5" }),
    );
  }
  return svg;
}

export function mountThemeControls({
  navigate,
  doc = globalThis.document,
  storage,
  matchMedia = globalThis.matchMedia,
} = {}) {
  if (mounted.has(doc)) return mounted.get(doc);
  let mode = readStoredTheme(storage);
  let state = applyTheme(mode, { doc, storage, matchMedia, persist: false });
  if (!doc) {
    return {
      getMode: () => mode,
      getEffective: () => state.effective,
      setMode: (next) => {
        mode = normalizeThemeMode(next);
        state = applyTheme(mode, { doc, storage, matchMedia, persist: true });
        return state;
      },
      cycle: () => {
        mode = nextThemeMode(mode);
        state = applyTheme(mode, { doc, storage, matchMedia, persist: true });
        return state;
      },
      updateLabels() {},
      destroy() {},
    };
  }

  let button = doc.getElementById?.("theme-toggle") ?? null;
  const tools = doc.querySelector?.(".app-tools") ?? null;
  if (!button && tools) {
    button = doc.createElement("button");
    button.id = "theme-toggle";
    button.type = "button";
    button.className = "icon-btn theme-toggle-btn";
    const langBtn = doc.getElementById?.("language-toggle") ?? null;
    if (langBtn && langBtn.parentNode === tools && typeof tools.insertBefore === "function") {
      tools.insertBefore(button, langBtn);
    } else {
      tools.append(button);
    }
  }

  function syncButton() {
    if (!button) return;
    const tip = themeTooltip(mode);
    button.dataset.themeMode = mode;
    button.dataset.effectiveTheme = state.effective;
    button.title = tip;
    button.setAttribute("aria-label", tip);
    button.replaceChildren(createThemeIcon(doc, mode));
  }

  function setMode(next, { persist = true } = {}) {
    mode = normalizeThemeMode(next);
    state = applyTheme(mode, { doc, storage, matchMedia, persist });
    syncButton();
    return state;
  }

  function cycle() {
    return setMode(nextThemeMode(mode), { persist: true });
  }

  const onButtonClick = () => { cycle(); };
  if (button && !button.dataset?.themeBound) {
    if (button.dataset) button.dataset.themeBound = "1";
    button.addEventListener("click", onButtonClick);
  }
  syncButton();

  // Make #magpie-status dot clickable to jump straight to Overview / Gateway diagnostics.
  const statusDot = doc.getElementById?.("magpie-status") ?? null;
  const openDiagnostics = () => {
    if (typeof navigate === "function") {
      navigate("overview", { focus: true });
    }
    const offline = statusDot?.dataset?.state === "offline";
    const advanced = doc.getElementById?.("advanced-settings");
    const syncBanner = doc.getElementById?.("sync-banner");
    if (offline && advanced && "open" in advanced) {
      advanced.open = true;
      advanced.scrollIntoView?.({ block: "nearest" });
      doc.getElementById?.("gateway-url")?.focus?.({ preventScroll: true });
      return;
    }
    if (syncBanner && !syncBanner.hidden) {
      syncBanner.scrollIntoView?.({ block: "nearest" });
    } else if (advanced) {
      advanced.scrollIntoView?.({ block: "nearest" });
    }
  };
  const onStatusKeydown = (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault?.();
    openDiagnostics();
  };
  if (statusDot && !statusDot.dataset?.diagBound) {
    if (statusDot.dataset) statusDot.dataset.diagBound = "1";
    statusDot.setAttribute("role", "button");
    statusDot.tabIndex = 0;
    statusDot.classList?.add("is-clickable");
    statusDot.addEventListener("click", openDiagnostics);
    statusDot.addEventListener("keydown", onStatusKeydown);
  }

  // Keep effective theme synced when OS preference changes in system mode.
  let mediaQuery = null;
  const onMediaChange = () => {
    if (mode !== "system") return;
    state = applyTheme("system", { doc, storage, matchMedia, persist: false });
    syncButton();
  };
  try {
    if (typeof matchMedia === "function") {
      mediaQuery = matchMedia("(prefers-color-scheme: dark)");
      mediaQuery?.addEventListener?.("change", onMediaChange);
    }
  } catch { /* ignore */ }

  const observer = doc.defaultView?.MutationObserver && new doc.defaultView.MutationObserver(onMediaChange);
  observer?.observe(doc.documentElement, { attributes: true, attributeFilter: ["style", "data-host-theme"] });
  const controller = {
    getMode: () => mode,
    getEffective: () => state.effective,
    setMode,
    cycle,
    updateLabels: syncButton,
    openDiagnostics,
    destroy() {
      mounted.delete(doc);
      observer?.disconnect();
      if (button?.dataset) delete button.dataset.themeBound;
      if (statusDot?.dataset) delete statusDot.dataset.diagBound;
      button?.removeEventListener?.("click", onButtonClick);
      statusDot?.removeEventListener?.("click", openDiagnostics);
      statusDot?.removeEventListener?.("keydown", onStatusKeydown);
      mediaQuery?.removeEventListener?.("change", onMediaChange);
    },
  };
  mounted.set(doc, controller);
  return controller;
}
