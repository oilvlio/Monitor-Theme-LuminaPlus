import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import UplotReact from "uplot-react";
import type uPlot from "uplot";
import { ArrowDown, ArrowUp, Cpu, Gauge, HardDrive, Maximize2, MemoryStick, Minimize2, Network, RefreshCw, Workflow } from "lucide-react";
import { useLoadRecords } from "@/hooks/useRecords";
import { useNodeMeta, useNodeMetrics } from "@/hooks/useNode";
import { InstancePanel, InstanceChartLoading } from "./InstancePanel";
import {
  buildChartTooltipHooks,
  CHART_PALETTE,
  createTimeAxisFormatter,
  formatChartCoverageTime,
  getAxisColors,
  getAxisTicks,
  getCountAxisRange,
  getDiskPercentAxisRange,
  getNetworkAxisRange,
  getPercentAxisRange,
  getTimeAxisSpace,
  toChartSeconds,
  useResponsiveChartSize,
  type ChartTooltipState,
} from "./chartShared";
import { ChartTooltip, SwitchToggle } from "./ChartParts";
import {
  downsampleAligned,
  fillMissingMetricPoints,
  interpolateMetricGaps,
} from "./chartData";
import { formatBytes, formatTrafficRateLabel } from "@/utils/format";
import { historyChartRangeSeconds, historyCoverageLabel } from "@/utils/historyRange";
import { resolveLoadRecordTotals } from "@/utils/loadMetrics";
import { usePreferences } from "@/hooks/usePreferences";
import type { LoadRecord, NodeMetrics } from "@/types/models";

type AxisKind = "percent" | "disk-percent" | "network" | "count";

const EXPANDED_TICK_COUNT = 5;
const EXPANDED_NETWORK_VISIBLE_TICKS = 4;

// 普通模式统一为 3 个可见刻度档位；放大后合理增加 1~2 个刻度档位。
function getYAxisSplits(axisKind: AxisKind, expanded: boolean): uPlot.Axis.Splits {
  const targetCount = expanded ? EXPANDED_TICK_COUNT : 3;
  if (axisKind === "network") {
    const networkSplits = expanded ? EXPANDED_NETWORK_VISIBLE_TICKS + 1 : 4;
    return (_self, _axisIdx, min, max) => getAxisTicks(min, max, false, networkSplits);
  }
  if (axisKind === "count") {
    return (_self, _axisIdx, min, max) => getAxisTicks(min, max, true, targetCount);
  }
  return (_self, _axisIdx, min, max) => getAxisTicks(min, max, false, targetCount);
}

const LOAD_HISTORY_SAMPLE_LIMIT = 360;
const LOAD_HISTORY_RENDER_LIMIT = 720;
const REALTIME_HISTORY_SEED_LIMIT = 120;
const REALTIME_SAMPLE_LIMIT = 600;

const CPU_KEYS = ["cpu"];
const CPU_COLORS = [CHART_PALETTE.cpu];
const MEMORY_KEYS = ["ram", "swap"];
const MEMORY_COLORS = [CHART_PALETTE.memory, CHART_PALETTE.warning];
const DISK_KEYS = ["disk"];
const DISK_COLORS = [CHART_PALETTE.disk];

function getYAxisRange(axisKind: AxisKind, expanded: boolean): uPlot.Scale.Range {
  const tickCount = expanded ? EXPANDED_TICK_COUNT : 3;
  if (axisKind === "percent") {
    return (_self, min, max) => getPercentAxisRange(min, max, tickCount);
  }
  if (axisKind === "disk-percent") {
    return (_self, min, max) => getDiskPercentAxisRange(min, max, tickCount);
  }
  if (axisKind === "network") {
    const visibleTicks = expanded ? EXPANDED_NETWORK_VISIBLE_TICKS : 3;
    return (_self, min, max) => getNetworkAxisRange(min, max, visibleTicks);
  }
  return (_self, min, max) => getCountAxisRange(min, max, tickCount);
}
const NETWORK_KEYS = ["netIn", "netOut"];
const NETWORK_COLORS = [CHART_PALETTE.success, CHART_PALETTE.cpu];
const CONNECTION_KEYS = ["connections", "udp"];
const CONNECTION_COLORS = [CHART_PALETTE.memory, CHART_PALETTE.cpu];
const PROCESS_KEYS = ["process"];
const PROCESS_COLORS = [CHART_PALETTE.warning];
const SERIES_LABELS: Record<string, string> = {
  cpu: "CPU",
  ram: "内存",
  swap: "Swap",
  disk: "磁盘",
  netIn: "下行",
  netOut: "上行",
  connections: "TCP",
  udp: "UDP",
  process: "进程",
};
const LOAD_INTERPOLATE_KEYS = [
  "cpu",
  "ram",
  "swap",
  "disk",
  "netIn",
  "netOut",
  "connections",
  "udp",
  "process",
];

interface ChartPoint {
  time: number;
  [key: string]: number | null;
}

function metricData(points: ChartPoint[], keys: string[]): uPlot.AlignedData {
  const times = points.map((point) => point.time);
  return [times, ...keys.map((key) => points.map((point) => point[key] ?? null))] as uPlot.AlignedData;
}

function getHistoryRenderLimit(hours: number) {
  if (hours <= 4) return LOAD_HISTORY_SAMPLE_LIMIT;
  return LOAD_HISTORY_RENDER_LIMIT;
}

const DOWNSAMPLE_KEYS = [
  "cpu",
  "ram",
  "swap",
  "disk",
  "netIn",
  "netOut",
  "connections",
  "udp",
  "process",
] as const;

// 走与 Ping 图同一套时间分桶保峰降采样:抽点式降采样会随机丢掉桶内尖峰,
// 而负载/网速的瞬时突刺正是最需要保留的信息。
function downsamplePoints(points: ChartPoint[], limit: number) {
  if (points.length <= limit || limit < 2) return points;

  const times = points.map((point) => point.time);
  const perKey = DOWNSAMPLE_KEYS.map((key) => points.map((point) => point[key]));
  const reduced = downsampleAligned(times, perKey, limit, true);
  return reduced.times.map((time, index) => {
    const point: ChartPoint = { time };
    DOWNSAMPLE_KEYS.forEach((key, keyIndex) => {
      point[key] = reduced.perTask[keyIndex][index] ?? null;
    });
    return point;
  });
}

function formatRangeSummary(hours: number) {
  if (hours === 0) return "实时";
  if (hours % 24 === 0) return `${hours / 24} 天`;
  return `${hours} 小时`;
}

function getSeriesLabel(key: string) {
  return SERIES_LABELS[key] ?? key;
}

function pointFromNode(node: NodeMetrics): ChartPoint {
  return {
    time: node.updatedAt > 0 ? node.updatedAt / 1000 : Date.now() / 1000,
    cpu: node.cpuPct,
    // total 为 0 表示该指标不存在(如无 Swap),填 null 让 uPlot 不画线,而不是画一条假的 0%。
    ram: node.ramTotal > 0 ? (node.ramUsed / node.ramTotal) * 100 : null,
    swap: node.swapTotal > 0 ? (node.swapUsed / node.swapTotal) * 100 : null,
    disk: node.diskTotal > 0 ? (node.diskUsed / node.diskTotal) * 100 : null,
    netIn: node.netDown,
    netOut: node.netUp,
    connections: node.connectionsTcp,
    udp: node.connectionsUdp,
    process: node.process,
  };
}

function formatTooltipValue(key: string, value: number | null | undefined, unit: string) {
  if (value == null || !Number.isFinite(value)) return "—";
  if (key === "netIn" || key === "netOut") return formatTrafficRateLabel(value);
  if (unit === "%") return `${value.toFixed(2)}%`;
  if (key === "process" || key === "connections" || key === "udp") return `${Math.round(value)}`;
  return value.toFixed(2);
}

function formatPercentAxisValue(value: number, min: number, max: number) {
  const span = Math.abs(max - min);
  if (span < 0.5) return `${value.toFixed(2)}%`;
  if (span < 5) return `${value.toFixed(1)}%`;
  return `${Math.round(value)}%`;
}

function formatDiskPercentAxisValue(value: number) {
  return `${Math.round(value)}%`;
}

function formatNetworkAxisValue(value: number) {
  if (!Number.isFinite(value) || value <= 0) return "";
  return formatTrafficRateLabel(value);
}

function formatCountAxisValue(value: number) {
  return `${Math.round(value)}`;
}

// 不含尺寸的配置。width/height 由调用方在另一个 memo 里加上，resize 时只改这两个 key，
// uplot-react 就会调 setSize() 而不是重建整个 chart。(用普通函数而非 hook——它不调任何
// hook；之前的 `use` 前缀会触发 rules-of-hooks lint。)
function buildBaseOptions({
  title,
  keys,
  colors,
  resolvedAppearance,
  rangeHours,
  spanGaps,
  axisKind,
  axisSize = 52,
  expanded = false,
  xRange,
  yRange,
}: {
  title: string;
  keys: string[];
  colors: string[];
  resolvedAppearance: "light" | "dark";
  rangeHours: number;
  spanGaps?: boolean;
  axisKind: AxisKind;
  axisSize?: number;
  expanded?: boolean;
  xRange?: [number, number] | null;
  yRange?: uPlot.Scale.Range;
}): Omit<uPlot.Options, "width" | "height"> {
  const isDark = resolvedAppearance === "dark";
  const { grid, text } = getAxisColors(isDark);

  return {
    padding: [8, 12, 10, 2],
    cursor: { drag: { x: true, y: false } },
    legend: { show: false },
    scales: {
      x: xRange ? { time: true, auto: false, range: () => xRange } : { time: true },
      y: { auto: true, range: yRange ?? getYAxisRange(axisKind, expanded) },
    },
    axes: [
      {
        stroke: text,
        grid: { stroke: grid, width: 1 },
        ticks: { stroke: grid },
        space: getTimeAxisSpace(rangeHours),
        size: rangeHours >= 72 ? 38 : 34,
        values: createTimeAxisFormatter(rangeHours),
      },
      {
        stroke: text,
        grid: { stroke: grid, width: 1 },
        ticks: { stroke: grid },
        size: axisSize,
        splits: getYAxisSplits(axisKind, expanded),
        values: (self, splits) => {
          const min = Number(self.scales.y.min ?? 0);
          const max = Number(self.scales.y.max ?? 0);
          return splits.map((value) => {
            if (value === 0 && axisKind === "network") return "";
            if (axisKind === "network") return formatNetworkAxisValue(value);
            if (axisKind === "disk-percent") return formatDiskPercentAxisValue(value);
            if (axisKind === "percent") return formatPercentAxisValue(value, min, max);
            return formatCountAxisValue(value);
          });
        },
      },
    ],
    series: [
      { label: "time" },
      ...keys.map((key, index) => ({
        label: key,
        stroke: colors[index] ?? colors[0],
        fill: index === 0 ? `${colors[index] ?? colors[0]}22` : undefined,
        width: 1.6,
        spanGaps: spanGaps ?? false,
        points: { show: false },
      })),
    ],
    hooks: {
      init: [
        (u) => {
          u.root.setAttribute("role", "img");
          u.root.setAttribute("aria-label", title);
        },
      ],
    },
  };
}

const ChartCard = memo(function ChartCard({
  icon,
  title,
  value,
  note,
  uuid,
  points,
  keys,
  colors,
  resolvedAppearance,
  rangeHours,
  unit = "",
  spanGaps,
  axisKind,
  axisSize,
  expanded = false,
  onToggleExpand,
  xRange,
  yRange,
}: {
  icon: ReactNode;
  title: string;
  value: ReactNode;
  note?: ReactNode;
  uuid: string;
  points: ChartPoint[];
  keys: string[];
  colors: string[];
  resolvedAppearance: "light" | "dark";
  rangeHours: number;
  unit?: string;
  spanGaps?: boolean;
  axisKind: AxisKind;
  axisSize?: number;
  expanded?: boolean;
  onToggleExpand?: () => void;
  xRange?: [number, number] | null;
  yRange?: uPlot.Scale.Range;
}) {
  const { w, h, ref: chartSizeRef } = useResponsiveChartSize(expanded ? "wide" : "grid");
  const dataRef = useRef<uPlot.AlignedData>([[]]);
  const pointerDownRef = useRef<{ x: number; y: number } | null>(null);
  const [tooltip, setTooltip] = useState<ChartTooltipState>({
    show: false,
    left: 0,
    top: 0,
    rows: [],
    time: "",
  });
  const data = useMemo(() => metricData(points, keys), [points, keys]);
  useLayoutEffect(() => {
    dataRef.current = data;
  }, [data]);
  const baseOptions = useMemo(
    () =>
      buildBaseOptions({
        title,
        keys,
        colors,
        resolvedAppearance,
        rangeHours,
        spanGaps,
        axisKind,
        axisSize,
        expanded,
        xRange,
        yRange,
      }),
    [axisKind, axisSize, colors, expanded, keys, rangeHours, resolvedAppearance, spanGaps, title, xRange, yRange],
  );

  const enhancedOptions = useMemo<Omit<uPlot.Options, "width" | "height">>(() => {
    const tooltip = buildChartTooltipHooks({
      dataRef,
      rangeHours,
      estimatedWidth: 176,
      setTooltip,
      buildRows: (idx) =>
        keys.map((key, keyIndex) => ({
          label: getSeriesLabel(key),
          value: formatTooltipValue(
            key,
            dataRef.current[keyIndex + 1]?.[idx] as number | null | undefined,
            unit,
          ),
          color: colors[keyIndex] ?? colors[0],
        })),
    });
    return {
      ...baseOptions,
      hooks: {
        ...baseOptions.hooks,
        init: [...(baseOptions.hooks?.init ?? []), tooltip.onInit],
        destroy: [...(baseOptions.hooks?.destroy ?? []), tooltip.onDestroy],
        setCursor: [tooltip.onSetCursor],
      },
    };
  }, [colors, keys, baseOptions, rangeHours, unit]);

  const chartOptions = useMemo<uPlot.Options>(
    () => ({ ...enhancedOptions, width: w, height: h }) as uPlot.Options,
    [enhancedOptions, w, h],
  );

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    pointerDownRef.current = { x: event.clientX, y: event.clientY };
  };

  const handleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!onToggleExpand) return;
    const start = pointerDownRef.current;
    pointerDownRef.current = null;
    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5) {
      return;
    }
    onToggleExpand();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!onToggleExpand) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onToggleExpand();
    }
  };

  return (
    <div
      className={expanded ? "instance-chart-card is-expanded" : "instance-chart-card"}
      style={{ "--chart-accent": colors[0] } as CSSProperties}
      role={onToggleExpand ? "button" : undefined}
      tabIndex={onToggleExpand ? 0 : undefined}
      aria-expanded={onToggleExpand ? expanded : undefined}
      aria-label={onToggleExpand ? `${title}图表，点击${expanded ? "缩小" : "放大"}` : undefined}
      onPointerDown={handlePointerDown}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
    >
      <header className="instance-chart-card-head">
        <div className="instance-panel-subhead">
          {icon}
          <span>{title}</span>
          {onToggleExpand && (
            <span className="instance-chart-zoom-hint" aria-hidden="true">
              {expanded ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
            </span>
          )}
        </div>
        <div className="instance-series-stats">
          <span className="tabular">{value}</span>
          {note != null && <span className="tabular text-[var(--text-tertiary)]">{note}</span>}
        </div>
      </header>
      <div ref={chartSizeRef} className="instance-uplot-wrap">
        <UplotReact
          key={`${uuid}-${rangeHours}-${expanded ? "wide" : "grid"}`}
          options={chartOptions}
          data={data}
          resetScales={rangeHours === 0}
        />
        <ChartTooltip tooltip={tooltip} />
      </div>
    </div>
  );
});

export function LoadChart({
  uuid,
  hours,
  active = true,
}: {
  uuid: string;
  hours: number;
  active?: boolean;
}) {
  const queryHours = hours === 0 ? 1 : hours;
  const { data, isError, isFetching, isLoading, refetch } = useLoadRecords(
    uuid,
    queryHours,
    active,
  );
  const isRealtime = hours === 0;
  const node = useNodeMetrics(uuid, isRealtime && active);
  const meta = useNodeMeta(uuid);
  const { resolvedAppearance } = usePreferences();
  const [realtimePoints, setRealtimePoints] = useState<ChartPoint[]>([]);
  const [connectNulls, setConnectNulls] = useState(false);
  const [expandedChart, setExpandedChart] = useState<string | null>(null);
  const totalFallbacks = useMemo(
    () => ({
      ramTotal: meta?.mem_total,
      swapTotal: meta?.swap_total,
      diskTotal: meta?.disk_total,
    }),
    [meta?.disk_total, meta?.mem_total, meta?.swap_total],
  );

  useEffect(() => {
    if (!active || !isRealtime || !node) return;
    const point = pointFromNode(node);
    setRealtimePoints((prev) => {
      const last = prev[prev.length - 1];
      if (last && Math.abs(last.time - point.time) < 1) return prev;
      return [...prev, point].slice(-REALTIME_SAMPLE_LIMIT);
    });
  }, [active, isRealtime, node]);

  useEffect(() => {
    setRealtimePoints([]);
  }, [hours, uuid]);

  useEffect(() => {
    setExpandedChart(null);
  }, [uuid]);

  useEffect(() => {
    if (!expandedChart) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setExpandedChart(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expandedChart]);

  const historyRecords = useMemo<Array<{ record: LoadRecord; time: number }>>(
    () =>
      (data?.records ?? [])
        .map((record) => ({ record, time: toChartSeconds(record.time) }))
        .filter(({ time }) => time > 0)
        .sort((left, right) => left.time - right.time),
    [data],
  );

  const historyPoints = useMemo<ChartPoint[]>(() => {
    const rawPoints = historyRecords.map(({ record, time }) => {
      const totals = resolveLoadRecordTotals(record, totalFallbacks);
      return {
        time,
        cpu: record.cpu,
        ram: totals.ramTotal > 0 ? (record.ram / totals.ramTotal) * 100 : null,
        swap:
          record.history_capabilities?.swap === false
            ? null
            : totals.swapTotal > 0
              ? (record.swap / totals.swapTotal) * 100
              : null,
        disk: totals.diskTotal > 0 ? (record.disk / totals.diskTotal) * 100 : null,
        netIn: record.net_in,
        netOut: record.net_out,
        connections: record.history_capabilities?.connections === false ? null : record.connections,
        udp: record.history_capabilities?.connections === false ? null : record.connections_udp,
        process: record.history_capabilities?.process === false ? null : record.process,
      };
    });
    const sampled = downsamplePoints(rawPoints, getHistoryRenderLimit(hours));
    const filled = fillMissingMetricPoints(sampled);
    return interpolateMetricGaps(filled, LOAD_INTERPOLATE_KEYS) as ChartPoint[];
  }, [historyRecords, hours, totalFallbacks]);

  const points = useMemo<ChartPoint[]>(() => {
    if (isRealtime) {
      const initial = historyPoints.slice(-REALTIME_HISTORY_SEED_LIMIT);
      const merged = [...initial, ...realtimePoints].sort((a, b) => a.time - b.time);
      const deduped = merged.filter((point, index, arr) => {
        const next = arr[index + 1];
        return !next || Math.abs(next.time - point.time) >= 1;
      });
      return deduped.slice(-REALTIME_SAMPLE_LIMIT);
    }
    return historyPoints;
  }, [historyPoints, isRealtime, realtimePoints]);

  const rangeSummary = formatRangeSummary(hours);
  // API 各回退路径不保证返回顺序,最新值必须取自按时间排好序的 historyRecords。
  const latestHistoryRecord = historyRecords[historyRecords.length - 1]?.record;
  const latestHistoryTotals = latestHistoryRecord
    ? resolveLoadRecordTotals(latestHistoryRecord, totalFallbacks)
    : null;
  const historyCapabilities = latestHistoryRecord?.history_capabilities;
  const sourceRecordCount = historyRecords.length;
  const wasDownsampled = !isRealtime && sourceRecordCount > getHistoryRenderLimit(hours);
  const sampleSummary = isRealtime
    ? `${points.length} 个点`
    : wasDownsampled
      ? `${points.length} / ${sourceRecordCount} 个点`
      : `${points.length} 个点`;
  const coverageSummary = points.length
    ? `${formatChartCoverageTime(points[0].time)} - ${formatChartCoverageTime(points[points.length - 1].time)}`
    : "—";
  const requestedXRange = useMemo(
    () => (isRealtime ? null : historyChartRangeSeconds(data)),
    [data, isRealtime],
  );
  const coverageLabel = useMemo(
    () =>
      isRealtime
        ? null
        : historyCoverageLabel(data, points[0]?.time, points[points.length - 1]?.time),
    [data, isRealtime, points],
  );

  if (isLoading) {
    return <InstanceChartLoading title="负载图表" />;
  }

  if (isError && !points.length) {
    return (
      <InstancePanel title="负载图表">
        <div className="instance-empty">
          <span>负载历史加载失败</span>
          <button
            type="button"
            className="instance-toggle-button"
            onClick={() => void refetch()}
            disabled={isFetching}
            aria-busy={isFetching}
          >
            {isFetching ? "重试中" : "重试"}
          </button>
        </div>
      </InstancePanel>
    );
  }

  if (!points.length) {
    return (
      <InstancePanel title="负载图表">
        <div className="instance-empty">暂无负载历史数据</div>
      </InstancePanel>
    );
  }

  return (
    <InstancePanel
      title="负载图表"
      aside={
        <div className="instance-chart-headmeta">
          <div className="instance-chart-meta" aria-label="图表数据范围">
            <span title={coverageSummary}>
              <strong>{coverageLabel ?? `覆盖 ${coverageSummary}`}</strong>
            </span>
            <span>
              采样 <strong>{sampleSummary}</strong>
            </span>
          </div>
          <SwitchToggle
            label="断点连线"
            active={connectNulls}
            onToggle={() => setConnectNulls((value) => !value)}
          />
          <button
            type="button"
            className="instance-toggle-button"
            onClick={() => void refetch()}
            disabled={isFetching}
            aria-busy={isFetching}
          >
            <RefreshCw size={14} aria-hidden />
            {isFetching ? "刷新中" : "刷新"}
          </button>
          <span className="instance-chart-range-chip">{rangeSummary}</span>
        </div>
      }
      className="instance-chart-panel"
    >
      {(() => {
        const showConnections = isRealtime || historyCapabilities?.connections !== false;
        const showProcess = isRealtime || historyCapabilities?.process !== false;
        const activeExpanded =
          expandedChart &&
          ((expandedChart === "connections" && !showConnections) ||
            (expandedChart === "process" && !showProcess))
            ? null
            : expandedChart;
        const toggle = (key: string) =>
          setExpandedChart((prev) => (prev === key ? null : key));

        return (
          <div className={activeExpanded ? "instance-chart-grid is-expanded" : "instance-chart-grid"}>
            {(!activeExpanded || activeExpanded === "cpu") && <ChartCard
              icon={<Cpu size={13} />}
              title="CPU"
              uuid={uuid}
              value={
                isRealtime && node
                  ? `${node.cpuPct.toFixed(2)}%`
                  : `${(points[points.length - 1]?.cpu ?? 0).toFixed(2)}%`
              }
              note="使用率"
              points={points}
              keys={CPU_KEYS}
              colors={CPU_COLORS}
              resolvedAppearance={resolvedAppearance}
              rangeHours={hours}
              unit="%"
              spanGaps={connectNulls}
              axisKind="percent"
              expanded={activeExpanded === "cpu"}
              onToggleExpand={() => toggle("cpu")}
              xRange={requestedXRange}
            />}
            {(!activeExpanded || activeExpanded === "memory") && <ChartCard
              icon={<MemoryStick size={13} />}
              title="内存"
              uuid={uuid}
              value={
                isRealtime && node
                  ? `${formatBytes(node.ramUsed)} / ${formatBytes(node.ramTotal)}`
                  : latestHistoryRecord && latestHistoryTotals
                    ? `${formatBytes(latestHistoryRecord.ram)} / ${formatBytes(latestHistoryTotals.ramTotal)}`
                    : "—"
              }
              note={
                isRealtime && node
                  ? node.swapTotal
                    ? `Swap ${formatBytes(node.swapUsed)} / ${formatBytes(node.swapTotal)}`
                    : "Swap 无"
                  : historyCapabilities?.swap === false
                    ? "Swap 历史不可用"
                    : latestHistoryRecord && latestHistoryTotals && latestHistoryTotals.swapTotal > 0
                    ? `Swap ${formatBytes(latestHistoryRecord.swap)} / ${formatBytes(latestHistoryTotals.swapTotal)}`
                    : "Swap 无"
              }
              points={points}
              keys={MEMORY_KEYS}
              colors={MEMORY_COLORS}
              resolvedAppearance={resolvedAppearance}
              rangeHours={hours}
              unit="%"
              spanGaps={connectNulls}
              axisKind="percent"
              expanded={activeExpanded === "memory"}
              onToggleExpand={() => toggle("memory")}
              xRange={requestedXRange}
            />}
            {(!activeExpanded || activeExpanded === "disk") && <ChartCard
              icon={<HardDrive size={13} />}
              title="磁盘"
              uuid={uuid}
              value={
                isRealtime && node
                  ? `${formatBytes(node.diskUsed)} / ${formatBytes(node.diskTotal)}`
                  : latestHistoryRecord && latestHistoryTotals
                    ? `${formatBytes(latestHistoryRecord.disk)} / ${formatBytes(latestHistoryTotals.diskTotal)}`
                    : "—"
              }
              note="已用空间"
              points={points}
              keys={DISK_KEYS}
              colors={DISK_COLORS}
              resolvedAppearance={resolvedAppearance}
              rangeHours={hours}
              unit="%"
              spanGaps={connectNulls}
              axisKind="disk-percent"
              expanded={activeExpanded === "disk"}
              onToggleExpand={() => toggle("disk")}
              xRange={requestedXRange}
            />}
            {(!activeExpanded || activeExpanded === "network") && <ChartCard
              icon={<Network size={13} />}
              title="网络"
              uuid={uuid}
              value={
                isRealtime && node
                  ? `${formatTrafficRateLabel(node.netDown)} / ${formatTrafficRateLabel(node.netUp)}`
                  : latestHistoryRecord
                    ? `${formatTrafficRateLabel(latestHistoryRecord.net_in ?? 0)} / ${formatTrafficRateLabel(latestHistoryRecord.net_out ?? 0)}`
                    : "—"
              }
              note={historyCapabilities?.trafficTotals === false && !isRealtime
                ? "仅提供速率历史"
                : (
                  <span className="instance-overview-multi">
                    <span className="inline-flex items-center gap-1"><ArrowDown size={11} />{isRealtime && node ? formatBytes(node.trafficDown) : latestHistoryRecord ? formatBytes(latestHistoryRecord.net_total_down ?? 0) : "—"}</span>
                    <span className="inline-flex items-center gap-1"><ArrowUp size={11} />{isRealtime && node ? formatBytes(node.trafficUp) : latestHistoryRecord ? formatBytes(latestHistoryRecord.net_total_up ?? 0) : "—"}</span>
                  </span>
                )}
              points={points}
              keys={NETWORK_KEYS}
              colors={NETWORK_COLORS}
              resolvedAppearance={resolvedAppearance}
              rangeHours={hours}
              spanGaps={connectNulls}
              axisKind="network"
              axisSize={78}
              expanded={activeExpanded === "network"}
              onToggleExpand={() => toggle("network")}
              xRange={requestedXRange}
            />}
            {showConnections && (!activeExpanded || activeExpanded === "connections") && <ChartCard
              icon={<Workflow size={13} />}
              title="连接数"
              uuid={uuid}
              value={
                isRealtime && node
                  ? `TCP ${node.connectionsTcp} / UDP ${node.connectionsUdp}`
                  : latestHistoryRecord
                    ? `TCP ${Math.round(latestHistoryRecord.connections ?? 0)} / UDP ${Math.round(latestHistoryRecord.connections_udp ?? 0)}`
                    : "—"
              }
              note="连接"
              points={points}
              keys={CONNECTION_KEYS}
              colors={CONNECTION_COLORS}
              resolvedAppearance={resolvedAppearance}
              rangeHours={hours}
              spanGaps={connectNulls}
              axisKind="count"
              expanded={activeExpanded === "connections"}
              onToggleExpand={() => toggle("connections")}
              xRange={requestedXRange}
            />}
            {showProcess && (!activeExpanded || activeExpanded === "process") && <ChartCard
              icon={<Gauge size={13} />}
              title="进程"
              uuid={uuid}
              value={
                isRealtime && node
                  ? node.process.toString()
                  : latestHistoryRecord
                    ? Math.round(latestHistoryRecord.process ?? 0).toString()
                    : "—"
              }
              note={
                isRealtime && node
                  ? `负载 ${node.load1.toFixed(2)} | ${node.load5.toFixed(2)} | ${node.load15.toFixed(2)}`
                  : latestHistoryRecord
                    ? `负载 ${(latestHistoryRecord.load ?? 0).toFixed(2)}`
                    : "—"
              }
              points={points}
              keys={PROCESS_KEYS}
              colors={PROCESS_COLORS}
              resolvedAppearance={resolvedAppearance}
              rangeHours={hours}
              spanGaps={connectNulls}
              axisKind="count"
              expanded={activeExpanded === "process"}
              onToggleExpand={() => toggle("process")}
              xRange={requestedXRange}
            />}
          </div>
        );
      })()}
    </InstancePanel>
  );
}
