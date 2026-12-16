import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc";
import * as events from "@/lib/ipc/events";
import { resetMockSettings } from "@/lib/ipc/mock/settings";
import { mockEmit } from "@/lib/ipc/mock/transport";
import { sortProfiles } from "./list";
import { CONNECTION_TAGS } from "./schema";
import {
  compareTags,
  installCustomTagsSync,
  isBuiltinTag,
  loadCustomTags,
  resetCustomTags,
  sanitizeTags,
  tagColorOf,
  tagLabel,
  tagsError,
  tagShortLabel,
  TAGS_SETTING,
  useCustomTagsStore,
} from "./tags";
import { SEED_PROFILES } from "@/lib/ipc/mock/fixtures";

beforeAll(async () => {
  await import("@/lib/ipc/mock");
});

afterEach(() => {
  vi.restoreAllMocks();
  resetCustomTags();
  resetMockSettings();
});

describe("tagShortLabel", () => {
  it("abbreviates the environments that matter and leaves local unmarked", () => {
    expect(tagShortLabel("production")).toBe("PROD");
    expect(tagShortLabel("staging")).toBe("STG");
    expect(tagShortLabel("development")).toBe("DEV");
    expect(tagShortLabel("testing")).toBe("TEST");
    expect(tagShortLabel("local")).toBeNull();
    expect(tagShortLabel(null)).toBeNull();
    expect(tagShortLabel("customer-a")).toBe("CUST");
  });
});

describe("custom connection tags (b494)", () => {
  it("keeps the current catalog when an earlier read finishes after another window saved", async () => {
    const before = { [TAGS_SETTING]: [{ name: "Before", color: "teal" }] };
    const current = { [TAGS_SETTING]: [{ name: "Current", color: "red" }] };
    let finishInitial!: (settings: Record<string, unknown>) => void;
    const initial = new Promise<Record<string, unknown>>((resolve) => {
      finishInitial = resolve;
    });
    const read = vi
      .spyOn(ipc.settings, "get")
      .mockReturnValueOnce(initial)
      .mockResolvedValue(current);
    const listen = vi.spyOn(events, "listenEvent");
    const uninstall = installCustomTagsSync();
    let loading: ReturnType<typeof loadCustomTags> | undefined;
    try {
      await vi.waitFor(() =>
        expect(listen).toHaveBeenCalledExactlyOnceWith(
          "connection-tags:changed",
          expect.any(Function),
        ),
      );
      await listen.mock.results[0]!.value;
      expect(read).toHaveBeenCalledOnce();
      loading = loadCustomTags();

      mockEmit("connection-tags:changed", null);
      await vi.waitFor(() =>
        expect(useCustomTagsStore.getState().tags).toEqual(current[TAGS_SETTING]),
      );
      expect(read).toHaveBeenCalledTimes(2);

      finishInitial(before);
      await loading;
      expect(useCustomTagsStore.getState()).toMatchObject({
        loaded: true,
        tags: current[TAGS_SETTING],
        snapshot: current[TAGS_SETTING],
      });
    } finally {
      finishInitial(before);
      await loading;
      uninstall();
    }
  });

  it("keeps valid, unique tags that are not built-in names", () => {
    expect(
      sanitizeTags([
        { name: " QA ", color: "teal" },
        { name: "qa", color: "red" },
        { name: "Production", color: "red" },
        { name: "", color: "red" },
        { name: "Demo", color: "#12ab34" },
        { name: "Odd", color: "not-a-colour" },
        "junk",
        null,
      ]),
    ).toEqual([
      { name: "QA", color: "teal" },
      { name: "Demo", color: "#12ab34" },
      { name: "Odd", color: "gray" },
    ]);
    expect(sanitizeTags("nope")).toEqual([]);
  });

  it("explains what the Edit Tags dialog cannot save", () => {
    expect(tagsError([{ name: "QA", color: "teal" }])).toBeNull();
    expect(tagsError([{ name: " ", color: "teal" }])).toMatch(/needs a name/);
    expect(tagsError([{ name: "staging", color: "teal" }])).toMatch(/built-in/);
    expect(
      tagsError([
        { name: "QA", color: "teal" },
        { name: "qa", color: "red" },
      ]),
    ).toMatch(/two tags named/);
  });

  it("labels, colours and sorts built-in, custom and unknown tags", async () => {
    await ipc.settings.set(TAGS_SETTING, [{ name: "QA", color: "#12ab34" }]);
    await loadCustomTags();
    expect(useCustomTagsStore.getState()).toMatchObject({ loaded: true });
    expect(isBuiltinTag("local")).toBe(true);
    expect(tagLabel("production")).toBe("Production");
    expect(tagLabel("QA")).toBe("QA");
    expect(tagColorOf("production")).toBe("red");
    expect(tagColorOf("qa")).toBe("#12ab34");
    expect(tagColorOf("Gone")).toBe("gray");
    expect([...CONNECTION_TAGS].reverse().sort(compareTags)).toEqual(CONNECTION_TAGS);
    const order = ["Gone", null, "QA", "production", "local"].sort(compareTags);
    expect(order).toEqual(["local", "production", "QA", "Gone", null]);

    const base = SEED_PROFILES[0]!;
    const p = (name: string, tag: string | null) => ({
      ...base,
      id: name,
      name,
      options: { ...base.options, tag },
    });
    expect(
      sortProfiles([p("a", null), p("b", "QA"), p("c", "testing")], "tag").map((x) => x.name),
    ).toEqual(["c", "b", "a"]);
  });
});
