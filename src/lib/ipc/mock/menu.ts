import type { Feature } from "../bindings/Feature";
import { registerMock } from "./transport";

/** Native menu accelerators as the backend last received them (the browser has no menu bar). */
export const mockMenuAccelerators = new Map<string, string | null>();

registerMock("set_menu_accelerators", ({ accelerators }) => {
  for (const [id, accelerator] of Object.entries(
    (accelerators ?? {}) as Record<string, string | null>,
  ))
    mockMenuAccelerators.set(id, accelerator);
  return null;
});

/** Where the app menu was last popped up (the browser has no native menu to show). */
export const mockMenuPopups: {
  x: number;
  y: number;
  labels?: Record<string, string>;
  importFeatures?: readonly Feature[];
  exportAvailable?: boolean;
}[] = [];

registerMock("popup_app_menu", ({ x, y, labels, importFeatures, exportAvailable }) => {
  mockMenuPopups.push({
    x: x as number,
    y: y as number,
    ...(labels ? { labels: labels as Record<string, string> } : {}),
    ...(importFeatures == null ? {} : { importFeatures: importFeatures as Feature[] }),
    ...(typeof exportAvailable === "boolean" ? { exportAvailable } : {}),
  });
  return null;
});
