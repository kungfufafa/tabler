/** Paths returned by native dialogs can use either Windows or Unix separators. */
function lastSeparator(path: string): number {
  return Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
}

export function dirname(path: string): string | null {
  const i = lastSeparator(path);
  if (i < 0) return null;
  if (i === 0 || /^[A-Za-z]:$/.test(path.slice(0, i))) return path.slice(0, i + 1);
  return path.slice(0, i);
}

export function basename(path: string): string {
  return path.slice(lastSeparator(path) + 1);
}

export function joinFilePath(directory: string, name: string): string {
  if (/[\\/]$/.test(directory)) return `${directory}${name}`;
  const separator = directory.lastIndexOf("\\") > directory.lastIndexOf("/") ? "\\" : "/";
  return `${directory}${separator}${name}`;
}

/** A file name usable on Windows and Unix, including Windows device names. */
export function safeExportName(name: string): string {
  const characters: string[] = [];
  let inInvalidRun = false;
  for (const character of name.normalize("NFC")) {
    const code = character.codePointAt(0)!;
    if (/[<>:"/\\|?*]/.test(character) || code <= 0x1f) {
      if (!inInvalidRun) characters.push("_");
      inInvalidRun = true;
    } else {
      characters.push(character);
      inInvalidRun = false;
    }
  }
  const cleaned = characters
    .join("")
    .replace(/[. ]+$/g, "")
    .trim();
  const base = cleaned || "export";
  const deviceName = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i;
  return deviceName.test(base) ? `_${base}` : base;
}
