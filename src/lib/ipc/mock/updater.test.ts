import { beforeEach, expect, it, vi } from "vitest";
import { ipc, type UpdateCheck } from "..";
import { mockUpdateInstalls, resetMockUpdater, setMockUpdate } from "./updater";

beforeEach(resetMockUpdater);

it("replaces a same-version package only on check and rejects the old download and install", async () => {
  const next = { version: "0.1.1", signature: "package-a" };
  const replacement = { ...next, signature: "package-b" };
  setMockUpdate(next);
  const first = await ipc.updater.check();
  if (first.state !== "available") throw new Error("Expected the first offer");

  let beforeCheck: Promise<UpdateCheck | null> | undefined;
  let checkReplacement: Promise<UpdateCheck> | undefined;
  const download = ipc.updater.download(first.version, first.offerId, () => {
    if (checkReplacement) return;
    setMockUpdate(replacement);
    beforeCheck = ipc.updater.available();
    checkReplacement = ipc.updater.check();
  });

  await expect(download).rejects.toMatchObject({ code: "INVALID_INPUT", message: /changed/ });
  expect(await beforeCheck).toEqual(first);
  const current = await checkReplacement;
  if (current?.state !== "available") throw new Error("Expected the replacement offer");
  expect(current.offerId).not.toBe(first.offerId);
  expect(current.downloaded).toBe(false);
  expect(await ipc.updater.available()).toEqual(current);

  const staleProgress = vi.fn();
  await expect(
    ipc.updater.download(first.version, first.offerId, staleProgress),
  ).rejects.toMatchObject({ code: "INVALID_INPUT", message: /changed/ });
  expect(staleProgress).not.toHaveBeenCalled();
  await ipc.updater.download(current.version, current.offerId, () => {});
  setMockUpdate({ ...replacement, notes: "Revised release notes" });
  expect(await ipc.updater.check()).toMatchObject({
    offerId: current.offerId,
    downloaded: true,
    notes: "Revised release notes",
  });
  await expect(ipc.updater.install(first.version, first.offerId)).rejects.toMatchObject({
    code: "INVALID_INPUT",
    message: /changed/,
  });
  expect(mockUpdateInstalls).toEqual([]);
  await ipc.updater.install(current.version, current.offerId);
  expect(mockUpdateInstalls).toEqual([next.version]);
});
