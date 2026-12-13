import { tr } from '../magpie_plugin/ui/i18n.js';
import { createHttpTransport } from "../magpie_plugin/ui/http.js";
import { bindDeepLinkHashChange, resolveDeepLinkLocation, syncQueryDeepLinkToHash } from "../core/mcp-app.mjs";
import { mountLive } from "./live-ui.js";

export { bindDeepLinkHashChange, resolveDeepLinkLocation, syncQueryDeepLinkToHash };

function createTimeoutSignal(ms, parentSignal) {
  if (typeof AbortSignal?.timeout === "function" && (!parentSignal || typeof AbortSignal?.any === "function")) {
    const t = AbortSignal.timeout(ms);
    return { signal: parentSignal ? AbortSignal.any([parentSignal, t]) : t, cleanup() {} };
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
      return { signal: controller.signal, cleanup() {} };
    }
    parentSignal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(Object.assign(new Error("The operation timed out."), { name: "TimeoutError" }));
  }, ms);
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onAbort);
    },
  };
}

function mountSidecar() {
  const bridge = window.sidecar;
  const params = new URLSearchParams(location.search);
  const conversation = () => bridge?.conversationId || new URLSearchParams(location.search).get("conversationId");
  const token = params.get("token");
  const settingsKey = document.documentElement.dataset.settingsKey;
  const opaque = self.origin === "null";
  const fetchPage = !opaque && bridge?.fetch ? bridge.fetch.bind(bridge) : fetch;
  let workspaceUris = [];
  const sidecar = {
    ui: bridge?.ui,
    onWorkspaceChange(listener) {
      bridge?.onWorkspaceChange?.((uris) => {
        workspaceUris = uris;
        listener(uris);
      });
    },
  };
  const transport = createHttpTransport(null, async (path, { signal, body }) => {
    if (opaque && !token) throw new Error(tr("侧栏缺少鉴权令牌，请重新打开侧栏。"));
    const { signal: reqSignal, cleanup } = createTimeoutSignal(15_000, signal);
    try {
      // The SDK accepts its query token and parses JSON from a plain-text body.
      // An opaque frame cannot send the token header through a CORS preflight.
      return await fetchPage(opaque ? `./api?${new URLSearchParams({ token })}` : "./api", {
        method: "POST", signal: reqSignal,
        headers: opaque ? { "Content-Type": "text/plain" } : {
          "Content-Type": "application/json", ...(!bridge?.fetch && token ? { "X-Sidecar-Token": token } : {}),
        },
        body: JSON.stringify({ path, body: body === undefined ? undefined : JSON.parse(body), conversationId: conversation() ?? undefined,
          settingsKey: body === undefined ? undefined : settingsKey,
          workspaceUris: workspaceUris ?? [] }),
      });
    } finally {
      cleanup();
    }
  });
  transport.conversation = conversation;
  transport.installPage = document.documentElement.dataset.installPage;
  transport.controlsReadOnly = transport.settingsReadOnly = !settingsKey;
  transport.appServerObserveOnly = true;
  // Sidecar routes API calls through POST ./api, so EventSource falls back cleanly to adaptive polling.
  transport.eventsDisabled = true;
  const initialRoute = syncQueryDeepLinkToHash(location, history);
  mountLive({ transport, sidecar, initialRoute });
}

if (typeof document !== "undefined" && typeof window !== "undefined" && document.getElementById?.("live-panel")) {
  if (document.documentElement.hasAttribute("data-sidecar")) {
    try {
      mountSidecar();
    } catch (error) {
      console.error(tr("GemPT 侧栏启动失败"), error);
      const notice = document.getElementById("list-error");
      notice.textContent = tr("GemPT 侧栏启动失败：{0}", error.message);
      notice.hidden = false;
      document.getElementById("list-loading").hidden = true;
      document.getElementById("list-wrap").setAttribute("aria-busy", "false");
    }
  } else {
    const apiKey = document.querySelector('meta[name="gempt-key"]')?.content;
    const transport = createHttpTransport(apiKey, fetch, () => new URLSearchParams(location.search).get('conversationId'));
    if (apiKey) {
      if (self.origin === 'null') {
        transport.installPage = new URL('.', location.href).href;
        transport.controlsReadOnly = true;
        transport.eventsDisabled = true;
      } else transport.installAgy = () => transport.runAction('install_agy');
    }
    const initialRoute = syncQueryDeepLinkToHash(location, history);
    mountLive({ transport, initialRoute });
  }
}
