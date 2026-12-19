import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PRELOAD_KEY = "__LUMINAPLUS_PRELOAD__";

function installWindow(store: Record<string, unknown>) {
  const events = new EventTarget();
  const win = {
    location: { protocol: "https:", host: "fixture.test", pathname: "/", search: "" },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    [PRELOAD_KEY]: store,
  };
  vi.stubGlobal("window", win);
  return win;
}

function installDocument() {
  const events = new EventTarget();
  const doc = {
    hidden: false,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  };
  vi.stubGlobal("document", doc);
  return doc;
}

class LiveSocket {
  static OPEN = 1;
  static instances: LiveSocket[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  send() {}
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    LiveSocket.instances.push(this);
  }
  frame(nodes: unknown[]) {
    this.onmessage?.({ data: JSON.stringify({ nodes }) });
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}

function node(cpu = 10) {
  return {
    id: 1,
    name: "fixture",
    public: true,
    online: true,
    last_seen: Math.floor(Date.now() / 1000),
    mem_total: 100,
    swap_total: 0,
    disk_total: 100,
    metrics: {
      cpu,
      uptime: cpu,
      mem_total: 100,
      mem_used: 10,
      disk_total: 100,
      disk_used: 10,
      load: [0, 0, 0],
      net_rx: 1,
      net_tx: 2,
      total_rx: 100,
      total_tx: 200,
    },
  };
}

beforeEach(() => {
  vi.resetModules();
  LiveSocket.instances = [];
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("head preloaded API responses", () => {
  it("consumes a matching preloaded response once and then uses fetch normally", async () => {
    const store: Record<string, unknown> = {
      "/api/me": Promise.resolve(
        new Response(JSON.stringify({ authed: true, site_name: "Preloaded", public_page: true })),
      ),
      "/api/themes/LuminaPlus/config": Promise.resolve(new Response(JSON.stringify({ preloaded: true }))),
    };
    installWindow(store);
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ authed: false, site_name: "Fresh", public_page: true })),
    );
    vi.stubGlobal("fetch", fetchMock);
    const api = await import("@/services/api");

    await expect(api.getMonitorMe()).resolves.toMatchObject({
      authed: true,
      site_name: "Preloaded",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store).not.toHaveProperty("/api/me");
    expect(store).toHaveProperty("/api/themes/LuminaPlus/config");

    await expect(api.getMonitorMe()).resolves.toMatchObject({
      authed: false,
      site_name: "Fresh",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/me");
  });

  it("reuses ApiRequestError for failed preloaded responses", async () => {
    const store: Record<string, unknown> = {
      "/api/themes/LuminaPlus/config": Promise.resolve(new Response("denied", { status: 403 })),
    };
    installWindow(store);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const api = await import("@/services/api");

    const error = await api.loadThemeSettings().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(api.ApiRequestError);
    expect(error).toMatchObject({
      name: "ApiRequestError",
      status: 403,
      path: "/api/themes/LuminaPlus/config",
      message: "denied",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store).not.toHaveProperty("/api/themes/LuminaPlus/config");
  });

  it("propagates a preloaded network failure without issuing a second request", async () => {
    const failure = new TypeError("network down");
    const store: Record<string, unknown> = {
      "/api/me": Promise.reject(failure),
    };
    installWindow(store);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const api = await import("@/services/api");

    await expect(api.getMonitorMe()).rejects.toBe(failure);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store).not.toHaveProperty("/api/me");
  });

  it("times out while waiting for a pending preload and consumes it", async () => {
    vi.useFakeTimers();
    const store: Record<string, unknown> = {
      "/api/me": new Promise<Response>(() => {}),
    };
    installWindow(store);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const api = await import("@/services/api");

    const rejection = expect(api.getMonitorMe({ timeout: 50 })).rejects.toMatchObject({
      name: "AbortError",
    });
    await vi.advanceTimersByTimeAsync(51);
    await rejection;
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store).not.toHaveProperty("/api/me");
  });

  it("rejects promptly when the caller aborts while waiting for a preload", async () => {
    const store: Record<string, unknown> = {
      "/api/me": new Promise<Response>(() => {}),
    };
    installWindow(store);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const api = await import("@/services/api");

    const controller = new AbortController();
    const request = api.getMonitorMe({ signal: controller.signal });
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store).not.toHaveProperty("/api/me");
  });
});

describe("head preloaded nodes and WS ordering", () => {
  it("does not let a preloaded HTTP response overwrite a WS snapshot received while waiting", async () => {
    let finish!: (response: Response) => void;
    const preloaded = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    installWindow({ "/api/nodes": preloaded });
    installDocument();
    vi.stubGlobal("WebSocket", LiveSocket);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const api = await import("@/services/api");

    const request = api.getNodes();
    LiveSocket.instances[0]!.frame([node(72)]);
    finish(new Response(JSON.stringify({ nodes: [node(10)] })));

    expect(await request).toMatchObject([{ id: 1, metrics: { cpu: 72 } }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("discards a preloaded HTTP response when a WS snapshot already arrived before the call", async () => {
    installWindow({
      "/api/nodes": Promise.resolve(new Response(JSON.stringify({ nodes: [node(10)] }))),
    });
    installDocument();
    vi.stubGlobal("WebSocket", LiveSocket);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const api = await import("@/services/api");

    api.prewarmPingOverviewDependencies();
    LiveSocket.instances[0]!.frame([node(72)]);
    expect(await api.getNodes()).toMatchObject([{ id: 1, metrics: { cpu: 72 } }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
