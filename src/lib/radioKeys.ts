import type { KeyboardEvent } from "react";

/** Arrow-key navigation for a horizontal radio group, including its selected state and focus. */
export function radioGroupKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.defaultPrevented || event.nativeEvent.isComposing) return;

  const options = [
    ...(event.currentTarget
      .closest('[role="radiogroup"]')
      ?.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)') ?? []),
  ];
  const current = options.indexOf(event.currentTarget);
  if (current < 0 || options.length < 2) return;

  let next: number;
  if (event.key === "ArrowRight" || event.key === "ArrowDown")
    next = (current + 1) % options.length;
  else if (event.key === "ArrowLeft" || event.key === "ArrowUp")
    next = (current - 1 + options.length) % options.length;
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = options.length - 1;
  else return;

  event.preventDefault();
  const target = options[next]!;
  if (target === event.currentTarget) return;
  target.click();
  target.focus();
}
