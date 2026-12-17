import { useQuery } from "@tanstack/react-query";
import type { Me, MonitorMeResponse } from "@/types/models";

const selectAuth = (me: MonitorMeResponse): Me => ({ logged_in: me.authed === true, username: "", uuid: "" });
import { monitorMeQueryOptions } from "@/services/siteQueries";

export function useAuth() {
  return useQuery({
    ...monitorMeQueryOptions(),
    select: selectAuth,
  });
}
