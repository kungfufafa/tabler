// dev/scripts/updater-manifest.mjs -- the `latest.json` the in-app updater reads
// (.github/workflows/build.yml, docs/updates.md), from the files a release publishes:
//
//   node dev/scripts/updater-manifest.mjs --dir <files> --version <version> \
//        --base-url https://github.com/<owner>/<repo>/releases/download/<tag> \
//        [--notes-file <file>] [--out <files>/latest.json] [--verify-windows]
//        [--tauri-config <file>]
//
// Each updater bundle has its signature beside it (`<file>.sig`, written by `tauri build` with
// the signing key): the macOS `.app.tar.gz` (one universal build, listed for both
// architectures), the NSIS `-setup.exe`, the `.msi`, and on Linux the `.AppImage`, `.deb` and
// `.rpm`. Without any signature (a build made
// without the key) nothing is written and the release goes out without `latest.json`.
//
// A signature must name the version it was made for, and that version must be the manifest's:
// the app refuses anything else (`requireSignedVersion`), so a mismatch stops the release here.

import { createHash, createPublicKey, verify } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TAURI_CONFIG = new URL("../../src-tauri/tauri.conf.json", import.meta.url);
const TRUSTED_COMMENT = "trusted comment: ";
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** The updater targets a file serves, by its name (`{os}-{arch}[-{installer}]`, most specific first). */
export function targetsOf(name) {
  if (name.endsWith(".app.tar.gz"))
    return ["darwin-aarch64-app", "darwin-x86_64-app", "darwin-aarch64", "darwin-x86_64"];
  // The plain key is what a build that cannot tell its installer asks for: the setup .exe.
  if (name.endsWith("-setup.exe")) return ["windows-x86_64-nsis", "windows-x86_64"];
  if (name.endsWith(".msi")) return ["windows-x86_64-msi"];
  // Linux: the AppImage replaces itself; a .deb or .rpm install updates through its package.
  if (name.endsWith(".AppImage")) return ["linux-x86_64-appimage", "linux-x86_64"];
  if (name.endsWith(".deb")) return ["linux-x86_64-deb"];
  if (name.endsWith(".rpm")) return ["linux-x86_64-rpm"];
  return [];
}

/** Reads a tab-separated field from a Minisign trusted comment. */
function commentField(comment, key) {
  const prefix = `${key}:`;
  return (
    comment
      .split("\t")
      .find((field) => field.startsWith(prefix))
      ?.slice(prefix.length) ?? null
  );
}

/** The version a signature was made for, or null when it has none. */
export function signedVersion(signature) {
  const [, , line] = Buffer.from(signature.trim(), "base64").toString("utf8").split(/\r?\n/);
  return line?.startsWith(TRUSTED_COMMENT)
    ? commentField(line.slice(TRUSTED_COMMENT.length), "version")
    : null;
}

/**
 * The manifest of `files` (`{ name, signature }`, the signature being the `.sig` file's text),
 * or null when none of them is an updater bundle.
 */
export function buildManifest({ version, notes, pubDate, baseUrl, files }) {
  const platforms = {};
  for (const { name, signature } of [...files].sort((a, b) => a.name.localeCompare(b.name))) {
    const targets = targetsOf(name);
    if (targets.length === 0) continue;
    const signed = signedVersion(signature);
    if (signed === null) throw new Error(`${name}.sig names no version: sign it with tauri build`);
    if (signed !== version)
      throw new Error(`${name} was signed for ${signed}, but the release is ${version}`);
    const entry = {
      signature: signature.trim(),
      url: `${baseUrl.replace(/\/+$/, "")}/${encodeURIComponent(name)}`,
    };
    for (const target of targets) {
      if (platforms[target]) throw new Error(`two files for ${target}: ${name}`);
      platforms[target] = entry;
    }
  }
  if (Object.keys(platforms).length === 0) return null;
  return { version, notes: notes.trim(), pub_date: pubDate, platforms };
}

function minisignBase64(value, length) {
  if (typeof value !== "string" || value === "") throw new Error("invalid Minisign encoding");
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value || (length !== undefined && bytes.length !== length))
    throw new Error("invalid Minisign encoding");
  return bytes;
}

function minisignAlgorithm(packet) {
  const algorithm = packet.subarray(0, 2).toString("latin1");
  if (algorithm !== "ED" && algorithm !== "Ed") throw new Error("unsupported Minisign algorithm");
  return algorithm;
}

function updaterKey(configPath) {
  const { plugins } = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const encoded = plugins?.updater?.pubkey;
  if (!encoded) throw new Error("Missing public updater key in Tauri config");
  const [, line] = utf8.decode(minisignBase64(encoded)).split(/\r?\n/);
  const packet = minisignBase64(line, 42);
  minisignAlgorithm(packet);
  const key = createPublicKey({
    key: Buffer.concat([ED25519_SPKI, packet.subarray(10)]),
    format: "der",
    type: "spki",
  });
  return { key, id: packet.subarray(2, 10) };
}

async function signedMessage(filePath, algorithm) {
  if (algorithm === "Ed") return fs.promises.readFile(filePath);
  const hash = createHash("blake2b512");
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest();
}

async function verifyInstaller(dir, { installer, signature }, { key, id }) {
  const [, line, trusted, globalLine] = utf8
    .decode(minisignBase64(signature.trim()))
    .split(/\r?\n/);
  if (!trusted?.startsWith(TRUSTED_COMMENT)) throw new Error("missing Minisign trusted comment");
  const comment = trusted.slice(TRUSTED_COMMENT.length);
  const signedFile = commentField(comment, "file");
  if (signedFile !== installer) throw new Error(`names ${signedFile || "no installer"}`);
  const packet = minisignBase64(line, 74);
  const algorithm = minisignAlgorithm(packet);
  if (!id.equals(packet.subarray(2, 10))) throw new Error("uses a different updater key");
  const detached = packet.subarray(10);
  // Minisign separately authenticates the trusted comment, which binds the release version.
  const authenticated = Buffer.concat([detached, Buffer.from(comment, "utf8")]);
  if (!verify(null, authenticated, key, minisignBase64(globalLine, 64)))
    throw new Error("trusted comment failed verification");
  if (!verify(null, await signedMessage(path.join(dir, installer), algorithm), key, detached))
    throw new Error("installer failed verification against the configured updater key");
}

/** A release ships both installers, verified with the public key built into the app. */
async function verifyWindowsBundles(dir, names, files, signed, configPath) {
  const signatures = new Map(files.map(({ name, signature }) => [name, signature]));
  const installers = [];
  for (const kind of ["NSIS", "MSI"]) {
    const target = `windows-x86_64-${kind.toLowerCase()}`;
    const matches = names.filter((name) => targetsOf(name).includes(target));
    if (matches.length > 1) throw new Error(`Multiple Windows ${kind} installers`);
    const [installer] = matches;
    const stat = installer && fs.statSync(path.join(dir, installer), { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size === 0) throw new Error(`Missing Windows ${kind} installer`);
    if (!signed) continue;
    const signature = signatures.get(installer);
    if (!signature?.trim()) throw new Error(`Missing Windows ${kind} signature for ${installer}`);
    installers.push({ kind, installer, signature });
  }
  if (!signed) return;

  const key = updaterKey(configPath);
  for (const entry of installers) {
    try {
      await verifyInstaller(dir, entry, key);
    } catch (error) {
      throw new Error(`Windows ${entry.kind} signature for ${entry.installer}: ${error.message}`);
    }
  }
}

async function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const dir = arg("--dir");
  const version = arg("--version");
  const baseUrl = arg("--base-url");
  if (!dir || !version || !baseUrl)
    throw new Error("usage: updater-manifest.mjs --dir <files> --version <v> --base-url <url>");
  const out = arg("--out") ?? path.join(dir, "latest.json");
  const notesFile = arg("--notes-file");
  const notes = notesFile && fs.existsSync(notesFile) ? fs.readFileSync(notesFile, "utf8") : "";
  const names = fs.readdirSync(dir);
  const files = names
    .filter((name) => names.includes(`${name}.sig`))
    .map((name) => ({ name, signature: fs.readFileSync(path.join(dir, `${name}.sig`), "utf8") }));
  if (argv.includes("--verify-windows")) {
    const signed =
      process.env.TABLER_UPDATER_SIGNED === "true" ||
      files.some(({ name }) => targetsOf(name).length);
    await verifyWindowsBundles(dir, names, files, signed, arg("--tauri-config") ?? TAURI_CONFIG);
  }
  const manifest = buildManifest({
    version,
    notes,
    pubDate: new Date().toISOString(),
    baseUrl,
    files,
  });
  if (!manifest) {
    console.log("no signed updater bundles: the release goes out without latest.json");
    return;
  }
  fs.writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`${out}: ${version} for ${Object.keys(manifest.platforms).join(", ")}`);
}

/** Whether this file is the script node was started with (not imported by a test). */
function isMain() {
  if (!process.argv[1]) return false;
  // Real paths: a temp folder behind a symlink, or a drive letter in another case, is the same file.
  const same = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  try {
    return (
      same(fs.realpathSync(fileURLToPath(import.meta.url))) ===
      same(fs.realpathSync(process.argv[1]))
    );
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    await main(process.argv.slice(2));
  } catch (e) {
    console.error(`updater-manifest: ${e.message}`);
    process.exit(1);
  }
}
