import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ArrowDown, ArrowUp, Copy, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { writeClipboard } from "@/features/datagrid/clipboard";
import {
  nativePromptChannelName,
  type NativePromptChannelMessage,
  type NativePromptField,
  type NativePromptFieldValue,
  type NativePromptSpec,
} from "./nativePrompt";
import { currentWindowLabel, NATIVE_PROMPT_WINDOW_PREFIX } from "@/lib/windowKind";
import { comboFromEvent } from "@/lib/keys/combo";
import { StructureSqlEditor } from "@/features/structure/StructureSqlEditor";
import { ColorField } from "@/features/appearance/fields";
import { ThemePreview } from "@/features/appearance/previews";

function decodeOrdered(value: unknown): string[] {
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function OrderedPromptField({
  field,
  value,
  onChange,
}: {
  field: NativePromptField;
  value: string;
  onChange: (value: string) => void;
}) {
  const options = field.options ?? [];
  const selected = decodeOrdered(value).filter((item) =>
    options.some((option) => option.value === item),
  );
  const toggle = (option: string, checked: boolean) => {
    const next = checked ? [...selected, option] : selected.filter((item) => item !== option);
    onChange(JSON.stringify(next));
  };
  const move = (index: number, offset: -1 | 1) => {
    const destination = index + offset;
    if (destination < 0 || destination >= selected.length) return;
    const next = [...selected];
    [next[index], next[destination]] = [next[destination]!, next[index]!];
    onChange(JSON.stringify(next));
  };
  return (
    <fieldset className="grid gap-2">
      <legend className="text-muted-foreground text-xs">{field.label}</legend>
      <div className="border-border bg-background max-h-36 overflow-y-auto rounded-md border p-1">
        {options.map((option, index) => (
          <label
            key={option.value}
            className="hover:bg-row-hover flex min-h-7 items-center gap-2 rounded px-2 text-sm"
          >
            <input
              data-native-prompt-field={index === 0 ? "" : undefined}
              type="checkbox"
              checked={selected.includes(option.value)}
              onChange={(event) => toggle(option.value, event.target.checked)}
            />
            <span className="font-mono">{option.label}</span>
          </label>
        ))}
      </div>
      <ol aria-label={`Selected ${field.label}`} className="grid gap-1">
        {selected.map((value, index) => {
          const label = options.find((option) => option.value === value)?.label ?? value;
          return (
            <li key={`${value}:${index}`} className="flex min-h-7 items-center gap-2 text-xs">
              <span className="text-muted-foreground w-5 text-right tabular-nums">
                {index + 1}.
              </span>
              <span className="min-w-0 flex-1 truncate font-mono">{label}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Move ${label} up`}
                disabled={index === 0}
                onClick={() => move(index, -1)}
              >
                <ArrowUp aria-hidden />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Move ${label} down`}
                disabled={index === selected.length - 1}
                onClick={() => move(index, 1)}
              >
                <ArrowDown aria-hidden />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Remove ${label}`}
                onClick={() => onChange(JSON.stringify(selected.filter((_, i) => i !== index)))}
              >
                <X aria-hidden />
              </Button>
            </li>
          );
        })}
      </ol>
    </fieldset>
  );
}

/** A small, app-themed native window for confirmation and choice prompts. */
export function NativePromptWindow() {
  const label = currentWindowLabel();
  const [spec, setSpec] = useState<NativePromptSpec | null>(null);
  const hasSpec = spec !== null;
  const [fileNames, setFileNames] = useState<Record<string, string>>({});
  const [searchQuery, setSearchQuery] = useState("");
  const defaultRef = useRef<HTMLButtonElement>(null);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const finished = useRef(false);
  const specRef = useRef<NativePromptSpec | null>(null);
  const [values, setValues] = useState<Record<string, NativePromptFieldValue>>(() =>
    Object.fromEntries(
      (spec?.fields ?? []).map((field) => [
        field.id,
        field.value ?? (field.type === "checkbox" ? false : ""),
      ]),
    ),
  );
  const finish = async (buttonId: string | null) => {
    if (!label || finished.current) return;
    const defaultId = spec?.defaultButtonId ?? spec?.buttons[0]?.id;
    const button = spec?.buttons.find((item) => item.id === buttonId);
    if (button?.disabled || (buttonId === defaultId && !canConfirm)) return;
    if (button?.stayOpen) {
      if (label)
        channelRef.current?.postMessage({
          type: "action",
          label,
          buttonId: button.id,
          values,
        } satisfies NativePromptChannelMessage);
      return;
    }
    finished.current = true;
    channelRef.current?.postMessage({
      type: "result",
      label,
      result: { buttonId, values },
    } satisfies NativePromptChannelMessage);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow()
      .destroy()
      .catch(() => undefined);
  };

  const setFieldValue = (id: string, value: NativePromptFieldValue) => {
    const next = { ...values, [id]: value };
    setValues(next);
    if (label)
      channelRef.current?.postMessage({
        type: "values",
        label,
        values: next,
      } satisfies NativePromptChannelMessage);
  };

  const canConfirm = (spec?.fields ?? []).every((field) => {
    const value = values[field.id];
    if (field.confirmWithFieldId !== undefined) return value === values[field.confirmWithFieldId];
    if (field.confirmValue !== undefined) return value === field.confirmValue;
    if (
      field.required &&
      field.type !== "checkbox" &&
      !(typeof value === "string" && value.length > 0)
    )
      return false;
    if (field.type === "number" && typeof value === "string" && value !== "") {
      const number = Number(value);
      if (!Number.isFinite(number)) return false;
      if (field.min !== undefined && number < Number(field.min)) return false;
      if (field.max !== undefined && number > Number(field.max)) return false;
      if (field.step !== undefined) {
        const step = Number(field.step);
        const base = field.min === undefined ? 0 : Number(field.min);
        if (
          step > 0 &&
          Math.abs((number - base) / step - Math.round((number - base) / step)) > 1e-9
        )
          return false;
      }
    }
    return true;
  });

  useEffect(() => {
    if (!label?.startsWith(NATIVE_PROMPT_WINDOW_PREFIX)) return;
    const channel = new BroadcastChannel(nativePromptChannelName(label));
    channelRef.current = channel;
    const onMessage = (event: MessageEvent<NativePromptChannelMessage>) => {
      const message = event.data;
      if (message?.label === label && message.type === "prompt") {
        const previousSpec = specRef.current;
        if (previousSpec === null) {
          setFileNames({});
          setSearchQuery("");
        }
        setValues((current) =>
          Object.fromEntries(
            (message.spec.fields ?? []).map((field) => {
              const fallback = field.value ?? (field.type === "checkbox" ? false : "");
              const previousField = previousSpec?.fields?.find((item) => item.id === field.id);
              const updatedByOwner = previousSpec === null || previousField?.value !== field.value;
              return [field.id, updatedByOwner ? fallback : (current[field.id] ?? fallback)];
            }),
          ),
        );
        specRef.current = message.spec;
        setSpec(message.spec);
      }
    };
    channel.addEventListener("message", onMessage);
    channel.postMessage({ type: "hello", label } satisfies NativePromptChannelMessage);
    return () => {
      channel.removeEventListener("message", onMessage);
      channel.close();
      if (channelRef.current === channel) channelRef.current = null;
    };
  }, [label]);

  useEffect(() => {
    if (!label || !hasSpec) return;
    let gone = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const stop = await getCurrentWindow().onCloseRequested((event) => {
          event.preventDefault();
          if (specRef.current?.closeDisabled) return;
          void finish(null);
        });
        if (gone) stop();
        else unlisten = stop;
      } catch (error) {
        console.warn("[native-prompt] close listener failed", error);
      }
      const field = document.querySelector<HTMLElement>(
        "[data-native-prompt-search], [data-native-prompt-field]",
      );
      (field ?? defaultRef.current)?.focus({ preventScroll: true });
      channelRef.current?.postMessage({
        type: "ready",
        label,
      } satisfies NativePromptChannelMessage);
    })();
    return () => {
      gone = true;
      unlisten?.();
    };
  }, [label, hasSpec]);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!spec || event.defaultPrevented || event.nativeEvent.isComposing) return;
    const combo = comboFromEvent(event.nativeEvent);
    const shortcut = spec.shortcuts?.find((item) => item.combo === combo);
    if (shortcut) {
      event.preventDefault();
      void finish(shortcut.buttonId);
      return;
    }
    if (
      spec.enterAdvances &&
      event.key === "Enter" &&
      !(event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) &&
      event.target instanceof HTMLInputElement
    ) {
      event.preventDefault();
      const fields = Array.from(
        document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
          "[data-native-prompt-field]",
        ),
      );
      const next = fields[fields.indexOf(event.target) + 1];
      if (next) next.focus();
      else {
        const buttonId = spec.defaultButtonId ?? spec.buttons[0]?.id;
        if (buttonId) void finish(buttonId);
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      if (spec.closeDisabled) return;
      void finish(null);
      return;
    }
    const target = event.target;
    if (
      event.key === "Enter" &&
      !(target instanceof HTMLTextAreaElement) &&
      !(target instanceof HTMLSelectElement) &&
      !(target instanceof HTMLInputElement && ["checkbox", "date"].includes(target.type)) &&
      !(target instanceof HTMLElement && target.isContentEditable)
    ) {
      const buttonId = spec.defaultButtonId ?? spec.buttons[0]?.id;
      if (buttonId) {
        event.preventDefault();
        void finish(buttonId);
      }
    }
  };

  if (!spec) {
    return (
      <main className="bg-background text-foreground flex h-screen w-screen items-center justify-center p-5">
        <p role="alert" className="text-muted-foreground text-sm">
          Could not load this prompt.
        </p>
      </main>
    );
  }

  const normalizedSearch = searchQuery.trim().toLocaleLowerCase();
  const details = (spec.details ?? []).filter((detail) =>
    `${detail.label ?? ""} ${detail.text}`.toLocaleLowerCase().includes(normalizedSearch),
  );
  const defaultId = spec.defaultButtonId ?? spec.buttons[0]?.id;
  return (
    <main
      className="bg-background text-foreground flex h-screen w-screen flex-col overflow-hidden"
      onKeyDown={onKeyDown}
    >
      <section className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
        <h1 className="font-heading text-sm leading-5 font-medium">{spec.title}</h1>
        <p className="text-muted-foreground mt-2 text-sm leading-5 break-words whitespace-pre-wrap">
          {spec.message}
        </p>
        {spec.searchDetailsPlaceholder ? (
          <label className="mt-3 grid gap-1 text-xs">
            <span className="text-muted-foreground">Filter</span>
            <input
              data-native-prompt-search
              type="search"
              aria-label="Filter details"
              placeholder={spec.searchDetailsPlaceholder}
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.stopPropagation();
                if (event.key === "Escape" && searchQuery) {
                  event.stopPropagation();
                  setSearchQuery("");
                }
              }}
              className="border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring/50 h-8 rounded-md border px-2 text-sm outline-none focus-visible:ring-2"
            />
          </label>
        ) : null}
        {details.map((detail, index) => (
          <div key={`${detail.label ?? "detail"}-${index}`} className="mt-3 grid gap-1">
            {detail.label ? <p className="text-muted-foreground text-xs">{detail.label}</p> : null}
            <div className="border-border bg-muted/40 flex min-w-0 items-start gap-2 rounded-md border p-2">
              <code className="min-w-0 flex-1 font-mono text-xs leading-5 break-all whitespace-pre-wrap">
                {detail.text}
              </code>
              {detail.copy ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Copy ${detail.label ?? "text"}`}
                  title="Copy"
                  onClick={() => void writeClipboard(detail.text)}
                >
                  <Copy aria-hidden />
                </Button>
              ) : null}
            </div>
          </div>
        ))}
        {spec.searchDetailsPlaceholder && details.length === 0 ? (
          <p className="text-muted-foreground mt-4 text-center text-sm">
            No details match this filter.
          </p>
        ) : null}
        {spec.fields?.length ? (
          <div className="mt-4 grid gap-3">
            {spec.fields.map((field) => {
              if (field.type === "checkbox")
                return (
                  <label key={field.id} className="flex items-center gap-2 text-sm">
                    <input
                      data-native-prompt-field
                      type="checkbox"
                      checked={values[field.id] === true}
                      onChange={(event) => setFieldValue(field.id, event.target.checked)}
                    />
                    {field.label}
                  </label>
                );
              const fieldValue = values[field.id];
              if (field.type === "file")
                return (
                  <label key={field.id} className="text-muted-foreground grid gap-1 text-xs">
                    {field.label}
                    <input
                      data-native-prompt-field
                      type="file"
                      accept={field.accept}
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        if (!file) return;
                        setFileNames((current) => ({ ...current, [field.id]: file.name }));
                        const reader = new FileReader();
                        reader.onload = () => {
                          if (typeof reader.result === "string")
                            setFieldValue(field.id, reader.result as string);
                        };
                        reader.readAsDataURL(file);
                      }}
                      className="border-input bg-background text-foreground file:bg-muted h-9 rounded-md border px-2 py-1 text-sm file:mr-2 file:rounded file:border-0 file:px-2 file:py-1"
                    />
                    <span className="text-muted-foreground truncate" title={fileNames[field.id]}>
                      {fileNames[field.id] ?? "No file selected"}
                    </span>
                  </label>
                );
              if (field.type === "select")
                return (
                  <label key={field.id} className="text-muted-foreground grid gap-1 text-xs">
                    {field.label}
                    <select
                      data-native-prompt-field
                      value={typeof fieldValue === "string" ? fieldValue : ""}
                      onChange={(event) => setFieldValue(field.id, event.target.value)}
                      className="border-input bg-background text-foreground h-8 rounded-md border px-2 text-sm"
                    >
                      {(field.options ?? []).map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </label>
                );
              if (field.type === "ordered")
                return (
                  <OrderedPromptField
                    key={field.id}
                    field={field}
                    value={typeof fieldValue === "string" ? fieldValue : "[]"}
                    onChange={(value) => setFieldValue(field.id, value)}
                  />
                );
              if (field.type === "sql") {
                const saveButton = spec.defaultButtonId ?? spec.buttons[0]?.id;
                return (
                  <div key={field.id} className="grid min-h-0 gap-1">
                    <span className="text-muted-foreground text-xs">{field.label}</span>
                    <StructureSqlEditor
                      value={typeof fieldValue === "string" ? fieldValue : ""}
                      onChange={(value) => setFieldValue(field.id, value)}
                      dialect={field.dialect ?? "postgres"}
                      label={field.label}
                      onSave={() => saveButton && void finish(saveButton)}
                      autoFocus
                      className="h-[min(50dvh,32rem)]"
                    />
                  </div>
                );
              }
              if (field.type === "themeColor")
                return (
                  <ColorField
                    key={field.id}
                    id={field.id}
                    label={field.label}
                    value={typeof fieldValue === "string" ? fieldValue : "#000000"}
                    onChange={(value) => setFieldValue(field.id, value)}
                  />
                );
              if (field.type === "themePreview" && field.themePreview)
                return (
                  <div key={field.id} className="min-w-0">
                    <ThemePreview
                      base={field.themePreview.base}
                      tokens={field.themePreview.tokens}
                    />
                  </div>
                );
              if (field.type === "textarea")
                return (
                  <label key={field.id} className="text-muted-foreground grid gap-1 text-xs">
                    {field.label}
                    <textarea
                      data-native-prompt-field
                      value={typeof fieldValue === "string" ? fieldValue : ""}
                      placeholder={field.placeholder}
                      rows={field.rows ?? 6}
                      maxLength={field.maxLength}
                      onChange={(event) => setFieldValue(field.id, event.target.value)}
                      className="border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring/50 min-h-28 rounded-md border px-2 py-1.5 font-mono text-sm outline-none focus-visible:ring-2"
                    />
                  </label>
                );
              return (
                <label key={field.id} className="text-muted-foreground grid gap-1 text-xs">
                  {field.label}
                  <input
                    data-native-prompt-field
                    type={field.type}
                    value={typeof fieldValue === "string" ? fieldValue : ""}
                    placeholder={field.placeholder}
                    min={field.min}
                    max={field.max}
                    step={field.step}
                    maxLength={field.maxLength}
                    onChange={(event) => setFieldValue(field.id, event.target.value)}
                    className="border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring/50 h-8 rounded-md border px-2 text-sm outline-none focus-visible:ring-2"
                  />
                </label>
              );
            })}
          </div>
        ) : null}
      </section>
      <footer className="border-border bg-muted/30 flex shrink-0 justify-end gap-2 border-t px-4 py-3">
        {spec.buttons.map((button) => (
          <Button
            key={button.id}
            ref={button.id === defaultId ? defaultRef : undefined}
            type="button"
            size="sm"
            variant={button.variant ?? (button.id === defaultId ? "default" : "outline")}
            disabled={button.disabled || (button.id === defaultId && !canConfirm)}
            onClick={() => void finish(button.id)}
          >
            {button.label}
          </Button>
        ))}
      </footer>
    </main>
  );
}
