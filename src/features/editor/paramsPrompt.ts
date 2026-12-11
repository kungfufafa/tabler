import { create } from "zustand";
import type { ParamField } from "./params";

export type ParamsAction = "Run" | "Explain" | "Explain Analyze";

/** A run waiting for the values of its query parameters (the dialog shows it). */
export interface ParamsRequest {
  /** Distinguishes successive requests. */
  id: number;
  tabId: string;
  fields: ParamField[];
  action: ParamsAction;
  /** Prefilled values: what the tab used last time. */
  initial: Readonly<Record<string, string>>;
  /** The control that invoked the prompt, captured before it receives focus. */
  returnFocus: HTMLElement | null;
  /** The typed values (null: cancelled). */
  resolve: (values: Record<string, string> | null) => void;
}

export const useParamsPromptStore = create<{ request: ParamsRequest | null }>()(() => ({
  request: null,
}));

let nextId = 1;

/** The values a tab's runs used last, per variable. */
const remembered = new Map<string, Record<string, string>>();

export function rememberedParams(tabId: string): Readonly<Record<string, string>> {
  return remembered.get(tabId) ?? {};
}

/** Forgets a tab's values (it was closed for good). */
export function dropRememberedParams(tabId: string): void {
  remembered.delete(tabId);
}

/** Cancels an unfinished run waiting for parameters when its tab closes. */
export function cancelParamsPrompt(tabId: string): void {
  const request = useParamsPromptStore.getState().request;
  if (request?.tabId === tabId) request.resolve(null);
}

/**
 * Asks for the values of `fields` (the dialog prefills what the tab used last) and resolves with
 * them, or null when the user cancels. A request still open is cancelled first.
 */
export function askParams(
  tabId: string,
  fields: ParamField[],
  action: ParamsAction = "Run",
): Promise<Record<string, string> | null> {
  const previous = useParamsPromptStore.getState().request;
  const focused = typeof document === "undefined" ? null : document.activeElement;
  const returnFocus =
    previous?.tabId === tabId
      ? previous.returnFocus
      : focused && focused instanceof HTMLElement && focused !== document.body
        ? focused
        : null;
  previous?.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const request: ParamsRequest = {
      id: nextId++,
      tabId,
      fields,
      action,
      initial: rememberedParams(tabId),
      returnFocus,
      resolve: (values) => {
        if (settled) return;
        settled = true;
        if (useParamsPromptStore.getState().request === request)
          useParamsPromptStore.setState({ request: null });
        if (values) remembered.set(tabId, { ...rememberedParams(tabId), ...values });
        resolve(values);
      },
    };
    useParamsPromptStore.setState({ request });
  });
}
