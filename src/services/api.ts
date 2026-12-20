import { DEFAULT_HISTORY_CHART_POINTS, normalizeHistoryChartPoints } from "@/utils/themeSettings";
import type {
  AdminClient,
  LoadRecord,
  LoadRecordsResponse,
  Me,
  MonitorMeResponse,
  MonitorMetrics,
  MonitorNode,
  PingOverviewItem,
  PingRecord,
  PingRecordsResponse,
  PingTask,
  PingTaskStats,
  PublicConfig,
} from "@/types/models";

export type { MonitorMeResponse, MonitorMetrics, MonitorNode };
import { fetchWithTimeout, withTimeoutSignal } from "@/utils/abort";

const DEFAULT_API_TIMEOUT_MS = 12_000;
const DEV_MOCK_SESSION_KEY = "monitor-luminaplus:dev-mock";
const THEME_SHORT = "LuminaPlus";
const PRELOAD_GLOBAL_KEY = "__LUMINAPLUS_PRELOAD__";

interface PreloadWindow extends Window {
  __LUMINAPLUS_PRELOAD__?: Record<string, unknown>;
}

interface ApiCallOptions {
  signal?: AbortSignal;
  timeout?: number;
  points?: number;
}

let historyRequestPoints = DEFAULT_HISTORY_CHART_POINTS;

export function setHistoryRequestPoints(value: unknown) {
  historyRequestPoints = normalizeHistoryChartPoints(value);
}

interface LoadRecordsOptions extends ApiCallOptions {
  skipMetricQuery?: boolean;
}

interface MonitorMetricPoint {
  ts: number;
  cpu?: number;
  mem_used?: number;
  disk_used?: number;
  net_rx?: number;
  net_tx?: number;
  /** 桶内最高网速(hub 1.3.1+)。 */
  net_rx_max?: number;
  net_tx_max?: number;
  /** 以下四项 hub 1.4.1 起才返回;旧版 hub 缺席时主题仍只显示实时值。 */
  swap_used?: number;
  tcp?: number;
  udp?: number;
  procs?: number;
}

interface MonitorPingPoint {
  task_id: number;
  ts: number;
  latency: number | null;
  loss?: number;
}

interface MonitorHistory {
  metrics?: MonitorMetricPoint[];
  ping?: MonitorPingPoint[];
  probes?: Record<string, string>;
  loss?: Record<string, number>;
  /** 每个点覆盖的秒数(hub 1.3.2+);旧版 hub 缺席时从相邻时间戳推算。 */
  step?: number;
}

interface PingOverviewResponse {
  records: PingRecord[];
  tasks: PingTask[];
  taskAssignmentsKnown?: boolean;
  /** 请求失败的节点不参与任务分配判断，首页保留它们上次成功的结果。 */
  failedEntityIds?: string[];
  successfulEntityIds?: string[];
  rangeStartMs?: number;
  rangeEndMs?: number;
  intervalSeconds?: number;
  stats?: PingTaskStats[];
  /** 每个节点各自的窗口丢包率(节点 uuid → 任务 id → 百分比)。 */
  clientWindowLoss?: Record<string, Record<number, number>>;
}

export class ApiRequestError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly path: string,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

export class MetricApiUnavailableError extends Error {
  constructor() {
    super("Metric API is unavailable on this server");
    this.name = "MetricApiUnavailableError";
  }
}

const warned = new Set<string>();
export function warnDegradedOnce(key: string, message: string) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[LuminaPlus] ${message}`);
}

function number(value: unknown, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function string(value: unknown) {
  return typeof value === "string" ? value : "";
}

function takePreloadedResponse(path: string): Promise<Response> | undefined {
  if (typeof window === "undefined") return undefined;
  const store = (window as PreloadWindow)[PRELOAD_GLOBAL_KEY];
  if (!store || typeof store !== "object") return undefined;
  const preloaded = store[path];
  if (!preloaded || typeof (preloaded as PromiseLike<unknown>).then !== "function") return undefined;
  // 预取只服务首屏第一次请求，失败或取消后也不能留给后续请求复用。
  delete store[path];
  return preloaded as Promise<Response>;
}

function awaitPreloadedResponse(
  preloaded: Promise<Response>,
  options?: ApiCallOptions,
): Promise<Response> {
  return withTimeoutSignal(
    (signal) =>
      new Promise<Response>((resolve, reject) => {
        let settled = false;
        const finish = (callback: () => void) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          callback();
        };
        const onAbort = () => {
          const reason = signal.reason ?? new DOMException("Aborted", "AbortError");
          finish(() => reject(reason));
        };
        preloaded.then(
          (response) => finish(() => resolve(response)),
          (error: unknown) => finish(() => reject(error)),
        );
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }),
    options?.timeout ?? DEFAULT_API_TIMEOUT_MS,
    options?.signal,
  );
}

async function readJsonResponse<T>(response: Response, path: string): Promise<T> {
  if (!response.ok) {
    const detail = (await response.text()).trim();
    throw new ApiRequestError(detail || `Request failed: ${response.status}`, response.status, path);
  }
  return response.json() as Promise<T>;
}

interface JsonRequestResult<T> {
  data: T;
  preloaded: boolean;
}

async function requestJsonResult<T>(
  path: string,
  options?: ApiCallOptions,
): Promise<JsonRequestResult<T>> {
  const preloaded = takePreloadedResponse(path);
  const response = preloaded
    ? await awaitPreloadedResponse(preloaded, options)
    : await fetchWithTimeout(
        path,
        { credentials: "include", headers: { Accept: "application/json" } },
        options?.timeout ?? DEFAULT_API_TIMEOUT_MS,
        options?.signal,
      );
  return { data: await readJsonResponse<T>(response, path), preloaded: preloaded !== undefined };
}

async function requestJson<T>(path: string, options?: ApiCallOptions): Promise<T> {
  return (await requestJsonResult<T>(path, options)).data;
}

let cachedNodes: MonitorNode[] = [];
let cachedAt = 0;
let socket: WebSocket | null = null;
let reconnectTimer: number | null = null;
let viewerRenewTimer: number | null = null;

// 标签页隐藏后先保留观看连接 30 秒再断开：短暂切到别的标签页不会立刻掉线，
// 真的离开了就正常断开，由服务端按保持时长把 Agent 切回 idle 上报。
const HIDDEN_GRACE_MS = 30_000;
let hiddenGraceTimer: number | null = null;

function clearHiddenGraceTimer() {
  if (hiddenGraceTimer != null) {
    window.clearTimeout(hiddenGraceTimer);
    hiddenGraceTimer = null;
  }
}

function scheduleHiddenGraceClose() {
  clearHiddenGraceTimer();
  hiddenGraceTimer = window.setTimeout(() => {
    hiddenGraceTimer = null;
    if (document.hidden) pauseLiveSocket();
  }, HIDDEN_GRACE_MS);
}

function stopViewerRenewal() {
  if (viewerRenewTimer != null) window.clearTimeout(viewerRenewTimer);
  viewerRenewTimer = null;
}
function renewViewer(next: WebSocket) {
  stopViewerRenewal();
  if (socket !== next || next.readyState !== WebSocket.OPEN) return;
  try { next.send(JSON.stringify({ type: "viewer_renew" })); } catch { return; }
  viewerRenewTimer = window.setTimeout(() => renewViewer(next), 30_000);
}
let liveSnapshotAt = 0;
let snapshotRevision = 0;
let visibilityListenerInstalled = false;
const liveSnapshotListeners = new Set<(nodes: MonitorNode[]) => void>();

export function subscribeLiveSnapshots(listener: (nodes: MonitorNode[]) => void): () => void {
  liveSnapshotListeners.add(listener);
  return () => { liveSnapshotListeners.delete(listener); };
}

export function hasFreshLiveSnapshot(): boolean {
  return socket?.readyState === WebSocket.OPEN && liveSnapshotAt > 0 && Date.now() - liveSnapshotAt < 7_000;
}

function acceptSnapshot(payload: unknown) {
  if (!payload || typeof payload !== "object") return false;
  const nodes = (payload as { nodes?: unknown }).nodes;
  if (!Array.isArray(nodes)) return false;
  cachedNodes = nodes.filter(
    (node): node is MonitorNode =>
      Boolean(node) && typeof node === "object" && Number.isInteger((node as MonitorNode).id),
  );
  cachedAt = Date.now();
  snapshotRevision += 1;
  return true;
}

function pauseLiveSocket() {
  clearHiddenGraceTimer();
  stopViewerRenewal();
  if (typeof window !== "undefined" && reconnectTimer != null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const current = socket;
  socket = null;
  liveSnapshotAt = 0;
  if (!current) return;
  // A hidden page is no longer an active Monitor viewer. Suppress the normal
  // close/reconnect path before closing so it cannot reconnect unseen.
  current.onclose = null;
  current.onopen = null;
  current.onerror = null;
  current.onmessage = null;
  current.close();
}

function handleLiveSocketVisibilityChange() {
  if (document.hidden) {
    scheduleHiddenGraceClose();
    return;
  }
  clearHiddenGraceTimer();
  ensureLiveSocket();
}

function ensureLiveSocket() {
  if (typeof window === "undefined" || typeof WebSocket === "undefined") return;
  if (typeof document !== "undefined" && !visibilityListenerInstalled) {
    document.addEventListener("visibilitychange", handleLiveSocketVisibilityChange);
    visibilityListenerInstalled = true;
  }
  if (typeof document !== "undefined" && document.hidden) {
    // 隐藏时不要新建连接，但也不要拆掉已有的连接——宽限期由
    // handleLiveSocketVisibilityChange 负责计时。
    return;
  }
  if (socket) return;
  if (
    import.meta.env.DEV &&
    typeof sessionStorage !== "undefined" &&
    sessionStorage.getItem(DEV_MOCK_SESSION_KEY) === "1"
  ) return;
  const connect = () => {
    reconnectTimer = null;
    if (socket || (typeof document !== "undefined" && document.hidden)) return;
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    try {
      const next = new WebSocket(`${protocol}//${window.location.host}/api/ws`);
      socket = next;
      next.onopen = () => renewViewer(next);
      next.onmessage = (event) => {
        if (socket !== next) return;
        try {
          if (acceptSnapshot(JSON.parse(String(event.data)))) {
            liveSnapshotAt = Date.now();
            for (const listener of liveSnapshotListeners) listener(cachedNodes);
          }
        } catch {
          // A broken frame is ignored; the next valid snapshot or HTTP fallback recovers.
        }
      };
      next.onerror = () => next.close();
      next.onclose = () => {
        if (socket !== next) return;
        stopViewerRenewal();
        socket = null;
        if (document.hidden) return;
        if (reconnectTimer == null) reconnectTimer = window.setTimeout(connect, 5_000);
      };
    } catch {
      if (!document.hidden && reconnectTimer == null) reconnectTimer = window.setTimeout(connect, 5_000);
    }
  };
  connect();
}

async function loadMonitorNodes(options?: ApiCallOptions, allowFreshCache = true) {
  ensureLiveSocket();
  if (allowFreshCache && cachedAt > 0 && Date.now() - cachedAt < 7_000) {
    return cachedNodes;
  }
  const revision = snapshotRevision;
  const { data: payload, preloaded } = await requestJsonResult<{ nodes?: MonitorNode[] }>(
    "/api/nodes",
    options,
  );
  // An HTTP fallback started before a WS frame must not replace the newer snapshot.
  // Head preloads start before this module can open the socket, so any WS snapshot
  // (even one received before this call) is newer than a preloaded HTTP response.
  if (preloaded ? snapshotRevision === 0 : revision === snapshotRevision) acceptSnapshot(payload);
  return cachedNodes;
}

const THEME_CONFIG_PATH = `/api/themes/${encodeURIComponent(THEME_SHORT)}/config`;

export async function loadThemeSettings(options?: ApiCallOptions): Promise<Record<string, unknown>> {
  const settings = await requestJson<unknown>(THEME_CONFIG_PATH, options);
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error("主题配置接口返回的内容不是 JSON 对象");
  }
  return settings as Record<string, unknown>;
}

export function describeThemeSettingsReadError(error: unknown) {
  if (error instanceof ApiRequestError) {
    if (error.status === 404 || error.status === 405) {
      return `monitor 未提供主题配置接口（HTTP ${error.status}），请升级 monitor`;
    }
    return `主题配置接口返回 HTTP ${error.status}`;
  }
  if (error instanceof SyntaxError) return "主题配置接口返回了无效数据，请检查 monitor 版本或反向代理";
  if (error instanceof Error && error.message === "主题配置接口返回的内容不是 JSON 对象") {
    return error.message;
  }
  return "主题配置接口暂时无法读取";
}

function parseNodeId(uuid: string) {
  const id = Number(uuid);
  if (!Number.isInteger(id) || id <= 0) throw new Error(`Invalid monitor node id: ${uuid}`);
  return id;
}

async function requestHistory(
  uuid: string,
  hours: number,
  series: "metrics" | "ping",
  options?: ApiCallOptions,
): Promise<MonitorHistory> {
  const points = normalizeHistoryChartPoints(options?.points ?? historyRequestPoints);
  const params = new URLSearchParams({
    hours: String(Math.max(1, Math.ceil(hours))),
    points: String(points),
    series,
  });
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await requestJson<MonitorHistory>(
        `/api/nodes/${parseNodeId(uuid)}/metrics?${params}`,
        options,
      );
    } catch (error) {
      // hub 只允许 4 个历史查询并发,超出的直接 503("too many history queries in flight")。
      // 首页同时要画多台机器,偶尔撞上别人的请求很正常,短暂退避后重试一次比整块图表
      // 显示"加载失败"更合适。
      const delay = HISTORY_RETRY_DELAYS_MS[attempt];
      if (delay == null || !isHistoryBusyError(error) || options?.signal?.aborted) throw error;
      await sleep(delay, options?.signal);
    }
  }
}

const HISTORY_RETRY_DELAYS_MS = [400, 1_200];

function isHistoryBusyError(error: unknown) {
  return error instanceof ApiRequestError && error.status === 503;
}

function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 同一节点、同一窗口、同一序列的请求合并成一次。
 *
 * 首页与详情页可能同时读取同一节点的历史；共用底层请求，但每位调用者独立取消。
 * 仅在所有调用者都取消后才中止网络请求，避免一个视图卸载影响另一个视图。
 */
interface SharedHistoryRequest {
  promise: Promise<MonitorHistory>;
  controller: AbortController;
  consumers: number;
  settled: boolean;
}

const historyRequests = new Map<string, SharedHistoryRequest>();

function getHistory(
  uuid: string,
  hours: number,
  series: "metrics" | "ping",
  options?: ApiCallOptions,
): Promise<MonitorHistory> {
  const signal = options?.signal;
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  const points = normalizeHistoryChartPoints(options?.points ?? historyRequestPoints);
  const key = `${uuid}\u0000${Math.max(1, Math.ceil(hours))}\u0000${series}\u0000${points}\u0000${options?.timeout ?? DEFAULT_API_TIMEOUT_MS}`;
  let shared = historyRequests.get(key);
  if (!shared) {
    const controller = new AbortController();
    shared = {
      promise: requestHistory(uuid, hours, series, { ...options, signal: controller.signal }),
      controller,
      consumers: 0,
      settled: false,
    };
    const created = shared;
    const clear = () => {
      created.settled = true;
      if (historyRequests.get(key) === created) historyRequests.delete(key);
    };
    void created.promise.then(clear, clear);
    historyRequests.set(key, created);
  }

  return new Promise<MonitorHistory>((resolve, reject) => {
    const request = shared!;
    request.consumers += 1;
    let done = false;
    const finish = () => {
      if (done) return false;
      done = true;
      signal?.removeEventListener("abort", onAbort);
      request.consumers -= 1;
      return true;
    };
    const onAbort = () => {
      if (!finish()) return;
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      if (request.consumers === 0 && !request.settled) {
        if (historyRequests.get(key) === request) historyRequests.delete(key);
        request.controller.abort();
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    request.promise.then(
      (value) => { if (finish()) resolve(value); },
      (error) => { if (finish()) reject(error); },
    );
    if (signal?.aborted) onAbort();
  });
}

function range(hours: number) {
  const end = Date.now();
  return { rangeStartMs: end - Math.max(1, hours) * 3_600_000, rangeEndMs: end };
}

function historyStep(payload: MonitorHistory) {
  const step = payload.step;
  return typeof step === "number" && Number.isFinite(step) && step > 0 ? step : undefined;
}

function inferIntervalSeconds(times: number[]) {
  const sorted = [...new Set(times)].sort((a, b) => a - b);
  const gaps = sorted.slice(1).map((time, index) => time - sorted[index]).filter((gap) => gap > 0);
  if (gaps.length === 0) return undefined;
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)];
}

function taskFromProbe(id: number, name: string, clients: string[]): PingTask {
  return {
    id,
    interval: 60,
    name: name || `探测 #${id}`,
    loss: 0,
    clients,
    type: "tcp",
    target: "",
    weight: id,
  };
}

export async function getMonitorMe(options?: ApiCallOptions): Promise<MonitorMeResponse> {
  return requestJson<MonitorMeResponse>("/api/me", options);
}

export async function getMe(options?: ApiCallOptions): Promise<Me> {
  const me = await getMonitorMe(options);
  return { logged_in: me.authed === true, username: "", uuid: "" };
}

export function buildPublicConfig(
  me: MonitorMeResponse,
  themeSettings: Record<string, unknown> = {},
  themeSettingsError?: string,
): PublicConfig {
  return {
    sitename: string(me.site_name) || "Monitor",
    description: "服务器运行状态",
    theme: THEME_SHORT,
    allow_cors: false,
    disable_password_login: false,
    oauth_enable: me.github === true,
    private_site: me.public_page === false,
    record_enabled: true,
    record_preserve_time: 0,
    ping_record_preserve_time: 0,
    metric_retention_days: number(me.history_days, 7),
    custom_head: "",
    custom_body: "",
    theme_settings: themeSettings,
    theme_settings_error: themeSettingsError,
  };
}

export async function getPublicFromMe(
  me: MonitorMeResponse,
  options?: ApiCallOptions,
): Promise<PublicConfig> {
  // monitor 在私有站点会拒绝匿名读取主题配置。先返回站点的私有状态，
  // 让访客看到登录入口；登录后仍需正常读取服务端配置。
  const privateVisitor = me.public_page === false && me.authed !== true;
  let themeSettings: Record<string, unknown> = {};
  let themeSettingsError: string | undefined;
  if (!privateVisitor) {
    try {
      themeSettings = await loadThemeSettings(options);
    } catch (error) {
      if (options?.signal?.aborted) throw error;
      if (!(error instanceof ApiRequestError && error.status === 401)) {
        // 主题配置故障不能使公开首页整体不可用；设置页会用此错误阻止覆盖旧配置。
        themeSettingsError = describeThemeSettingsReadError(error);
      }
    }
  }
  return buildPublicConfig(me, themeSettings, themeSettingsError);
}

export async function getPublic(options?: ApiCallOptions): Promise<PublicConfig> {
  return getPublicFromMe(await getMonitorMe(options), options);
}

export async function getNodes(options?: ApiCallOptions): Promise<MonitorNode[]> {
  return loadMonitorNodes(options, false);
}

export async function getAdminClients(options?: ApiCallOptions): Promise<AdminClient[]> {
  const nodes = await getNodes(options);
  return nodes.map((node) => ({
    uuid: String(node.id),
    name: node.name,
    group: node.group,
    region: node.country,
    weight: node.sort,
  }));
}

export async function getLoadRecords(
  uuid: string,
  hours = 6,
  options?: LoadRecordsOptions,
): Promise<LoadRecordsResponse> {
  const payload = await getHistory(uuid, hours, "metrics", options);
  const points = payload.metrics ?? [];
  const has = (key: keyof MonitorMetricPoint) => points.some((point) => typeof point[key] === "number");
  const capabilities = {
    swap: has("swap_used"),
    trafficTotals: false,
    connections: has("tcp"),
    process: has("procs"),
    load: false,
  };
  const records: LoadRecord[] = points.map((point) => ({
    cpu: number(point.cpu),
    gpu: 0,
    ram: number(point.mem_used),
    ram_total: 0,
    swap: number(point.swap_used),
    swap_total: 0,
    load: 0,
    temp: 0,
    disk: number(point.disk_used),
    disk_total: 0,
    net_in: number(point.net_rx),
    net_out: number(point.net_tx),
    net_total_up: 0,
    net_total_down: 0,
    process: number(point.procs),
    connections: number(point.tcp),
    connections_udp: number(point.udp),
    time: point.ts,
    client: uuid,
    history_capabilities: capabilities,
  }));
  return {
    count: records.length,
    records,
    ...range(hours),
    intervalSeconds: historyStep(payload) ?? inferIntervalSeconds(points.map((point) => point.ts)),
  };
}

async function mapBatches<T, R>(
  items: T[],
  size: number,
  mapper: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<PromiseSettledResult<R>[]> {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  const total = items.length;
  if (total === 0) return [];
  const concurrency = Math.max(1, Math.min(Math.floor(size) || 1, total));
  const output = new Array<PromiseSettledResult<R>>(total);
  let nextIndex = 0;

  const worker = async () => {
    while (nextIndex < total) {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      const current = nextIndex;
      nextIndex += 1;
      try {
        output[current] = { status: "fulfilled", value: await mapper(items[current]) };
      } catch (reason) {
        output[current] = { status: "rejected", reason };
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  return output;
}

export function normalizePingHistory(uuid: string, hours: number, payload: MonitorHistory): PingRecordsResponse {
  const records: PingRecord[] = (payload.ping ?? []).map((point) => ({
    task_id: point.task_id,
    time: point.ts,
    value: point.latency == null ? -1 : point.latency,
    client: uuid,
    count: 1,
    loss: point.loss ?? (point.latency == null ? 100 : 0),
  }));
  // monitor 只把有丢包的探测放进 loss 里,缺席即 0%;逐桶 loss 是桶内百分比,分母已经丢了,
  // 平均它们会得到错误的窗口丢包率(见 monitor-theme-default 的接口说明)。
  const windowLoss: Record<number, number> = {};
  for (const [rawTaskId, value] of Object.entries(payload.loss ?? {})) {
    const parsedTaskId = Number(rawTaskId);
    if (
      Number.isSafeInteger(parsedTaskId) &&
      typeof value === "number" &&
      Number.isFinite(value)
    ) {
      windowLoss[parsedTaskId] = Math.min(100, Math.max(0, value));
    }
  }
  // probes 是当前后台分配的任务；历史记录可能仍含已撤销分配的旧任务。
  // 旧版 monitor 没有 probes 时才退回到记录中的任务 ID。
  const assigned = new Set(
    (payload.probes != null ? Object.keys(payload.probes).map(Number) : records.map((record) => record.task_id))
      .filter((id) => Number.isSafeInteger(id) && id > 0),
  );
  // 后台顺序：ping 按面板上的监控顺序返回，取各任务首次出现的顺序；
  // 本窗口无点的已分配任务跟在后面（probes 的整数 key 无顺序，只做成员判断）。
  const orderedIds: number[] = [];
  const seenIds = new Set<number>();
  for (const record of records) {
    if (assigned.has(record.task_id) && !seenIds.has(record.task_id)) {
      seenIds.add(record.task_id);
      orderedIds.push(record.task_id);
    }
  }
  for (const id of assigned) {
    if (!seenIds.has(id)) orderedIds.push(id);
  }
  // 逐任务检测周期：多任务混在一起时全局推断会被快任务带偏，
  // 慢任务会被误判成断点（空-有-空-有）。点不足时回退全局推断，再回退 60。
  const timesByTask = new Map<number, number[]>();
  for (const point of payload.ping ?? []) {
    const list = timesByTask.get(point.task_id);
    if (list) list.push(point.ts);
    else timesByTask.set(point.task_id, [point.ts]);
  }
  const interval = inferIntervalSeconds((payload.ping ?? []).map((point) => point.ts));
  const taskInterval = (id: number) =>
    inferIntervalSeconds(timesByTask.get(id) ?? []) ?? interval ?? 60;
  const tasks = orderedIds.map((id) => ({
    ...taskFromProbe(id, payload.probes?.[String(id)] ?? "", [uuid]),
    interval: taskInterval(id),
    loss: windowLoss[id] ?? 0,
  }));
  return {
    count: records.length,
    records,
    tasks,
    windowLoss,
    ...range(hours),
    intervalSeconds: interval,
    stepSeconds: payload.step,
  };
}

/**
 * 合并各节点的任务顺序：每台节点的顺序都是后台全局顺序的子序列，
 * 新任务插在它在该节点中前一个已知任务之后，没有前驱时插在最前。
 */
function mergeTaskOrder(target: number[], next: number[]) {
  let anchor = -1;
  for (const id of next) {
    const existing = target.indexOf(id);
    if (existing >= 0) {
      anchor = existing;
      continue;
    }
    target.splice(anchor + 1, 0, id);
    anchor += 1;
  }
}

export async function getPingRecords(
  uuid: string,
  hours = 6,
  options?: ApiCallOptions,
): Promise<PingRecordsResponse> {
  return normalizePingHistory(uuid, hours, await getHistory(uuid, hours, "ping", options));
}

export async function getAdminPingTasks(options?: ApiCallOptions): Promise<PingTask[]> {
  const payload = await requestJson<{
    tasks?: Array<{ id: number; name?: string; target?: string; interval?: number; nodes?: number[] }>;
  }>("/api/ping-tasks", options);
  return (payload.tasks ?? []).map((task) => ({
    id: task.id,
    interval: number(task.interval, 60),
    name: string(task.name) || `探测 #${task.id}`,
    loss: 0,
    clients: (task.nodes ?? []).map(String),
    type: "tcp",
    target: string(task.target),
    weight: task.id,
  }));
}

export async function saveThemeSettings(
  theme: string,
  settings: Record<string, unknown>,
): Promise<void> {
  const path = `/api/themes/${encodeURIComponent(theme)}/config`;
  const response = await fetchWithTimeout(path, {
    method: "PUT",
    credentials: "include",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(settings),
  }, DEFAULT_API_TIMEOUT_MS);
  if (!response.ok) {
    const detail = (await response.text()).trim();
    throw new ApiRequestError(detail || `Request failed: ${response.status}`, response.status, path);
  }
}

export function prewarmPingOverviewDependencies() {
  ensureLiveSocket();
}

export async function getPingOverview(
  hours = 1,
  taskId?: number,
  options?: { signal?: AbortSignal; entityIds?: string[]; includeStats?: boolean },
): Promise<PingOverviewResponse> {
  const entityIds = options?.entityIds?.length
    ? options.entityIds
    : (await loadMonitorNodes({ signal: options?.signal }, true)).map((node) => String(node.id));
  const responses = await mapBatches(
    entityIds,
    4,
    (uuid) => getPingRecords(uuid, hours, { signal: options?.signal }),
    options?.signal,
  );
  const failedEntityIds = entityIds.filter((_, index) => responses[index]?.status === "rejected");
  const successfulEntityIds = entityIds.filter((_, index) => responses[index]?.status === "fulfilled");
  const records: PingRecord[] = [];
  const tasks = new Map<number, PingTask>();
  const taskOrder: number[] = [];
  const clientWindowLoss: Record<string, Record<number, number>> = {};
  responses.forEach((result, index) => {
    if (result.status !== "fulfilled") return;
    for (const record of result.value.records) {
      if (taskId == null || record.task_id === taskId) records.push(record);
    }
    const windowLoss = result.value.windowLoss;
    if (windowLoss && Object.keys(windowLoss).length > 0) {
      // mapBatches 按 entityIds 顺序返回,所以下标就是节点 uuid。
      const client = entityIds[index];
      if (client) clientWindowLoss[client] = { ...windowLoss };
    }
    mergeTaskOrder(
      taskOrder,
      result.value.tasks.map((task) => task.id).filter((id) => taskId == null || id === taskId),
    );
    for (const task of result.value.tasks) {
      if (taskId != null && task.id !== taskId) continue;
      const previous = tasks.get(task.id);
      tasks.set(task.id, {
        ...task,
        clients: [...new Set([...(previous?.clients ?? []), ...task.clients])],
      });
    }
  });
  return {
    records,
    tasks: taskOrder.flatMap((id) => {
      const task = tasks.get(id);
      return task ? [task] : [];
    }),
    taskAssignmentsKnown: true,
    failedEntityIds,
    successfulEntityIds,
    clientWindowLoss,
    ...range(hours),
  };
}

// Kept for the public type used by the homepage store.
export type { PingOverviewItem };
