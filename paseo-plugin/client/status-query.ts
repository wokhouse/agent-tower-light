import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { STATUS_REFETCH_INTERVAL_MS } from "../shared/constants";
import { towerStatusRpc, type TowerStatus } from "../shared/contracts";

export const TOWER_STATUS_QUERY_KEY = ["agent-tower-light", "status"] as const;

export interface TowerStatusView {
  /** A status known to be live, or null when the plugin server is not answering. */
  readonly status: TowerStatus | null;
  /** Why the plugin server is not answering, when it has started failing. */
  readonly unavailableReason: string | null;
  readonly refetch: () => Promise<unknown>;
}

/**
 * react-query keeps the last successful payload after a later fetch fails, so reading
 * `data` alone leaves every surface claiming "Connected" long after the plugin server
 * is unloaded, disabled, or its daemon has gone away. `isError` is the signal that the
 * payload stopped being live, and both surfaces must clear the cached status on it.
 */
export const resolveTowerStatusView = (query: {
  isError: boolean;
  error: unknown;
  data: TowerStatus | undefined;
}): { status: TowerStatus | null; unavailableReason: string | null } => {
  if (query.isError) {
    return {
      status: null,
      unavailableReason:
        query.error instanceof Error
          ? query.error.message
          : String(query.error ?? "status fetch failed"),
    };
  }
  return { status: query.data ?? null, unavailableReason: null };
};

export const useTowerStatusView = (): TowerStatusView => {
  const fetchStatus = useRpc(towerStatusRpc);
  const query = useQuery({
    queryKey: TOWER_STATUS_QUERY_KEY,
    queryFn: () => fetchStatus({}),
    refetchInterval: STATUS_REFETCH_INTERVAL_MS,
  });

  return { ...resolveTowerStatusView(query), refetch: query.refetch };
};
