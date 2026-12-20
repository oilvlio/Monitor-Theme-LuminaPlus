import { useQuery } from "@tanstack/react-query";
import { useThemeSettings } from "@/hooks/useThemeSettings";
import { getLoadRecords, getPingRecords } from "@/services/api";

const RECORD_QUERY_OPTIONS = {
  staleTime: 300_000,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

export function useLoadRecords(uuid: string, hours = 6, enabled = true) {
  const { historyChartPoints, isReady } = useThemeSettings();
  return useQuery({
    queryKey: ["records", "load", uuid, hours, historyChartPoints],
    queryFn: ({ signal }) => getLoadRecords(uuid, hours, { signal, points: historyChartPoints }),
    ...RECORD_QUERY_OPTIONS,
    enabled: Boolean(uuid) && enabled && isReady,
  });
}

// stats 已并入 getPingRecords 的同一次请求(response.stats),不再单独发起查询。
export function usePingRecords(uuid: string, hours = 6, enabled = true) {
  const { historyChartPoints, isReady } = useThemeSettings();
  return useQuery({
    queryKey: ["records", "ping", uuid, hours, historyChartPoints],
    queryFn: ({ signal }) => getPingRecords(uuid, hours, { signal, points: historyChartPoints }),
    ...RECORD_QUERY_OPTIONS,
    enabled: Boolean(uuid) && enabled && isReady,
  });
}
