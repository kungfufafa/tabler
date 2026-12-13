import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipc, type SavedQueryLibrary } from "@/lib/ipc";
import { resetMockSavedQueries } from "@/lib/ipc/mock/queries";
import { savedQueryCompletion } from "./completion";
import {
  importSavedQueryFiles,
  inputOf,
  moveSavedQuery,
  putSavedQuery,
  refreshSavedQueries,
  renameSavedQuery,
  resetSavedQueriesStore,
  useSavedQueriesStore,
} from "./store";

beforeEach(() => {
  vi.restoreAllMocks();
  resetMockSavedQueries();
  resetSavedQueriesStore();
});

const recent = async () => {
  const lib = await ipc.savedQueries.list();
  return lib.queries.find((q) => q.id === "q-recent-users")!;
};

function deferLibraryRead() {
  let resolve!: (library: SavedQueryLibrary) => void;
  const response = new Promise<SavedQueryLibrary>((done) => {
    resolve = done;
  });
  const list = vi.spyOn(ipc.savedQueries, "list").mockReturnValueOnce(response);
  return { list, resolve };
}

describe("saved query revalidation", () => {
  it("keeps the saved SQL and keyword completion after an older library read finishes", async () => {
    const before = await ipc.savedQueries.list();
    const query = before.queries.find((item) => item.id === "q-recent-users")!;
    const oldRead = deferLibraryRead();
    const refreshing = refreshSavedQueries();
    expect(refreshSavedQueries()).toBe(refreshing);
    const saved = await putSavedQuery({ ...inputOf(query), sql: "select 'latest saved query';" });
    expect(useSavedQueriesStore.getState().queries).toContainEqual(saved);

    oldRead.resolve(before);
    await refreshing;

    expect(useSavedQueriesStore.getState().queries).toContainEqual(saved);
    expect(oldRead.list).toHaveBeenCalledTimes(2);
    const doc = "recent";
    const context = new CompletionContext(EditorState.create({ doc }), doc.length, false);
    expect(await savedQueryCompletion(context)).toMatchObject({
      options: expect.arrayContaining([expect.objectContaining({ label: doc, apply: saved.sql })]),
    });
  });

  it("revalidates an imported file even while an earlier library read is pending", async () => {
    const path = "/q/import-during-refresh.sql";
    await ipc.files.writeText(path, "select 42;");
    const before = await ipc.savedQueries.list();
    const oldRead = deferLibraryRead();
    const refreshing = refreshSavedQueries();
    const importFiles = vi.spyOn(ipc.savedQueries, "importFiles");
    const importing = importSavedQueryFiles([path], "f-reports");
    const [added] = await importFiles.mock.results[0]!.value;

    oldRead.resolve(before);
    await refreshing;
    await importing;

    expect(useSavedQueriesStore.getState().queries).toContainEqual(added);
    expect(oldRead.list).toHaveBeenCalledTimes(2);
  });
});

describe("saved query rename and move", () => {
  it("send keepSql, so the file's own SQL is kept (the copy held here may be stale or lossy)", async () => {
    const save = vi.spyOn(ipc.savedQueries, "save");
    const query = await recent();
    await renameSavedQuery(query, "Newest users");
    await moveSavedQuery(query, "f-reports");
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[0]![0]).toEqual({
      ...inputOf(query),
      name: "Newest users",
      keepSql: true,
    });
    expect(save.mock.calls[1]![0]).toEqual({
      ...inputOf(query),
      name: "Newest users",
      folderId: "f-reports",
      keepSql: true,
    });
  });

  it("leave the stored SQL alone even when the copy held here is stale", async () => {
    const query = await recent();
    const stale = { ...query, sql: "select 'stale copy';" };
    const renamed = await renameSavedQuery(stale, "Newest users");
    expect(renamed.name).toBe("Newest users");
    expect(renamed.sql).toBe(query.sql);
    const moved = await moveSavedQuery(stale, "f-reports");
    expect(moved.folderId).toBe("f-reports");
    expect(moved.sql).toBe(query.sql);
    expect(useSavedQueriesStore.getState().queries.find((q) => q.id === query.id)?.sql).toBe(
      query.sql,
    );
  });

  it("do not change what a plain save does: it writes the SQL it is given", async () => {
    const query = await recent();
    const saved = await putSavedQuery({ ...inputOf(query), sql: "select 'edited';" });
    expect(saved.sql).toBe("select 'edited';");
    expect(inputOf(query)).not.toHaveProperty("keepSql");
  });
});
