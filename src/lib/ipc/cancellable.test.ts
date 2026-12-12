import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cancellable, isCancelled } from "./cancellable";
import { invoke } from "./transport";

vi.mock("./transport", async (orig) => ({
  ...(await orig<typeof import("./transport")>()),
  invoke: vi.fn(async () => undefined),
}));

const cancels = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "cancel_query");

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(invoke).mockClear();
});
afterEach(() => vi.useRealTimers());

describe("cancellable", () => {
  it("gives a call without a signal no query id and sends no cancel", async () => {
    const call = vi.fn(async (id: string | null) => id);
    await expect(cancellable("c1", undefined, call)).resolves.toBeNull();
    expect(cancels()).toEqual([]);
  });

  it("abort sends cancel_query for the call's id and rejects at once with CANCELLED", async () => {
    const ctl = new AbortController();
    let id: string | null = null;
    const result = cancellable("c1", ctl.signal, (queryId) => {
      id = queryId;
      return new Promise<never>(() => {}); // the driver cannot cancel: it never answers
    });
    const settled = result.catch((e: unknown) => e);
    expect(id).toEqual(expect.any(String));
    ctl.abort();
    const err = await settled;
    expect(isCancelled(err)).toBe(true);
    expect(cancels()).toEqual([["cancel_query", { connectionId: "c1", queryId: id }]]);
  });

  it("sends the cancel again until the call ends, in case it came before the id was registered", async () => {
    const ctl = new AbortController();
    let finish: (v: string) => void = () => {};
    const result = cancellable(
      "c1",
      ctl.signal,
      () => new Promise<string>((resolve) => (finish = resolve)),
    );
    const settled = result.catch(() => undefined);
    ctl.abort();
    await settled;
    expect(cancels()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(cancels()).toHaveLength(2);
    finish("late");
    await vi.advanceTimersByTimeAsync(5000);
    expect(cancels()).toHaveLength(2);
  });

  it("an already aborted signal never starts the call", async () => {
    const ctl = new AbortController();
    ctl.abort();
    const call = vi.fn(async () => 1);
    await expect(cancellable("c1", ctl.signal, call)).rejects.toMatchObject({ code: "CANCELLED" });
    expect(call).not.toHaveBeenCalled();
  });

  it("a call that finishes first returns its result and leaves nothing to cancel", async () => {
    const ctl = new AbortController();
    await expect(cancellable("c1", ctl.signal, async () => 7)).resolves.toBe(7);
    ctl.abort();
    await vi.advanceTimersByTimeAsync(2000);
    expect(cancels()).toEqual([]);
  });
});
