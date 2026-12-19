import { queryOptions, type QueryClient } from "@tanstack/react-query";
import {
  ApiRequestError,
  buildPublicConfig,
  describeThemeSettingsReadError,
  getMonitorMe,
  loadThemeSettings,
} from "./api";

/** Authentication and site metadata share the raw /api/me response. */
export function monitorMeQueryOptions() {
  return queryOptions({
    queryKey: ["me"],
    queryFn: ({ signal }) => getMonitorMe({ signal }),
    staleTime: 30_000,
    // Returning from an admin login tab must still revalidate the session.
    refetchOnWindowFocus: "always" as const,
  });
}

/** Theme config is fetched concurrently with /api/me to avoid a serial waterfall. */
export function themeSettingsQueryOptions() {
  return queryOptions({
    queryKey: ["theme-settings"],
    queryFn: ({ signal }) => loadThemeSettings({ signal }),
    staleTime: 60_000,
    retry: (failureCount, error) => {
      if (
        error instanceof ApiRequestError &&
        (error.status === 401 || error.status === 404 || error.status === 405)
      ) {
        return false;
      }
      return failureCount < 1;
    },
  });
}

export function publicConfigQueryOptions(client: QueryClient) {
  return queryOptions({
    queryKey: ["public"],
    queryFn: async ({ signal }) => {
      // Launch /api/me and /api/themes/:short/config in parallel.
      // /api/me may reuse fresh data. Theme settings use staleTime 0 so that
      // invalidating ["public"] (e.g. after saving settings) always refetches
      // them instead of serving the cached copy; in-flight requests are still shared.
      const mePromise = client.fetchQuery(monitorMeQueryOptions());
      const themePromise = client
        .fetchQuery({ ...themeSettingsQueryOptions(), staleTime: 0 })
        .then(
          (settings) => ({ settings, error: undefined as unknown }),
          (error: unknown) => ({ settings: undefined as Record<string, unknown> | undefined, error }),
        );
      const [me, themeResult] = await Promise.all([mePromise, themePromise]);
      signal.throwIfAborted();
      const privateVisitor = me.public_page === false && me.authed !== true;
      if (privateVisitor) {
        return buildPublicConfig(me, {});
      }
      if (themeResult.error !== undefined) {
        if (themeResult.error instanceof ApiRequestError && themeResult.error.status === 401) {
          return buildPublicConfig(me, {});
        }
        return buildPublicConfig(me, {}, describeThemeSettingsReadError(themeResult.error));
      }
      return buildPublicConfig(me, themeResult.settings ?? {});
    },
    staleTime: 60_000,
    refetchInterval: (query) => query.state.data?.theme_settings_error ? 30_000 : false,
  });
}
