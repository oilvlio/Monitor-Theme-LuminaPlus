import { describe, expect, it } from "vitest";
import {
  buildLoadTimeRangeOptions,
  buildPingTimeRangeOptions,
  createTimeAxisFormatter,
  getAxisTicks,
  getCountAxisRange,
  getDiskPercentAxisRange,
  getNetworkAxisRange,
  getPercentAxisRange,
  getTimeAxisSpace,
} from "@/components/instance/chartShared";

describe("detail chart time ranges", () => {
  it("uses the same 4h, 1d, 3d, 7d and 15d ranges for Ping and load", () => {
    const expected = [
      { label: "4 小时", value: 4 },
      { label: "1 天", value: 24 },
      { label: "3 天", value: 72 },
      { label: "7 天", value: 168 },
      { label: "15 天", value: 360 },
    ];
    expect(buildPingTimeRangeOptions(90 * 24)).toEqual(expected);
    expect(buildLoadTimeRangeOptions(90 * 24)).toEqual(expected);
  });

  it("limits both chart ranges to the history window advertised by the backend", () => {
    const expected = [
      { label: "4 小时", value: 4 },
      { label: "1 天", value: 24 },
      { label: "3 天", value: 72 },
      { label: "7 天", value: 168 },
    ];
    expect(buildPingTimeRangeOptions(10 * 24)).toEqual(expected);
    expect(buildLoadTimeRangeOptions(10 * 24)).toEqual(expected);
  });

  it("uses dated time labels for long windows instead of repeating dates", () => {
    const midnight = new Date(2025, 10, 17, 0, 0).getTime() / 1000;
    const formatter = createTimeAxisFormatter(720);
    expect(formatter({} as never, [midnight, midnight + 6 * 3600, midnight + 12 * 3600])).toEqual([
      "11/17",
      "11/17 06:00",
      "11/17 12:00",
    ]);
  });

  it("increases x-axis spacing for longer chart windows", () => {
    expect(getTimeAxisSpace(1)).toBe(70);
    expect(getTimeAxisSpace(24)).toBe(90);
    expect(getTimeAxisSpace(720)).toBe(110);
  });

  it("keeps percentage charts on a 3-tick axis with at least a 5% step", () => {
    expect(getPercentAxisRange(9, 14)).toEqual([5, 15]);
    expect(getPercentAxisRange(12.9, 19.5)).toEqual([10, 20]);
    expect(getPercentAxisRange(1, 36)).toEqual([0, 40]);
    expect(getPercentAxisRange(0, 99)).toEqual([0, 100]);
    expect(getDiskPercentAxisRange(49.41, 49.43)).toEqual([45, 55]);
    expect(getDiskPercentAxisRange(21.2, 23.8)).toEqual([20, 30]);
    expect(getDiskPercentAxisRange(49, 58)).toEqual([40, 60]);
    expect(getDiskPercentAxisRange(0, 0)).toEqual([0, 10]);
    expect(getDiskPercentAxisRange(99.9, 100)).toEqual([90, 100]);
    expect(getDiskPercentAxisRange(NaN, NaN)).toEqual([0, 100]);
  });

  it("gives process and connection counts 3-tick integer bounds with at least a 5-unit step", () => {
    expect(getCountAxisRange(72.4, 77.9)).toEqual([70, 80]);
    expect(getCountAxisRange(74, 74)).toEqual([70, 80]);
    expect(getCountAxisRange(13, 17)).toEqual([10, 20]);
    expect(getCountAxisRange(4, 15)).toEqual([0, 20]);
    expect(getCountAxisRange(0.4, 120.2)).toEqual([0, 200]);
    expect(getCountAxisRange(NaN, NaN)).toEqual([0, 10]);
  });

  it("gives network charts 3 non-zero ticks above zero", () => {
    expect(getNetworkAxisRange(0, 5_875_000)).toEqual([0, 6_000_000]);
    expect(getNetworkAxisRange(0, 938)).toEqual([0, 1_500]);
    expect(getNetworkAxisRange(0, 0)).toEqual([0, 375]);
  });

  it("keeps every y-axis unified at 3 ticks (4 splits when 0 is hidden on network)", () => {
    expect(getAxisTicks(0, 24)).toEqual([0, 10, 20]);
    expect(getAxisTicks(5, 15)).toEqual([5, 10, 15]);
    expect(getAxisTicks(45, 55)).toEqual([45, 50, 55]);
    expect(getAxisTicks(0, 40)).toEqual([0, 20, 40]);
    expect(getAxisTicks(0, 6_000_000, false, 4)).toEqual([0, 2_000_000, 4_000_000, 6_000_000]);
    expect(getAxisTicks(0, 1_500, false, 4)).toEqual([0, 500, 1_000, 1_500]);
  });

  it("uses integer tick steps for process and connection counts", () => {
    expect(getAxisTicks(70, 80, true)).toEqual([70, 75, 80]);
    expect(getAxisTicks(10, 20, true)).toEqual([10, 15, 20]);
    expect(getAxisTicks(0, 200, true)).toEqual([0, 100, 200]);
    for (const tick of getAxisTicks(0, 100, true)) {
      expect(Number.isInteger(tick)).toBe(true);
    }
  });


  it("grows y-axis ticks by 1 to 2 steps when expanded", () => {
    expect(getPercentAxisRange(0, 99, 5)).toEqual([0, 100]);
    expect(getAxisTicks(0, 100, false, 5)).toEqual([0, 25, 50, 75, 100]);
    expect(getPercentAxisRange(1, 36, 5)).toEqual([0, 40]);
    expect(getAxisTicks(0, 40, false, 5)).toEqual([0, 10, 20, 30, 40]);
    expect(getPercentAxisRange(9, 14, 5)).toEqual([5, 20]);
    expect(getAxisTicks(5, 20, false, 5)).toEqual([5, 10, 15, 20]);

    expect(getCountAxisRange(13, 18, 5)).toEqual([10, 25]);
    expect(getAxisTicks(10, 25, true, 5)).toEqual([10, 15, 20, 25]);
    expect(getCountAxisRange(4, 15, 5)).toEqual([0, 20]);
    expect(getAxisTicks(0, 20, true, 5)).toEqual([0, 5, 10, 15, 20]);

    expect(getNetworkAxisRange(0, 5_875_000, 4)).toEqual([0, 8_000_000]);
    expect(getAxisTicks(0, 8_000_000, false, 5)).toEqual([0, 2_000_000, 4_000_000, 6_000_000, 8_000_000]);
  });
});
