import { beforeEach, describe, expect, it } from "vitest";
import type { ConnectionInfo } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { openConnectionOf } from "./openProfile";

const info = (id: string, profileId: string, db: string | null): ConnectionInfo => ({
  connectionId: id,
  profileId,
  name: profileId,
  color: null,
  driver: "postgres",
  serverVersion: "17",
  currentDatabase: db,
  currentUser: null,
  tunnel: null,
  readOnly: false,
});

describe("openConnectionOf", () => {
  beforeEach(() => {
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    const s = useConnectionsStore.getState();
    s.add(info("a", "p1", "shop"));
    s.add(info("b", "p1", "blog"));
    s.add(info("c", "p1", "logs"));
    s.add(info("d", "p2", "x"));
  });

  it("falls back to the newest workspace of the profile", () => {
    useConnectionsStore.getState().setActive("d");
    expect(openConnectionOf("p1")).toBe("c");
    expect(openConnectionOf("nope")).toBeNull();
  });

  it("prefers the active workspace of the profile", () => {
    useConnectionsStore.getState().setActive("a");
    expect(openConnectionOf("p1", "blog")).toBe("a");
  });

  it("then the workspace on the profile's own database, not the newest", () => {
    useConnectionsStore.getState().setActive("d");
    expect(openConnectionOf("p1", "blog")).toBe("b");
    expect(openConnectionOf("p1", "unknown")).toBe("c");
  });

  it("a link's database wins over the active workspace", () => {
    useConnectionsStore.getState().setActive("a");
    expect(openConnectionOf("p1", "blog", true)).toBe("b");
    expect(openConnectionOf("p1", "unknown", true)).toBe("a");
  });
});
