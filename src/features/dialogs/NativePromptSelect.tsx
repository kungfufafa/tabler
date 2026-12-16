import { useEffect, useId, useLayoutEffect, useState, type KeyboardEvent } from "react";
import { Kbd } from "@/components/Kbd";
import { comboFromEvent } from "@/lib/keys/combo";
import { cn } from "@/lib/utils";
import type { NativePromptField, NativePromptShortcut } from "./nativePrompt";

type Option = NonNullable<NativePromptField["options"]>[number];
type SelectSearch = NonNullable<NativePromptField["selectSearch"]>;

function matchingOptions(options: Option[], query: string, pinnedValue: string | undefined) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return options.filter(({ label, searchText, value }) => {
    const text = (searchText ?? label).toLowerCase();
    return value !== pinnedValue && terms.every((term) => text.includes(term));
  });
}

export function NativePromptSelect({
  label,
  options,
  search,
  shortcuts,
  value,
  onChange,
  onConfirm,
}: {
  label: string;
  options: Option[];
  search: SelectSearch;
  shortcuts?: NativePromptShortcut[];
  value: string;
  onChange: (value: string) => void;
  onConfirm: () => void;
}) {
  const [query, setQuery] = useState("");
  const id = useId();
  const matches = matchingOptions(options, query, search.pinnedValue);
  const pinned = options.find(({ value }) => value === search.pinnedValue);
  const choices = pinned ? [...matches, pinned] : matches;
  const hasChoices = choices.length > 0;
  const index = choices.findIndex((option) => option.value === value);
  const active = index < 0 ? undefined : `${id}-option-${index}`;

  useLayoutEffect(() => {
    // A live options update can remove or rename the selected item while search is open.
    if (value !== "" && index < 0) onChange("");
  }, [index, onChange, value]);
  useEffect(() => {
    if (active) document.getElementById(active)?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  const confirm = (option: Option) => {
    if (option.value !== value) onChange(option.value);
    onConfirm();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || choices.length === 0) return;
    const combo = comboFromEvent(event.nativeEvent);
    // The dialog's shortcuts (including a remapped opener) take priority over its field.
    if (shortcuts?.some((shortcut) => shortcut.combo === combo)) return;
    const digit = search.numberedShortcuts ? /^Mod\+([1-9])$/.exec(combo)?.[1] : undefined;
    const numbered = digit === undefined ? undefined : matches[Number(digit) - 1];
    if (numbered) {
      event.preventDefault();
      if (!event.repeat) confirm(numbered);
    } else if (event.key === "ArrowDown" || combo === "Ctrl+N") {
      event.preventDefault();
      const next = choices[(index + 1) % choices.length];
      if (next) onChange(next.value);
    } else if (event.key === "ArrowUp" || combo === "Ctrl+P") {
      event.preventDefault();
      const next = choices[index <= 0 ? choices.length - 1 : index - 1];
      if (next) onChange(next.value);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat && combo === "Enter" && index >= 0) onConfirm();
    }
  };

  return (
    <div className="grid min-w-0 gap-1">
      <label htmlFor={id} className="text-muted-foreground text-xs">
        {label}
      </label>
      <input
        id={id}
        data-native-prompt-field
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={hasChoices}
        aria-controls={hasChoices ? `${id}-options` : undefined}
        aria-activedescendant={active}
        autoComplete="off"
        spellCheck={false}
        placeholder={search.placeholder}
        value={query}
        onChange={(event) => {
          const text = event.target.value;
          setQuery(text);
          const first = matchingOptions(options, text, search.pinnedValue)[0];
          onChange(first?.value ?? (text.trim() === "" ? (pinned?.value ?? "") : ""));
        }}
        onKeyDown={onKeyDown}
        className="border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring/50 h-8 min-w-0 rounded-md border px-2 text-sm outline-none focus-visible:ring-2"
      />
      <div className="border-border max-h-52 min-w-0 overflow-y-auto rounded-md border p-1">
        {matches.length === 0 && (
          <p role="status" className="text-muted-foreground px-2 py-1.5 text-xs">
            {search.emptyMessage}
          </p>
        )}
        {hasChoices && (
          <div id={`${id}-options`} role="listbox" aria-label={label}>
            {choices.map((option, i) => {
              const combo = `Mod+${i + 1}`;
              const showShortcut =
                search.numberedShortcuts &&
                i < Math.min(9, matches.length) &&
                !shortcuts?.some((shortcut) => shortcut.combo === combo);
              return (
                <div
                  id={`${id}-option-${i}`}
                  key={option.value}
                  role="option"
                  aria-selected={i === index}
                  title={option.title ?? option.label}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseMove={() => option.value !== value && onChange(option.value)}
                  onClick={() => confirm(option)}
                  className={cn(
                    "flex h-7 cursor-default items-center justify-between gap-2 rounded-sm px-2 text-sm",
                    i === index && "bg-brand-soft",
                  )}
                >
                  <span className="min-w-0 truncate">{option.label}</span>
                  {showShortcut && (
                    <span aria-hidden>
                      <Kbd combo={combo} />
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
