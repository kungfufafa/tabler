import { BroadcastChannel as NodeBroadcastChannel } from "node:worker_threads";
import { waitFor } from "@testing-library/react";
import { LogicalSize, PhysicalPosition, PhysicalSize } from "@tauri-apps/api/dpi";
import type { Monitor, Window } from "@tauri-apps/api/window";
import type { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nativeFeatureChannelName, openNativeFeatureWindow } from "./nativeFeatureWindow";
import {
  nativePromptChannelName,
  openNativePrompt,
  type NativePromptChannelMessage,
  type NativePromptSession,
  type NativePromptSpec,
} from "./nativePrompt";

const native = vi.hoisted(() => ({
  linux: false,
  webviewFocus: vi.fn(async () => undefined),
  owner: vi.fn<() => string>(),
  create: vi.fn<(label: string, options: ConstructorParameters<typeof WebviewWindow>[1]) => void>(),
  created: vi.fn((accept: () => void) => accept()),
  destroyed: vi.fn<(label: string, listener: () => void) => void>(),
  enabled: vi.fn<(enabled: boolean) => Promise<void>>(),
  ownerIsEnabled: vi.fn<() => Promise<boolean>>(),
  ownerEnabled: vi.fn<(owner: string, enabled: boolean) => void>(),
  show: vi.fn<() => Promise<void>>(),
  childVisible: vi.fn<(label: string) => Promise<boolean>>(),
  hide: vi.fn<(label: string) => Promise<void>>(),
  focus: vi.fn<() => Promise<void>>(),
  focused: vi.fn<(label: string) => Promise<boolean>>(),
  liveWindows: vi.fn<() => Promise<string[]>>(),
  ownerFocus: vi.fn<(label: string) => Promise<void>>(),
  destroy: vi.fn(async (_label: string): Promise<void> => undefined),
  currentMonitor: vi.fn<() => Promise<Pick<Monitor, "scaleFactor" | "workArea"> | null>>(),
  primaryMonitor: vi.fn<() => Promise<Pick<Monitor, "scaleFactor" | "workArea"> | null>>(),
  ownerPosition: vi.fn<Window["outerPosition"]>(),
  ownerSize: vi.fn<Window["outerSize"]>(),
  outerPosition: vi.fn<Window["outerPosition"]>(),
  outerSize: vi.fn<Window["outerSize"]>(),
  innerSize: vi.fn<Window["innerSize"]>(),
  scaleFactor: vi.fn<Window["scaleFactor"]>(),
  setMinSize: vi.fn<Window["setMinSize"]>(),
  setSize: vi.fn<Window["setSize"]>(),
  setPosition: vi.fn<Window["setPosition"]>(),
}));

vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  windowsChrome: true,
  get isWindows() {
    return !native.linux;
  },
  get isLinux() {
    return native.linux;
  },
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ setFocus: native.webviewFocus }),
}));
vi.mock("@tauri-apps/api/window", async () => ({
  ...(await import("@tauri-apps/api/dpi")),
  currentMonitor: native.currentMonitor,
  primaryMonitor: native.primaryMonitor,
  getAllWindows: async () =>
    (await native.liveWindows()).map((label) => ({
      label,
      isFocused: () => native.focused(label),
      isVisible: () => native.childVisible(label),
    })),
  getCurrentWindow: () => {
    const label = native.owner();
    return {
      label,
      setEnabled: (enabled: boolean) => {
        native.ownerEnabled(label, enabled);
        return native.enabled(enabled);
      },
      isEnabled: native.ownerIsEnabled,
      isVisible: async () => true,
      isMinimized: async () => false,
      isFocused: () => native.focused(label),
      setFocus: () => native.ownerFocus(label),
      outerPosition: native.ownerPosition,
      outerSize: native.ownerSize,
    };
  },
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  WebviewWindow: class {
    constructor(
      readonly label: string,
      options: ConstructorParameters<typeof WebviewWindow>[1],
    ) {
      native.create(label, options);
    }

    show = native.show;
    hide = () => native.hide(this.label);
    isVisible = () => native.childVisible(this.label);
    setFocus = native.focus;
    isFocused = () => native.focused(this.label);
    destroy = () => native.destroy(this.label);
    outerPosition = native.outerPosition;
    outerSize = native.outerSize;
    innerSize = native.innerSize;
    scaleFactor = native.scaleFactor;
    setMinSize = native.setMinSize;
    setSize = native.setSize;
    setPosition = native.setPosition;

    async once(event: string, listener: () => void) {
      if (event === "tauri://created") native.created(listener);
      if (event === "tauri://destroyed") native.destroyed(this.label, listener);
      return () => undefined;
    }
  },
}));

beforeEach(() => {
  vi.stubGlobal("BroadcastChannel", NodeBroadcastChannel);
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.clearAllMocks();
  native.owner.mockReset().mockReturnValue("workspace");
  native.created.mockReset().mockImplementation((accept) => accept());
  native.enabled.mockReset().mockResolvedValue(undefined);
  native.ownerIsEnabled.mockReset().mockResolvedValue(true);
  native.show.mockReset().mockResolvedValue(undefined);
  native.childVisible.mockReset().mockResolvedValue(true);
  native.hide.mockReset().mockResolvedValue(undefined);
  native.focus.mockReset().mockResolvedValue(undefined);
  native.focused.mockReset().mockResolvedValue(false);
  native.liveWindows.mockReset().mockResolvedValue(["workspace"]);
  native.ownerFocus.mockReset().mockResolvedValue(undefined);
  native.destroy.mockReset().mockResolvedValue(undefined);
  native.currentMonitor.mockReset().mockResolvedValue(null);
  native.primaryMonitor.mockReset().mockResolvedValue(null);
  native.ownerPosition.mockReset().mockResolvedValue(new PhysicalPosition(0, 0));
  native.ownerSize.mockReset().mockResolvedValue(new PhysicalSize(1440, 852));
  native.outerPosition.mockReset().mockResolvedValue(new PhysicalPosition(0, 0));
  native.outerSize.mockReset().mockResolvedValue(new PhysicalSize(936, 969));
  native.innerSize.mockReset().mockResolvedValue(new PhysicalSize(920, 930));
  native.scaleFactor.mockReset().mockResolvedValue(1);
  native.setMinSize.mockReset().mockResolvedValue(undefined);
  native.setSize.mockReset().mockResolvedValue(undefined);
  native.setPosition.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  native.linux = false;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const spec: NativePromptSpec = {
  title: "New Schema",
  message: "Enter the schema name.",
  buttons: [{ id: "create", label: "Create" }],
};

function hold() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

type WindowKind = "prompt" | "feature";

type ModalDimensions = Pick<NativePromptSpec, "width" | "height" | "minWidth" | "minHeight">;

function openModal(kind: WindowKind, signal: AbortSignal, dimensions: ModalDimensions = {}) {
  return kind === "prompt"
    ? openNativePrompt({ ...spec, ...dimensions }, signal)
    : openNativeFeatureWindow(
        {
          feature: "diagram",
          title: "Diagram",
          payload: null,
          width: 640,
          height: 480,
          ...dimensions,
        },
        signal,
      );
}

function childReady(index: number, kind: WindowKind = "prompt") {
  const [label] = native.create.mock.calls[index]!;
  const channel = new NodeBroadcastChannel(
    kind === "prompt" ? nativePromptChannelName(label) : nativeFeatureChannelName(label),
  );
  channel.postMessage({ type: "ready", label });
  return { label, channel };
}

const oversizedWindow = { width: 920, height: 930, minWidth: 620, minHeight: 900 };
const ownerMonitor = {
  scaleFactor: 1,
  workArea: {
    position: new PhysicalPosition(0, 0),
    size: new PhysicalSize(1440, 852),
  },
};

it.each(["prompt", "feature"] as const)(
  "fits the hidden native %s window before disabling its owner or showing it",
  async (kind) => {
    native.currentMonitor.mockResolvedValue(ownerMonitor);
    const resizing = hold();
    native.setSize.mockImplementationOnce(async () => {
      await resizing.promise;
      native.outerSize.mockResolvedValue(new PhysicalSize(936, 852));
      native.innerSize.mockResolvedValue(new PhysicalSize(920, 813));
    });
    native.setPosition.mockImplementationOnce(async (position) => {
      if (position instanceof PhysicalPosition) native.outerPosition.mockResolvedValue(position);
    });
    const controller = new AbortController();
    const opening = openModal(kind, controller.signal, oversizedWindow);
    let child: ReturnType<typeof childReady> | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      expect(native.create.mock.calls[0]?.[1]).toMatchObject({
        preventOverflow: true,
        visible: false,
      });
      expect(native.setSize).not.toHaveBeenCalled();
      child = childReady(0, kind);

      await waitFor(() => expect(native.setSize).toHaveBeenCalledOnce());
      expect(native.setMinSize).toHaveBeenCalledExactlyOnceWith(new LogicalSize(620, 813));
      expect(native.setSize.mock.calls[0]?.[0]).toMatchObject({ width: 920, height: 813 });
      expect(native.enabled).not.toHaveBeenCalled();
      expect(native.show).not.toHaveBeenCalled();

      resizing.release();
      await waitFor(() => expect(native.show).toHaveBeenCalledOnce());
      expect(native.setPosition.mock.calls.at(-1)?.[0]).toMatchObject({ x: 252, y: 0 });
      expect(native.enabled).toHaveBeenCalledExactlyOnceWith(false);
      expect(native.setPosition.mock.invocationCallOrder.at(-1)!).toBeLessThan(
        native.enabled.mock.invocationCallOrder[0]!,
      );
      expect(native.enabled.mock.invocationCallOrder[0]!).toBeLessThan(
        native.show.mock.invocationCallOrder[0]!,
      );
    } finally {
      resizing.release();
      controller.abort();
      child?.channel.close();
      await opening;
    }
  },
);

it.each(["prompt", "feature"] as const)(
  "stops fitting the native %s window if canceled during the hidden resize",
  async (kind) => {
    native.currentMonitor.mockResolvedValue(ownerMonitor);
    const adjustingMinimum = hold();
    native.setMinSize.mockReturnValueOnce(adjustingMinimum.promise);
    const controller = new AbortController();
    const opening = openModal(kind, controller.signal, oversizedWindow);
    let child: ReturnType<typeof childReady> | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      child = childReady(0, kind);
      await waitFor(() => expect(native.setMinSize).toHaveBeenCalledOnce());

      controller.abort();
      await expect(opening).resolves.toBeNull();
      adjustingMinimum.release();
      await adjustingMinimum.promise;

      expect(native.destroy).toHaveBeenCalledExactlyOnceWith(child.label);
      expect(native.setSize).not.toHaveBeenCalled();
      expect(native.setPosition).not.toHaveBeenCalled();
      expect(native.enabled).not.toHaveBeenCalled();
      expect(native.show).not.toHaveBeenCalled();
    } finally {
      adjustingMinimum.release();
      controller.abort();
      child?.channel.close();
      await opening;
    }
  },
);

it.each(["prompt", "feature"] as const)(
  "centers the native %s frame on its owner and clamps it to the owner's monitor",
  async (kind) => {
    native.currentMonitor.mockResolvedValue({
      scaleFactor: 1.5,
      workArea: {
        position: new PhysicalPosition(-1920, 40),
        size: new PhysicalSize(1920, 1040),
      },
    });
    native.ownerPosition.mockResolvedValue(new PhysicalPosition(-500, 100));
    native.ownerSize.mockResolvedValue(new PhysicalSize(1000, 700));
    native.outerPosition.mockResolvedValue(new PhysicalPosition(-1100, 100));
    native.outerSize.mockResolvedValue(new PhysicalSize(600, 400));
    native.innerSize.mockResolvedValue(new PhysicalSize(576, 350));
    native.scaleFactor.mockResolvedValue(1.5);
    native.setPosition.mockImplementation(async (position) => {
      if (position instanceof PhysicalPosition) native.outerPosition.mockResolvedValue(position);
    });
    const controller = new AbortController();
    const opening = openModal(kind, controller.signal);
    let child: ReturnType<typeof childReady> | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      child = childReady(0, kind);
      await waitFor(() => expect(native.show).toHaveBeenCalledOnce());
      expect(native.setPosition).toHaveBeenCalledExactlyOnceWith(new PhysicalPosition(-600, 250));
      expect(native.setSize).not.toHaveBeenCalled();
      expect(native.setPosition.mock.invocationCallOrder[0]!).toBeLessThan(
        native.show.mock.invocationCallOrder[0]!,
      );
    } finally {
      controller.abort();
      child?.channel.close();
      await opening;
    }
  },
);

it("waits for the hidden prompt to reach its owner's higher-DPI monitor", async () => {
  const destination = new PhysicalPosition(-1440, 30);
  native.currentMonitor.mockResolvedValue({
    scaleFactor: 2,
    workArea: { ...ownerMonitor.workArea, position: destination },
  });
  native.ownerPosition.mockResolvedValue(destination);
  native.ownerSize.mockResolvedValue(new PhysicalSize(1440, 852));
  native.setPosition.mockImplementationOnce(async () => {
    native.outerPosition.mockResolvedValue(destination);
    native.outerSize.mockResolvedValue(new PhysicalSize(1440, 852));
    native.innerSize.mockResolvedValue(new PhysicalSize(1408, 774));
    // The child can report its previous DPI on the first read after the native move.
    native.scaleFactor.mockResolvedValueOnce(1).mockResolvedValue(2);
  });
  const controller = new AbortController();
  const opening = openModal("prompt", controller.signal, oversizedWindow);
  let child: ReturnType<typeof childReady> | undefined;
  try {
    await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
    child = childReady(0);
    await waitFor(() => expect(native.show).toHaveBeenCalledOnce());

    expect(native.setMinSize).toHaveBeenCalledExactlyOnceWith(new LogicalSize(620, 387));
    expect(native.setSize).toHaveBeenCalledExactlyOnceWith(new LogicalSize(704, 387));
    expect(native.setPosition).toHaveBeenCalledExactlyOnceWith(destination);
    expect(native.scaleFactor).toHaveBeenCalledTimes(3);
    expect(native.scaleFactor.mock.invocationCallOrder[2]!).toBeLessThan(
      native.enabled.mock.invocationCallOrder[0]!,
    );
  } finally {
    controller.abort();
    child?.channel.close();
    await opening;
  }
});

it.each(["prompt", "feature"] as const)(
  "restores the owner and opens its next dialog when the retired %s child is still showing",
  async (kind) => {
    const showing = hold();
    native.show.mockReturnValueOnce(showing.promise);
    const first = new AbortController();
    const second = new AbortController();
    const opening = openModal(kind, first.signal);
    let next: Promise<unknown> | undefined;
    let child: ReturnType<typeof childReady> | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      child = childReady(0, kind);
      await waitFor(() => expect(native.show).toHaveBeenCalledOnce());
      expect(native.enabled.mock.calls).toEqual([[false]]);

      next = openModal(kind === "prompt" ? "feature" : "prompt", second.signal);
      first.abort();
      await waitFor(() => expect(native.destroy).toHaveBeenCalledExactlyOnceWith(child!.label));
      await expect(opening).resolves.toBeNull();
      await waitFor(() => expect(native.create).toHaveBeenCalledTimes(2));
      expect(native.enabled.mock.calls).toEqual([[false], [true]]);
      expect(native.enabled.mock.invocationCallOrder[1]!).toBeLessThan(
        native.create.mock.invocationCallOrder[1]!,
      );
      expect(native.focus).not.toHaveBeenCalled();

      showing.release();
      second.abort();
      await expect(next).resolves.toBeNull();
      expect(native.focus).not.toHaveBeenCalled();
    } finally {
      showing.release();
      first.abort();
      second.abort();
      child?.channel.close();
      await Promise.allSettled([opening, next]);
    }
  },
);

const showDeadlines = (["prompt", "feature"] as const).flatMap((kind) =>
  (["hidden", "visible", "unanswered"] as const).map((visibility) => ({ kind, visibility })),
);

it.each(showDeadlines)(
  "handles a delayed native $kind show with $visibility visibility",
  async ({ kind, visibility }) => {
    vi.useFakeTimers();
    const showing = hold();
    const checking = hold();
    native.show.mockReturnValueOnce(showing.promise);
    if (visibility === "unanswered") {
      native.childVisible.mockReturnValueOnce(checking.promise.then(() => true));
    } else {
      native.childVisible.mockResolvedValueOnce(visibility === "visible");
    }
    const first = new AbortController();
    const second = new AbortController();
    const failed = vi.fn();
    const opening = openModal(kind, first.signal).catch(failed);
    let next: Promise<unknown> | undefined;
    let child: ReturnType<typeof childReady> | undefined;
    try {
      await vi.waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      child = childReady(0, kind);
      await vi.waitFor(() => expect(native.show).toHaveBeenCalledOnce());
      expect(native.enabled.mock.calls).toEqual([[false]]);
      next = openModal(kind === "prompt" ? "feature" : "prompt", second.signal);

      await vi.advanceTimersByTimeAsync(kind === "prompt" ? 8_000 : 10_000);
      expect(native.childVisible).toHaveBeenCalledExactlyOnceWith(child.label);
      if (visibility === "hidden") {
        await vi.waitFor(() =>
          expect(failed).toHaveBeenCalledExactlyOnceWith(
            new Error(`Native ${kind} window was not shown`),
          ),
        );
        expect(native.focus).not.toHaveBeenCalled();
      } else {
        if (visibility === "visible") {
          await vi.waitFor(() => expect(native.focus).toHaveBeenCalledOnce());
        } else {
          await vi.advanceTimersByTimeAsync(10_000);
          expect(native.focus).not.toHaveBeenCalled();
        }
        expect(native.destroy).not.toHaveBeenCalled();
        expect(native.enabled.mock.calls).toEqual([[false]]);
        expect(native.create).toHaveBeenCalledOnce();
        const answer = { buttonId: "create", values: { name: "reports" } };
        child.channel.postMessage({ type: "result", label: child.label, result: answer });
        await expect(opening).resolves.toEqual(answer);
        expect(failed).not.toHaveBeenCalled();
      }

      expect(native.destroy).toHaveBeenCalledExactlyOnceWith(child.label);
      expect(native.enabled.mock.calls).toEqual([[false], [true]]);
      await vi.waitFor(() => expect(native.create).toHaveBeenCalledTimes(2));
      expect(native.enabled.mock.invocationCallOrder[1]!).toBeLessThan(
        native.create.mock.invocationCallOrder[1]!,
      );
    } finally {
      showing.release();
      checking.release();
      first.abort();
      second.abort();
      child?.channel.close();
      await Promise.allSettled([opening, next]);
    }
  },
);

it("returns a prompt answer and enables the owner while native focus is pending", async () => {
  const focus = hold();
  native.focus.mockReturnValueOnce(focus.promise);
  const lifecycle = new AbortController();
  const opening = openNativePrompt(spec, lifecycle.signal);
  let child: ReturnType<typeof childReady> | undefined;
  try {
    await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
    child = childReady(0);
    await waitFor(() => expect(native.focus).toHaveBeenCalledOnce());
    expect(native.enabled.mock.calls).toEqual([[false]]);

    const answer = { buttonId: "create", values: { name: "reports" } };
    child.channel.postMessage({ type: "result", label: child.label, result: answer });
    await waitFor(() => expect(native.enabled.mock.calls).toEqual([[false], [true]]));
    await expect(opening).resolves.toEqual(answer);
  } finally {
    focus.release();
    lifecycle.abort();
    child?.channel.close();
    await opening.catch(() => undefined);
  }
});

it("destroys the child and restores owner focus after a completed stay-open action", async () => {
  const controller = new AbortController();
  let session!: NativePromptSession;
  const onAction = vi.fn();
  const opening = openNativePrompt(
    { ...spec, buttons: [{ id: "save", label: "Save", stayOpen: true }] },
    controller.signal,
    { onSession: (current) => (session = current), onAction },
  );
  let child: ReturnType<typeof childReady> | undefined;
  try {
    await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
    child = childReady(0);
    const { label, channel } = child;
    native.focused.mockImplementation(async (window) => window === label);
    await waitFor(() => expect(native.focus).toHaveBeenCalledOnce());

    const answer = { buttonId: "save", values: { name: "reports" } };
    channel.postMessage({ type: "action", label, ...answer });
    await waitFor(() => expect(onAction).toHaveBeenCalledExactlyOnceWith("save", answer.values));
    expect(native.destroy).not.toHaveBeenCalled();
    expect(native.enabled.mock.calls).toEqual([[false]]);

    session.complete?.(answer);
    // The successful workspace commit unmounts its prompt gate immediately.
    controller.abort();
    await expect(opening).resolves.toEqual(answer);
    expect(native.destroy).toHaveBeenCalledExactlyOnceWith(label);
    expect(native.enabled.mock.calls).toEqual([[false], [true]]);
    expect(native.ownerFocus).toHaveBeenCalledExactlyOnceWith("workspace");
    expect(native.enabled.mock.invocationCallOrder[1]!).toBeLessThan(
      native.ownerFocus.mock.invocationCallOrder[0]!,
    );
    expect(native.ownerFocus.mock.invocationCallOrder[0]!).toBeLessThan(
      native.destroy.mock.invocationCallOrder[0]!,
    );
  } finally {
    controller.abort();
    child?.channel.close();
    await opening.catch(() => undefined);
  }
});

it("restores Linux webview focus even when the window manager already focused the owner", async () => {
  native.linux = true;
  let session!: NativePromptSession;
  const controller = new AbortController();
  const opening = openNativePrompt(spec, controller.signal, {
    onSession: (current) => (session = current),
  });
  let child: ReturnType<typeof childReady> | undefined;
  try {
    await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
    child = childReady(0);
    native.focused.mockImplementation(async (label) => label === "workspace");
    await waitFor(() => expect(native.focus).toHaveBeenCalledOnce());
    const answer = { buttonId: "create", values: {} };
    session.complete?.(answer);
    controller.abort();
    await expect(opening).resolves.toEqual(answer);
    expect(native.ownerFocus).not.toHaveBeenCalled();
    expect(native.webviewFocus).toHaveBeenCalledOnce();
    expect(native.enabled.mock.invocationCallOrder[1]!).toBeLessThan(
      native.webviewFocus.mock.invocationCallOrder[0]!,
    );
  } finally {
    controller.abort();
    child?.channel.close();
    await opening.catch(() => undefined);
  }
});

it.each([
  "foreground",
  "background",
  "other window",
  "owner gone",
  "re-enable retried",
  "re-enable failed",
  "destroy reply rejected with child gone",
  "aborted",
] as const)(
  "returns focus to the immediate owner only on an eligible %s prompt close",
  async (scenario) => {
    const owner = "quick-look-workspace-test";
    native.owner.mockReturnValue(owner);
    native.liveWindows.mockResolvedValue(
      scenario === "owner gone"
        ? ["workspace", "other-workspace"]
        : ["workspace", owner, "other-workspace"],
    );
    if (scenario === "destroy reply rejected with child gone")
      native.destroy.mockRejectedValueOnce(new Error("Destroy failed"));
    const enabling = hold();
    native.enabled.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      await enabling.promise;
      if (scenario === "owner gone" || scenario.startsWith("re-enable"))
        throw new Error("Owner could not be re-enabled");
    });
    if (scenario === "re-enable failed")
      native.enabled.mockRejectedValueOnce(new Error("Owner is still disabled"));
    if (scenario === "owner gone" || scenario.startsWith("re-enable"))
      native.ownerIsEnabled
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true)
        .mockResolvedValue(false);
    const lifecycle = new AbortController();
    const opening = openNativePrompt(spec, lifecycle.signal);
    let child: ReturnType<typeof childReady> | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      child = childReady(0);
      const { label } = child;
      await waitFor(() => expect(native.focus).toHaveBeenCalledOnce());
      native.focused.mockImplementation(
        async (window) =>
          (window === label && scenario !== "background") ||
          (window === "other-workspace" && scenario === "other window"),
      );

      const answer = { buttonId: null, values: {} };
      child.channel.postMessage({ type: "result", label, result: answer });
      await waitFor(() => expect(native.ownerEnabled).toHaveBeenLastCalledWith(owner, true));
      expect(native.destroy).toHaveBeenCalledExactlyOnceWith(label);
      expect(native.ownerFocus).not.toHaveBeenCalled();
      if (scenario === "aborted") lifecycle.abort();
      enabling.release();
      await expect(opening).resolves.toEqual(answer);
      expect(native.enabled.mock.calls).toEqual(
        scenario.startsWith("re-enable") ? [[false], [true], [true]] : [[false], [true]],
      );
      if (
        scenario === "foreground" ||
        scenario === "re-enable retried" ||
        scenario === "destroy reply rejected with child gone"
      ) {
        expect(native.ownerFocus).toHaveBeenCalledExactlyOnceWith(owner);
        expect(native.focused.mock.invocationCallOrder[0]!).toBeLessThan(
          native.destroy.mock.invocationCallOrder[0]!,
        );
      } else expect(native.ownerFocus).not.toHaveBeenCalled();
    } finally {
      enabling.release();
      lifecycle.abort();
      child?.channel.close();
      await opening.catch(() => undefined);
    }
  },
);

it.each(["while visible", "after Cancel"] as const)(
  "keeps serving the native prompt if window focus fails %s",
  async (timing) => {
    let failFocus!: (error: Error) => void;
    native.focus.mockReturnValueOnce(new Promise<void>((_, reject) => (failFocus = reject)));
    const closeChannel = vi.fn();
    vi.stubGlobal(
      "BroadcastChannel",
      class extends NodeBroadcastChannel {
        override close() {
          closeChannel();
          super.close();
        }
      },
    );
    const lifecycle = new AbortController();
    const opening = openNativePrompt(spec, lifecycle.signal);
    let child: ReturnType<typeof childReady> | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      child = childReady(0);
      await waitFor(() => expect(native.focus).toHaveBeenCalledOnce());
      const reply = (result: { buttonId: string | null; values: Record<string, string> }) =>
        child!.channel.postMessage({ type: "result", label: child!.label, result });

      const cancel = { buttonId: null, values: {} };
      const accepted = { buttonId: "create", values: { name: "reports" } };
      if (timing === "after Cancel") {
        reply(cancel);
        await waitFor(() => expect(closeChannel).toHaveBeenCalledOnce());
      }
      failFocus(new Error("Windows denied foreground focus"));
      if (timing === "while visible") reply(accepted);

      await expect(opening).resolves.toEqual(timing === "while visible" ? accepted : cancel);
      expect(native.destroy).toHaveBeenCalledExactlyOnceWith(child.label);
      expect(native.enabled.mock.calls).toEqual([[false], [true]]);
    } finally {
      lifecycle.abort();
      failFocus(new Error("Focus fixture disposed"));
      child?.channel.close();
      await opening.catch(() => undefined);
    }
  },
);

it.each(["answered", "aborted"] as const)(
  "delivers active updates and ignores later updates after the native prompt is %s",
  async (end) => {
    const lifecycle = new AbortController();
    let session!: NativePromptSession;
    const opening = openNativePrompt(spec, lifecycle.signal, {
      onSession: (current) => (session = current),
    });
    let peer: NodeBroadcastChannel | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      const [label] = native.create.mock.calls[0]!;
      const messages: NativePromptChannelMessage[] = [];
      peer = new NodeBroadcastChannel(nativePromptChannelName(label));
      peer.onmessage = (event) => messages.push(event.data as NativePromptChannelMessage);
      peer.postMessage({ type: "hello", label });
      peer.postMessage({ type: "ready", label });
      await waitFor(() => expect(native.focus).toHaveBeenCalledOnce());
      expect(native.enabled).toHaveBeenLastCalledWith(false);

      const updated = { ...spec, message: "Choose a different name." };
      session.update(updated);
      await waitFor(() =>
        expect(messages).toContainEqual({ type: "prompt", label, spec: updated }),
      );

      const answer = { buttonId: "create", values: { name: "reports" } };
      if (end === "answered") peer.postMessage({ type: "result", label, result: answer });
      else lifecycle.abort();
      await expect(opening).resolves.toEqual(end === "answered" ? answer : null);
      expect(native.enabled).toHaveBeenLastCalledWith(true);

      // Native result handling can re-render the caller after the transport has closed.
      expect(() => session.update({ ...spec, message: "Finished." })).not.toThrow();
    } finally {
      lifecycle.abort();
      peer?.close();
      await opening.catch(() => undefined);
    }
  },
);

it.each([
  "answered",
  "aborted during disable",
  "answered with a temporary enable rejection",
] as const)(
  "keeps the next child queued until the prior owner is enabled when the prompt is %s",
  async (end) => {
    const disable = hold();
    const enable = hold();
    const retryEnable = hold();
    const retries = end === "answered with a temporary enable rejection";
    native.enabled
      .mockImplementationOnce(async () => {
        if (end === "aborted during disable") await disable.promise;
      })
      .mockImplementationOnce(async () => {
        await enable.promise;
        if (retries) throw new Error("Owner could not be re-enabled");
      });
    if (retries) {
      native.enabled.mockReturnValueOnce(retryEnable.promise);
      native.ownerIsEnabled
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
    }
    const first = new AbortController();
    const second = new AbortController();
    const opening = openNativePrompt(spec, first.signal);
    let next: Promise<unknown> | undefined;
    let a: ReturnType<typeof childReady> | undefined;
    let b: ReturnType<typeof childReady> | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      a = childReady(0);
      await waitFor(() => expect(native.enabled).toHaveBeenCalledExactlyOnceWith(false));
      next = openNativePrompt(spec, second.signal);
      await waitFor(() => expect(native.owner).toHaveBeenCalledTimes(2));

      const answer = { buttonId: "create", values: { name: "reports" } };
      if (end === "aborted during disable") {
        first.abort();
        // Let the previously admitted Promise queue drain with the native disable still pending.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(native.create).toHaveBeenCalledOnce();
        disable.release();
      } else {
        a.channel.postMessage({ type: "result", label: a.label, result: answer });
      }
      await waitFor(() => expect(native.enabled).toHaveBeenLastCalledWith(true));
      expect(native.create).toHaveBeenCalledOnce();
      enable.release();
      if (retries) {
        await waitFor(() => expect(native.enabled.mock.calls).toEqual([[false], [true], [true]]));
        expect(native.create).toHaveBeenCalledOnce();
        retryEnable.release();
      }

      await expect(opening).resolves.toEqual(end === "aborted during disable" ? null : answer);
      await waitFor(() => expect(native.create).toHaveBeenCalledTimes(2));
      b = childReady(1);
      const restored = retries ? [[false], [true], [true]] : [[false], [true]];
      await waitFor(() => expect(native.enabled.mock.calls).toEqual([...restored, [false]]));
      second.abort();
      await expect(next).resolves.toBeNull();
      expect(native.enabled.mock.calls).toEqual([...restored, [false], [true]]);
    } finally {
      first.abort();
      second.abort();
      disable.release();
      enable.release();
      retryEnable.release();
      a?.channel.close();
      b?.channel.close();
      await Promise.allSettled([opening, next]);
    }
  },
);

it.each(["rejected", "held", "held during abort"] as const)(
  "recovers the native owner when its disable acknowledgement is %s",
  async (fault) => {
    const disable = hold();
    const enable = hold();
    let enabled = true;
    native.enabled
      .mockImplementationOnce(async (value) => {
        enabled = value;
        if (fault === "rejected") throw new Error("Disable acknowledgement rejected");
        await disable.promise;
      })
      .mockImplementationOnce(async (value) => {
        await enable.promise;
        enabled = value;
      })
      .mockImplementation(async (value) => {
        enabled = value;
      });
    native.ownerIsEnabled.mockImplementation(async () => enabled);
    const first = new AbortController();
    const second = new AbortController();
    const opening = openNativePrompt(spec, first.signal);
    let next: Promise<unknown> | undefined;
    let a: ReturnType<typeof childReady> | undefined;
    let b: ReturnType<typeof childReady> | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      a = childReady(0);
      await waitFor(() => expect(native.enabled).toHaveBeenCalledExactlyOnceWith(false));
      expect(enabled).toBe(false);
      next = openNativePrompt(spec, second.signal);
      await waitFor(() => expect(native.owner).toHaveBeenCalledTimes(2));

      const answer = { buttonId: "create", values: { name: "reports" } };
      if (fault === "held during abort") first.abort();
      else {
        await waitFor(() => expect(native.show).toHaveBeenCalledOnce());
        a.channel.postMessage({ type: "result", label: a.label, result: answer });
      }

      await waitFor(() => expect(native.enabled).toHaveBeenLastCalledWith(true));
      expect(native.ownerIsEnabled).toHaveBeenCalledTimes(3);
      expect(native.create).toHaveBeenCalledOnce();
      expect(enabled).toBe(false);
      if (fault === "held during abort") expect(native.show).not.toHaveBeenCalled();
      enable.release();

      await expect(opening).resolves.toEqual(fault === "held during abort" ? null : answer);
      await waitFor(() => expect(native.create).toHaveBeenCalledTimes(2));
      expect(enabled).toBe(true);
      b = childReady(1);
      await waitFor(() => expect(native.enabled.mock.calls).toEqual([[false], [true], [false]]));
      expect(enabled).toBe(false);

      // The old acknowledgement can arrive even as the new prompt holds the same owner.
      disable.release();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(native.enabled.mock.calls).toEqual([[false], [true], [false]]);
      expect(enabled).toBe(false);
      second.abort();
      await expect(next).resolves.toBeNull();
      expect(enabled).toBe(true);
    } finally {
      first.abort();
      second.abort();
      disable.release();
      enable.release();
      a?.channel.close();
      b?.channel.close();
      await Promise.allSettled([opening, next]);
    }
  },
);

it("cleans up only the abandoned child if native creation completes after abort", async () => {
  let created!: () => void;
  native.created.mockImplementationOnce((accept) => (created = accept));
  native.destroy.mockRejectedValueOnce(new Error("The first window is still being created"));
  const first = new AbortController();
  const second = new AbortController();
  const opening = openNativePrompt(spec, first.signal);
  let next: Promise<unknown> | undefined;
  try {
    await waitFor(() => expect(native.created).toHaveBeenCalledOnce());
    const [abandoned] = native.create.mock.calls[0]!;
    next = openNativePrompt(spec, second.signal);
    await waitFor(() => expect(native.owner).toHaveBeenCalledTimes(2));
    first.abort();
    await expect(opening).resolves.toBeNull();
    await waitFor(() => expect(native.create).toHaveBeenCalledTimes(2));

    created();
    await waitFor(() => expect(native.destroy.mock.calls).toEqual([[abandoned], [abandoned]]));
    expect(native.enabled).not.toHaveBeenCalled();
    expect(native.focus).not.toHaveBeenCalled();
  } finally {
    first.abort();
    second.abort();
    await Promise.allSettled([opening, next]);
  }
});

it.each(["prompt", "feature"] as const)(
  "releases a queued modal if native creation of the first %s stalls",
  async (firstKind) => {
    vi.useFakeTimers();
    const secondKind = firstKind === "prompt" ? "feature" : "prompt";
    let created!: () => void;
    native.created.mockImplementationOnce((accept) => (created = accept));
    const destroying = hold();
    native.destroy.mockReturnValueOnce(destroying.promise);
    const first = new AbortController();
    const second = new AbortController();
    const failed = vi.fn();
    const opening = openModal(firstKind, first.signal).catch(failed);
    let next: Promise<unknown> | undefined;
    let follower: ReturnType<typeof childReady> | undefined;
    try {
      await vi.waitFor(() => expect(native.created).toHaveBeenCalledOnce());
      const [abandoned] = native.create.mock.calls[0]!;
      next = openModal(secondKind, second.signal);
      await vi.waitFor(() => expect(native.owner).toHaveBeenCalledTimes(2));
      expect(native.create).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(10_000);
      expect(failed).toHaveBeenCalledExactlyOnceWith(
        new Error(`Native ${firstKind} window was not created`),
      );
      expect(native.destroy).toHaveBeenCalledExactlyOnceWith(abandoned);
      expect(native.enabled).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(native.create).toHaveBeenCalledTimes(2));
      follower = childReady(1, secondKind);
      await vi.waitFor(() => expect(native.focus).toHaveBeenCalledOnce());

      created();
      await vi.waitFor(() => expect(native.destroy.mock.calls).toEqual([[abandoned], [abandoned]]));
      expect(native.enabled.mock.calls).toEqual([[false]]);
      second.abort();
      await expect(next).resolves.toBeNull();
      expect(native.destroy.mock.calls.at(-1)).toEqual([follower.label]);
      expect(native.enabled.mock.calls).toEqual([[false], [true]]);
    } finally {
      first.abort();
      second.abort();
      destroying.release();
      follower?.channel.close();
      await Promise.allSettled([opening, next]);
    }
  },
);

it.each(["prompt", "feature"] as const)(
  "keeps a %s and its follower uncreated while the owner is already disabled",
  async (kind) => {
    native.ownerIsEnabled.mockResolvedValue(false);
    const first = new AbortController();
    const follower = new AbortController();
    const opening = openModal(kind, first.signal);
    let child: ReturnType<typeof childReady> | undefined;
    let next: Promise<unknown> | undefined;
    try {
      await waitFor(() => expect(native.ownerIsEnabled).toHaveBeenCalled());
      next = openModal(kind === "prompt" ? "feature" : "prompt", follower.signal);
      await waitFor(() => expect(native.owner).toHaveBeenCalledTimes(2));
      expect(native.enabled).not.toHaveBeenCalled();
      expect(native.show).not.toHaveBeenCalled();
      expect(native.create).not.toHaveBeenCalled();

      native.ownerIsEnabled.mockResolvedValue(true);
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      child = childReady(0, kind);
      await waitFor(() => expect(native.show).toHaveBeenCalledOnce());
      expect(native.enabled.mock.calls).toEqual([[false]]);
      first.abort();
      await expect(opening).resolves.toBeNull();
      await waitFor(() => expect(native.create).toHaveBeenCalledTimes(2));
      expect(native.enabled.mock.calls).toEqual([[false], [true]]);
      follower.abort();
      await expect(next).resolves.toBeNull();
    } finally {
      first.abort();
      follower.abort();
      child?.channel.close();
      await Promise.allSettled([opening, next]);
    }
  },
);

it("keeps another workspace's modal disabled and focused when a prompt completes", async () => {
  const first = new AbortController();
  const second = new AbortController();
  native.owner.mockReturnValue("workspace-a");
  const opening = openModal("prompt", first.signal);
  let next: Promise<unknown> | undefined;
  let prompt: ReturnType<typeof childReady> | undefined;
  let feature: ReturnType<typeof childReady> | undefined;
  try {
    await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
    prompt = childReady(0);
    await waitFor(() => expect(native.ownerEnabled).toHaveBeenCalledWith("workspace-a", false));

    native.owner.mockReturnValue("workspace-b");
    next = openModal("feature", second.signal);
    await waitFor(() => expect(native.create).toHaveBeenCalledTimes(2));
    feature = childReady(1, "feature");
    await waitFor(() => expect(native.ownerEnabled).toHaveBeenCalledWith("workspace-b", false));
    expect(native.create.mock.calls.map(([, options]) => options?.parent)).toEqual([
      expect.objectContaining({ label: "workspace-a" }),
      expect.objectContaining({ label: "workspace-b" }),
    ]);

    native.liveWindows.mockResolvedValue(["workspace-a", "workspace-b", feature.label]);
    native.focused.mockImplementation(
      async (label) => label === prompt!.label || label === feature!.label,
    );
    const answer = { buttonId: "create", values: { name: "reports" } };
    prompt.channel.postMessage({ type: "result", label: prompt.label, result: answer });
    await expect(opening).resolves.toEqual(answer);
    expect(native.ownerEnabled.mock.calls).toEqual([
      ["workspace-a", false],
      ["workspace-b", false],
      ["workspace-a", true],
    ]);
    expect(native.destroy).toHaveBeenCalledExactlyOnceWith(prompt.label);
    expect(native.ownerFocus).not.toHaveBeenCalled();

    second.abort();
    await expect(next).resolves.toBeNull();
    expect(native.ownerEnabled).toHaveBeenLastCalledWith("workspace-b", true);
  } finally {
    first.abort();
    second.abort();
    prompt?.channel.close();
    feature?.channel.close();
    await Promise.allSettled([opening, next]);
  }
});

it("cancels a waiting prompt without enabling an owner held by another modal", async () => {
  native.ownerIsEnabled.mockResolvedValue(false);
  const first = new AbortController();
  const follower = new AbortController();
  const opening = openModal("prompt", first.signal);
  let next: Promise<unknown> | undefined;
  try {
    await waitFor(() => expect(native.ownerIsEnabled).toHaveBeenCalled());
    next = openModal("feature", follower.signal);
    await waitFor(() => expect(native.owner).toHaveBeenCalledTimes(2));
    expect(native.create).not.toHaveBeenCalled();

    first.abort();
    await expect(opening).resolves.toBeNull();
    const priorInputChecks = native.ownerIsEnabled.mock.calls.length;
    await waitFor(() =>
      expect(native.ownerIsEnabled.mock.calls.length).toBeGreaterThan(priorInputChecks),
    );
    follower.abort();
    await expect(next).resolves.toBeNull();
    expect(native.create).not.toHaveBeenCalled();
    expect(native.destroy).not.toHaveBeenCalled();
    expect(native.enabled).not.toHaveBeenCalled();
    expect(native.show).not.toHaveBeenCalled();
  } finally {
    first.abort();
    follower.abort();
    await Promise.allSettled([opening, next]);
  }
});

it.each(["prompt", "feature"] as const)(
  "also waits for a picker that disables the owner while the %s is starting",
  async (kind) => {
    const lifecycle = new AbortController();
    const opening = openModal(kind, lifecycle.signal);
    let child: ReturnType<typeof childReady> | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      native.ownerIsEnabled.mockResolvedValue(false);
      child = childReady(0, kind);
      await waitFor(() => expect(native.ownerIsEnabled).toHaveBeenCalledTimes(2));
      expect(native.enabled).not.toHaveBeenCalled();
      expect(native.show).not.toHaveBeenCalled();

      native.ownerIsEnabled.mockResolvedValue(true);
      await waitFor(() => expect(native.show).toHaveBeenCalledOnce());
      lifecycle.abort();
      await expect(opening).resolves.toBeNull();
      expect(native.enabled.mock.calls).toEqual([[false], [true]]);
    } finally {
      lifecycle.abort();
      child?.channel.close();
      await opening.catch(() => undefined);
    }
  },
);

it.each(["prompt", "feature"] as const)(
  "keeps a different kind of modal queued while the owner of a %s is restored",
  async (firstKind) => {
    const secondKind = firstKind === "prompt" ? "feature" : "prompt";
    const restore = hold();
    native.enabled.mockResolvedValueOnce(undefined).mockReturnValueOnce(restore.promise);
    const first = new AbortController();
    const second = new AbortController();
    const opening = openModal(firstKind, first.signal);
    let next: Promise<unknown> | undefined;
    let a: ReturnType<typeof childReady> | undefined;
    let b: ReturnType<typeof childReady> | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      a = childReady(0, firstKind);
      await waitFor(() => expect(native.ownerEnabled.mock.calls).toEqual([["workspace", false]]));
      next = openModal(secondKind, second.signal);
      await waitFor(() => expect(native.owner).toHaveBeenCalledTimes(2));
      expect(native.create).toHaveBeenCalledOnce();

      first.abort();
      await waitFor(() => expect(native.ownerEnabled).toHaveBeenLastCalledWith("workspace", true));
      expect(native.create).toHaveBeenCalledOnce();
      restore.release();

      await expect(opening).resolves.toBeNull();
      await waitFor(() => expect(native.create).toHaveBeenCalledTimes(2));
      b = childReady(1, secondKind);
      await waitFor(() => expect(native.ownerEnabled).toHaveBeenCalledTimes(3));
      second.abort();
      await expect(next).resolves.toBeNull();
      expect(native.ownerEnabled.mock.calls).toEqual([
        ["workspace", false],
        ["workspace", true],
        ["workspace", false],
        ["workspace", true],
      ]);
    } finally {
      first.abort();
      second.abort();
      restore.release();
      a?.channel.close();
      b?.channel.close();
      await Promise.allSettled([opening, next]);
    }
  },
);

it.each(["answered", "aborted"] as const)(
  "waits for the %s prompt window to be destroyed before restoring the owner",
  async (end) => {
    const destruction = hold();
    native.destroy.mockReturnValueOnce(destruction.promise);
    const prompt = new AbortController();
    const feature = new AbortController();
    const opening = openModal("prompt", prompt.signal);
    let next: Promise<unknown> | undefined;
    let a: ReturnType<typeof childReady> | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      a = childReady(0);
      await waitFor(() =>
        expect(native.ownerEnabled).toHaveBeenCalledExactlyOnceWith("workspace", false),
      );
      next = openModal("feature", feature.signal);
      await waitFor(() => expect(native.owner).toHaveBeenCalledTimes(2));

      const answer = { buttonId: "create", values: { name: "reports" } };
      if (end === "answered") {
        a.channel.postMessage({ type: "result", label: a.label, result: answer });
      } else prompt.abort();
      await waitFor(() => expect(native.destroy).toHaveBeenCalledExactlyOnceWith(a!.label));
      expect(native.ownerEnabled).toHaveBeenCalledExactlyOnceWith("workspace", false);
      expect(native.create).toHaveBeenCalledOnce();

      destruction.release();
      await expect(opening).resolves.toEqual(end === "answered" ? answer : null);
      await waitFor(() => expect(native.create).toHaveBeenCalledTimes(2));
      expect(native.ownerEnabled).toHaveBeenLastCalledWith("workspace", true);
      feature.abort();
      await expect(next).resolves.toBeNull();
    } finally {
      destruction.release();
      prompt.abort();
      feature.abort();
      a?.channel.close();
      await Promise.allSettled([opening, next]);
    }
  },
);

it.each(["prompt", "feature"] as const)(
  "restores the owner when the %s child reports destruction before its IPC reply",
  async (kind) => {
    const destruction = hold();
    native.destroy.mockReturnValueOnce(destruction.promise);
    const first = new AbortController();
    const second = new AbortController();
    const opening = openModal(kind, first.signal);
    let next: Promise<unknown> | undefined;
    let child: ReturnType<typeof childReady> | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      child = childReady(0, kind);
      const { label, channel } = child;
      native.focused.mockImplementation(async (window) => window === label);
      await waitFor(() => expect(native.focus).toHaveBeenCalledOnce());
      next = openModal(kind === "prompt" ? "feature" : "prompt", second.signal);
      await waitFor(() => expect(native.owner).toHaveBeenCalledTimes(2));

      const answer = { buttonId: "create", values: { name: "reports" } };
      channel.postMessage({ type: "result", label, result: answer });
      await waitFor(() => expect(native.destroy).toHaveBeenCalledExactlyOnceWith(label));
      expect(native.ownerEnabled).toHaveBeenCalledExactlyOnceWith("workspace", false);
      expect(native.create).toHaveBeenCalledOnce();

      const onDestroyed = native.destroyed.mock.calls.find(([window]) => window === label)?.[1];
      expect(onDestroyed).toBeTypeOf("function");
      onDestroyed?.();
      await waitFor(() => expect(native.ownerEnabled).toHaveBeenLastCalledWith("workspace", true));
      await expect(opening).resolves.toEqual(answer);
      await waitFor(() => expect(native.create).toHaveBeenCalledTimes(2));
      expect(native.ownerFocus).toHaveBeenCalledExactlyOnceWith("workspace");
      expect(native.ownerEnabled.mock.invocationCallOrder[1]!).toBeLessThan(
        native.create.mock.invocationCallOrder[1]!,
      );
      expect(native.destroy).toHaveBeenCalledExactlyOnceWith(label);
    } finally {
      destruction.release();
      first.abort();
      second.abort();
      child?.channel.close();
      await Promise.allSettled([opening, next]);
    }
  },
);

it.each(["rejected", "acknowledged"] as const)(
  "keeps a queued prompt from replacing a still-live feature when destroy is %s",
  async (attempt) => {
    const retry = hold();
    if (attempt === "rejected") native.destroy.mockRejectedValueOnce(new Error("Destroy failed"));
    else native.destroy.mockResolvedValueOnce(undefined);
    native.destroy.mockReturnValueOnce(retry.promise);
    const feature = new AbortController();
    const follower = new AbortController();
    const opening = openModal("feature", feature.signal);
    let child: ReturnType<typeof childReady> | undefined;
    let next: Promise<unknown> | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      child = childReady(0, "feature");
      const { label, channel } = child;
      native.liveWindows.mockResolvedValue(["workspace", label]);
      await waitFor(() => expect(native.focus).toHaveBeenCalledOnce());
      next = openModal("prompt", follower.signal);
      await waitFor(() => expect(native.owner).toHaveBeenCalledTimes(2));

      channel.postMessage({ type: "result", label, result: null });
      await waitFor(() => expect(native.destroy.mock.calls).toEqual([[label], [label]]));
      expect(native.enabled.mock.calls).toEqual([[false]]);
      expect(native.create).toHaveBeenCalledOnce();
      native.liveWindows.mockResolvedValue(["workspace"]);
      native.destroyed.mock.calls.find(([window]) => window === label)?.[1]();

      await expect(opening).resolves.toBeNull();
      await waitFor(() => expect(native.create).toHaveBeenCalledTimes(2));
      expect(native.enabled.mock.calls).toEqual([[false], [true]]);
      follower.abort();
      await expect(next).resolves.toBeNull();
    } finally {
      feature.abort();
      follower.abort();
      retry.release();
      child?.channel.close();
      await Promise.allSettled([opening, next]);
    }
  },
);

it.each(["hidden", "still visible"] as const)(
  "recovers the owner when a completed feature cannot be destroyed and is %s",
  async (state) => {
    const error = new Error("Destroy failed");
    native.destroy.mockRejectedValueOnce(error).mockRejectedValueOnce(error);
    if (state === "still visible") native.hide.mockRejectedValueOnce(new Error("Hide failed"));
    const feature = new AbortController();
    const follower = new AbortController();
    const retry = new AbortController();
    const opening = openModal("feature", feature.signal);
    let child: ReturnType<typeof childReady> | undefined;
    let next: Promise<unknown> | undefined;
    let reopen: Promise<unknown> | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      child = childReady(0, "feature");
      const { label, channel } = child;
      native.liveWindows.mockResolvedValue(["workspace", label]);
      if (state === "hidden") {
        native.hide.mockImplementationOnce(async () => {
          native.childVisible.mockImplementation(async (window) => window !== label);
        });
      }
      await waitFor(() => expect(native.focus).toHaveBeenCalledOnce());
      native.focused.mockImplementation(async (window) => window === label);
      next = openModal("prompt", follower.signal);
      const fallback = vi.fn();
      void next.catch(fallback);
      await waitFor(() => expect(native.owner).toHaveBeenCalledTimes(2));

      const answer = { confirmed: true };
      channel.postMessage({ type: "result", label, result: answer });
      await expect(opening).resolves.toEqual(answer);
      expect(native.hide).toHaveBeenCalledExactlyOnceWith(label);
      expect(native.enabled.mock.calls).toEqual([[false], [true]]);

      if (state === "hidden") {
        await waitFor(() => expect(native.create).toHaveBeenCalledTimes(2));
        expect(fallback).not.toHaveBeenCalled();
        expect(native.ownerFocus).toHaveBeenCalledExactlyOnceWith("workspace");
        follower.abort();
        await expect(next).resolves.toBeNull();
      } else {
        await waitFor(() => expect(fallback).toHaveBeenCalledOnce());
        expect(native.create).toHaveBeenCalledOnce();
        expect(native.ownerFocus).not.toHaveBeenCalled();

        native.liveWindows.mockResolvedValue(["workspace"]);
        reopen = openModal("prompt", retry.signal);
        await waitFor(() => expect(native.create).toHaveBeenCalledTimes(2));
        retry.abort();
        await expect(reopen).resolves.toBeNull();
      }
    } finally {
      feature.abort();
      follower.abort();
      retry.abort();
      child?.channel.close();
      await Promise.allSettled([opening, next, reopen]);
    }
  },
);

it("opens a prompt inside a native feature without enabling the workspace behind it", async () => {
  const feature = new AbortController();
  const prompt = new AbortController();
  const opening = openModal("feature", feature.signal);
  let nested: Promise<unknown> | undefined;
  let a: ReturnType<typeof childReady> | undefined;
  let b: ReturnType<typeof childReady> | undefined;
  try {
    await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
    a = childReady(0, "feature");
    await waitFor(() => expect(native.ownerEnabled).toHaveBeenLastCalledWith("workspace", false));

    native.owner.mockReturnValueOnce(a.label);
    nested = openModal("prompt", prompt.signal);
    await waitFor(() => expect(native.create).toHaveBeenCalledTimes(2));
    b = childReady(1);
    await waitFor(() => expect(native.ownerEnabled).toHaveBeenLastCalledWith(a!.label, false));
    prompt.abort();
    await expect(nested).resolves.toBeNull();
    expect(native.ownerEnabled.mock.calls).toEqual([
      ["workspace", false],
      [a.label, false],
      [a.label, true],
    ]);

    feature.abort();
    await expect(opening).resolves.toBeNull();
    expect(native.ownerEnabled).toHaveBeenLastCalledWith("workspace", true);
  } finally {
    feature.abort();
    prompt.abort();
    a?.channel.close();
    b?.channel.close();
    await Promise.allSettled([opening, nested]);
  }
});

it("removes an aborted queued prompt without admitting the next feature early", async () => {
  const feature = new AbortController();
  const queued = new AbortController();
  const nextFeature = new AbortController();
  const opening = openModal("feature", feature.signal);
  let cancelled: Promise<unknown> | undefined;
  let next: Promise<unknown> | undefined;
  let a: ReturnType<typeof childReady> | undefined;
  try {
    await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
    a = childReady(0, "feature");
    await waitFor(() => expect(native.ownerEnabled).toHaveBeenLastCalledWith("workspace", false));
    cancelled = openModal("prompt", queued.signal);
    await waitFor(() => expect(native.owner).toHaveBeenCalledTimes(2));
    next = openModal("feature", nextFeature.signal);
    await waitFor(() => expect(native.owner).toHaveBeenCalledTimes(3));

    queued.abort();
    await expect(cancelled).resolves.toBeNull();
    expect(native.create).toHaveBeenCalledOnce();
    expect(native.ownerEnabled).toHaveBeenCalledExactlyOnceWith("workspace", false);

    feature.abort();
    await expect(opening).resolves.toBeNull();
    await waitFor(() => expect(native.create).toHaveBeenCalledTimes(2));
    nextFeature.abort();
    await expect(next).resolves.toBeNull();
  } finally {
    feature.abort();
    queued.abort();
    nextFeature.abort();
    a?.channel.close();
    await Promise.allSettled([opening, cancelled, next]);
  }
});
