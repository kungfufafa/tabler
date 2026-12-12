/** Restores an invoking control when a native picker returns focus to the page or its dialog. */
export function capturePickerFocus(
  fallback: HTMLElement | null,
  ownerDialog?: Element | null,
): () => void {
  const doc = fallback?.ownerDocument ?? document;
  const focusIsOnPage = (element: Element | null) =>
    element === null ||
    element === doc.body ||
    element === doc.documentElement ||
    element === ownerDialog;
  const active = doc.activeElement;
  const opener = active instanceof HTMLElement && !focusIsOnPage(active) ? active : fallback;
  return () => {
    if (opener?.isConnected && focusIsOnPage(doc.activeElement))
      opener.focus({ preventScroll: true });
  };
}
