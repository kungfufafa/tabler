import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ipc, type ConnectionInfo } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { runOptionsFor } from "./controller";
import { runSchemaFor } from "./runSchema";

let pg: ConnectionInfo;
let mysql: ConnectionInfo;

beforeAll(async () => {
  pg = await ipc.connections.connect("p-local-pg");
  mysql = await ipc.connections.connect("p-shop-mysql");
});

afterAll(async () => {
  await ipc.connections.disconnect(pg.connectionId);
  await ipc.connections.disconnect(mysql.connectionId);
});

beforeEach(() => {
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useConnectionsStore.getState().add(pg);
  useConnectionsStore.getState().add(mysql);
});

describe("the schema a run resolves names against", () => {
  it("is sent with a PostgreSQL run once a schema is selected", () => {
    const set = useConnectionsStore.getState().setCurrentSchema;
    expect(runOptionsFor(pg.connectionId, null, true)).toEqual({
      maxRows: 1_000_000,
      stopOnError: true,
    });
    set(pg.connectionId, "sales");
    expect(runOptionsFor(pg.connectionId, 100, false)).toEqual({
      maxRows: 100,
      stopOnError: false,
      schema: "sales",
    });
  });

  it("is never sent for a database that has no search path, or for another connection", () => {
    const set = useConnectionsStore.getState().setCurrentSchema;
    set(mysql.connectionId, "shop");
    expect(runSchemaFor(mysql.connectionId)).toBeNull();
    expect(runOptionsFor(mysql.connectionId, null, true)).not.toHaveProperty("schema");
    set(pg.connectionId, "sales");
    expect(runSchemaFor(mysql.connectionId)).toBeNull();
    expect(runSchemaFor("closed")).toBeNull();
    set(pg.connectionId, "");
    expect(runSchemaFor(pg.connectionId)).toBeNull();
  });
});
