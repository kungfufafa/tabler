import { Ban, ImagePlus, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { FormError } from "@/components/FormError";
import { FormField } from "@/components/FormField";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import { toIpcError } from "@/lib/ipc";
import { cn } from "@/lib/utils";
import { GROUP_IMAGE_ACCEPT, loadGroupImage } from "./groupImage";
import {
  childNames,
  childPath,
  GROUP_ICON_IDS,
  GROUP_ICONS,
  groupNameError,
  iconOf,
  imageOf,
  leafName,
  parentPath,
  useStoredGroups,
  type GroupAppearanceChanges,
  type GroupIconId,
} from "./groups";
import type { GroupDialogRequest } from "./ioStore";

const CHOICES: ReadonlyArray<GroupIconId | null> = [null, ...GROUP_ICON_IDS];
const COLUMNS = 5;

/**
 * The group icon choices: "None" and the curated icons, as a radio grid (arrow keys move the
 * choice, like the other pickers of the app).
 */
export function GroupIconPicker({
  value,
  onChange,
}: {
  value: GroupIconId | null;
  onChange: (icon: GroupIconId | null) => void;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const onKeyDown = (e: React.KeyboardEvent, i: number) => {
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: COLUMNS, ArrowUp: -COLUMNS }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    const next = Math.max(0, Math.min(CHOICES.length - 1, i + step));
    onChange(CHOICES[next] ?? null);
    refs.current[next]?.focus();
  };
  return (
    <div role="radiogroup" aria-label="Group icon" className="grid grid-cols-5 gap-1.5">
      {CHOICES.map((id, i) => {
        const Icon = id ? GROUP_ICONS[id].icon : Ban;
        const label = id ? GROUP_ICONS[id].label : "None";
        const checked = value === id;
        return (
          <button
            key={id ?? "none"}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={label}
            title={label}
            tabIndex={checked ? 0 : -1}
            onClick={() => onChange(id)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className={cn(
              "border-border text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring/50 flex h-9 items-center justify-center rounded-md border transition-colors outline-none focus-visible:ring-2",
              checked &&
                "border-brand bg-brand-soft text-brand hover:bg-brand-soft hover:text-brand",
            )}
          >
            <Icon className="size-4" aria-hidden />
          </button>
        );
      })}
    </div>
  );
}

/**
 * The group's own image (TablePlus: a group takes an image as well as an icon): "Choose Image…"
 * (a PNG, JPEG, WebP, SVG or GIF file, drawn onto 64x64 and kept as a PNG data URI) and "Remove
 * Image". The image takes the icon's place on the group's header.
 */
export function GroupImagePicker({
  value,
  onChange,
}: {
  value: string | null;
  onChange: (image: string | null) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const choose = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      onChange(await loadGroupImage(file));
    } catch (e) {
      setError(e instanceof Error ? e.message : "That image could not be used");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        {value && (
          <img
            src={value}
            alt="Group image"
            draggable={false}
            className="bg-muted border-border size-10 shrink-0 rounded-md border object-contain"
          />
        )}
        <input
          ref={input}
          type="file"
          accept={GROUP_IMAGE_ACCEPT}
          aria-label="Group image file"
          data-testid="group-image-input"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            // The same file can be chosen again after a refusal.
            e.target.value = "";
            void choose(file);
          }}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => input.current?.click()}
        >
          <ImagePlus aria-hidden />
          Choose Image…
        </Button>
        {value && (
          <Button type="button" variant="ghost" size="sm" onClick={() => onChange(null)}>
            <X aria-hidden />
            Remove Image
          </Button>
        )}
      </div>
      {error ? (
        <p role="alert" className="text-error text-xs leading-4">
          {error}
        </p>
      ) : (
        value && (
          <p className="text-muted-foreground text-xs leading-4">
            The image is shown instead of the icon.
          </p>
        )
      )}
    </div>
  );
}

/**
 * "New Group…" / "New Subgroup…" / "Rename Group…" (a name, checked against the other groups of
 * the same parent without case, and an icon or an image) and "Change Icon…" (the icon and image
 * only). `onSubmit` receives the group's full path and the appearance changes together.
 */
export function GroupNameDialog({
  request,
  groups,
  onSubmit,
  onClose,
}: {
  request: GroupDialogRequest | null;
  /** Every existing group path. */
  groups: readonly string[];
  onSubmit: (
    request: GroupDialogRequest,
    path: string,
    appearance: GroupAppearanceChanges,
  ) => Promise<boolean>;
  onClose: () => void;
}) {
  const [last, setLast] = useState(request);
  if (request && request !== last) setLast(request);
  const shown = request ?? last;
  const id = useId();
  const stored = useStoredGroups();
  const [name, setName] = useState("");
  const [icon, setIcon] = useState<GroupIconId | null>(null);
  const [image, setImage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [promptRetry, setPromptRetry] = useState(0);
  const [saveError, setSaveError] = useState<string | null>(null);
  const activeRequest = useRef<GroupDialogRequest | null>(null);

  const existing = shown && shown.kind !== "new" ? shown.group : null;
  const parent = shown?.kind === "new" ? shown.parent : existing ? parentPath(existing) : "";
  const savedIcon = existing ? iconOf(stored.data ?? [], existing) : null;
  const savedImage = existing ? imageOf(stored.data ?? [], existing) : null;

  useLayoutEffect(() => {
    activeRequest.current = request;
    return () => {
      activeRequest.current = null;
    };
  }, [request]);

  useEffect(() => {
    if (!request) return;
    setName(request.kind === "new" ? "" : leafName(request.group));
    setIcon(request.kind === "new" ? null : iconOf(stored.data ?? [], request.group));
    setImage(request.kind === "new" ? null : imageOf(stored.data ?? [], request.group));
    setError(null);
    setSaveError(null);
    setBusy(false);
    // Only when a new request arrives: the saved icon is the starting value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  const submitValues = async (
    nextName: string,
    nextIcon: GroupIconId | null,
    imageData: string | null = null,
    removeImage?: boolean,
  ) => {
    if (!request || activeRequest.current !== request) return;
    let path = existing ?? "";
    if (request.kind !== "icon") {
      const current = existing ? leafName(existing) : null;
      const problem = groupNameError(nextName, childNames(groups, parent), current, parent);
      if (problem) {
        setError(problem);
        setSaveError(null);
        setPromptRetry((value) => value + 1);
        return;
      }
      path = childPath(parent, nextName);
    }
    setBusy(true);
    setError(null);
    setSaveError(null);
    try {
      let nextImage = image;
      if (removeImage === true) nextImage = null;
      else if (removeImage === false) nextImage ??= savedImage;
      if (imageData) {
        const response = await fetch(imageData);
        nextImage = await loadGroupImage(await response.blob());
      }
      if (activeRequest.current === request) setImage(nextImage);
      const appearance = {
        ...(nextIcon !== savedIcon ? { icon: nextIcon } : {}),
        ...(nextImage !== savedImage ? { image: nextImage } : {}),
      };
      const ok = await onSubmit(request, path, appearance);
      if (activeRequest.current !== request) return;
      if (ok) onClose();
      else {
        setSaveError("Could not save the group changes.");
        setPromptRetry((value) => value + 1);
      }
    } catch (failure) {
      if (activeRequest.current !== request) return;
      setSaveError(toIpcError(failure).message);
      setPromptRetry((value) => value + 1);
    } finally {
      if (activeRequest.current === request) setBusy(false);
    }
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void submitValues(name, icon);
  };

  const title =
    shown?.kind === "rename"
      ? "Rename Group"
      : shown?.kind === "icon"
        ? "Change Icon"
        : parent
          ? "New Subgroup"
          : "New Group";
  const description =
    shown?.kind === "rename"
      ? `The connections and subgroups of “${shown.group}” move with it.`
      : shown?.kind === "icon"
        ? `Shown on the header of “${shown.group}”: an icon, or an image of your own.`
        : parent
          ? `Inside “${parent}”.`
          : "Groups sort connections on the welcome screen. Drag connections onto a group to move them.";

  return (
    <NativePromptGate
      requestId={request ? `group-name:${JSON.stringify(request)}:${promptRetry}` : null}
      spec={
        request && shown
          ? {
              title,
              message: [
                description,
                image && image !== savedImage
                  ? "Leave the image field empty to keep the selected image."
                  : savedImage
                    ? "Leave the image field empty to keep the current image."
                    : null,
                saveError ?? error,
              ]
                .filter(Boolean)
                .join("\n\n"),
              fields: [
                ...(shown.kind === "icon"
                  ? []
                  : [
                      {
                        id: "name",
                        label: "Name",
                        type: "text" as const,
                        value: name,
                        required: true,
                      },
                    ]),
                {
                  id: "icon",
                  label: "Icon",
                  type: "select" as const,
                  value: icon ?? "__none__",
                  options: [
                    { value: "__none__", label: "None" },
                    ...GROUP_ICON_IDS.map((iconId) => ({
                      value: iconId,
                      label: GROUP_ICONS[iconId].label,
                    })),
                  ],
                },
                {
                  id: "image",
                  label: "Choose an image (optional)",
                  type: "file" as const,
                  accept: GROUP_IMAGE_ACCEPT,
                },
                ...(savedImage || image
                  ? [
                      {
                        id: "removeImage",
                        label: savedImage
                          ? "Remove the current image"
                          : "Remove the selected image",
                        type: "checkbox" as const,
                        value: image === null,
                      },
                    ]
                  : []),
              ],
              defaultButtonId: "save",
              buttons: [
                { id: "cancel", label: "Cancel", variant: "outline" as const },
                {
                  id: "save",
                  label:
                    shown.kind === "rename" ? "Rename" : shown.kind === "icon" ? "Save" : "Create",
                },
              ],
              width: 560,
              height: shown.kind === "icon" ? 390 : 440,
            }
          : null
      }
      onResult={(result) => {
        if (!request || !shown) return;
        if (result?.buttonId !== "save") {
          onClose();
          return;
        }
        const nextName = typeof result.values.name === "string" ? result.values.name : name;
        const iconValue = typeof result.values.icon === "string" ? result.values.icon : "__none__";
        const nextIcon =
          iconValue === "__none__" || !GROUP_ICON_IDS.includes(iconValue as GroupIconId)
            ? null
            : (iconValue as GroupIconId);
        const fileValue = result.values.image;
        const imageData =
          typeof fileValue === "string" && fileValue.startsWith("data:image/") ? fileValue : null;
        setName(nextName);
        setIcon(nextIcon);
        void submitValues(nextName, nextIcon, imageData, result.values.removeImage === true);
      }}
    >
      <Dialog open={request !== null} onOpenChange={(open) => !open && onClose()}>
        <DialogContent className="sm:max-w-md">
          <form onSubmit={submit} className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle className="text-sm">{title}</DialogTitle>
              <DialogDescription className="text-xs">{description}</DialogDescription>
            </DialogHeader>
            {shown?.kind !== "icon" && (
              <FormField label="Name" htmlFor={`${id}-name`} error={error}>
                <Input
                  id={`${id}-name`}
                  aria-label="Group name"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setError(null);
                  }}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? `${id}-name-error` : undefined}
                  autoComplete="off"
                  className="text-sm"
                  autoFocus
                />
              </FormField>
            )}
            <FormField label="Icon">
              <GroupIconPicker value={icon} onChange={setIcon} />
            </FormField>
            <FormField label="Image">
              <GroupImagePicker value={image} onChange={setImage} />
            </FormField>
            {saveError && <FormError>{saveError}</FormError>}
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={busy}>
                {shown?.kind === "rename" ? "Rename" : shown?.kind === "icon" ? "Save" : "Create"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}
