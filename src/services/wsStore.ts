import type { MonitorNode, NodeMetrics, TrafficTrendSample } from "@/types/models";
import { ApiRequestError, getNodes, hasFreshLiveSnapshot, subscribeLiveSnapshots } from "@/services/api";

type Listener = () => void;

interface State {
  metaByUuid: Record<string, MonitorNode>;
  metricsByUuid: Record<string, NodeMetrics>;
  trafficTrends: Record<string, NodeTrafficTrend>;
  order: string[];
  failureStreak: number;
}

export interface StoreStatusSnapshot {
  failureStreak: number;
  hydrated: boolean;
  nodeInfoError: boolean;
}

export interface HomeNodeSummary {
  uuid: string;
  group: string;
  country: string;
  public: boolean;
  sort: number;
  online: boolean | null;
  /** 账期流量（MonitorNode.month_tx / month_rx）。 */
  trafficUp: number;
  trafficDown: number;
  /** cf-vps-monitor 自然月流量扩展（仅用于首页顶栏汇总）。 */
  naturalMonthUp?: number;
  naturalMonthDown?: number;
  naturalMonthStart?: string;
  netUp: number;
  netDown: number;
}

export interface NodeOnlineSummary {
  uuid: string;
  online: boolean | null;
}

interface TrafficTrendSeries {
  buffer: TrafficTrendSample[];
  start: number;
  size: number;
  signature: string;
  snapshot: TrafficTrendSample[];
}

interface NodeTrafficTrend {
  up: TrafficTrendSeries;
  down: TrafficTrendSeries;
  snapshot: {
    up: TrafficTrendSample[];
    down: TrafficTrendSample[];
  };
}

const FALLBACK_REFRESH_INTERVAL_MS = 2_000;
const SCROLL_IDLE_DELAY_MS = 160;
const TRAFFIC_TREND_SAMPLE_COUNT = 18;
const EMPTY_TRAFFIC_TREND_SAMPLE: TrafficTrendSample = {
  value: 0,
  level: 0.25,
  opacity: 0.52,
};
const EMPTY_TRAFFIC_TREND_SNAPSHOT = Array.from(
  { length: TRAFFIC_TREND_SAMPLE_COUNT },
  () => EMPTY_TRAFFIC_TREND_SAMPLE,
);
const EMPTY_TRAFFIC_TREND_SERIES: TrafficTrendSeries = {
  buffer: [],
  start: 0,
  size: 0,
  signature: "",
  snapshot: EMPTY_TRAFFIC_TREND_SNAPSHOT,
};
const EMPTY_NODE_TRAFFIC_TREND_SNAPSHOT = {
  up: EMPTY_TRAFFIC_TREND_SNAPSHOT,
  down: EMPTY_TRAFFIC_TREND_SNAPSHOT,
};
const EMPTY_TRAFFIC_TREND: NodeTrafficTrend = {
  up: EMPTY_TRAFFIC_TREND_SERIES,
  down: EMPTY_TRAFFIC_TREND_SERIES,
  snapshot: EMPTY_NODE_TRAFFIC_TREND_SNAPSHOT,
};

function emptyState(): State {
  return {
    metaByUuid: {},
    metricsByUuid: {},
    trafficTrends: {},
    order: [],
    failureStreak: 0,
  };
}

function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function asOptionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

// 账期流量直接跟随后端计数器下降；0 视为本帧缺样，避免局部帧闪零。
export function resolveTrafficTotal(previous: number, raw: number): number {
  return Number.isFinite(raw) && raw > 0 ? raw : previous;
}

// 自然月流量在月初可能真实为 0，仅在字段缺失（非有限数字）时沿用旧值。
export function resolveNaturalMonthTotal(
  previous: number | undefined,
  raw: number | undefined,
): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : previous;
}

function toTimestamp(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value > 1_000_000_000_000 ? value : value * 1000;
}

/** 直接从 Monitor 原生节点对象派生展示指标（无 Komari 投影层）。 */
export function deriveNodeMetrics(
  node: MonitorNode,
  previous?: NodeMetrics,
): NodeMetrics {
  const m = node.metrics;
  const online = Boolean(node.online);
  const rawMonthTx = asNumber(node.month_tx, asNumber(m?.month_tx));
  const rawMonthRx = asNumber(node.month_rx, asNumber(m?.month_rx));
  const trafficUp = resolveTrafficTotal(previous?.trafficUp ?? 0, rawMonthTx);
  const trafficDown = resolveTrafficTotal(previous?.trafficDown ?? 0, rawMonthRx);
  const naturalMonthUp = resolveNaturalMonthTotal(
    previous?.naturalMonthUp,
    asOptionalFiniteNumber(node.natural_month_tx),
  );
  const naturalMonthDown = resolveNaturalMonthTotal(
    previous?.naturalMonthDown,
    asOptionalFiniteNumber(node.natural_month_rx),
  );
  const naturalMonthStart =
    typeof node.natural_month_start === "string" && node.natural_month_start
      ? node.natural_month_start
      : previous?.naturalMonthStart;

  if (!online || !m) {
    const updatedAt = toTimestamp(node.last_seen);
    return {
      online: false,
      cpuPct: 0,
      ramUsed: 0,
      ramTotal: asNumber(node.mem_total),
      ramPct: 0,
      swapUsed: 0,
      swapTotal: asNumber(node.swap_total),
      diskUsed: 0,
      diskTotal: asNumber(node.disk_total),
      diskPct: 0,
      netUp: 0,
      netDown: 0,
      trafficUp,
      trafficDown,
      naturalMonthUp,
      naturalMonthDown,
      naturalMonthStart,
      uptime: 0,
      load1: 0,
      load5: 0,
      load15: 0,
      process: 0,
      connectionsTcp: 0,
      connectionsUdp: 0,
      updatedAt: updatedAt > 0 ? updatedAt : (previous?.updatedAt ?? 0),
    };
  }

  const load = Array.isArray(m.load) ? m.load : [];
  const ramTotal = asNumber(m.mem_total, asNumber(node.mem_total));
  const ramUsed = asNumber(m.mem_used);
  const swapTotal = asNumber(m.swap_total, asNumber(node.swap_total));
  const swapUsed = asNumber(m.swap_used);
  const diskTotal = asNumber(m.disk_total, asNumber(node.disk_total));
  const diskUsed = asNumber(m.disk_used);
  const updatedAt = toTimestamp(node.last_seen) || Date.now();

  return {
    online: true,
    cpuPct: asNumber(m.cpu),
    ramUsed,
    ramTotal,
    ramPct: ramTotal > 0 ? (ramUsed / ramTotal) * 100 : 0,
    swapUsed,
    swapTotal,
    diskUsed,
    diskTotal,
    diskPct: diskTotal > 0 ? (diskUsed / diskTotal) * 100 : 0,
    netUp: asNumber(m.net_tx),
    netDown: asNumber(m.net_rx),
    trafficUp,
    trafficDown,
    naturalMonthUp,
    naturalMonthDown,
    naturalMonthStart,
    uptime: asNumber(m.uptime),
    load1: asNumber(load[0]),
    load5: asNumber(load[1]),
    load15: asNumber(load[2]),
    process: asNumber(m.procs),
    connectionsTcp: asNumber(m.tcp),
    connectionsUdp: asNumber(m.udp),
    updatedAt,
  };
}

function shallowEqualMetrics(a: NodeMetrics, b: NodeMetrics) {
  return (
    a.online === b.online &&
    a.cpuPct === b.cpuPct &&
    a.ramUsed === b.ramUsed &&
    a.ramTotal === b.ramTotal &&
    a.ramPct === b.ramPct &&
    a.swapUsed === b.swapUsed &&
    a.swapTotal === b.swapTotal &&
    a.diskUsed === b.diskUsed &&
    a.diskTotal === b.diskTotal &&
    a.diskPct === b.diskPct &&
    a.netUp === b.netUp &&
    a.netDown === b.netDown &&
    a.trafficUp === b.trafficUp &&
    a.trafficDown === b.trafficDown &&
    a.naturalMonthUp === b.naturalMonthUp &&
    a.naturalMonthDown === b.naturalMonthDown &&
    a.naturalMonthStart === b.naturalMonthStart &&
    a.uptime === b.uptime &&
    a.load1 === b.load1 &&
    a.load5 === b.load5 &&
    a.load15 === b.load15 &&
    a.process === b.process &&
    a.connectionsTcp === b.connectionsTcp &&
    a.connectionsUdp === b.connectionsUdp &&
    a.updatedAt === b.updatedAt
  );
}

function shallowEqualMonitorNode(a: MonitorNode, b: MonitorNode) {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.group === b.group &&
    a.country === b.country &&
    a.public === b.public &&
    a.cpu_name === b.cpu_name &&
    a.cpu_cores === b.cpu_cores &&
    a.arch === b.arch &&
    a.virt === b.virt &&
    a.os === b.os &&
    a.kernel === b.kernel &&
    a.mem_total === b.mem_total &&
    a.swap_total === b.swap_total &&
    a.disk_total === b.disk_total &&
    a.sort === b.sort &&
    a.price === b.price &&
    a.billing_cycle === b.billing_cycle &&
    a.currency === b.currency &&
    a.expires_at === b.expires_at &&
    a.public_remark === b.public_remark &&
    a.traffic_limit === b.traffic_limit &&
    a.traffic_mode === b.traffic_mode &&
    a.traffic_reset_day === b.traffic_reset_day &&
    a.month_start === b.month_start &&
    a.natural_month_start === b.natural_month_start
    // last_seen / metrics / 流量计数在 NodeMetrics 中单独比较，避免元数据订阅无效重渲染。
  );
}

function materializeTrafficTrendSnapshot(
  buffer: TrafficTrendSample[],
  start: number,
  size: number,
) {
  if (size <= 0) return EMPTY_TRAFFIC_TREND_SNAPSHOT;

  const snapshot = new Array<TrafficTrendSample>(TRAFFIC_TREND_SAMPLE_COUNT);
  const padding = TRAFFIC_TREND_SAMPLE_COUNT - size;

  for (let i = 0; i < padding; i++) {
    snapshot[i] = EMPTY_TRAFFIC_TREND_SAMPLE;
  }

  for (let i = 0; i < size; i++) {
    snapshot[padding + i] = buffer[(start + i) % TRAFFIC_TREND_SAMPLE_COUNT]!;
  }

  return snapshot;
}

function updateTrafficTrendSeries(
  prevSeries: TrafficTrendSeries,
  value: number,
  updatedAt: number,
  online: boolean | null,
) {
  if (online === false) {
    if (!prevSeries.signature && prevSeries.size === 0) {
      return { series: prevSeries, changed: false };
    }
    return { series: EMPTY_TRAFFIC_TREND_SERIES, changed: true };
  }

  const safeValue = Number.isFinite(value) && value > 0 ? value : 0;
  const signature = `${updatedAt || 0}:${safeValue}`;
  if (signature === prevSeries.signature) {
    return { series: prevSeries, changed: false };
  }

  let visibleMax = safeValue > 0 ? safeValue : 1;
  for (let i = 0; i < prevSeries.size; i++) {
    const sample = prevSeries.buffer[(prevSeries.start + i) % TRAFFIC_TREND_SAMPLE_COUNT];
    if (sample && sample.value > visibleMax) {
      visibleMax = sample.value;
    }
  }

  const level = safeValue > 0 ? Math.max(0.2, Math.min(1, safeValue / visibleMax)) : 0.25;
  const nextSample: TrafficTrendSample = {
    value: safeValue,
    level,
    opacity: safeValue > 0 ? 0.4 + level * 0.48 : 0.52,
  };

  const buffer = new Array<TrafficTrendSample>(TRAFFIC_TREND_SAMPLE_COUNT);
  const nextSize =
    prevSeries.size < TRAFFIC_TREND_SAMPLE_COUNT
      ? prevSeries.size + 1
      : TRAFFIC_TREND_SAMPLE_COUNT;
  const nextStart =
    prevSeries.size < TRAFFIC_TREND_SAMPLE_COUNT
      ? prevSeries.start
      : (prevSeries.start + 1) % TRAFFIC_TREND_SAMPLE_COUNT;
  const insertIndex =
    prevSeries.size < TRAFFIC_TREND_SAMPLE_COUNT
      ? (prevSeries.start + prevSeries.size) % TRAFFIC_TREND_SAMPLE_COUNT
      : prevSeries.start;

  if (prevSeries.size > 0) {
    for (let i = 0; i < prevSeries.size; i++) {
      buffer[(prevSeries.start + i) % TRAFFIC_TREND_SAMPLE_COUNT] =
        prevSeries.buffer[(prevSeries.start + i) % TRAFFIC_TREND_SAMPLE_COUNT]!;
    }
  }
  buffer[insertIndex] = nextSample;

  return {
    series: {
      buffer,
      start: nextStart,
      size: nextSize,
      signature,
      snapshot: materializeTrafficTrendSnapshot(buffer, nextStart, nextSize),
    },
    changed: true,
  };
}

let state: State = emptyState();
const visibleNodeListeners = new Set<Listener>();
const allNodesListeners = new Set<Listener>();
const homeNodeSummaryListeners = new Set<Listener>();
const nodeOnlineSummaryListeners = new Set<Listener>();
const storeStatusListeners = new Set<Listener>();
const nodeMetaListeners = new Map<string, Set<Listener>>();
const nodeMetricsListeners = new Map<string, Set<Listener>>();
const trafficTrendListeners = new Map<string, Set<Listener>>();
let storeVersion = 0;
let visibleNodeUuidsSnapshot: string[] = [];
let visibleNodeUuidsSnapshotVersion = -1;
let visibleNodeUuidsWithHiddenSnapshot: string[] = [];
let visibleNodeUuidsWithHiddenSnapshotVersion = -1;
let allNodeMetaSnapshot: MonitorNode[] = [];
let allNodeMetaSnapshotVersion = -1;
let homeNodeSummariesSnapshot: HomeNodeSummary[] = [];
let homeNodeSummariesSnapshotVersion = -1;
let nodeOnlineSummariesSnapshot: NodeOnlineSummary[] = [];
let nodeOnlineSummariesSnapshotVersion = -1;
let nodeOnlineSummariesVersion = 0;
let storeStatusSnapshot: StoreStatusSnapshot = {
  failureStreak: 0,
  hydrated: false,
  nodeInfoError: false,
};
let scrollIdleTimer: number | null = null;
let scrollTrackingStarted = false;
let scrollActive = false;
let refreshDeferredWhileScrolling = false;

interface CommitTouches {
  meta?: Iterable<string>;
  metrics?: Iterable<string>;
  trafficTrends?: Iterable<string>;
  nodeList?: boolean;
  allNodes?: boolean;
  storeStatus?: boolean;
}

function emitListeners(listeners: Iterable<Listener>) {
  for (const listener of listeners) listener();
}

function emitMappedListeners(
  listenersByKey: Map<string, Set<Listener>>,
  keys: Iterable<string>,
) {
  for (const key of keys) {
    const listeners = listenersByKey.get(key);
    if (listeners) emitListeners(listeners);
  }
}

function hasAny(items: Iterable<string> | undefined): boolean {
  if (!items) return false;
  return !items[Symbol.iterator]().next().done;
}

function commit(next: State, touches: CommitTouches = {}) {
  const previous = state;
  const onlineTouched =
    Boolean(touches.nodeList) ||
    (touches.metrics
      ? Array.from(touches.metrics).some(
          (uuid) =>
            (previous.metricsByUuid[uuid]?.online ?? null) !==
            (next.metricsByUuid[uuid]?.online ?? null),
        )
      : false);
  state = next;
  storeVersion += 1;
  const homeTouched =
    Boolean(touches.nodeList || touches.allNodes) ||
    hasAny(touches.meta) ||
    hasAny(touches.metrics);

  if (touches.nodeList) emitListeners(visibleNodeListeners);
  if (touches.allNodes) emitListeners(allNodesListeners);
  if (homeTouched) emitListeners(homeNodeSummaryListeners);
  if (onlineTouched) {
    nodeOnlineSummariesVersion += 1;
    emitListeners(nodeOnlineSummaryListeners);
  }
  if (touches.storeStatus) emitListeners(storeStatusListeners);
  if (touches.meta) emitMappedListeners(nodeMetaListeners, touches.meta);
  if (touches.metrics) emitMappedListeners(nodeMetricsListeners, touches.metrics);
  if (touches.trafficTrends) emitMappedListeners(trafficTrendListeners, touches.trafficTrends);
}

function markScrollActivity() {
  scrollActive = true;
  if (scrollIdleTimer != null) {
    window.clearTimeout(scrollIdleTimer);
  }
  scrollIdleTimer = window.setTimeout(() => {
    scrollIdleTimer = null;
    scrollActive = false;
    if (refreshDeferredWhileScrolling) {
      refreshDeferredWhileScrolling = false;
      requestSnapshotRefresh();
    }
  }, SCROLL_IDLE_DELAY_MS);
}

function ensureScrollTrackingStarted() {
  if (scrollTrackingStarted) return;
  scrollTrackingStarted = true;
  window.addEventListener("scroll", markScrollActivity, { passive: true });
}

let hydrated = false;
let nodeInfoError = false;
let unauthorized = false;
let syncPromise: Promise<void> | null = null;
let syncController: AbortController | null = null;

function sortNodes(nodes: MonitorNode[]) {
  return [...nodes].sort((left, right) => (left.sort ?? 0) - (right.sort ?? 0));
}

function applyMonitorNodes(rawNodes: MonitorNode[]) {
  const nodes = sortNodes(rawNodes);
  const order = nodes.map((node) => String(node.id));
  const touchedMeta = new Set<string>();
  const touchedMetrics = new Set<string>();
  const touchedTrafficTrends = new Set<string>();
  const previousUuids = new Set(state.order);
  const nextUuids = new Set(order);
  const orderChanged =
    order.length !== state.order.length ||
    order.some((uuid, index) => uuid !== state.order[index]);
  const metaByUuid: Record<string, MonitorNode> = {};
  const metricsByUuid: Record<string, NodeMetrics> = {};
  const trafficTrends: Record<string, NodeTrafficTrend> = {};

  for (const node of nodes) {
    const uuid = String(node.id);
    const prevMeta = state.metaByUuid[uuid];
    const metaUnchanged = prevMeta != null && shallowEqualMonitorNode(prevMeta, node);
    metaByUuid[uuid] = metaUnchanged ? prevMeta : node;
    if (!metaUnchanged) touchedMeta.add(uuid);

    const prevMetrics = state.metricsByUuid[uuid];
    const nextMetrics = deriveNodeMetrics(node, prevMetrics);
    const metricsUnchanged =
      prevMetrics != null && shallowEqualMetrics(prevMetrics, nextMetrics);
    metricsByUuid[uuid] = metricsUnchanged ? prevMetrics : nextMetrics;
    if (!metricsUnchanged) touchedMetrics.add(uuid);

    const prevTrend = state.trafficTrends[uuid] ?? EMPTY_TRAFFIC_TREND;
    const nextUp = updateTrafficTrendSeries(
      prevTrend.up,
      nextMetrics.netUp,
      nextMetrics.updatedAt,
      nextMetrics.online,
    );
    const nextDown = updateTrafficTrendSeries(
      prevTrend.down,
      nextMetrics.netDown,
      nextMetrics.updatedAt,
      nextMetrics.online,
    );
    if (nextUp.changed || nextDown.changed) {
      trafficTrends[uuid] = {
        up: nextUp.series,
        down: nextDown.series,
        snapshot: {
          up: nextUp.series.snapshot,
          down: nextDown.series.snapshot,
        },
      };
      touchedTrafficTrends.add(uuid);
    } else {
      trafficTrends[uuid] = prevTrend;
    }
  }

  for (const uuid of previousUuids) {
    if (!nextUuids.has(uuid)) {
      touchedMeta.add(uuid);
      touchedMetrics.add(uuid);
    }
  }

  const nodeListChanged =
    orderChanged ||
    [...touchedMeta].some((uuid) => {
      const prev = state.metaByUuid[uuid];
      const next = metaByUuid[uuid];
      return Boolean(prev?.public === false) !== Boolean(next?.public === false);
    });

  const storeStatusChanged = !hydrated || nodeInfoError || state.failureStreak > 0;
  hydrated = true;
  nodeInfoError = false;
  if (
    orderChanged ||
    touchedMeta.size > 0 ||
    touchedMetrics.size > 0 ||
    touchedTrafficTrends.size > 0 ||
    storeStatusChanged
  ) {
    commit(
      {
        ...state,
        order,
        metaByUuid,
        metricsByUuid,
        trafficTrends,
        failureStreak: 0,
      },
      {
        meta: touchedMeta,
        metrics: touchedMetrics,
        trafficTrends: touchedTrafficTrends,
        nodeList: nodeListChanged,
        allNodes: orderChanged || touchedMeta.size > 0,
        storeStatus: storeStatusChanged,
      },
    );
  }
}

// 连续失败时按 tick 数指数退避(2s→4s→…→30s),避免后端不可用期间每 2 秒打注定失败的请求。
const BOOTSTRAP_MAX_BACKOFF_TICKS = 15;
let bootstrapBackoffTicks = 0;
let bootstrapSkipTicks = 0;

function syncNodes() {
  if (unauthorized || hasFreshLiveSnapshot()) return Promise.resolve();
  syncPromise ??= performNodesSync().finally(() => {
    syncPromise = null;
  });
  return syncPromise;
}

async function performNodesSync() {
  const controller = new AbortController();
  syncController = controller;
  try {
    const nodes = await getNodes({ signal: controller.signal });
    if (controller.signal.aborted) return;
    applyMonitorNodes(nodes);
    bootstrapBackoffTicks = 0;
    bootstrapSkipTicks = 0;
  } catch (error) {
    if (controller.signal.aborted) return;
    if (error instanceof ApiRequestError && error.status === 401) {
      unauthorized = true;
      bootstrapBackoffTicks = 0;
      bootstrapSkipTicks = 0;
      stopRefreshTimers();
      return;
    }
    bootstrapBackoffTicks = Math.min(
      bootstrapBackoffTicks > 0 ? bootstrapBackoffTicks * 2 : 1,
      BOOTSTRAP_MAX_BACKOFF_TICKS,
    );
    bootstrapSkipTicks = bootstrapBackoffTicks;
    if (!hydrated) {
      if (!nodeInfoError) {
        nodeInfoError = true;
        commit({ ...state, failureStreak: state.failureStreak + 1 }, { storeStatus: true });
      }
    } else {
      commit({ ...state, failureStreak: state.failureStreak + 1 }, { storeStatus: true });
    }
    throw error;
  } finally {
    if (syncController === controller) syncController = null;
  }
}

async function bootstrap() {
  if (hasFreshLiveSnapshot()) return;
  await syncNodes().catch(() => {});
}

let started = false;
let retainCount = 0;
let stopTimer: number | null = null;
let fallbackTimer: number | null = null;
let unsubscribeLiveSnapshots: (() => void) | null = null;
let pendingLiveSnapshot: MonitorNode[] | null = null;
let visibilityListenerInstalled = false;

function requestSnapshotRefresh() {
  if (!started || (typeof document !== "undefined" && document.hidden)) return;
  if (scrollActive) {
    refreshDeferredWhileScrolling = true;
    return;
  }
  const nodes = pendingLiveSnapshot;
  pendingLiveSnapshot = null;
  if (!nodes) {
    if (!hasFreshLiveSnapshot()) void syncNodes().catch(() => {});
    return;
  }
  // WS 推送本身包含完整 MonitorNode（元数据 + 实时指标），直接取消进行中的 HTTP 回退请求。
  syncController?.abort();
  applyMonitorNodes(nodes);
}

function ensureStarted() {
  if (started) return;
  started = true;
  unsubscribeLiveSnapshots = subscribeLiveSnapshots((nodes) => {
    pendingLiveSnapshot = nodes;
    requestSnapshotRefresh();
  });

  ensureScrollTrackingStarted();
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleStoreVisibilityChange);
    visibilityListenerInstalled = true;
  }
  if (typeof document === "undefined" || !document.hidden) {
    void bootstrap();
    startRefreshTimers();
  }
}

function startRefreshTimers() {
  if (!started || (typeof document !== "undefined" && document.hidden)) return;
  // 只要 /api/ws 连接正常且快照新鲜，绝不定时发 HTTP /api/nodes；仅在 WS 断开或过期时回退。
  if (fallbackTimer == null) {
    fallbackTimer = window.setInterval(() => {
      if (unauthorized || hasFreshLiveSnapshot()) return;
      if (bootstrapSkipTicks > 0) {
        bootstrapSkipTicks -= 1;
        return;
      }
      void syncNodes().catch(() => {});
    }, FALLBACK_REFRESH_INTERVAL_MS);
  }
}

function stopRefreshTimers() {
  if (fallbackTimer != null) {
    window.clearInterval(fallbackTimer);
    fallbackTimer = null;
  }
  syncController?.abort();
  if (scrollIdleTimer != null) {
    window.clearTimeout(scrollIdleTimer);
    scrollIdleTimer = null;
  }
  scrollActive = false;
  refreshDeferredWhileScrolling = false;
}

function handleStoreVisibilityChange() {
  if (!started) return;
  if (document.hidden) {
    stopRefreshTimers();
    return;
  }
  startRefreshTimers();
  // 返回前台时仅在 WS 未恢复新鲜快照时发起一次回退拉取。
  void Promise.resolve(syncPromise).catch(() => {}).finally(() => {
    if (started && !document.hidden && !hasFreshLiveSnapshot()) {
      void bootstrap();
    }
  });
}

export function retainStore() {
  if (stopTimer != null) {
    window.clearTimeout(stopTimer);
    stopTimer = null;
  }
  retainCount += 1;
  ensureStarted();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    retainCount = Math.max(0, retainCount - 1);
    if (retainCount === 0 && stopTimer == null) {
      stopTimer = window.setTimeout(() => {
        stopTimer = null;
        if (retainCount === 0) stopStore();
      }, 0);
    }
  };
}

function stopStore() {
  if (visibilityListenerInstalled && typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", handleStoreVisibilityChange);
    visibilityListenerInstalled = false;
  }
  unsubscribeLiveSnapshots?.();
  unsubscribeLiveSnapshots = null;
  pendingLiveSnapshot = null;
  if (stopTimer != null) {
    window.clearTimeout(stopTimer);
    stopTimer = null;
  }
  syncController?.abort();
  syncController = null;
  stopRefreshTimers();
  if (scrollTrackingStarted) {
    window.removeEventListener("scroll", markScrollActivity);
    scrollTrackingStarted = false;
  }
  scrollActive = false;
  refreshDeferredWhileScrolling = false;
  hydrated = false;
  nodeInfoError = false;
  unauthorized = false;
  started = false;
  bootstrapBackoffTicks = 0;
  bootstrapSkipTicks = 0;
}

function subscribeSet(listeners: Set<Listener>, listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function subscribeVisibleNodeUuids(listener: Listener): () => void {
  return subscribeSet(visibleNodeListeners, listener);
}

export function subscribeAllNodes(listener: Listener): () => void {
  return subscribeSet(allNodesListeners, listener);
}

export function subscribeHomeNodeSummaries(listener: Listener): () => void {
  return subscribeSet(homeNodeSummaryListeners, listener);
}

export function subscribeNodeOnlineSummaries(listener: Listener): () => void {
  return subscribeSet(nodeOnlineSummaryListeners, listener);
}

export function subscribeStoreStatus(listener: Listener): () => void {
  return subscribeSet(storeStatusListeners, listener);
}

export function subscribeToNodeMeta(uuid: string, listener: Listener): () => void {
  return subscribeByKey(nodeMetaListeners, uuid, listener);
}

export function subscribeToNodeMetrics(uuid: string, listener: Listener): () => void {
  return subscribeByKey(nodeMetricsListeners, uuid, listener);
}

export function subscribeToNodeTrafficTrend(uuid: string, listener: Listener): () => void {
  return subscribeByKey(trafficTrendListeners, uuid, listener);
}

function subscribeByKey(
  listenersByKey: Map<string, Set<Listener>>,
  key: string,
  listener: Listener,
): () => void {
  let listeners = listenersByKey.get(key);
  if (!listeners) {
    listeners = new Set();
    listenersByKey.set(key, listeners);
  }
  listeners.add(listener);

  return () => {
    listeners?.delete(listener);
    if (listeners && listeners.size === 0) {
      listenersByKey.delete(key);
    }
  };
}

export function getStoreStatusSnapshot(): StoreStatusSnapshot {
  if (
    storeStatusSnapshot.failureStreak === state.failureStreak &&
    storeStatusSnapshot.hydrated === hydrated &&
    storeStatusSnapshot.nodeInfoError === nodeInfoError
  ) {
    return storeStatusSnapshot;
  }
  storeStatusSnapshot = {
    failureStreak: state.failureStreak,
    hydrated,
    nodeInfoError,
  };
  return storeStatusSnapshot;
}

export function getNodeMetaSnapshot(uuid: string): MonitorNode | undefined {
  return state.metaByUuid[uuid];
}

export function getNodeMetricsSnapshot(uuid: string): NodeMetrics | undefined {
  return state.metricsByUuid[uuid];
}

export function getNodeTrafficTrendSnapshot(uuid: string): {
  up: TrafficTrendSample[];
  down: TrafficTrendSample[];
} {
  const trend = state.trafficTrends[uuid] ?? EMPTY_TRAFFIC_TREND;
  return trend.snapshot;
}

export function getVisibleNodeUuidsSnapshot(includeHidden = false): string[] {
  if (includeHidden) {
    if (visibleNodeUuidsWithHiddenSnapshotVersion === storeVersion) {
      return visibleNodeUuidsWithHiddenSnapshot;
    }
  } else if (visibleNodeUuidsSnapshotVersion === storeVersion) {
    return visibleNodeUuidsSnapshot;
  }

  const next = state.order.filter((uuid) => {
    const node = state.metaByUuid[uuid];
    return Boolean(node) && (includeHidden || node.public !== false);
  });

  const previous = includeHidden
    ? visibleNodeUuidsWithHiddenSnapshot
    : visibleNodeUuidsSnapshot;
  const value =
    next.length === previous.length && next.every((uuid, index) => uuid === previous[index])
      ? previous
      : next;

  if (includeHidden) {
    visibleNodeUuidsWithHiddenSnapshot = value;
    visibleNodeUuidsWithHiddenSnapshotVersion = storeVersion;
  } else {
    visibleNodeUuidsSnapshot = value;
    visibleNodeUuidsSnapshotVersion = storeVersion;
  }
  return value;
}

export function getAllNodeMetaSnapshot(): MonitorNode[] {
  if (allNodeMetaSnapshotVersion === storeVersion) return allNodeMetaSnapshot;

  const next = state.order
    .map((uuid) => state.metaByUuid[uuid])
    .filter((node): node is MonitorNode => Boolean(node));

  if (
    !(
      next.length === allNodeMetaSnapshot.length &&
      next.every((node, index) => node === allNodeMetaSnapshot[index])
    )
  ) {
    allNodeMetaSnapshot = next;
  }
  allNodeMetaSnapshotVersion = storeVersion;
  return allNodeMetaSnapshot;
}

export function getHomeNodeSummariesSnapshot(): HomeNodeSummary[] {
  if (homeNodeSummariesSnapshotVersion === storeVersion) return homeNodeSummariesSnapshot;

  const next = state.order
    .map((uuid): HomeNodeSummary | null => {
      const meta = state.metaByUuid[uuid];
      if (!meta) return null;
      const metrics = state.metricsByUuid[uuid];
      return {
        uuid,
        group: String(meta.group || "").trim(),
        country: String(meta.country || "").trim(),
        public: meta.public !== false,
        sort: meta.sort ?? 0,
        online: metrics?.online ?? null,
        trafficUp: metrics?.trafficUp ?? 0,
        trafficDown: metrics?.trafficDown ?? 0,
        naturalMonthUp: metrics?.naturalMonthUp,
        naturalMonthDown: metrics?.naturalMonthDown,
        naturalMonthStart: metrics?.naturalMonthStart,
        netUp: metrics?.netUp ?? 0,
        netDown: metrics?.netDown ?? 0,
      };
    })
    .filter((item): item is HomeNodeSummary => Boolean(item));

  if (
    next.length === homeNodeSummariesSnapshot.length &&
    next.every((item, index) => {
      const prev = homeNodeSummariesSnapshot[index];
      return (
        prev &&
        prev.uuid === item.uuid &&
        prev.group === item.group &&
        prev.country === item.country &&
        prev.public === item.public &&
        prev.sort === item.sort &&
        prev.online === item.online &&
        prev.trafficUp === item.trafficUp &&
        prev.trafficDown === item.trafficDown &&
        prev.naturalMonthUp === item.naturalMonthUp &&
        prev.naturalMonthDown === item.naturalMonthDown &&
        prev.naturalMonthStart === item.naturalMonthStart &&
        prev.netUp === item.netUp &&
        prev.netDown === item.netDown
      );
    })
  ) {
    homeNodeSummariesSnapshotVersion = storeVersion;
    return homeNodeSummariesSnapshot;
  }

  homeNodeSummariesSnapshot = next;
  homeNodeSummariesSnapshotVersion = storeVersion;
  return homeNodeSummariesSnapshot;
}

export function getNodeOnlineSummariesSnapshot(): NodeOnlineSummary[] {
  if (nodeOnlineSummariesSnapshotVersion === nodeOnlineSummariesVersion) {
    return nodeOnlineSummariesSnapshot;
  }

  const next = state.order
    .filter((uuid) => Boolean(state.metaByUuid[uuid]))
    .map((uuid) => ({
      uuid,
      online: state.metricsByUuid[uuid]?.online ?? null,
    }));

  if (
    !(
      next.length === nodeOnlineSummariesSnapshot.length &&
      next.every((item, index) => {
        const previous = nodeOnlineSummariesSnapshot[index];
        return (
          previous?.uuid === item.uuid &&
          previous.online === item.online
        );
      })
    )
  ) {
    nodeOnlineSummariesSnapshot = next;
  }
  nodeOnlineSummariesSnapshotVersion = nodeOnlineSummariesVersion;
  return nodeOnlineSummariesSnapshot;
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    stopStore();
  });
}
