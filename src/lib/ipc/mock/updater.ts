import type { UpdateCheck } from "../bindings/UpdateCheck";
import type { UpdateProgress } from "../bindings/UpdateProgress";
import { mockTransferJobs, type MockTransferJob } from "./transferJobs";
import { mockEmit, mockError, mockLatency, registerMock } from "./transport";

// Mock handlers for Check for Updates…: update_check, update_download, update_cancel,
// update_install. Mirrors `src-tauri/src/updater.rs`. The browser build is up to date unless a
// test publishes an update (`setMockUpdate`) or the page is opened with `?mockUpdate=<version>`.

/** The version the mock build reports (`app_info`) and compares updates against. */
export const MOCK_APP_VERSION = "0.1.0";

export interface MockUpdate {
  version: string;
  /** Identifies the package when a test republishes different bytes for the same version. */
  signature?: string;
  notes?: string | null;
  date?: string | null;
  /** Size of the download in bytes. */
  size?: number;
  /** The download fails with this message. */
  failDownload?: string;
  /** The install is refused with this message (another window has unsaved work, say). */
  failInstall?: string;
}

interface CachedOffer {
  update: MockUpdate;
  offerId: string;
  downloaded: boolean;
}

function sameArtifact(a: MockUpdate, b: MockUpdate): boolean {
  return a.version === b.version && a.signature === b.signature;
}

const DEFAULT_SIZE = 48 * 1024 * 1024;
const CHUNKS = 24;

function fromUrl(): MockUpdate | null {
  if (typeof window === "undefined") return null;
  const version = new URLSearchParams(window.location.search).get("mockUpdate");
  if (!version) return null;
  return {
    version,
    date: "2026-11-12T08:00:00Z",
    notes: [
      version,
      "",
      "New",
      "- Updates install from inside the app",
      "",
      "Fixed",
      "- The sidebar keeps its width",
      "",
      MOCK_APP_VERSION,
      "",
      "New",
      "- What this build already has (not shown: it is not news)",
    ].join("\n"),
  };
}

let published: MockUpdate | null = fromUrl();
let found: CachedOffer | null = null;
let launchChecked = false;
let downloadJobs = mockTransferJobs("jobId");
let activeDownload: MockTransferJob | null = null;

/** The versions `update_install` installed, in order. */
export const mockUpdateInstalls: string[] = [];

/** Test helper: publishes `update` (null: the build is up to date again). */
export function setMockUpdate(update: MockUpdate | null): void {
  published = update;
  // Tests can change failure injection for a release that has already been discovered.
  if (update && found && sameArtifact(update, found.update)) {
    const { failDownload, failInstall } = update;
    found.update = { ...found.update, failDownload, failInstall };
  }
}

/** Test helper: back to an up-to-date build that has not checked at launch. */
export function resetMockUpdater(): void {
  published = null;
  found = null;
  launchChecked = false;
  downloadJobs = mockTransferJobs("jobId");
  activeDownload = null;
  mockUpdateInstalls.length = 0;
}

function availability(): UpdateCheck | null {
  if (!found) return null;
  const { update, offerId, downloaded } = found;
  return {
    state: "available",
    version: update.version,
    offerId,
    currentVersion: MOCK_APP_VERSION,
    notes: update.notes ?? null,
    date: update.date ?? null,
    downloaded,
  };
}

registerMock("update_available", availability);

registerMock("update_check", ({ launch }): UpdateCheck => {
  if (launch) {
    if (launchChecked) return { state: "skipped" };
    launchChecked = true;
  }
  if (!published) {
    found = null;
  } else if (found && sameArtifact(published, found.update)) {
    found.update = published;
  } else {
    found = { update: published, offerId: crypto.randomUUID(), downloaded: false };
  }
  mockEmit("update:availability-changed", null);
  return availability() ?? { state: "upToDate", version: MOCK_APP_VERSION };
});

const offerChanged = () =>
  mockError("INVALID_INPUT", "The available release changed. Check for updates again.");

registerMock("update_download", async ({ version, offerId, downloadId, onProgress }) => {
  const offer = found;
  if (!offer) mockError("INVALID_INPUT", "Check for updates first: no update was found.");
  const { update } = offer;
  if (update.version !== version || offer.offerId !== offerId) offerChanged();
  const send = (onProgress as { send?: (p: UpdateProgress) => void } | undefined)?.send;
  const total = update.size ?? DEFAULT_SIZE;
  if (offer.downloaded) {
    send?.({ downloaded: total, total });
    return null;
  }
  return downloadJobs.track(async (_args, job) => {
    if (activeDownload) mockError("INVALID_INPUT", "The update is already downloading.");
    activeDownload = job;
    try {
      for (let i = 1; i <= CHUNKS; i++) {
        // The browser shows the bar moving; tests (no latency) only yield between chunks.
        await new Promise((r) => setTimeout(r, mockLatency > 0 ? 90 : 0));
        if (job.cancelled) mockError("CANCELLED", "query cancelled");
        if (update.failDownload && i === 2) mockError("INTERNAL", update.failDownload);
        send?.({ downloaded: Math.round((total * i) / CHUNKS), total });
      }
      if (found !== offer) offerChanged();
      offer.downloaded = true;
      mockEmit("update:availability-changed", null);
      return null;
    } finally {
      if (activeDownload === job) activeDownload = null;
    }
  })({ req: { jobId: downloadId } });
});

registerMock("update_cancel", ({ downloadId }) => downloadJobs.cancel(downloadId, true));

registerMock("update_install", ({ version, offerId }) => {
  const offer = found;
  if (offer && (offer.update.version !== version || offer.offerId !== offerId)) offerChanged();
  if (!offer?.downloaded) mockError("INVALID_INPUT", "The update has not been downloaded yet.");
  const { update } = offer;
  if (update.failInstall) mockError("INVALID_INPUT", update.failInstall);
  mockUpdateInstalls.push(update.version);
  published = null;
  found = null;
  // The browser stand-in for the restart into the new build.
  if (import.meta.env.MODE !== "test") window.location.reload();
  return null;
});
