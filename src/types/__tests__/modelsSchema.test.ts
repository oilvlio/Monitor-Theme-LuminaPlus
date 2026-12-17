import { describe, expect, it } from "vitest";
import { MonitorNodeSchema, PingRecordSchema } from "@/types/models";

describe("theme data schemas", () => {
  it("exposes transformed MonitorNode fields including optional natural month extensions", () => {
    const node = MonitorNodeSchema.parse({
      id: 1,
      group: null,
      country: "jp",
      natural_month_rx: 0,
      natural_month_tx: 1024,
      natural_month_start: "2026-12-01",
    });
    expect(node.group).toBe("");
    expect(node.country).toBe("JP");
    expect(node.natural_month_rx).toBe(0);
    expect(node.natural_month_tx).toBe(1024);
    expect(node.natural_month_start).toBe("2026-12-01");
  });

  it("leaves natural month extensions undefined when omitted by monitor-main", () => {
    const node = MonitorNodeSchema.parse({ id: 2, group: null, country: null });
    expect(node.country).toBe("");
    expect(node.natural_month_rx).toBeUndefined();
    expect(node.natural_month_tx).toBeUndefined();
    expect(node.natural_month_start).toBeUndefined();
  });

  it("keeps aggregate Ping fields explicit", () => {
    const record = PingRecordSchema.parse({
      task_id: 7,
      time: "2026-07-15T04:00:00Z",
      value: 35,
      count: 3,
      loss: null,
    });
    expect(record).toMatchObject({ count: 3, loss: null });
  });
});
