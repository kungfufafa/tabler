import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc";
import { resetMockSettings } from "@/lib/ipc/mock/settings";
import {
  claimWindowRecovery,
  clearWindowRecovery,
  commitWindowRecoveries,
  settleWindowRecovery,
  windowRecoveryClaimIsCurrent,
  writeWindowRecovery,
} from "./closedWindowSessions";
import { SESSION_KEY, SESSION_VERSION, type Session } from "./session";

function session(...profiles: string[]): Session {
  return {
    version: SESSION_VERSION,
    activeProfileId: profiles[0] ?? null,
    activeDatabase: null,
    workspaces: profiles.map((profileId) => ({
      profileId,
      open: true,
      database: "app",
      schema: "public",
      activeTab: 0,
      tabs: [{ kind: "query", title: "Draft", filePath: null, sql: "select 1;", cursor: 4 }],
    })),
  };
}

const owners = (...labels: string[]) => new Set(labels);

beforeAll(async () => {
  await import("@/lib/ipc/mock");
});
beforeEach(resetMockSettings);
afterEach(() => vi.restoreAllMocks());

describe("secondary window recovery", () => {
  it("chooses the newest closed owner's complete workspace after the requested cutoff", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    await writeWindowRecovery("old", "closed-old", session("old-profile"));
    clock.mockReturnValue(200);
    await writeWindowRecovery("recent", "closed-recent", session("recent-profile"));
    clock.mockReturnValue(300);
    await writeWindowRecovery("still-open", "open-owner", session("live-profile"));

    expect(await claimWindowRecovery(owners("open-owner"), "reader", 200)).toBeNull();
    const claim = await claimWindowRecovery(owners("open-owner"), "reader", 100);
    expect(claim).toMatchObject({ id: "recent", savedAt: 200, index: 0 });
    expect(claim?.workspace).toEqual(session("recent-profile").workspaces[0]);
  });

  it("atomically claims a workspace once and retries a failed restore without losing siblings", async () => {
    await writeWindowRecovery("closed", "source", session("draft"));
    const active = owners("left", "right");
    const claimed = await Promise.all([
      claimWindowRecovery(active, "left"),
      claimWindowRecovery(active, "right"),
    ]);
    expect(claimed.filter(Boolean)).toHaveLength(1);
    const first = claimed.find((claim) => claim !== null)!;
    await writeWindowRecovery("sibling", "other-source", session("separate-draft"));
    expect(await settleWindowRecovery(first, false)).toBe(true);

    const retry = await claimWindowRecovery(owners("other-source"), "retry");
    expect(retry?.workspace.profileId).toBe("draft");
    expect(retry?.token).not.toBe(first.token);
    expect(await settleWindowRecovery(first, true)).toBe(false);
    expect(await settleWindowRecovery(retry!, true)).toBe(true);
    expect((await claimWindowRecovery(owners(), "retry"))?.workspace.profileId).toBe(
      "separate-draft",
    );
  });

  it("waits out a fresh claim before reclaiming a closed renderer's abandoned attempt", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    await writeWindowRecovery("closed", "source", session("draft"));
    const old = await claimWindowRecovery(owners(), "stopping");
    expect(old).not.toBeNull();
    expect(await claimWindowRecovery(owners(), "next")).toBeNull();

    clock.mockReturnValue(100_000);
    expect(await claimWindowRecovery(owners("stopping"), "next")).toBeNull();
    const next = await claimWindowRecovery(owners(), "next");
    expect(next?.workspace.profileId).toBe("draft");
    expect(await settleWindowRecovery(old!, true)).toBe(false);
    expect(await settleWindowRecovery(next!, true)).toBe(true);
  });

  it("does not apply an old claim to a replacement snapshot and can clear individual records", async () => {
    await Promise.all([
      writeWindowRecovery("closed", "source", session("old")),
      writeWindowRecovery("sibling", "other-source", session("other")),
    ]);
    const old = await claimWindowRecovery(owners("other-source"), "reader");
    expect(await windowRecoveryClaimIsCurrent(old!)).toBe(true);
    await writeWindowRecovery("closed", "source", session("new"));
    expect(await windowRecoveryClaimIsCurrent(old!)).toBe(false);
    expect(await settleWindowRecovery(old!, true)).toBe(false);
    const next = await claimWindowRecovery(owners("other-source"), "reader");
    expect(next?.workspace.profileId).toBe("new");
    expect(next?.revision).not.toBe(old?.revision);
    expect(await windowRecoveryClaimIsCurrent(next!)).toBe(true);
    expect(await windowRecoveryClaimIsCurrent({ ...next!, claimant: "other" })).toBe(false);
    expect(await windowRecoveryClaimIsCurrent({ ...next!, token: old!.token })).toBe(false);
    expect(await writeWindowRecovery("closed", "unrelated", session())).toBe(false);
    expect(await writeWindowRecovery("closed", "source", session())).toBe(true);
    expect(await windowRecoveryClaimIsCurrent(next!)).toBe(false);
    expect(await claimWindowRecovery(owners("other-source"), "reader")).toBeNull();
    expect(await clearWindowRecovery("sibling")).toBe(true);
    expect(await ipc.settings.get()).toEqual({});
  });

  it("validates stored workspace entries through the session parser without dropping usable siblings", async () => {
    const valid = session("intact").workspaces[0]!;
    await ipc.settings.set("closedWindowSessions", [
      {
        id: "closed",
        owner: "source",
        revision: "snapshot",
        savedAt: 10,
        workspaces: [
          { index: 0, workspace: { tabs: [] } },
          { index: 1, workspace: { ...valid, tabs: [null, ...valid.tabs], activeTab: 1 } },
        ],
      },
    ]);
    const claim = await claimWindowRecovery(owners(), "reader");
    expect(claim?.index).toBe(1);
    expect(claim?.workspace).toEqual(valid);
  });

  it("consumes a primary restore only in the same atomic write as its destination snapshot", async () => {
    const first = session("target-before");
    await ipc.settings.set(SESSION_KEY, first);
    await writeWindowRecovery("closed", "source", session("first-draft", "second-draft"));
    const claim = await claimWindowRecovery(owners(), "primary");
    const destination = session("target-before", "first-draft");
    const cas = vi.spyOn(ipc.settings, "compareAndSet");
    expect(
      await commitWindowRecoveries([{ claim: claim!, retryTabIndexes: [], heldTabIndexes: [] }], {
        kind: "primary",
        session: destination,
      }),
    ).toEqual([null]);
    expect(cas).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ [SESSION_KEY]: first }),
      expect.objectContaining({
        [SESSION_KEY]: destination,
        closedWindowSessions: expect.any(Array),
      }),
    );
    expect((await ipc.settings.get())[SESSION_KEY]).toEqual(destination);
    const sibling = await claimWindowRecovery(owners(), "primary");
    expect(sibling?.workspace.profileId).toBe("second-draft");
    expect(sibling?.index).toBe(1);
  });

  it("keeps the full claimed source after a rejected partial save and releases only the remainder on retry", async () => {
    const primary = session("open-workspace");
    const source = session("reopening-workspace", "sibling-workspace");
    const workspace = source.workspaces[0]!;
    const firstFile = {
      kind: "query" as const,
      title: "First unreadable file",
      filePath: "/q/unreadable-first.sql",
      sql: null,
      cursor: 2,
    };
    const secondFile = {
      ...firstFile,
      title: "Second unreadable file",
      filePath: "/q/unreadable-next.sql",
    };
    workspace.tabs = [firstFile, ...workspace.tabs, secondFile];
    workspace.activeTab = 2;
    await ipc.settings.set(SESSION_KEY, primary);
    await writeWindowRecovery("closed", "source", source);
    const live = owners("primary", "other");
    const claim = (await claimWindowRecovery(live, "primary"))!;
    const sibling = (await claimWindowRecovery(live, "other"))!;
    const before = await ipc.settings.get();
    const destination = session("open-workspace", "reopening-workspace");
    const save = () =>
      commitWindowRecoveries([{ claim, retryTabIndexes: [0, 2], heldTabIndexes: [] }], {
        kind: "primary",
        session: destination,
      });
    const cas = vi.spyOn(ipc.settings, "compareAndSet").mockResolvedValue(false);

    expect(await save()).toBeNull();
    expect(await ipc.settings.get()).toEqual(before);
    expect(await windowRecoveryClaimIsCurrent(claim)).toBe(true);
    cas.mockRestore();

    expect(await save()).toEqual([null]);
    expect((await ipc.settings.get())[SESSION_KEY]).toEqual(destination);
    expect(await windowRecoveryClaimIsCurrent(claim)).toBe(false);
    expect(await windowRecoveryClaimIsCurrent(sibling)).toBe(true);
    const retry = await claimWindowRecovery(live, "reader");
    expect(retry).toMatchObject({
      id: claim.id,
      revision: claim.revision,
      index: claim.index,
      workspace: { ...workspace, tabs: [firstFile, secondFile], activeTab: 1 },
    });
    expect(retry?.token).not.toBe(claim.token);
  });

  it("atomically checkpoints a batch with an independently retryable file and a held draft", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    const available = {
      kind: "query" as const,
      title: "Available file",
      filePath: "/q/available.sql",
      sql: null,
      cursor: 3,
    };
    const missing = {
      ...available,
      title: "Missing file",
      filePath: "/q/missing.sql",
    };
    const heldDraft = {
      ...available,
      title: "Preference-excluded draft",
      filePath: null,
      sql: "select 'keep the original draft';",
      cursor: 8,
    };
    const initial = session("target-before");
    const source = session("partial", "sibling");
    const workspace = source.workspaces[0]!;
    workspace.tabs = [available, missing, heldDraft];
    workspace.activeTab = 2;
    await ipc.settings.set(SESSION_KEY, initial);
    await writeWindowRecovery("closed", "source", source);
    const live = owners("primary", "other");
    const claim = (await claimWindowRecovery(live, "primary"))!;
    const sibling = (await claimWindowRecovery(live, "primary"))!;
    const before = await ipc.settings.get();
    const destination = {
      ...initial,
      workspaces: [
        ...initial.workspaces,
        { ...workspace, tabs: [available], activeTab: 0 },
        sibling.workspace,
      ],
    };
    const save = () =>
      commitWindowRecoveries(
        [
          { claim, retryTabIndexes: [1], heldTabIndexes: [2] },
          { claim: sibling, retryTabIndexes: [], heldTabIndexes: [] },
        ],
        { kind: "primary", session: destination },
      );

    const refused = vi.spyOn(ipc.settings, "compareAndSet").mockResolvedValue(false);
    expect(await save()).toBeNull();
    expect(await ipc.settings.get()).toEqual(before);
    refused.mockRestore();

    const saved = vi.spyOn(ipc.settings, "compareAndSet");
    const retained = await save();
    expect(retained).toEqual([
      {
        ...claim,
        token: expect.any(String),
        workspace: { ...workspace, tabs: [heldDraft], activeTab: 0 },
      },
      null,
    ]);
    const held = retained![0]!;
    expect(held.token).not.toBe(claim.token);
    expect(saved).toHaveBeenCalledExactlyOnceWith(
      before,
      expect.objectContaining({
        [SESSION_KEY]: destination,
        closedWindowSessions: [
          expect.objectContaining({
            workspaces: [
              expect.objectContaining({ index: held.index, workspace: held.workspace }),
              {
                index: expect.any(Number),
                workspace: { ...workspace, tabs: [missing], activeTab: null },
              },
            ],
          }),
        ],
      }),
    );
    expect((await ipc.settings.get())[SESSION_KEY]).toEqual(destination);
    expect(await windowRecoveryClaimIsCurrent(claim)).toBe(false);
    expect(await windowRecoveryClaimIsCurrent(sibling)).toBe(false);
    expect(await windowRecoveryClaimIsCurrent(held)).toBe(true);

    clock.mockReturnValue(100_000);
    const retry = await claimWindowRecovery(live, "other");
    expect(retry).toMatchObject({
      claimant: "other",
      workspace: { ...workspace, tabs: [missing], activeTab: null },
    });
    expect(retry?.index).not.toBe(held.index);
    expect(await claimWindowRecovery(live, "other")).toBeNull();
    expect((await claimWindowRecovery(owners("other"), "after-exit"))?.workspace).toEqual(
      held.workspace,
    );
  });

  it("keeps a source claim when a newer primary write defeats atomic completion", async () => {
    await writeWindowRecovery("closed", "source", session("draft"));
    const claim = await claimWindowRecovery(owners(), "primary");
    const competing = session("newer");
    const compare = ipc.settings.compareAndSet;
    vi.spyOn(ipc.settings, "compareAndSet").mockImplementationOnce(async (expected, values) => {
      await ipc.settings.set(SESSION_KEY, competing);
      return compare(expected, values);
    });

    expect(
      await commitWindowRecoveries([{ claim: claim!, retryTabIndexes: [], heldTabIndexes: [] }], {
        kind: "primary",
        session: session("draft"),
      }),
    ).toBeNull();
    expect((await ipc.settings.get())[SESSION_KEY]).toEqual(competing);
    expect(await settleWindowRecovery(claim!, false)).toBe(true);
    expect((await claimWindowRecovery(owners(), "another"))?.workspace.profileId).toBe("draft");
  });

  it("consumes a secondary restore only together with its new journal snapshot", async () => {
    await writeWindowRecovery("closed", "source", session("first-draft", "second-draft"));
    const claim = await claimWindowRecovery(owners(), "destination");
    await writeWindowRecovery("target", "destination", session("target-before"));
    expect(
      await commitWindowRecoveries([{ claim: claim!, retryTabIndexes: [], heldTabIndexes: [] }], {
        kind: "secondary",
        id: "target",
        owner: "destination",
        session: session("target-before", "first-draft"),
      }),
    ).toEqual([null]);

    const sibling = await claimWindowRecovery(owners("destination"), "reader");
    expect(sibling?.workspace.profileId).toBe("second-draft");
    const target = await claimWindowRecovery(owners("source"), "reader");
    expect(target?.workspace.profileId).toBe("target-before");
    expect(await settleWindowRecovery(target!, true)).toBe(true);
    const moved = await claimWindowRecovery(owners("source"), "reader");
    expect(moved?.workspace.profileId).toBe("first-draft");
  });
});
