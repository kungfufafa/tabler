import type { QueryClient } from "@tanstack/react-query";
import { rowKeys } from "@/features/table-tab/useTableRows";
import { connectionDialect, has } from "@/lib/caps";
import { ipc } from "@/lib/ipc";
import {
  sameConnectionTarget,
  useConnectionsStore,
  type OpenConnection,
} from "@/stores/connections";
import { getQueryTab } from "@/stores/queryTabs";
import { useTabsStore } from "@/stores/tabs";
import { originTables, resultEditability, sameTable } from "./editability";
import { dirtyResultOf, pinsOf, setResultEditability, useResultsStore } from "./store";

/** Rechecks staged results without reopening their tabs or executing their original SQL. */
export function verifyStagedResultsAfterReconnect(qc: QueryClient, target: OpenConnection): void {
  const { info } = target;
  const { connectionId } = info;
  const results = useResultsStore.getState();
  for (const tab of useTabsStore.getState().tabs) {
    if (tab.connectionId !== connectionId || tab.kind !== "query") continue;
    const resultId = dirtyResultOf(results, tab.id);
    if (!resultId) continue;

    const pin = pinsOf(results, tab.id).find((p) => p.id === resultId);
    const { run } = getQueryTab(tab.id);
    const result = pin?.info ?? run?.results.find((r) => r.id === resultId);
    if (!result?.done) continue;
    const sql = pin
      ? pin.sql
      : (run?.statements.find((s) => s.index === result.statementIndex)?.sql ?? null);
    const tables = originTables(result.columns);

    setResultEditability(tab.id, resultId, connectionId, { kind: "pending" });
    const loads = tables.map((table) =>
      qc
        .fetchQuery({
          queryKey: rowKeys.meta(connectionId, table),
          queryFn: () => ipc.schema.table(connectionId, table),
          staleTime: 0,
          retry: false,
        })
        .catch(() => null),
    );
    void Promise.all(loads).then((metas) => {
      const current = useConnectionsStore.getState().byId[connectionId];
      if (
        !sameConnectionTarget(target, current) ||
        current.switchingDatabase ||
        dirtyResultOf(useResultsStore.getState(), tab.id) !== resultId
      )
        return;
      const editability = resultEditability(
        result.columns,
        (table) => metas[tables.findIndex((source) => sameTable(source, table))],
        {
          sql,
          dialect: connectionDialect(current.info),
          readOnlyConnection: current.info.readOnly,
          canEditRows: has(current.info, "editRows"),
        },
      );
      setResultEditability(tab.id, resultId, connectionId, editability);
    });
  }
}
