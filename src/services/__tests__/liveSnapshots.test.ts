import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class LiveSocket {
  static OPEN = 1;
  static instances: LiveSocket[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  sent: string[] = [];
  send(value: string) { this.sent.push(value); }
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() { LiveSocket.instances.push(this); }
  frame(nodes: unknown[]) { this.onmessage?.({ data: JSON.stringify({ nodes }) }); }
  close() { this.readyState = 3; this.onclose?.(); }
}

function node(cpu = 10) {
  return {
    id: 1, name: "fixture", public: true, online: true, last_seen: Math.floor(Date.now() / 1000),
    mem_total: 100, swap_total: 0, disk_total: 100,
    metrics: { cpu, uptime: cpu, mem_total: 100, mem_used: 10, disk_total: 100, disk_used: 10,
      load: [0, 0, 0], net_rx: 1, net_tx: 2, total_rx: 100, total_tx: 200 },
  };
}

describe("live snapshot delivery", () => {
  let events: EventTarget;
  let documentEvents: EventTarget;
  let pageHidden: boolean;
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-27T00:00:00Z"));
    LiveSocket.instances = [];
    events = new EventTarget();
    documentEvents = new EventTarget();
    pageHidden = false;
    Object.defineProperty(documentEvents, "hidden", { configurable: true, get: () => pageHidden });
    vi.stubGlobal("document", documentEvents);
    vi.stubGlobal("WebSocket", LiveSocket);
    vi.stubGlobal("window", {
      location: { protocol: "https:", host: "fixture.test" },
      setTimeout, clearTimeout, setInterval, clearInterval,
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
    });
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ nodes: [node()] })));
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  async function settle() { await vi.advanceTimersByTimeAsync(0); }
  function setPageHidden(hidden: boolean) {
    pageHidden = hidden;
    documentEvents.dispatchEvent(new Event("visibilitychange"));
  }

  it("applies WS metrics immediately between timer ticks without an HTTP request", async () => {
    const store = await import("@/services/wsStore");
    const stop = store.retainStore();
    await settle();
    const calls = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(123);
    LiveSocket.instances[0].frame([node(42)]);
    await settle();
    expect(store.getNodeMetricsSnapshot("1")?.cpuPct).toBe(42);
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    stop(); await settle();
    LiveSocket.instances[0].frame([node(87)]);
    await settle();
    expect(store.getNodeMetricsSnapshot("1")?.cpuPct).toBe(42);
  });

  it("defers WS updates while scrolling and applies the latest frame on scroll idle", async () => {
    const store = await import("@/services/wsStore");
    const stop = store.retainStore(); await settle();
    events.dispatchEvent(new Event("scroll"));
    LiveSocket.instances[0].frame([node(42)]);
    LiveSocket.instances[0].frame([node(55)]);
    await settle();
    expect(store.getNodeMetricsSnapshot("1")?.cpuPct).toBe(10);
    await vi.advanceTimersByTimeAsync(160);
    expect(store.getNodeMetricsSnapshot("1")?.cpuPct).toBe(55);
    stop(); await settle();
  });

  it("falls back to HTTP when frames stop and resumes immediate WS updates", async () => {
    const store = await import("@/services/wsStore");
    const stop = store.retainStore(); await settle();
    LiveSocket.instances[0].frame([node(42)]); await settle();
    const calls = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(calls);
    LiveSocket.instances[0].frame([node(63)]); await settle();
    expect(store.getNodeMetricsSnapshot("1")?.cpuPct).toBe(63);
    stop(); await settle();
  });

  it("keeps the live WS open for a grace period while hidden, then closes and pauses polling", async () => {
    const store = await import("@/services/wsStore");
    const stop = store.retainStore();
    await settle();
    const firstSocket = LiveSocket.instances[0];
    expect(firstSocket).toBeDefined();
    const callsBeforeHide = fetchMock.mock.calls.length;

    setPageHidden(true);
    expect(firstSocket.readyState).toBe(1);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(firstSocket.readyState).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeHide);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(firstSocket.readyState).toBe(3);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(LiveSocket.instances).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeHide);

    setPageHidden(false);
    await settle();
    expect(LiveSocket.instances).toHaveLength(2);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBeforeHide);
    stop(); await settle();
  });

  it("reuses the same socket when the page becomes visible within the grace period", async () => {
    const store = await import("@/services/wsStore");
    const stop = store.retainStore();
    await settle();
    const firstSocket = LiveSocket.instances[0];

    setPageHidden(true);
    await vi.advanceTimersByTimeAsync(10_000);
    setPageHidden(false);
    await settle();

    expect(firstSocket.readyState).toBe(1);
    expect(LiveSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(firstSocket.readyState).toBe(1);
    stop(); await settle();
  });

  it("renews the current socket and stops renewal after the hidden grace close", async () => {
    const api = await import("@/services/api");
    await api.getNodes();
    const first = LiveSocket.instances[0];
    first.onopen?.();
    expect(first.sent.map(value => JSON.parse(value))).toEqual([{ type: "viewer_renew" }]);

    await vi.advanceTimersByTimeAsync(15_000);
    setPageHidden(true);
    // 宽限期内仍在续租，服务端的观看租约不会先过期。
    await vi.advanceTimersByTimeAsync(15_000);
    expect(first.sent).toHaveLength(2);
    expect(first.readyState).toBe(1);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(first.readyState).toBe(3);
    const sentAfterClose = first.sent.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(first.sent).toHaveLength(sentAfterClose);

    setPageHidden(false);
    const second = LiveSocket.instances[1];
    second.onopen?.();
    expect(second.sent).toHaveLength(1);
    second.close();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second.sent).toHaveLength(1);
  });

  it("does not let an older HTTP response overwrite a WS snapshot", async () => {
    let finish!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    const api = await import("@/services/api");
    const request = api.getNodes();
    LiveSocket.instances[0].frame([node(72)]);
    finish(new Response(JSON.stringify({ nodes: [node(10)] })));
    // getNodes() 总是强制走网络；校验这次请求返回的仍是较新的 WS 快照，而不是过期的 HTTP 响应。
    expect(await request).toMatchObject([{ id: 1, metrics: { cpu: 72 } }]);
  });

  it("renders a WS snapshot while the initial HTTP request is still pending", async () => {
    let finish!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    const store = await import("@/services/wsStore");
    const stop = store.retainStore();
    LiveSocket.instances[0].frame([node(81)]);
    expect(store.getNodeMetricsSnapshot("1")?.cpuPct).toBe(81);
    finish(new Response(JSON.stringify({ nodes: [node(10)] })));
    await settle();
    expect(store.getNodeMetricsSnapshot("1")?.cpuPct).toBe(81);
    stop(); await settle();
  });

  it("reconciles added/removed nodes from WS without waiting for metadata polling", async () => {
    const store = await import("@/services/wsStore");
    const stop = store.retainStore(); await settle();
    LiveSocket.instances[0].frame([{ ...node(25), id: 2 }]); await settle();
    expect(store.getAllNodeMetaSnapshot().map(n => String(n.id))).toEqual(["2"]);
    expect(store.getNodeMetricsSnapshot("2")?.cpuPct).toBe(25);
    LiveSocket.instances[0].frame([]); await settle();
    expect(store.getAllNodeMetaSnapshot()).toEqual([]);
    stop(); await settle();
  });

  it("does not poll /api/nodes while WS snapshots stay fresh", async () => {
    const store = await import("@/services/wsStore");
    const stop = store.retainStore();
    const initialCalls = fetchMock.mock.calls.length;
    for (let i = 0; i < 7; i += 1) {
      LiveSocket.instances[0].frame([node(64 + i)]);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(fetchMock.mock.calls.length).toBe(initialCalls);
    stop();
  });
});
