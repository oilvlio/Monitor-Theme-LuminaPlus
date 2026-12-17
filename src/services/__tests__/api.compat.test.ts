import { afterEach, describe, expect, it, vi } from "vitest";
import { getLoadRecords, normalizePingHistory } from "@/services/api";
import { deriveNodeMetrics } from "@/services/wsStore";
import { MonitorNodeSchema } from "@/types/models";

afterEach(() => vi.unstubAllGlobals());

describe("monitor Ping history adapter", () => {
  it("preserves probe labels, inferred intervals and packet loss", () => {
    const result = normalizePingHistory("9", 4, {
      probes: { "2": "Cloudflare" },
      ping: [
        { task_id: 2, ts: 1_700_000_000, latency: 24, loss: 0 },
        { task_id: 2, ts: 1_700_000_060, latency: null, loss: 100 },
      ],
    });

    expect(result.tasks).toEqual([
      expect.objectContaining({ id: 2, name: "Cloudflare", clients: ["9"], interval: 60 }),
    ]);
    expect(result.records).toEqual([
      expect.objectContaining({ client: "9", value: 24, loss: 0 }),
      expect.objectContaining({ client: "9", value: -1, loss: 100 }),
    ]);
    expect(result.intervalSeconds).toBe(60);
  });

  it("orders tasks by first appearance and detects per-task intervals without probe configs", () => {
    const result = normalizePingHistory("9", 4, {
      step: 60,
      probes: { "2": "Slow probe", "3": "Fast probe" },
      ping: [
        { task_id: 3, ts: 1_700_000_060, latency: 32, loss: 0 },
        { task_id: 2, ts: 1_700_000_000, latency: 24 },
        { task_id: 2, ts: 1_700_000_120, latency: 25 },
        { task_id: 3, ts: 1_700_000_120, latency: 33, loss: 0 },
        { task_id: 3, ts: 1_700_000_180, latency: 31, loss: 0 },
      ],
    });

    // ping 按后台面板顺序返回：先出现的任务排前面，与 id 大小无关
    expect(result.tasks.map((task) => task.id)).toEqual([3, 2]);
    // 快任务不能把慢任务的周期带偏，否则慢任务会被误判成断点
    expect(result.tasks.map((task) => [task.id, task.interval])).toEqual([[3, 60], [2, 120]]);
    expect(result.stepSeconds).toBe(60);
    expect(result.records[0]).toMatchObject({ task_id: 3, count: 1 });
  });

  it("surfaces the window loss instead of leaving it to per-bucket averages (regression)", () => {
    // monitor 的逐桶 loss 是桶内百分比(分母已经丢了),窗口丢包率只在顶层 loss 里;
    // 主题以前自己平均逐桶值,于是「180 次里丢 1 次」被算成 0%。
    const result = normalizePingHistory("9", 4, {
      probes: { 2: "Cloudflare" },
      loss: { 2: 0.56 },
      ping: [
        { task_id: 2, ts: 1_700_000_000, latency: 24, loss: 1 },
        { task_id: 2, ts: 1_700_000_060, latency: 25 },
      ],
    });

    expect(result.windowLoss).toEqual({ 2: 0.56 });
    expect(result.tasks[0]).toMatchObject({ id: 2, loss: 0.56 });
  });

  it("retains a backend-assigned probe before its first sample arrives", () => {
    const result = normalizePingHistory("9", 1, {
      probes: { "2": "Cloudflare", "3": "Backup" },
      ping: [{ task_id: 2, ts: 1_700_000_000, latency: 24 }],
    });

    expect(result.tasks).toEqual([
      expect.objectContaining({ id: 2, clients: ["9"] }),
      expect.objectContaining({ id: 3, name: "Backup", clients: ["9"] }),
    ]);
    expect(result.records).toHaveLength(1);
  });

  it("does not treat an old sample as a currently assigned task", () => {
    const result = normalizePingHistory("9", 1, {
      probes: { "2": "Google" },
      ping: [
        { task_id: 1, ts: 1_700_000_000, latency: 40 },
        { task_id: 2, ts: 1_700_000_060, latency: 50 },
      ],
    });
    expect(result.tasks.map((task) => task.id)).toEqual([2]);
  });
});

describe("monitor resource history adapter", () => {
  it("marks fields omitted by monitor so charts do not draw fake zero values", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      metrics: [{ ts: 1_700_000_000, cpu: 12, mem_used: 512, disk_used: 2048, net_rx: 20, net_tx: 10 }],
    }), { status: 200 })));

    const result = await getLoadRecords("9", 4);
    expect(result.records[0]).toMatchObject({
      cpu: 12,
      history_capabilities: {
        swap: false,
        trafficTotals: false,
        connections: false,
        process: false,
        load: false,
      },
    });
  });
});

describe("monitor 1.3–1.5 public fields", () => {
  it("reads the public remark, never the private one", () => {
    const info = MonitorNodeSchema.parse({ id: 3, remark: "私有", public_remark: "CN2 GIA" });
    expect(info.public_remark).toBe("CN2 GIA");
    expect(MonitorNodeSchema.parse({ id: 3, remark: "私有" }).public_remark).toBe("");
  });

  it("orders probes the way the panel lists them", () => {
    // hub 按后台延迟页的顺序逐个探测输出，不再按时间交错。
    const result = normalizePingHistory("9", 1, {
      probes: { "1": "A", "2": "B", "3": "C", "4": "D" },
      ping: [
        { task_id: 3, ts: 1_700_000_000, latency: 10 },
        { task_id: 3, ts: 1_700_000_060, latency: 11 },
        { task_id: 1, ts: 1_700_000_000, latency: 20 },
        { task_id: 2, ts: 1_700_000_000, latency: 30 },
      ],
    });
    expect(result.tasks.map((task) => task.id)).toEqual([3, 1, 2, 4]);
  });

  it("charts swap, connections and processes once the hub returns them", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      step: 300,
      metrics: [{ ts: 1_700_000_000, cpu: 5, swap_used: 1024, tcp: 40, udp: 3, procs: 120 }],
    }), { status: 200, headers: { "Content-Type": "application/json" } })));
    const result = await getLoadRecords("11", 24);
    expect(result.intervalSeconds).toBe(300);
    expect(result.records[0]).toMatchObject({
      swap: 1024,
      connections: 40,
      connections_udp: 3,
      process: 120,
      history_capabilities: { swap: true, connections: true, process: true, load: false },
    });
  });

  it("maps natural_month_rx/tx including 0 and leaves undefined when omitted", () => {
    const onlineZero = deriveNodeMetrics(MonitorNodeSchema.parse({
      id: 1,
      online: true,
      month_rx: 900,
      month_tx: 450,
      natural_month_rx: 0,
      natural_month_tx: 0,
      natural_month_start: "2026-12-01",
      metrics: { cpu: 10, mem_used: 100, disk_used: 200, net_rx: 5, net_tx: 6 },
    }));
    expect(onlineZero.trafficUp).toBe(450);
    expect(onlineZero.trafficDown).toBe(900);
    expect(onlineZero.naturalMonthUp).toBe(0);
    expect(onlineZero.naturalMonthDown).toBe(0);
    expect(onlineZero.naturalMonthStart).toBe("2026-12-01");

    const offlineZero = deriveNodeMetrics(MonitorNodeSchema.parse({
      id: 2,
      online: false,
      month_rx: 300,
      month_tx: 150,
      natural_month_rx: 0,
      natural_month_tx: 0,
    }));
    expect(offlineZero.naturalMonthUp).toBe(0);
    expect(offlineZero.naturalMonthDown).toBe(0);

    const missing = deriveNodeMetrics(MonitorNodeSchema.parse({
      id: 3,
      online: true,
      month_rx: 300,
      month_tx: 150,
      metrics: { cpu: 10 },
    }));
    expect(missing.naturalMonthUp).toBeUndefined();
    expect(missing.naturalMonthDown).toBeUndefined();
    expect(missing.naturalMonthStart).toBeUndefined();
  });
});
