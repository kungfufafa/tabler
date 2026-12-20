import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { actions as actionRegistry } from "@/features/palette/actions";
import { InspectorPanel } from "@/features/inspector/InspectorPanel";
import { ipc } from "@/lib/ipc";
import { resetMockAssistant, mockAssistantRequests } from "@/lib/ipc/mock/assistant";
import { resetMockSettings } from "@/lib/ipc/mock/settings";
import { useConnectionsStore } from "@/stores/connections";
import { resetPrefsForTests, setPref } from "@/stores/prefs";
import { useUiStore } from "@/stores/ui";
import { resetAgentsForTests } from "./agents";
import { AssistantHost } from "./AssistantHost";
import { resetAssistantForTests, useAssistantStore } from "./store";

const actions = vi.hoisted(() => ({
  insertIntoEditor: vi.fn(),
  runInNewTab: vi.fn(),
  copyText: vi.fn(),
}));
vi.mock("./actions", () => actions);

async function setup() {
  const info = await ipc.connections.connect("p-local-pg");
  act(() => {
    useConnectionsStore.getState().add(info);
    useUiStore.setState({ inspectorOpen: true });
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>
        <InspectorPanel />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return info;
}

beforeEach(() => {
  resetMockAssistant();
  resetMockSettings();
  resetAssistantForTests();
  resetAgentsForTests();
  resetPrefsForTests();
  vi.clearAllMocks();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
});

describe("Assistant tab", () => {
  it("shows the composer hints outside the inspector", async () => {
    await setup();
    fireEvent.click(screen.getByRole("radio", { name: "Assistant" }));
    const inspector = screen.getByRole("complementary", { name: "Row details" });
    const composer = screen.getByRole("textbox", { name: "Message the assistant" });
    const more = screen.getByRole("button", { name: "Assistant menu" });

    fireEvent.focus(composer);
    const sendHint = await screen.findByRole("tooltip");
    expect(sendHint).toHaveTextContent(/Press (Enter|↩) to send; Shift\+Enter for a new line/);
    expect(composer).toHaveAccessibleDescription(sendHint.textContent);
    expect(inspector).not.toContainElement(sendHint);

    fireEvent.blur(composer);
    fireEvent.focus(more);
    const moreHint = await screen.findByRole("tooltip");
    expect(moreHint).toHaveTextContent("More");
    expect(more).toHaveAccessibleDescription("More");
    expect(inspector).not.toContainElement(moreHint);
  });

  it("dismisses the send hint when the pointer moves to the context control", async () => {
    await setup();
    fireEvent.click(screen.getByRole("radio", { name: "Assistant" }));
    const composer = screen.getByRole("textbox", { name: "Message the assistant" });
    const context = screen.getByRole("button", { name: "Context: Auto" });

    fireEvent.pointerMove(composer, { pointerType: "mouse" });
    expect(await screen.findByRole("tooltip")).toHaveTextContent(/Press .* to send/);
    fireEvent.pointerOut(composer, { relatedTarget: context });
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    fireEvent.click(context);
    expect(await screen.findByText(/Sent with each message/)).toBeInTheDocument();
  });

  it("chats with ⌘↩ and offers Insert / Run / Copy on SQL blocks", async () => {
    const info = await setup();
    fireEvent.click(screen.getByRole("radio", { name: "Assistant" }));
    expect(screen.getByRole("radio", { name: "Assistant" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByText(`Ask about ${info.name}`)).toBeInTheDocument();
    expect(screen.getAllByText(/rows they return are sent/).length).toBeGreaterThan(0);

    const box = screen.getByRole("textbox", { name: "Message the assistant" });
    fireEvent.change(box, { target: { value: "Show me recent users" } });
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });

    const log = screen.getByRole("log", { name: "Assistant conversation" });
    await waitFor(() => expect(within(log).getByTitle("Copy reply")).toBeInTheDocument());
    expect(within(log).getByText("Show me recent users")).toBeInTheDocument();
    const code = log.querySelector("[data-code-block]")!;
    expect(code.textContent).toMatch(/SELECT/);

    fireEvent.click(within(code as HTMLElement).getByRole("button", { name: /Run/ }));
    expect(actions.runInNewTab).toHaveBeenCalledTimes(1);
    expect(actions.runInNewTab.mock.calls[0]![2]).toMatch(/^SELECT .*\nFROM .*LIMIT 10;$/s);
    fireEvent.click(within(code as HTMLElement).getByRole("button", { name: /Insert/ }));
    expect(actions.insertIntoEditor.mock.calls[0]![1]).toMatch(/^SELECT/);
    fireEvent.click(within(code as HTMLElement).getByRole("button", { name: "Copy code" }));
    expect(actions.copyText).toHaveBeenCalledWith(expect.stringMatching(/^SELECT/), "SQL");

    // ⋮ ▸ New Chat empties the conversation.
    fireEvent.pointerDown(screen.getByRole("button", { name: "Assistant menu" }), { button: 0 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "New Chat" }));
    expect(screen.getByText(`Ask about ${info.name}`)).toBeInTheDocument();
  });

  it("runs read_query through the safe-mode check and shows the call", async () => {
    await setup();
    fireEvent.click(screen.getByRole("radio", { name: "Assistant" }));
    const box = screen.getByRole("textbox", { name: "Message the assistant" });
    fireEvent.change(box, { target: { value: "How many users are there?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const log = screen.getByRole("log", { name: "Assistant conversation" });
    const card = await within(log).findByRole("group", { name: "Tool call read_query" });
    expect(card).toHaveTextContent("SELECT count(*)");
    await waitFor(() => expect(card).toHaveTextContent("1 row"));
    await waitFor(() => expect(log).toHaveTextContent("There are 42 users."));
  });

  it("asks before execute_query and tells the model when it is rejected", async () => {
    await setup();
    fireEvent.click(screen.getByRole("radio", { name: "Assistant" }));
    const box = screen.getByRole("textbox", { name: "Message the assistant" });
    fireEvent.change(box, { target: { value: "Delete the inactive users" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const log = screen.getByRole("log", { name: "Assistant conversation" });
    const card = await within(log).findByRole("group", { name: "Tool call execute_query" });
    await waitFor(() => expect(card).toHaveTextContent("Approval required to execute query"));
    expect(card).toHaveTextContent("DELETE FROM users");
    fireEvent.click(within(card).getByRole("button", { name: "Reject" }));
    await waitFor(() => expect(log).toHaveTextContent("I did not run it"));
    expect(card).toHaveTextContent("nothing was sent");

    fireEvent.change(box, { target: { value: "Delete the inactive users" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(within(log).getAllByRole("group", { name: "Tool call execute_query" })).toHaveLength(
        2,
      ),
    );
    const second = within(log).getAllByRole("group", { name: "Tool call execute_query" })[1]!;
    await waitFor(() =>
      expect(within(second).getByRole("button", { name: "Approve" })).toBeEnabled(),
    );
    fireEvent.click(within(second).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(second).toHaveTextContent("3 rows affected"));
    await waitFor(() => expect(log).toHaveTextContent("3 rows were deleted"));
  });

  it("switches to an agent CLI from the composer", async () => {
    await setup();
    fireEvent.click(screen.getByRole("radio", { name: "Assistant" }));
    fireEvent.pointerDown(screen.getByRole("button", { name: "Provider" }), { button: 0 });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Claude Code" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Provider" })).toHaveTextContent("Claude Code"),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Message the assistant" }), {
      target: { value: "hi" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mockAssistantRequests.length).toBe(1));
    expect(mockAssistantRequests[0]!.provider).toMatchObject({
      provider: "claudeCode",
      model: "default",
      cliPath: null,
    });
  });

  it("links a missing key to Settings", async () => {
    await ipc.assistant.setKey("anthropic", null);
    await setup();
    fireEvent.click(screen.getByRole("radio", { name: "Assistant" }));
    await waitFor(() => expect(screen.getByText(/Add your Anthropic API key/)).toBeInTheDocument());
    fireEvent.change(screen.getByRole("textbox", { name: "Message the assistant" }), {
      target: { value: "hi" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("API key needed");
    expect(within(alert).getByRole("button", { name: "Open Settings" })).toBeInTheDocument();
  });

  it("is hidden when Settings ▸ Security turns it off", async () => {
    await setup();
    fireEvent.click(screen.getByRole("radio", { name: "Assistant" }));
    act(() => setPref("assistantEnabled", false));
    expect(screen.queryByRole("radio", { name: "Assistant" })).not.toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Details" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("Select a cell to inspect its row.")).toBeInTheDocument();
  });
});

describe("Ask Assistant… (command palette)", () => {
  /** What AppShell mounts: the host, and the sidebar only while it is open. */
  function Shell() {
    const open = useUiStore((s) => s.inspectorOpen);
    return (
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          <AssistantHost />
          {open && <InspectorPanel />}
        </TooltipProvider>
      </QueryClientProvider>
    );
  }

  it("is only available while the Assistant is on and a connection is open", async () => {
    render(<Shell />);
    expect(actionRegistry.has("assistant.ask")).toBe(false);
    const info = await ipc.connections.connect("p-local-pg");
    act(() => useConnectionsStore.getState().add(info));
    await waitFor(() => expect(actionRegistry.has("assistant.ask")).toBe(true));
    act(() => setPref("assistantEnabled", false));
    await waitFor(() => expect(actionRegistry.has("assistant.ask")).toBe(false));
  });

  it("opens the sidebar on the Assistant tab and focuses its message field, each time", async () => {
    const info = await ipc.connections.connect("p-local-pg");
    act(() => {
      useConnectionsStore.getState().add(info);
      useUiStore.setState({ inspectorOpen: false });
    });
    render(<Shell />);
    expect(screen.queryByRole("textbox", { name: "Message the assistant" })).toBeNull();
    await waitFor(() => expect(actionRegistry.has("assistant.ask")).toBe(true));

    await act(() => actionRegistry.run("assistant.ask"));
    const box = await screen.findByRole("textbox", { name: "Message the assistant" });
    expect(useUiStore.getState().inspectorOpen).toBe(true);
    expect(useAssistantStore.getState().active).toBe(true);
    await waitFor(() => expect(box).toHaveFocus());

    // Already showing: it just takes the focus back.
    act(() => box.blur());
    expect(box).not.toHaveFocus();
    await act(() => actionRegistry.run("assistant.ask"));
    await waitFor(() => expect(box).toHaveFocus());
  });
});
