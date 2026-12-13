import { render, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { describe, expect, it, vi } from "vitest";
import { NativeFeatureGate } from "./NativeFeatureGate";
import { NativePromptGate } from "./NativePromptGate";
import type { NativePromptHandlers, NativePromptSpec } from "./nativePrompt";

const { openFeature, openPrompt } = vi.hoisted(() => ({
  openFeature: vi.fn(),
  openPrompt: vi.fn(),
}));

vi.mock("./nativeFeatureWindow", () => ({
  openNativeFeatureWindow: openFeature,
  supportsNativeFeatureWindows: () => true,
}));
vi.mock("./nativePrompt", () => ({
  openNativePrompt: openPrompt,
  supportsNativePromptWindows: () => true,
}));

const inline = <div>Inline dialog</div>;

it("checks only the target validated for the current feature opening", async () => {
  const first = vi.fn(async () => false);
  const second = vi.fn(async () => true);
  const target = { info: { connectionId: "verified" } };
  const gate = (requestId: string, checkConnection: () => Promise<boolean>) => (
    <NativeFeatureGate
      requestId={requestId}
      spec={{ feature: "diagram", title: "Diagram", payload: null, width: 640, height: 480 }}
      onResult={vi.fn()}
      checkConnection={checkConnection}
    >
      {inline}
    </NativeFeatureGate>
  );
  openFeature.mockReturnValue(new Promise(() => undefined));
  try {
    const view = render(gate("first", first));
    const firstCheck = openFeature.mock.lastCall![3];
    await expect(firstCheck(target)).resolves.toBe(false);
    expect(first).toHaveBeenCalledExactlyOnceWith(target);
    view.rerender(gate("second", second));
    await expect(firstCheck(target)).rejects.toThrow("workspace is unavailable");
    const secondCheck = openFeature.mock.lastCall![3];
    await expect(secondCheck(target)).resolves.toBe(true);
    expect(second).toHaveBeenCalledExactlyOnceWith(target);
  } finally {
    openFeature.mockReset();
  }
});

const cases = [
  {
    name: "prompt",
    open: openPrompt,
    renderGate: (requestId: string | null, onResult: () => void) => (
      <NativePromptGate
        requestId={requestId}
        spec={{ title: "Check for Updates", message: "Looking for updates.", buttons: [] }}
        onResult={onResult}
      >
        {requestId && inline}
      </NativePromptGate>
    ),
  },
  {
    name: "feature window",
    open: openFeature,
    renderGate: (requestId: string | null, onResult: () => void) => (
      <NativeFeatureGate
        requestId={requestId}
        spec={{
          feature: "sync-schedules",
          title: "Backups",
          payload: null,
          width: 600,
          height: 480,
        }}
        onResult={onResult}
      >
        {requestId && inline}
      </NativeFeatureGate>
    ),
  },
];

describe.each(cases)("native $name fallback", ({ name, open, renderGate }) => {
  it("retries native when the same dialog is opened again after a failure", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const onResult = vi.fn();
    open.mockRejectedValueOnce(new Error("Temporary window creation failure"));
    open.mockResolvedValueOnce(null);

    try {
      const view = render(renderGate("same-request", onResult));
      expect(await screen.findByText("Inline dialog")).toBeInTheDocument();
      if (name === "feature window") expect(open.mock.lastCall).toHaveLength(2);
      view.rerender(renderGate("same-request", onResult));
      expect(open).toHaveBeenCalledTimes(1);

      view.rerender(renderGate(null, onResult));
      expect(screen.queryByText("Inline dialog")).not.toBeInTheDocument();

      view.rerender(renderGate("same-request", onResult));
      await waitFor(() => expect(onResult).toHaveBeenCalledExactlyOnceWith(null));
      expect(open).toHaveBeenCalledTimes(2);
      expect(screen.queryByText("Inline dialog")).not.toBeInTheDocument();
    } finally {
      warning.mockRestore();
      open.mockReset();
    }
  });
});

it("rejects native prompt callbacks as soon as their opening is replaced or unmounted", () => {
  const first = { values: vi.fn(), action: vi.fn() };
  const second = { values: vi.fn(), action: vi.fn() };
  const DeliverAtCommit = ({ deliver }: { deliver?: () => void }) => {
    useLayoutEffect(() => deliver?.(), [deliver]);
    return null;
  };
  const gate = (requestId: string, handlers: typeof first, deliver?: () => void) => (
    <>
      <NativePromptGate
        requestId={requestId}
        spec={{
          title: requestId,
          message: "Edit the values",
          buttons: [{ id: "save", label: "Save", stayOpen: true }],
        }}
        onResult={vi.fn()}
        onValuesChange={handlers.values}
        onAction={handlers.action}
      >
        {inline}
      </NativePromptGate>
      <DeliverAtCommit deliver={deliver} />
    </>
  );
  openPrompt.mockReturnValue(new Promise(() => undefined));
  try {
    const view = render(gate("first", first));
    const old = openPrompt.mock.lastCall![2] as NativePromptHandlers;
    const values = { name: "value from the previous child" };
    const oldUpdate = vi.fn<(spec: NativePromptSpec) => void>();
    old.onValuesChange?.(values);
    expect(first.values).toHaveBeenCalledExactlyOnceWith(values);

    view.rerender(
      gate("second", second, () => {
        // Deliver after the replacement is committed, before passive native cleanup runs.
        old.onSession?.({ update: oldUpdate });
        old.onValuesChange?.(values);
        old.onAction?.("save", values);
      }),
    );
    expect(oldUpdate).not.toHaveBeenCalled();
    expect(first.action).not.toHaveBeenCalled();
    expect(second.values).not.toHaveBeenCalled();
    expect(second.action).not.toHaveBeenCalled();

    const current = openPrompt.mock.lastCall![2] as NativePromptHandlers;
    const currentUpdate = vi.fn<(spec: NativePromptSpec) => void>();
    const currentComplete = vi.fn();
    const currentValues = { name: "current value" };
    current.onSession?.({ update: currentUpdate, complete: currentComplete });
    current.onValuesChange?.(currentValues);
    current.onAction?.("save", currentValues);
    expect(currentUpdate).toHaveBeenCalledWith(expect.objectContaining({ title: "second" }));
    expect(second.values).toHaveBeenCalledExactlyOnceWith(currentValues);
    expect(second.action).toHaveBeenCalledExactlyOnceWith(
      "save",
      currentValues,
      expect.any(Function),
    );
    const complete = second.action.mock.calls[0]?.[2] as () => void;
    complete();
    expect(currentComplete).toHaveBeenCalledExactlyOnceWith({
      buttonId: "save",
      values: currentValues,
    });

    view.unmount();
    current.onValuesChange?.(values);
    current.onAction?.("save", values);
    complete();
    expect(second.values).toHaveBeenCalledExactlyOnceWith(currentValues);
    expect(second.action).toHaveBeenCalledOnce();
    expect(currentComplete).toHaveBeenCalledOnce();
  } finally {
    openPrompt.mockReset();
  }
});

it("does not use a replacement Sync opening's handler for the previous child", async () => {
  const pending = new Promise(() => undefined);
  const first = vi.fn().mockResolvedValue(["old"]);
  const second = vi.fn().mockResolvedValue(["current"]);
  const gate = (requestId: string, handleOwnerRequest: (request: unknown) => Promise<unknown>) => (
    <NativeFeatureGate
      requestId={requestId}
      spec={{
        feature: "sync",
        title: "Sync Database",
        payload: null,
        width: 600,
        height: 480,
      }}
      onResult={vi.fn()}
      handleOwnerRequest={handleOwnerRequest}
    >
      {inline}
    </NativeFeatureGate>
  );
  openFeature.mockReturnValue(pending);
  try {
    const view = render(gate("first", first));
    const oldRequest = openFeature.mock.lastCall![2] as (request: unknown) => Promise<unknown>;
    const request = { op: "pending-edits", profileId: "target", database: "reports" };
    await expect(oldRequest(request)).resolves.toEqual(["old"]);

    view.rerender(gate("second", second));
    const currentRequest = openFeature.mock.lastCall![2] as typeof oldRequest;
    await expect(oldRequest(request)).rejects.toThrow("workspace is unavailable");
    expect(second).not.toHaveBeenCalled();
    await expect(currentRequest(request)).resolves.toEqual(["current"]);
  } finally {
    openFeature.mockReset();
  }
});

it("refuses Sync workspace requests once the gate is removed during commit", async () => {
  const handleOwnerRequest = vi.fn(async (_request: unknown) => ["reports"]);
  const request = { op: "pending-edits", profileId: "target", database: "reports" };
  let afterRemoval: Promise<unknown> | undefined;
  const Probe = ({ deliver }: { deliver?: () => void }) => {
    useLayoutEffect(() => deliver?.(), [deliver]);
    return null;
  };
  openFeature.mockReturnValue(new Promise(() => undefined));
  try {
    const view = render(
      <>
        <NativeFeatureGate
          requestId="sync"
          spec={{ feature: "sync", title: "Sync Database", payload: null, width: 600, height: 480 }}
          handleOwnerRequest={handleOwnerRequest}
          onResult={vi.fn()}
        >
          {inline}
        </NativeFeatureGate>
        <Probe />
      </>,
    );
    const requestOwner = openFeature.mock.lastCall![2] as (value: unknown) => Promise<unknown>;
    await expect(requestOwner(request)).resolves.toEqual(["reports"]);

    view.rerender(
      <Probe
        deliver={() => {
          // The gate is gone, but its passive cleanup has not aborted the native child yet.
          afterRemoval = requestOwner(request);
          void afterRemoval.catch(() => undefined);
        }}
      />,
    );

    await expect(afterRemoval).rejects.toThrow("workspace is unavailable");
    expect(handleOwnerRequest).toHaveBeenCalledExactlyOnceWith(request);
  } finally {
    openFeature.mockReset();
  }
});
