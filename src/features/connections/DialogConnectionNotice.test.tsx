import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DialogConnectionNotice } from "./DialogConnectionNotice";

describe("dialog connection recovery", () => {
  it("keeps the retry button and focus through a reconnect", async () => {
    let finish!: (value: boolean) => void;
    const check = vi.fn(() => new Promise<boolean>((resolve) => (finish = resolve)));
    const { rerender } = render(
      <DialogConnectionNotice status="lost" message="Connection lost" checkConnection={check} />,
    );
    const button = screen.getByRole("button", { name: "Reconnect" });
    button.focus();
    fireEvent.click(button);
    rerender(
      <DialogConnectionNotice
        status="reconnecting"
        message="Reconnecting to the database…"
        checkConnection={check}
      />,
    );
    expect(screen.getByRole("button", { name: "Reconnect" })).toBe(button);
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(button);
    expect(check).toHaveBeenCalledOnce();
    await act(async () => finish(false));
    rerender(
      <DialogConnectionNotice status="lost" message="Connection lost" checkConnection={check} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Connection is still unavailable");
  });

  it.each(["disconnected", "switching"] as const)(
    "ignores an old check after %s and permits a new attempt",
    async (status) => {
      let finishOld!: (value: boolean) => void;
      let finishNew!: (value: boolean) => void;
      const check = vi
        .fn<() => Promise<boolean>>()
        .mockImplementationOnce(() => new Promise((resolve) => (finishOld = resolve)))
        .mockImplementationOnce(() => new Promise((resolve) => (finishNew = resolve)));
      const { rerender } = render(
        <DialogConnectionNotice status="lost" message="Connection lost" checkConnection={check} />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
      rerender(<DialogConnectionNotice status={status} message="Workspace changed" />);
      expect(screen.queryByRole("button")).toBeNull();
      rerender(
        <DialogConnectionNotice
          status="lost"
          message="Connection lost again"
          checkConnection={check}
        />,
      );
      expect(screen.getByRole("status")).toHaveTextContent("Connection lost again");
      fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
      expect(check).toHaveBeenCalledTimes(2);
      await act(async () => finishOld(false));
      expect(screen.getByRole("button", { name: "Reconnect" })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      await act(async () => finishNew(true));
      expect(screen.getByRole("status")).toHaveTextContent("Connection lost again");
    },
  );

  it("clears an old failure when another reconnect starts", async () => {
    const check = vi.fn(async () => false);
    const { rerender } = render(
      <DialogConnectionNotice status="lost" message="Connection lost" checkConnection={check} />,
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Reconnect" })));
    expect(screen.getByRole("status")).toHaveTextContent("Connection is still unavailable");
    rerender(<DialogConnectionNotice status="reconnecting" message="Reconnecting…" />);
    rerender(
      <DialogConnectionNotice
        status="lost"
        message="Connection lost again"
        checkConnection={check}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Connection lost again");
  });
});
