import type { InvokeArgs } from "../transport";
import { mockError } from "./transport";

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const MAX_PENDING = 256;
const CANCEL_TTL_MS = 60_000;

export interface MockTransferJob {
  cancelled: boolean;
}

/** Tracks one transfer domain's active work and explicit cancels that arrived before it. */
export function mockTransferJobs(idField: "exportId" | "importId" | "jobId") {
  const label = idField.slice(0, -2);
  const running = new Map<string, MockTransferJob>();
  const pending = new Map<string, number>();
  const key = (id: string) => (idField === "jobId" ? id.trim() : id);

  function track<T>(run: (args: InvokeArgs, job: MockTransferJob) => Promise<T>) {
    return async (args: InvokeArgs): Promise<T> => {
      const raw = (args.req as Record<string, unknown> | undefined)?.[idField];
      if (typeof raw !== "string" || raw.trim() === "")
        mockError("INVALID_INPUT", `${idField} is required`);
      const id = key(raw);
      if (running.has(id)) mockError("INVALID_INPUT", `${label} "${id}" is already running`);
      const expires = pending.get(id);
      pending.delete(id);
      if (expires !== undefined && expires > Date.now()) mockError("CANCELLED", "query cancelled");
      const job = { cancelled: false };
      running.set(id, job);
      try {
        return await run(args, job);
      } finally {
        running.delete(id);
      }
    };
  }

  function cancel(raw: unknown, beforeStart: unknown): null {
    if (typeof raw !== "string") return null;
    const id = key(raw);
    const job = running.get(id);
    if (job) job.cancelled = true;
    else if (beforeStart === true && id.length === 36 && UUID.test(id)) {
      const now = Date.now();
      for (const [waiting, expires] of pending) if (expires <= now) pending.delete(waiting);
      if (pending.has(id)) return null;
      if (pending.size >= MAX_PENDING)
        mockError("INVALID_INPUT", "Too many pending transfer cancellations. Try again shortly.");
      pending.set(id, now + CANCEL_TTL_MS);
    }
    return null;
  }

  return { track, cancel };
}
