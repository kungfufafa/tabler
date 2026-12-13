import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ipc, type HistoryEntry } from "@/lib/ipc";
import * as events from "@/lib/ipc/events";
import { mockEmit } from "@/lib/ipc/mock/transport";
import { McpActivityDialog } from "./McpActivityDialog";

function activity(id: number, connectionName: string): HistoryEntry {
  return {
    id,
    profileId: null,
    connectionName,
    database: null,
    sql: "Tool call: list_tables",
    startedAt: "2026-01-01T00:00:00Z",
    durationMs: null,
    rowCount: null,
    affected: null,
    success: true,
    error: null,
    source: "mcp-activity",
  };
}

function renderActivity(windowed = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 30_000, refetchOnWindowFocus: false, retry: false } },
  });
  const onOpenChange = vi.fn();
  const dialog = (open: boolean) => (
    <QueryClientProvider client={client}>
      <McpActivityDialog open={open} onOpenChange={onOpenChange} windowed={windowed} />
    </QueryClientProvider>
  );
  const { rerender } = render(dialog(true));
  return (open: boolean) => rerender(dialog(open));
}

afterEach(() => vi.restoreAllMocks());

describe("MCP Activity refresh", () => {
  it("loads new activity when the inline dialog reopens within the default cache window", async () => {
    const previous = activity(1, "qa-previous");
    const newest = activity(2, "qa-newest");
    const list = vi
      .spyOn(ipc.history, "listMcp")
      .mockResolvedValueOnce([previous])
      .mockResolvedValue([newest, previous]);
    const setOpen = renderActivity();
    await screen.findByRole("button", { name: /qa-previous/ });

    fireEvent.focus(window);
    expect(list).toHaveBeenCalledTimes(1);
    setOpen(false);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    setOpen(true);

    expect(await screen.findByRole("button", { name: /qa-newest/ })).toBeInTheDocument();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("refreshes the focused tool window once while preserving the filter and selected activity", async () => {
    const previous = activity(1, "qa-previous");
    const latest = activity(2, "qa-latest");
    const newest = activity(3, "qa-newest");
    let finishRefresh!: (entries: HistoryEntry[]) => void;
    const refresh = new Promise<HistoryEntry[]>((resolve) => {
      finishRefresh = resolve;
    });
    const list = vi
      .spyOn(ipc.history, "listMcp")
      .mockResolvedValueOnce([latest, previous])
      .mockReturnValue(refresh);
    const setOpen = renderActivity(true);
    const previousRow = await screen.findByRole("button", { name: /qa-previous/ });
    const filter = screen.getByRole("textbox", { name: "Filter MCP activity" });
    fireEvent.change(filter, { target: { value: "qa-" } });
    fireEvent.click(previousRow);
    expect(previousRow).toHaveAttribute("aria-pressed", "true");

    fireEvent.focus(window);
    fireEvent.focus(window);
    expect(list).toHaveBeenCalledTimes(2);
    finishRefresh([newest, latest, previous]);

    expect(await screen.findByRole("button", { name: /qa-newest/ })).toBeInTheDocument();
    expect(filter).toHaveValue("qa-");
    expect(previousRow).toHaveAttribute("aria-pressed", "true");

    setOpen(false);
    fireEvent.focus(window);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("refreshes the existing tool window on a targeted event before any focus change", async () => {
    const previous = activity(1, "qa-previous");
    const newest = activity(2, "qa-newest");
    const list = vi
      .spyOn(ipc.history, "listMcp")
      .mockResolvedValueOnce([previous])
      .mockResolvedValue([newest, previous]);
    const setOpen = renderActivity(true);
    const previousRow = await screen.findByRole("button", { name: /qa-previous/ });
    const filter = screen.getByRole("textbox", { name: "Filter MCP activity" });
    fireEvent.change(filter, { target: { value: "qa-" } });
    fireEvent.click(previousRow);

    act(() => mockEmit("mcp-activity:refresh", null));
    expect(await screen.findByRole("button", { name: /qa-newest/ })).toBeInTheDocument();
    expect(list).toHaveBeenCalledTimes(2);
    expect(filter).toHaveValue("qa-");
    expect(previousRow).toHaveAttribute("aria-pressed", "true");

    setOpen(false);
    act(() => mockEmit("mcp-activity:refresh", null));
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("removes the window listener even if it finished registering after the dialog closed", async () => {
    vi.spyOn(ipc.history, "listMcp").mockResolvedValue([]);
    const unlisten = vi.fn();
    let finishRegistration!: (stop: events.Unlisten) => void;
    vi.spyOn(events, "listenWindowEvent").mockReturnValueOnce(
      new Promise<events.Unlisten>((resolve) => {
        finishRegistration = resolve;
      }),
    );
    const setOpen = renderActivity(true);
    setOpen(false);
    await act(async () => finishRegistration(unlisten));
    expect(unlisten).toHaveBeenCalledOnce();
  });
});
