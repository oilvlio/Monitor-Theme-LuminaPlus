import { z } from "zod";

/** Schema 接受服务端发来的宽松/不完整数据,并填充合理默认值。 */

const looseString = z
  .union([z.string(), z.number(), z.boolean()])
  .transform((v) => String(v))
  .catch("");
const looseNumber = z
  .union([z.number(), z.string()])
  .transform((v) => (typeof v === "number" ? v : Number.parseFloat(v) || 0))
  .catch(0);
const optionalFiniteNumber = z
  .union([z.number(), z.string()])
  .nullish()
  .transform((v) => {
    if (v == null || v === "") return undefined;
    const n = typeof v === "number" ? v : Number.parseFloat(v);
    return Number.isFinite(n) ? n : undefined;
  })
  .optional();
const looseBool = z
  .union([z.boolean(), z.number(), z.string()])
  .transform((v) => {
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return v !== 0;

    const normalized = v.trim().toLowerCase();
    if (
      normalized === "" ||
      normalized === "0" ||
      normalized === "false" ||
      normalized === "no" ||
      normalized === "off"
    ) {
      return false;
    }
    if (normalized === "1" || normalized === "true") {
      return true;
    }

    return Boolean(normalized);
  })
  .catch(false);

export const MonitorMetricsSchema = z
  .object({
    uptime: looseNumber.optional(),
    cpu: looseNumber.optional(),
    load: z.array(looseNumber).optional(),
    mem_total: looseNumber.optional(),
    mem_used: looseNumber.optional(),
    swap_total: looseNumber.optional(),
    swap_used: looseNumber.optional(),
    disk_total: looseNumber.optional(),
    disk_used: looseNumber.optional(),
    net_rx: looseNumber.optional(),
    net_tx: looseNumber.optional(),
    month_rx: looseNumber.optional(),
    month_tx: looseNumber.optional(),
    total_rx: looseNumber.optional(),
    total_tx: looseNumber.optional(),
    tcp: looseNumber.optional(),
    udp: looseNumber.optional(),
    procs: looseNumber.optional(),
  })
  .passthrough();

export type MonitorMetrics = z.output<typeof MonitorMetricsSchema>;

/** Monitor 原生节点契约（含 cf-vps-monitor 可选的自然月流量扩展字段）。 */
export const MonitorNodeSchema = z
  .object({
    id: z.number(),
    name: looseString.default(""),
    group: z.union([z.string(), z.number()]).nullish().transform((v) => (v == null ? "" : String(v))),
    sort: looseNumber.default(0),
    public: looseBool.default(true),
    online: looseBool.default(false),
    country: z.union([z.string(), z.number()]).nullish().transform((v) => (v == null ? "" : String(v).toUpperCase())),
    last_seen: looseNumber.default(0),
    last_seen_ago: optionalFiniteNumber,
    metrics: MonitorMetricsSchema.nullable().optional(),
    os: looseString.default(""),
    kernel: looseString.default(""),
    arch: looseString.default(""),
    virt: looseString.default(""),
    cpu_name: looseString.default(""),
    cpu_cores: looseNumber.default(0),
    mem_total: looseNumber.default(0),
    swap_total: looseNumber.default(0),
    disk_total: looseNumber.default(0),
    agent_version: looseString.optional(),
    price: looseNumber.default(0),
    currency: looseString.default(""),
    billing_cycle: z.union([z.string(), z.number()]).nullish().transform((v) => (v == null ? "" : String(v))),
    expires_at: z.union([z.string(), z.number()]).nullish().transform((v) => (v == null ? "" : String(v))),
    expires_in: optionalFiniteNumber,
    traffic_limit: looseNumber.default(0),
    traffic_mode: looseString.default("sum"),
    traffic_reset_day: looseNumber.default(1),
    month_start: looseString.optional(),
    month_rx: optionalFiniteNumber,
    month_tx: optionalFiniteNumber,
    month_used: optionalFiniteNumber,
    day_rx: optionalFiniteNumber,
    day_tx: optionalFiniteNumber,
    total_rx: optionalFiniteNumber,
    total_tx: optionalFiniteNumber,
    /** cf-vps-monitor 扩展字段：自然月流量（原版 monitor 不下发时保持 undefined）。 */
    natural_month_rx: optionalFiniteNumber,
    natural_month_tx: optionalFiniteNumber,
    natural_month_start: z.string().nullish().transform((v) => (typeof v === "string" && v ? v : undefined)).optional(),
    /** 仅登录后下发（公开视图省略）。 */
    ipv4: looseString.optional(),
    ipv6: looseString.optional(),
    /** 私有备注：仅登录后下发，公开主题不展示。 */
    remark: looseString.optional(),
    /** 公开备注（monitor 1.3.2+）。 */
    public_remark: looseString.default(""),
  })
  .passthrough();

export type MonitorNode = z.output<typeof MonitorNodeSchema>;

/**
 * 去掉 passthrough 带来的索引签名，并排除与 NodeMetrics 冲突的 online。
 * 不能直接用 Omit<MonitorNode, "online">：对带索引签名的类型 Omit 会丢掉所有已知字段。
 */
export type MonitorNodeBase = {
  [K in keyof MonitorNode as string extends K ? never : number extends K ? never : K extends "online" ? never : K]: MonitorNode[K];
};

export interface MonitorMeResponse {
  authed?: boolean;
  github?: boolean;
  history_days?: number;
  site_name?: string;
  public_page?: boolean;
}

/** 展示用实时指标：直接由 MonitorNode + MonitorNode.metrics 扁平化派生。 */
export interface NodeMetrics {
  online: boolean | null;
  cpuPct: number;
  ramUsed: number;
  ramTotal: number;
  ramPct: number;
  swapUsed: number;
  swapTotal: number;
  diskUsed: number;
  diskTotal: number;
  diskPct: number;
  netUp: number;
  netDown: number;
  /** 账期流量（来自 MonitorNode.month_tx / month_rx）。 */
  trafficUp: number;
  trafficDown: number;
  /** cf-vps-monitor 扩展的自然月流量（仅用于首页顶栏汇总）。 */
  naturalMonthUp?: number;
  naturalMonthDown?: number;
  naturalMonthStart?: string;
  uptime: number;
  load1: number;
  load5: number;
  load15: number;
  process: number;
  connectionsTcp: number;
  connectionsUdp: number;
  updatedAt: number;
}

export interface ThemeSettings {
  defaultAppearance?: "system" | "light" | "dark";
  desktopNodeViewMode?: "large" | "compact" | "mini" | "list";
  mobileNodeViewMode?: "large" | "compact" | "mini" | "list";
  enableAdminButton?: boolean;
  hideAdminEntryWhenLoggedOut?: boolean;
  showPingChart?: boolean;
  historyChartPoints?: number;
  homepagePingBindings?: Record<string, string[]>;
  enableHomepageMultiPing?: boolean;
  homepageMultiPingTaskIds?: number[];
  homepageMultiPingNodeTaskIds?: Record<string, number[]>;
  fakePingForUnbound?: boolean;
  fakePingLineCount?: "auto" | number;
  enableHomeHeaderAutoHide?: boolean;
  homeHeaderVisibleSeconds?: number;
  showHomeOverview?: boolean;
  showGroupTabs?: boolean;
  showRegionBar?: boolean;
  showCardGroup?: boolean;
  homeGroupOrder?: string[];
  enableHomeSort?: boolean;
  homeSortField?: "default" | "name" | "speed" | "traffic" | "price";
  homeSortDirection?: "asc" | "desc";
  showCostsToGuests?: boolean;
  showOverviewRatings?: boolean;
  showTrafficRating?: boolean;
  showBandwidthRating?: boolean;
  trafficRatingLabels?: string;
  bandwidthRatingLabels?: string;
  compactShowTrafficTotal?: boolean;
  compactShowBilling?: boolean;
  compactShowUptime?: boolean;
  showConnections?: boolean;
  hiddenNodes?: string[];
  costIgnoredNodes?: string[];
  // 值支持旧版纯数字(自动升格)或 { amount, paidCny?, acquiredAt? } 条目,见 normalizeCostPremiums。
  costPremiums?: Record<
    string,
    number | { amount?: number; paidCny?: number; acquiredAt?: string }
  >;
  costRateApiUrl?: string;
  enableBackgroundImage?: boolean;
  backgroundMediaType?: "image" | "video" | "pond";
  backgroundImage?: string;
  backgroundImageMobile?: string;
  backgroundVideo?: string;
  backgroundVideoDark?: string;
  backgroundAlignment?: string;
  surfaceOpacity?: number;
  enableAmbientEffect?: boolean;
  ambientEffect?:
    | "sakura"
    | "rain"
    | "snow"
    | "leaves"
    | "confetti"
    | "fireworks";
}

export const PublicConfigSchema = z
  .object({
    sitename: z.string().default(""),
    description: z.string().default(""),
    theme: z.string().default(""),
    allow_cors: z.boolean().default(false),
    disable_password_login: z.boolean().default(false),
    oauth_enable: z.boolean().default(false),
    private_site: z.boolean().default(false),
    record_enabled: z.boolean().default(true),
    record_preserve_time: z.number().default(0),
    ping_record_preserve_time: z.number().default(0),
    metric_retention_days: z.number().default(0),
    custom_head: z.string().default(""),
    custom_body: z.string().default(""),
    theme_settings: z.record(z.string(), z.unknown()).default({}),
    theme_settings_error: z.string().optional(),
  })
  .passthrough();

export type PublicConfig = z.output<typeof PublicConfigSchema>;

export const AdminClientSchema = z
  .object({
    uuid: z.string(),
    name: looseString.default(""),
    group: z.union([z.string(), z.number()]).nullish().transform((v) => (v == null ? "" : String(v))),
    region: z.union([z.string(), z.number()]).nullish().transform((v) => (v == null ? "" : String(v))),
    weight: looseNumber.default(0),
  })
  .passthrough();

export type AdminClient = z.output<typeof AdminClientSchema>;

export const MeSchema = z
  .object({
    logged_in: z.boolean().default(false),
    username: z.string().default(""),
    uuid: z.string().default(""),
  })
  .passthrough();

export type Me = z.output<typeof MeSchema>;

export const LoadRecordSchema = z
  .object({
    cpu: z.number().default(0),
    gpu: z.number().default(0),
    ram: z.number().default(0),
    ram_total: z.number().default(0),
    swap: z.number().default(0),
    swap_total: z.number().default(0),
    load: z.number().default(0),
    temp: z.number().default(0),
    disk: z.number().default(0),
    disk_total: z.number().default(0),
    net_in: z.number().default(0),
    net_out: z.number().default(0),
    net_total_up: z.number().default(0),
    net_total_down: z.number().default(0),
    process: z.number().default(0),
    connections: z.number().default(0),
    connections_udp: z.number().default(0),
    time: z.union([z.string(), z.number()]),
    client: z.string().default(""),
    history_capabilities: z
      .object({
        swap: z.boolean().default(true),
        trafficTotals: z.boolean().default(true),
        connections: z.boolean().default(true),
        process: z.boolean().default(true),
        load: z.boolean().default(true),
      })
      .optional(),
  })
  .passthrough();

export type LoadRecord = z.output<typeof LoadRecordSchema>;

export const PingRecordSchema = z
  .object({
    task_id: z.number(),
    time: z.union([z.string(), z.number()]),
    value: z.number(),
    client: z.string().default(""),
    count: z.number().optional(),
    loss: z.number().nullable().optional(),
    raw: z.boolean().optional(),
  })
  .passthrough();

export type PingRecord = z.output<typeof PingRecordSchema>;

export const PingTaskSchema = z
  .object({
    id: z.number(),
    interval: z.number().default(60),
    name: z.string().default(""),
    loss: z.number().default(0),
    clients: z.array(z.string()).default([]),
    type: z.string().default("icmp"),
    target: z.string().default(""),
    weight: z.number().default(0),
  })
  .passthrough();

export type PingTask = z.output<typeof PingTaskSchema>;

export interface LoadRecordsResponse {
  count: number;
  records: LoadRecord[];
  rangeStartMs?: number;
  rangeEndMs?: number;
  intervalSeconds?: number;
}

export interface PingRecordsResponse {
  count: number;
  records: PingRecord[];
  tasks: PingTask[];
  /**
   * monitor 下发的「整个窗口」丢包率(按任务 id 给百分比,零丢包的任务不出现)。
   * 逐桶的 loss 是各自桶内的百分比,分母已经丢了,不能拿来平均 —— 窗口丢包率只能用这个。
   */
  windowLoss?: Record<number, number>;
  /** 新 metric API 实际采用的聚合间隔，用于图表正确识别长区间连续点。 */
  intervalSeconds?: number;
  /** Monitor history response's aggregate bucket width; not the probe interval. */
  stepSeconds?: number;
  rangeStartMs?: number;
  rangeEndMs?: number;
  /** 新 metric API 返回的服务端区间统计；旧后端回退时不存在。 */
  stats?: PingTaskStats[];
}

export interface PingTaskStats {
  client: string;
  taskId: number;
  name: string;
  type: string;
  interval: number;
  total: number;
  valid: number;
  loss: number;
  min: number | null;
  max: number | null;
  avg: number | null;
  latest: number | null;
  p50: number | null;
  p99: number | null;
  stddev: number | null;
  p99P50Ratio: number;
}

export type PingOverviewTaskLoadState = "pending" | "ready" | "error";

export interface PingOverviewItem {
  client: string;
  isAssigned: boolean;
  /**
   * 前端生成的模拟数据(见 utils/fakePing),不是 monitor 上报的真实延迟。
   * 只有开启「未绑定探测点显示模拟延迟」后才会出现,必须和真实数据区分展示。
   */
  simulated?: boolean;
  /** 当前任务本轮请求状态；模拟 Ping 不设置此字段。 */
  loadState?: PingOverviewTaskLoadState;
  lastValue: number | null;
  /** metric API 聚合桶的真实宽度；旧 records 接口没有该字段。 */
  metricIntervalMs?: number;
  samples: Array<{
    time: number;
    value: number;
    /** 聚合 metric 点覆盖的原始样本数。 */
    count?: number;
    /** 聚合窗口的丢包百分比。 */
    loss?: number | null;
  }>;
  max: number;
  loss: number | null;
}

export interface HomepagePingLine extends PingOverviewItem {
  taskId: number;
  taskName: string;
}

export interface HomepagePingDisplayLine extends HomepagePingLine {
  buckets: PingOverviewBucket[];
}

export interface TrafficTrendSample {
  value: number;
  level: number;
  opacity: number;
}

export interface PingOverviewBucket {
  index: number;
  value: number | null;
  loss: number | null;
  total: number;
  lost: number;
  startAt: number | null;
  endAt: number | null;
}
