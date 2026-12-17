import { describe, expect, it } from "vitest";
import type { MonitorNode } from "@/types/models";
import {
  deriveNodeMetrics,
  resolveNaturalMonthTotal,
  resolveTrafficTotal,
} from "@/services/wsStore";

function drive(readings: number[]): number[] {
  let previous = 0;
  return readings.map((raw) => {
    previous = resolveTrafficTotal(previous, raw);
    return previous;
  });
}

describe("resolveTrafficTotal", () => {
  it("passes the backend counter through unchanged while it climbs", () => {
    expect(drive([10, 20, 30])).toEqual([10, 20, 30]);
  });

  it("holds the previous value when a tick reports zero (missing/partial sample)", () => {
    expect(drive([50, 0, 51])).toEqual([50, 50, 51]);
  });

  it("stays stable across repeated zero readings", () => {
    expect(drive([50, 0, 0, 51, 0, 52])).toEqual([50, 50, 50, 51, 51, 52]);
  });

  it("follows a genuine counter reset down (reboot / billing-cycle rollover)", () => {
    expect(drive([50, 5, 6])).toEqual([50, 5, 6]);
  });

  it("ignores a zero gap but still follows a later real reset", () => {
    expect(drive([50, 0, 2, 3])).toEqual([50, 50, 2, 3]);
  });

  it("does not surface a value until a real reading arrives", () => {
    expect(drive([0, 0, 10])).toEqual([0, 0, 10]);
  });
});

describe("resolveNaturalMonthTotal", () => {
  it("accepts 0 as a valid reading on month rollover", () => {
    expect(resolveNaturalMonthTotal(500, 0)).toBe(0);
    expect(resolveNaturalMonthTotal(undefined, 0)).toBe(0);
  });

  it("holds the previous value only when the field is missing", () => {
    expect(resolveNaturalMonthTotal(500, undefined)).toBe(500);
    expect(resolveNaturalMonthTotal(undefined, undefined)).toBeUndefined();
  });

  it("updates to finite positive numbers", () => {
    expect(resolveNaturalMonthTotal(0, 1234)).toBe(1234);
  });
});

describe("deriveNodeMetrics (native Monitor contract)", () => {
  const baseNode: MonitorNode = {
    id: 7,
    name: "Tokyo",
    group: "Asia",
    sort: 10,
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

  it("maps billing-cycle traffic and cf-vps-monitor natural month extensions separately", () => {
    const derived = deriveNodeMetrics({
      ...baseNode,
      natural_month_rx: 120,
      natural_month_tx: 230,
      natural_month_start: "2026-12-01",
    });
    expect(derived.trafficUp).toBe(600);
    expect(derived.trafficDown).toBe(400);
    expect(derived.naturalMonthUp).toBe(230);
    expect(derived.naturalMonthDown).toBe(120);
    expect(derived.naturalMonthStart).toBe("2026-12-01");
  });

  it("keeps a real zero natural month reading instead of treating it as missing", () => {
    const derived = deriveNodeMetrics({
      ...baseNode,
      natural_month_rx: 0,
      natural_month_tx: 0,
      natural_month_start: "2026-12-01",
    });
    expect(derived.naturalMonthUp).toBe(0);
    expect(derived.naturalMonthDown).toBe(0);
  });

  it("leaves natural month fields undefined when upstream monitor omits them", () => {
    const derived = deriveNodeMetrics(baseNode);
    expect(derived.naturalMonthUp).toBeUndefined();
    expect(derived.naturalMonthDown).toBeUndefined();
    expect(derived.naturalMonthStart).toBeUndefined();
  });

  it("keeps billing-cycle and natural-month counters for an offline node", () => {
    const derived = deriveNodeMetrics({
      ...baseNode,
      online: false,
      metrics: null,
      natural_month_rx: 0,
      natural_month_tx: 0,
    });
    expect(derived.online).toBe(false);
    expect(derived.netUp).toBe(0);
    expect(derived.netDown).toBe(0);
    expect(derived.trafficUp).toBe(600);
    expect(derived.trafficDown).toBe(400);
    expect(derived.naturalMonthUp).toBe(0);
    expect(derived.naturalMonthDown).toBe(0);
  });
});
