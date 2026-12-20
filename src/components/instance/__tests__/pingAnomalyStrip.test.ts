import { describe, expect, it } from "vitest";
import type uPlot from "uplot";
import {
  ANOMALY_COLORS,
  drawAnomalyStrip,
  stripExtraHeight,
} from "@/components/instance/pingAnomalyStrip";

function fakePlot(xMin: number, xMax: number) {
  const calls: Array<{ op: string; style?: unknown; text?: string }> = [];
  const ctx = {
    fillStyle: "" as unknown,
    globalAlpha: 1,
    font: "",
    textAlign: "",
    textBaseline: "",
    save: () => calls.push({ op: "save" }),
    restore: () => calls.push({ op: "restore" }),
    beginPath: () => undefined,
    fill: () => undefined,
    fillRect: () => calls.push({ op: "rect", style: ctx.fillStyle }),
    arc: () => calls.push({ op: "arc", style: ctx.fillStyle }),
    fillText: (text: string) => calls.push({ op: "text", style: ctx.fillStyle, text }),
  };
  const u = {
    ctx,
    height: 240,
    bbox: { left: 100, top: 10, width: 500, height: 150 },
    scales: { x: { min: xMin, max: xMax } },
    valToPos: (value: number) => 100 + ((value - xMin) / (xMax - xMin)) * 500,
  } as unknown as uPlot;
  return { u, calls };
}

describe("stripExtraHeight", () => {
  it("reserves nothing without rows and grows with each row", () => {
    expect(stripExtraHeight(0)).toBe(0);
    expect(stripExtraHeight(2)).toBeGreaterThan(stripExtraHeight(1));
  });
});

describe("drawAnomalyStrip", () => {
  const times = [0, 1, 2, 3, 4, 5];

  it("draws green bands for in-range samples, colored blocks beyond the axis, and nothing for gaps", () => {
    const { u, calls } = fakePlot(0, 5);
    drawAnomalyStrip(u, {
      times,
      rows: [{ color: "#2a78d6", label: "电信v4", values: [4, 5, null, 120, 300, 700] }],
      axisMax: 50,
      trackColor: "rgba(0,0,0,0.1)",
      labelColor: "#ccc",
    });

    // 1 条底轨 + 1 段连续的正常绿色 + 3 个超量程方块。
    const rects = calls.filter((c) => c.op === "rect");
    expect(rects).toHaveLength(5);
    expect(rects.slice(2).map((c) => c.style)).toEqual([
      ANOMALY_COLORS.tiers[1],
      ANOMALY_COLORS.tiers[2],
      ANOMALY_COLORS.tiers[2],
    ]);
    // 行首只有 1 个线路色圆点。
    expect(calls.filter((c) => c.op === "arc")).toHaveLength(1);
    expect(calls.filter((c) => c.op === "text")).toEqual([
      { op: "text", style: "#ccc", text: "电信v4" },
    ]);
  });

  it("skips samples outside the visible time range after zooming", () => {
    const { u, calls } = fakePlot(2, 3);
    drawAnomalyStrip(u, {
      times,
      rows: [{ color: "#2a78d6", values: [4, 5, 6, 700, 8, 9] }],
      axisMax: 50,
      trackColor: "rgba(0,0,0,0.1)",
    });
    expect(calls.filter((c) => c.op === "rect")).toHaveLength(3); // 底轨 + 1 根正常绿带 + 1 个异常方块
    expect(calls.filter((c) => c.op === "arc")).toHaveLength(1); // 仅行首圆点
  });

  it("merges adjacent normal samples into one run and breaks at gaps and anomalies", () => {
    const { u, calls } = fakePlot(0, 9);
    drawAnomalyStrip(u, {
      times: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      // 0-2 正常 | 3 丢包 | 4-5 正常 | 6 超出量程 | 7-9 正常
      rows: [{ color: "#2a78d6", values: [4, 5, 6, null, 7, 8, 900, 4, 5, 6] }],
      axisMax: 50,
      trackColor: "rgba(0,0,0,0.1)",
    });
    expect(calls.filter((c) => c.op === "rect")).toHaveLength(1 + 3 + 1); // 底轨 + 3 段绿带 + 1 个异常方块
  });

  it("breaks a run when samples are missing between two normal ones", () => {
    const { u, calls } = fakePlot(0, 9);
    drawAnomalyStrip(u, {
      times: [0, 1, 2, 6, 7, 8, 9],
      rows: [{ color: "#2a78d6", values: [4, 5, 6, 4, 5, 6, 7] }],
      axisMax: 50,
      trackColor: "rgba(0,0,0,0.1)",
    });
    expect(calls.filter((c) => c.op === "rect")).toHaveLength(1 + 2);
  });

  it("does not break a run on undefined values left by other tasks' anchors", () => {
    const { u, calls } = fakePlot(0, 5);
    drawAnomalyStrip(u, {
      times: [0, 1, 2, 3, 4, 5],
      rows: [{ color: "#2a78d6", values: [4, undefined, 6, undefined, 5, undefined] }],
      axisMax: 50,
      trackColor: "rgba(0,0,0,0.1)",
    });
    expect(calls.filter((c) => c.op === "rect")).toHaveLength(1 + 1);
  });

  it("draws nothing when there are no rows", () => {
    const { u, calls } = fakePlot(0, 5);
    drawAnomalyStrip(u, { times, rows: [], axisMax: 50, trackColor: "#000" });
    expect(calls).toHaveLength(0);
  });
});
