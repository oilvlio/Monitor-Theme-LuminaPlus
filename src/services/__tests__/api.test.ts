import { describe, expect, it } from "vitest";
import { deriveNodeMetrics } from "@/services/wsStore";
import type { MonitorNode } from "@/types/models";

const node: MonitorNode = {
  id: 7,
  name: "Tokyo",
  group: "Asia",
  sort: 20,
  public: true,
  online: true,
  country: "JP",
  last_seen: 1_760_000_000,
  os: "debian",
  kernel: "6.8.0",
  arch: "x86_64",
  virt: "KVM",
  cpu_name: "EPYC",
  cpu_cores: 4,
  mem_total: 8_000,
  swap_total: 2_000,
  disk_total: 16_000,
  price: 12,
  currency: "USD",
  billing_cycle: "monthly",
  expires_at: "2027-01-01",
  traffic_limit: 10_000,
  traffic_mode: "sum",
  traffic_reset_day: 22,
  month_rx: 400,
  month_tx: 600,
  public_remark: "",
  metrics: {
    uptime: 99,
    cpu: 37.5,
    load: [1, 0.8, 0.6],
    mem_total: 8_000,
    mem_used: 3_000,
    swap_total: 2_000,
    swap_used: 100,
    disk_total: 16_000,
    disk_used: 4_000,
    net_rx: 222,
    net_tx: 111,
    month_rx: 400,
    month_tx: 600,
    tcp: 12,
    udp: 4,
    procs: 88,
  },
};

describe("native monitor node metrics", () => {
  it("maps rates, resources and billing-cycle traffic without swapping directions", () => {
    expect(deriveNodeMetrics(node)).toMatchObject({
      online: true,
      cpuPct: 37.5,
      ramTotal: 8_000,
      ramUsed: 3_000,
      netUp: 111,
      netDown: 222,
      trafficUp: 600,
      trafficDown: 400,
      connectionsTcp: 12,
      connectionsUdp: 4,
    });
  });

  it("keeps billing-cycle counters for an offline node", () => {
    expect(deriveNodeMetrics({ ...node, online: false, metrics: null })).toMatchObject({
      online: false,
      netUp: 0,
      netDown: 0,
      trafficUp: 600,
      trafficDown: 400,
    });
  });
});
