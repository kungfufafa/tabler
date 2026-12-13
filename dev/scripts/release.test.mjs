// dev/scripts/release.test.mjs -- tests of the release scripts: node --test dev/scripts/release.test.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildVersion,
  channelOf,
  compareVersions,
  endpointOf,
  isPlain,
  parseVersion,
  plainVersions,
  releaseConfig,
  tagVersion,
  VERSION_FILES,
  versionIn,
  withVersion,
  wixVersion,
} from "./release-config.mjs";
import {
  classify,
  groupChanges,
  MAX_ITEMS,
  NO_CHANGES,
  renderNotes,
  versionRanges,
} from "./release-notes.mjs";
import { buildManifest, signedVersion, targetsOf } from "./updater-manifest.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "../..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "tabler-release-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

/** A version-bearing signature envelope for the manifest's structural tests. */
function sig(file, version) {
  const comment = ["timestamp:1794470400", `file:${file}`, version && `version:${version}`]
    .filter(Boolean)
    .join("\t");
  const text = `untrusted comment: signature from tauri secret key\nRUTest\ntrusted comment: ${comment}\nGlobalSig\n`;
  return Buffer.from(text).toString("base64");
}

/** A Minisign key and signature envelope. Tauri's current signer uses the hashed form. */
function minisignFixture(keyId = randomBytes(8)) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const rawKey = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  const key = Buffer.concat([Buffer.from("Ed"), keyId, rawKey]).toString("base64");
  const pubkey = Buffer.from(`untrusted comment: release test key\n${key}\n`).toString("base64");
  return {
    keyId,
    pubkey,
    signature(payload, file, version, algorithm = "ED") {
      const comment = `timestamp:1794470400\tfile:${file}\tversion:${version}`;
      const message =
        algorithm === "Ed" ? payload : createHash("blake2b512").update(payload).digest();
      const fileSignature = sign(null, message, privateKey);
      const envelope = Buffer.concat([Buffer.from(algorithm), keyId, fileSignature]).toString(
        "base64",
      );
      const globalSignature = sign(
        null,
        Buffer.concat([fileSignature, Buffer.from(comment)]),
        privateKey,
      ).toString("base64");
      return Buffer.from(
        `untrusted comment: signature from tauri secret key\n${envelope}\ntrusted comment: ${comment}\n${globalSignature}\n`,
      ).toString("base64");
    },
  };
}

describe("the version of a build", () => {
  const main = "refs/heads/main";

  it("reads versions and tags", () => {
    assert.deepEqual(parseVersion("0.1.7"), { major: 0, minor: 1, patch: 7, pre: "" });
    assert.equal(parseVersion("0.1"), null);
    assert.equal(parseVersion(undefined), null);
    assert.ok(isPlain("0.1.7"));
    assert.ok(!isPlain("1.0.0-rc.1"));
    assert.ok(!isPlain("nightly"));
    assert.equal(tagVersion("refs/tags/v0.2.0"), "0.2.0");
    assert.equal(tagVersion("v0.2.0"), "0.2.0");
    assert.equal(tagVersion("refs/heads/main"), null);
    assert.equal(tagVersion("nightly"), null);
    // Numbers, not text: 0.1.10 is after 0.1.9.
    assert.ok(compareVersions("0.1.9", "0.1.10") < 0);
    assert.ok(compareVersions("0.2.0", "0.1.99") > 0);
    assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
    assert.deepEqual(
      plainVersions(["v0.1.9", "nightly", "v0.1.10", "v1.0.0-rc.1", "v0.1.2", "vnext"]),
      ["0.1.10", "0.1.9", "0.1.2"],
    );
  });

  it("starts at 0.1.1 in a repository without version tags", () => {
    assert.equal(
      buildVersion({ ref: main, base: "0.1.0", tags: ["nightly"], headTags: [] }),
      "0.1.1",
    );
    assert.equal(buildVersion({ ref: main, base: "0.1.0" }), "0.1.1");
  });

  it("raises the patch number of the newest version, one build after the other", () => {
    const tags = ["nightly"];
    const published = [];
    // Each published build tags its commit; the next build counts from that tag.
    for (let i = 0; i < 12; i++) {
      const version = buildVersion({ ref: main, base: "0.1.0", tags, headTags: [] });
      published.push(version);
      tags.push(`v${version}`);
    }
    assert.deepEqual(published.slice(0, 3), ["0.1.1", "0.1.2", "0.1.3"]);
    assert.equal(published.at(-1), "0.1.12");
    for (let i = 1; i < published.length; i++)
      assert.ok(compareVersions(published[i - 1], published[i]) < 0, published[i]);
  });

  it("does not use a number twice when a build was never published", () => {
    // A cancelled or failed build leaves no tag: the next build takes the same number.
    const tags = ["v0.1.1", "v0.1.2"];
    assert.equal(buildVersion({ ref: main, base: "0.1.0", tags, headTags: [] }), "0.1.3");
    assert.equal(buildVersion({ ref: main, base: "0.1.0", tags, headTags: [] }), "0.1.3");
  });

  it("builds a commit that was already published as the same version", () => {
    const tags = ["v0.1.1", "v0.1.2", "v0.1.3"];
    assert.equal(
      buildVersion({ ref: main, base: "0.1.0", tags, headTags: ["v0.1.3", "nightly"] }),
      "0.1.3",
    );
    assert.equal(buildVersion({ ref: main, base: "0.1.0", tags, headTags: ["nightly"] }), "0.1.4");
  });

  it("continues after a release tagged by hand, or a higher version in tauri.conf.json", () => {
    assert.equal(buildVersion({ ref: main, base: "0.1.0", tags: ["v0.1.7", "v0.2.0"] }), "0.2.1");
    assert.equal(buildVersion({ ref: main, base: "0.3.0", tags: ["v0.1.7", "v0.2.0"] }), "0.3.1");
    assert.equal(
      buildVersion({ ref: main, base: "0.1.0", tags: ["v1.0.0-rc.1", "v0.1.7"] }),
      "0.1.8",
    );
  });

  it("is the tag's for a v* tag pushed by hand", () => {
    assert.equal(
      buildVersion({ ref: "refs/tags/v0.2.0", base: "0.1.0", tags: ["v0.1.7", "v0.2.0"] }),
      "0.2.0",
    );
    assert.equal(buildVersion({ ref: "refs/tags/v1.0.0-rc.1", base: "0.1.0" }), "1.0.0-rc.1");
    assert.throws(() => buildVersion({ ref: "refs/tags/vnext", base: "0.1.0" }), /not a version/);
    assert.throws(() => buildVersion({ ref: "refs/tags/v1.2", base: "0.1.0" }), /not a version/);
    assert.throws(() => buildVersion({ ref: main, base: "0.1" }), /MAJOR\.MINOR\.PATCH/);
    assert.throws(() => buildVersion({ ref: main, base: "0.1.0-beta" }), /MAJOR\.MINOR\.PATCH/);
  });

  it("names the channel", () => {
    assert.equal(channelOf(main, "0.1.7"), "nightly");
    assert.equal(channelOf("", "0.1.7"), "nightly");
    assert.equal(channelOf("refs/tags/v0.2.0", "0.2.0"), "stable");
    assert.equal(channelOf("refs/tags/v1.0.0-rc.1", "1.0.0-rc.1"), null);
    assert.equal(
      endpointOf("stable", "kungfufafa/tabler"),
      "https://github.com/kungfufafa/tabler/releases/latest/download/latest.json",
    );
    assert.equal(
      endpointOf("nightly", "kungfufafa/tabler"),
      "https://github.com/kungfufafa/tabler/releases/download/nightly/latest.json",
    );
    assert.equal(endpointOf(null, "kungfufafa/tabler"), null);
  });

  it("gives a pre-release tag an MSI version of numbers only", () => {
    assert.equal(wixVersion("0.1.7"), null);
    assert.equal(wixVersion("1.0.0-rc.1"), "1.0.0");
  });
});

describe("the version files", () => {
  const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

  it("state one version, a plain one", () => {
    const versions = VERSION_FILES.map((file) => versionIn(file, read(file)));
    assert.equal(new Set(versions).size, 1, `${VERSION_FILES.join(", ")}: ${versions.join(", ")}`);
    assert.ok(isPlain(versions[0]), versions[0]);
  });

  it("take the version of a build, and nothing else changes", () => {
    for (const file of VERSION_FILES) {
      const before = read(file);
      const after = withVersion(file, before, "0.1.42");
      assert.equal(versionIn(file, after), "0.1.42", file);
      assert.deepEqual(after.match(/\r?\n/g), before.match(/\r?\n/g), `${file}: line endings`);
      const changed = after.split("\n").filter((line, i) => line !== before.split("\n")[i]);
      assert.equal(changed.length, 1, `${file}: ${changed.join(" | ")}`);
      assert.match(changed[0], /version/);
    }
    // Only the package's own version in Cargo.toml, not a dependency's.
    const cargo = withVersion("src-tauri/Cargo.toml", read("src-tauri/Cargo.toml"), "9.9.9");
    assert.equal(cargo.match(/9\.9\.9/g).length, 1);
    assert.match(cargo, /^\[package\]\r?\nname = "tabler"\r?\nversion = "9\.9\.9"/m);
    assert.throws(() => withVersion("package.json", "{}", "1.0.0"), /no "version"/);
    assert.throws(
      () => withVersion("Cargo.toml", '[dependencies]\nversion = "1"', "1.0.0"),
      /\[package\]/,
    );
  });

  it("keep tauri.conf.json a base the builds can start from", () => {
    const conf = JSON.parse(read("src-tauri/tauri.conf.json"));
    // A build made by hand has no signing key: it must not try to sign updater artifacts.
    assert.equal(conf.bundle.createUpdaterArtifacts, false);
    assert.equal(conf.plugins.updater.requireSignedVersion, true);
    for (const endpoint of conf.plugins.updater.endpoints) assert.match(endpoint, /^https:\/\//);
  });
});

describe("Windows installer file registration", () => {
  it("registers the same Open With entries in NSIS and MSI", () => {
    const source = (file) => fs.readFileSync(path.join(ROOT, "src-tauri", file), "utf8");
    const base = JSON.parse(source("tauri.conf.json"));
    const windows = JSON.parse(source("tauri.windows.conf.json"));
    const { nsis, wix } = windows.bundle.windows;
    const extensions = base.bundle.fileAssociations.flatMap(({ ext }) => ext).sort();

    // The default bundler macros would assign the extension's default handler on Windows.
    assert.deepEqual(windows.bundle.fileAssociations, []);
    assert.deepEqual(windows.plugins["deep-link"].desktop.schemes, ["tabler"]);
    assert.deepEqual(wix.componentRefs, ["TablerOpenWith"]);

    const hook = source(nsis.installerHooks);
    const nsisExtensions = [
      ...hook.matchAll(/!insertmacro TablerRegisterOpenWithType "\$\{CLASSES\}" "(\w+)"/g),
    ]
      .map((match) => match[1])
      .sort();
    assert.deepEqual(nsisExtensions, extensions);
    assert.ok(hook.includes('"${CLASSES}\\.${EXT}\\OpenWithProgids" "Tabler.${EXT}" ""'));

    const fragment = wix.fragmentPaths.map(source).join("\n");
    const msiProgIds = [
      ...fragment.matchAll(
        /\\\.(\w+)\\OpenWithProgids"\s+Name="([^"]+)"\s+Type="string"\s+Value=""/g,
      ),
    ]
      .map(([, ext, progId]) => [ext, progId])
      .sort(([a], [b]) => a.localeCompare(b));
    assert.deepEqual(
      msiProgIds,
      extensions.map((ext) => [ext, `Tabler.${ext}`]),
    );
  });
});

describe("the config of a build", () => {
  const repo = "kungfufafa/tabler";

  it("turns the updater on for a signed build of main, on the nightly channel", () => {
    assert.deepEqual(
      releaseConfig({ ref: "refs/heads/main", version: "0.1.7", repo, signed: true }),
      {
        version: "0.1.7",
        bundle: { createUpdaterArtifacts: true },
        plugins: {
          updater: {
            endpoints: [
              "https://github.com/kungfufafa/tabler/releases/download/nightly/latest.json",
            ],
          },
        },
      },
    );
  });

  it("puts a signed release tagged by hand on the stable channel", () => {
    assert.deepEqual(
      releaseConfig({ ref: "refs/tags/v0.2.0", version: "0.2.0", repo, signed: true }),
      {
        version: "0.2.0",
        bundle: { createUpdaterArtifacts: true },
        plugins: {
          updater: {
            endpoints: [
              "https://github.com/kungfufafa/tabler/releases/latest/download/latest.json",
            ],
          },
        },
      },
    );
  });

  it("follows the releases of the repository that built it", () => {
    const config = releaseConfig({
      ref: "refs/heads/main",
      version: "0.1.7",
      repo: "someone/fork",
      signed: true,
    });
    assert.deepEqual(config.plugins.updater.endpoints, [
      "https://github.com/someone/fork/releases/download/nightly/latest.json",
    ]);
  });

  it("gives a build without the signing key no updater artifacts and no update address", () => {
    for (const [ref, version] of [
      ["refs/heads/main", "0.1.7"],
      ["refs/tags/v0.2.0", "0.2.0"],
    ]) {
      const config = releaseConfig({ ref, version, repo, signed: false });
      assert.equal(config.bundle.createUpdaterArtifacts, false);
      assert.deepEqual(config.plugins.updater.endpoints, []);
    }
  });

  it("signs a pre-release tag but puts it on no channel", () => {
    const config = releaseConfig({
      ref: "refs/tags/v1.0.0-rc.1",
      version: "1.0.0-rc.1",
      repo,
      signed: true,
    });
    assert.deepEqual(config.plugins.updater.endpoints, []);
    assert.deepEqual(config.bundle.windows, { wix: { version: "1.0.0" } });
    assert.throws(
      () => releaseConfig({ ref: "", version: "soon", repo, signed: true }),
      /not a version/,
    );
  });

  it("prints the version from the tags it is given", () => {
    const script = path.join(HERE, "release-config.mjs");
    const run = (...args) =>
      spawnSync(process.execPath, [script, "--version", ...args], {
        encoding: "utf8",
        env: { ...process.env, GITHUB_OUTPUT: "", GITHUB_REF: "" },
      });
    const base = versionIn(
      "src-tauri/tauri.conf.json",
      fs.readFileSync(path.join(ROOT, "src-tauri/tauri.conf.json"), "utf8"),
    );
    const { major, minor, patch } = parseVersion(base);
    const none = run("--ref", "refs/heads/main", "--tags", "nightly", "--head-tags", "");
    assert.equal(none.status, 0, none.stderr);
    assert.equal(none.stdout.trim(), `${major}.${minor}.${patch + 1}`);
    const next = run(
      "--ref",
      "refs/heads/main",
      "--tags",
      "v7.0.1,v7.0.2,nightly",
      "--head-tags",
      "nightly",
    );
    assert.equal(next.stdout.trim(), "7.0.3");
    const tag = run(
      "--ref",
      "refs/tags/v7.1.0",
      "--tags",
      "v7.0.1,v7.1.0",
      "--head-tags",
      "v7.1.0",
    );
    assert.equal(tag.stdout.trim(), "7.1.0");
  });
});

describe("a CI checkout", () => {
  it("gets the build's version in its three files and the updater config beside them", () => {
    // A copy of what the script reads and writes, so the repository's own files stay as they are.
    const checkout = fs.mkdtempSync(path.join(TMP, "checkout-"));
    fs.mkdirSync(path.join(checkout, "dev/scripts"), { recursive: true });
    fs.mkdirSync(path.join(checkout, "src-tauri"));
    for (const script of ["release-config.mjs", "build-version.mjs"])
      fs.copyFileSync(path.join(HERE, script), path.join(checkout, "dev/scripts", script));
    for (const file of [...VERSION_FILES, "src-tauri/Cargo.lock"])
      fs.copyFileSync(path.join(ROOT, file), path.join(checkout, file));
    const out = path.join(checkout, "release.conf.json");
    const run = spawnSync(
      process.execPath,
      [
        path.join(checkout, "dev/scripts/release-config.mjs"),
        "--apply",
        "--build-version",
        "0.1.42",
        "--out",
        out,
        "--ref",
        "refs/heads/main",
        "--repo",
        "kungfufafa/tabler",
        "--signed",
        "true",
      ],
      { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: "" } },
    );
    assert.equal(run.status, 0, run.stderr);
    for (const file of VERSION_FILES)
      assert.equal(
        versionIn(file, fs.readFileSync(path.join(checkout, file), "utf8")),
        "0.1.42",
        file,
      );
    // Still valid files: JSON parses, and Cargo.toml only changed its version line.
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(checkout, "package.json"), "utf8")).version,
      "0.1.42",
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(checkout, "src-tauri/tauri.conf.json"), "utf8")).version,
      "0.1.42",
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), {
      version: "0.1.42",
      bundle: { createUpdaterArtifacts: true },
      plugins: {
        updater: {
          endpoints: ["https://github.com/kungfufafa/tabler/releases/download/nightly/latest.json"],
        },
      },
    });
    // The repository's own files were not touched.
    for (const file of VERSION_FILES)
      assert.notEqual(
        versionIn(file, fs.readFileSync(path.join(ROOT, file), "utf8")),
        "0.1.42",
        file,
      );
  });
});

describe("the notes of a version", () => {
  it("sorts commits into what a user notices", () => {
    assert.deepEqual(classify("feat: updates install from inside the app"), {
      group: "New",
      text: "Updates install from inside the app",
    });
    assert.deepEqual(classify("fix(grid): the sidebar keeps its width"), {
      group: "Fixed",
      text: "The sidebar keeps its width",
    });
    assert.deepEqual(classify("perf: faster first paint"), {
      group: "Improved",
      text: "Faster first paint",
    });
    assert.deepEqual(classify("feat!: a new file format"), {
      group: "New",
      text: "A new file format",
    });
    assert.deepEqual(classify("ui: the grid gutter as TablePlus's"), {
      group: "Improved",
      text: "The grid gutter as TablePlus's",
    });
    // A type the notes do not know stays in the text: it says what the change is about.
    assert.deepEqual(classify("redis: keys list by pattern"), {
      group: "Changed",
      text: "Redis: keys list by pattern",
    });
    assert.deepEqual(classify("the Welcome window opens centred"), {
      group: "Changed",
      text: "The Welcome window opens centred",
    });
    for (const hidden of [
      "ci: the Windows checks run as two jobs",
      "docs: the update flow",
      "test: more grid cases",
      "chore(deps): bump vite",
      "Merge branch 'main'",
      "",
    ])
      assert.equal(classify(hidden), null, hidden);
  });

  it("groups a version's changes, each once, and caps a long group", () => {
    const groups = groupChanges(["fix: B", "feat: A", "ci: nothing to see", "fix: C", "fix: B"]);
    assert.deepEqual(groups, [
      { group: "New", items: ["A"], more: 0 },
      { group: "Fixed", items: ["B", "C"], more: 0 },
    ]);
    const many = groupChanges(Array.from({ length: MAX_ITEMS + 5 }, (_, i) => `fix: bug ${i}`));
    assert.equal(many[0].items.length, MAX_ITEMS);
    assert.equal(many[0].more, 5);
  });

  it("writes the notes for the update dialog, newest version first", () => {
    const text = renderNotes([
      {
        version: "0.1.3",
        subjects: [
          "feat: updates install from inside the app",
          "fix: the sidebar keeps its width",
          "ci: faster builds",
        ],
      },
      { version: "0.1.2", subjects: ["ci: only housekeeping"] },
      { version: "0.1.1", subjects: ["fix: quitting keeps unsaved work"] },
    ]);
    assert.equal(
      text,
      [
        "0.1.3",
        "",
        "New",
        "- Updates install from inside the app",
        "",
        "Fixed",
        "- The sidebar keeps its width",
        "",
        "0.1.2",
        "",
        NO_CHANGES,
        "",
        "0.1.1",
        "",
        "Fixed",
        "- Quitting keeps unsaved work",
        "",
      ].join("\n"),
    );
  });

  it("writes the same notes as Markdown for the GitHub release", () => {
    const md = renderNotes([{ version: "0.1.3", subjects: ["feat: A", "fix: B"] }], "markdown");
    assert.equal(md, "## 0.1.3\n\n**New**\n\n- A\n\n**Fixed**\n\n- B\n");
  });

  it("keeps a squash-merged pull request's number on the release page only", () => {
    assert.deepEqual(classify("fix(grid): the sidebar keeps its width (#14)"), {
      group: "Fixed",
      text: "The sidebar keeps its width",
    });
    // Only the number GitHub appends is taken off; a reference inside the subject is part of it.
    assert.deepEqual(classify("fix: the crash of #9 on quit"), {
      group: "Fixed",
      text: "The crash of #9 on quit",
    });
    assert.equal(classify("ci: check pull request titles (#15)"), null);
    // The same change with and without a number is one change, as its newest commit has it.
    const subjects = ["feat: A (#16)", "fix: B", "fix: B (#12)"];
    assert.equal(
      renderNotes([{ version: "0.1.3", subjects }]),
      "0.1.3\n\nNew\n- A\n\nFixed\n- B\n",
    );
    assert.equal(
      renderNotes([{ version: "0.1.3", subjects }], "markdown"),
      "## 0.1.3\n\n**New**\n\n- A (#16)\n\n**Fixed**\n\n- B\n",
    );
  });

  it("takes each version's commits from the tag before it", () => {
    const tags = ["nightly", "v0.1.1", "v0.1.2", "v0.1.3"];
    assert.deepEqual(versionRanges({ version: "0.1.4", head: "HEAD", tags, count: 3 }), [
      { version: "0.1.4", to: "HEAD", from: "v0.1.3" },
      { version: "0.1.3", to: "v0.1.3", from: "v0.1.2" },
      { version: "0.1.2", to: "v0.1.2", from: "v0.1.1" },
    ]);
    // The first version ever has no tag before it; a version built again does not list itself.
    assert.deepEqual(
      versionRanges({ version: "0.1.1", head: "HEAD", tags: ["nightly"], count: 8 }),
      [{ version: "0.1.1", to: "HEAD", from: null }],
    );
    assert.deepEqual(versionRanges({ version: "0.1.3", head: "HEAD", tags, count: 8 }), [
      { version: "0.1.3", to: "HEAD", from: "v0.1.2" },
      { version: "0.1.2", to: "v0.1.2", from: "v0.1.1" },
      { version: "0.1.1", to: "v0.1.1", from: null },
    ]);
  });

  it("writes this repository's notes from its history", () => {
    const run = spawnSync(
      process.execPath,
      [path.join(HERE, "release-notes.mjs"), "--version", "0.1.1", "--versions", "1"],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^0\.1\.1\n\n/);
  });
});

describe("latest.json", () => {
  const baseUrl = "https://github.com/kungfufafa/tabler/releases/download/nightly";
  const version = "0.1.7";
  const files = [
    "Tabler.app.tar.gz",
    "Tabler_0.1.7_x64-setup.exe",
    "Tabler_0.1.7_x64_en-US.msi",
    "Tabler_0.1.7_amd64.AppImage",
    "Tabler_0.1.7_amd64.deb",
    "Tabler-0.1.7-1.x86_64.rpm",
  ].map((name) => ({ name, signature: sig(name, version) }));

  it("maps each updater bundle to the targets the app asks for", () => {
    assert.deepEqual(targetsOf("Tabler.app.tar.gz"), [
      "darwin-aarch64-app",
      "darwin-x86_64-app",
      "darwin-aarch64",
      "darwin-x86_64",
    ]);
    assert.deepEqual(targetsOf("Tabler_0.1.0_x64-setup.exe"), [
      "windows-x86_64-nsis",
      "windows-x86_64",
    ]);
    assert.deepEqual(targetsOf("Tabler_0.1.0_x64_en-US.msi"), ["windows-x86_64-msi"]);
    assert.deepEqual(targetsOf("Tabler_0.1.0_amd64.AppImage"), [
      "linux-x86_64-appimage",
      "linux-x86_64",
    ]);
    assert.deepEqual(targetsOf("Tabler_0.1.0_amd64.deb"), ["linux-x86_64-deb"]);
    assert.deepEqual(targetsOf("Tabler-0.1.0-1.x86_64.rpm"), ["linux-x86_64-rpm"]);
    assert.deepEqual(targetsOf("Tabler_0.1.0_universal.dmg"), []);
    assert.deepEqual(targetsOf("latest.json"), []);
  });

  it("reads the version a signature was made for", () => {
    assert.equal(signedVersion(sig("a", "0.1.7")), "0.1.7");
    assert.equal(signedVersion(sig("a", "")), null);
    assert.equal(signedVersion("bm90IGEgc2lnbmF0dXJl"), null);
    const text = Buffer.from(sig("a", "0.1.7"), "base64").toString("utf8");
    const changedUntrustedLine = text.replace(/^[^\n]*/, "trusted comment: version:0.1.6");
    assert.equal(signedVersion(Buffer.from(changedUntrustedLine).toString("base64")), "0.1.7");
  });

  it("lists every platform with its file and signature", () => {
    const manifest = buildManifest({
      version,
      notes: "- feat: updates\n",
      pubDate: "2026-11-12T08:00:00.000Z",
      baseUrl: `${baseUrl}/`,
      files,
    });
    assert.equal(manifest.version, version);
    assert.equal(manifest.notes, "- feat: updates");
    assert.equal(manifest.pub_date, "2026-11-12T08:00:00.000Z");
    assert.deepEqual(Object.keys(manifest.platforms).sort(), [
      "darwin-aarch64",
      "darwin-aarch64-app",
      "darwin-x86_64",
      "darwin-x86_64-app",
      "linux-x86_64",
      "linux-x86_64-appimage",
      "linux-x86_64-deb",
      "linux-x86_64-rpm",
      "windows-x86_64",
      "windows-x86_64-msi",
      "windows-x86_64-nsis",
    ]);
    assert.equal(manifest.platforms["darwin-aarch64"].url, `${baseUrl}/Tabler.app.tar.gz`);
    assert.equal(manifest.platforms["darwin-x86_64"].signature, files[0].signature);
    assert.equal(
      manifest.platforms["windows-x86_64-nsis"].url,
      `${baseUrl}/Tabler_0.1.7_x64-setup.exe`,
    );
    assert.equal(manifest.platforms["windows-x86_64"], manifest.platforms["windows-x86_64-nsis"]);
    assert.equal(
      manifest.platforms["windows-x86_64-msi"].url,
      `${baseUrl}/Tabler_0.1.7_x64_en-US.msi`,
    );
    assert.equal(manifest.platforms["linux-x86_64"], manifest.platforms["linux-x86_64-appimage"]);
    assert.equal(
      manifest.platforms["linux-x86_64-appimage"].url,
      `${baseUrl}/Tabler_0.1.7_amd64.AppImage`,
    );
    assert.equal(manifest.platforms["linux-x86_64-deb"].url, `${baseUrl}/Tabler_0.1.7_amd64.deb`);
    assert.equal(
      manifest.platforms["linux-x86_64-rpm"].url,
      `${baseUrl}/Tabler-0.1.7-1.x86_64.rpm`,
    );
  });

  it("is not written for a release without signed bundles", () => {
    assert.equal(buildManifest({ version, notes: "", pubDate: "", baseUrl, files: [] }), null);
  });

  it("refuses a bundle signed for another version, or for none", () => {
    const other = [{ name: "Tabler.app.tar.gz", signature: sig("Tabler.app.tar.gz", "0.1.6") }];
    assert.throws(
      () => buildManifest({ version, notes: "", pubDate: "", baseUrl, files: other }),
      /signed for 0\.1\.6, but the release is 0\.1\.7/,
    );
    const none = [{ name: "Tabler.app.tar.gz", signature: sig("Tabler.app.tar.gz", "") }];
    assert.throws(
      () => buildManifest({ version, notes: "", pubDate: "", baseUrl, files: none }),
      /names no version/,
    );
  });

  it("requires both Windows installers on the release path", () => {
    const script = path.join(HERE, "updater-manifest.mjs");
    const dir = fs.mkdtempSync(path.join(TMP, "windows-files-"));
    const args = ["--dir", dir, "--version", version, "--base-url", baseUrl, "--verify-windows"];
    const env = { ...process.env, TABLER_UPDATER_SIGNED: "false" };
    fs.writeFileSync(path.join(dir, files[1].name), "NSIS setup");

    const incomplete = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env });
    assert.notEqual(incomplete.status, 0, incomplete.stdout);
    assert.match(incomplete.stderr, /Missing Windows MSI installer/);

    fs.writeFileSync(path.join(dir, files[2].name), "MSI package");
    const complete = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env });
    assert.equal(complete.status, 0, complete.stderr);
    assert.ok(!fs.existsSync(path.join(dir, "latest.json")));
  });

  function signedWindowsFixture() {
    const script = path.join(HERE, "updater-manifest.mjs");
    const dir = fs.mkdtempSync(path.join(TMP, "signed-windows-files-"));
    const signer = minisignFixture();
    const config = path.join(dir, "tauri.conf.json");
    fs.writeFileSync(config, JSON.stringify({ plugins: { updater: { pubkey: signer.pubkey } } }));
    const args = [
      "--dir",
      dir,
      "--version",
      version,
      "--base-url",
      baseUrl,
      "--verify-windows",
      "--tauri-config",
      config,
    ];
    const asset = (name, payload) => {
      const installer = path.join(dir, name);
      const signature = signer.signature(payload, name, version);
      fs.writeFileSync(installer, payload);
      fs.writeFileSync(`${installer}.sig`, signature);
      return { name, payload, installer, signature };
    };
    return {
      signer,
      manifest: path.join(dir, "latest.json"),
      nsis: asset(files[1].name, Buffer.from("NSIS setup")),
      msi: asset(files[2].name, Buffer.from("MSI package")),
      run: ({ signedFlag = true } = {}) => {
        const env = { ...process.env };
        delete env.TABLER_UPDATER_SIGNED;
        if (signedFlag) env.TABLER_UPDATER_SIGNED = "true";
        return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env });
      },
    };
  }

  it("requires both Windows update signatures and accepts a correctly signed pair", () => {
    const { manifest, nsis, msi, run } = signedWindowsFixture();
    fs.unlinkSync(`${msi.installer}.sig`);
    const incomplete = run();
    assert.notEqual(incomplete.status, 0, incomplete.stdout);
    assert.match(incomplete.stderr, /Missing Windows MSI signature/);
    assert.ok(!fs.existsSync(manifest));

    fs.writeFileSync(`${msi.installer}.sig`, msi.signature);
    const complete = run();
    assert.equal(complete.status, 0, complete.stderr);
    const { platforms } = JSON.parse(fs.readFileSync(manifest, "utf8"));
    assert.deepEqual(platforms["windows-x86_64-msi"], {
      url: `${baseUrl}/${msi.name}`,
      signature: msi.signature,
    });
    assert.deepEqual(platforms["windows-x86_64-nsis"], {
      url: `${baseUrl}/${nsis.name}`,
      signature: nsis.signature,
    });
  });

  it("accepts a valid legacy Minisign signature with the required version", () => {
    const { manifest, signer, msi, run } = signedWindowsFixture();
    const signature = signer.signature(msi.payload, msi.name, version, "Ed");
    fs.writeFileSync(`${msi.installer}.sig`, signature);

    const result = run();
    assert.equal(result.status, 0, result.stderr);
    const { platforms } = JSON.parse(fs.readFileSync(manifest, "utf8"));
    assert.equal(platforms["windows-x86_64-msi"].signature, signature);
  });

  it("refuses a Windows installer signature copied from a different bundle of the same version", () => {
    const { manifest, nsis, msi, run } = signedWindowsFixture();
    fs.writeFileSync(`${msi.installer}.sig`, nsis.signature);

    const result = run();
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /MSI signature.*names Tabler_0\.1\.7_x64-setup\.exe/);
    assert.ok(!fs.existsSync(manifest));
  });

  for (const kind of ["MSI", "NSIS"]) {
    it(`refuses changed ${kind} bytes at the signed filename without replacing latest.json`, () => {
      const fixture = signedWindowsFixture();
      const asset = fixture[kind.toLowerCase()];
      const existing = "existing manifest\n";
      fs.writeFileSync(fixture.manifest, existing);
      const changed = Buffer.from(asset.payload);
      changed[0] ^= 1;
      fs.writeFileSync(asset.installer, changed);

      const result = fixture.run();
      assert.equal(result.status, 1, result.stderr || result.stdout);
      assert.match(result.stderr, new RegExp(`Windows ${kind} signature`, "i"));
      assert.equal(fs.readFileSync(fixture.manifest, "utf8"), existing);
    });
  }

  it("refuses a wrong Windows signing key with the correct ID, even without the signed flag", () => {
    const { manifest, signer, msi, run } = signedWindowsFixture();
    const other = minisignFixture(signer.keyId);
    fs.writeFileSync(`${msi.installer}.sig`, other.signature(msi.payload, msi.name, version));

    const result = run({ signedFlag: false });
    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.match(result.stderr, /Windows MSI signature/i);
    assert.ok(!fs.existsSync(manifest));
  });

  for (const field of ["version", "file"]) {
    it(`refuses a forged trusted ${field} on a valid Windows payload signature`, () => {
      const { manifest, signer, msi, run } = signedWindowsFixture();
      const originalVersion = field === "version" ? "0.1.6" : version;
      const originalName = field === "file" ? "different.msi" : msi.name;
      const original = signer.signature(msi.payload, originalName, originalVersion);
      const edited = Buffer.from(original, "base64")
        .toString("utf8")
        .replace(
          `file:${originalName}\tversion:${originalVersion}`,
          `file:${msi.name}\tversion:${version}`,
        );
      fs.writeFileSync(`${msi.installer}.sig`, Buffer.from(edited).toString("base64"));

      const result = run();
      assert.equal(result.status, 1, result.stderr || result.stdout);
      assert.match(result.stderr, /Windows MSI signature/i);
      assert.ok(!fs.existsSync(manifest));
    });
  }

  it("builds from a folder of release files, and writes nothing without signatures", () => {
    const script = path.join(HERE, "updater-manifest.mjs");
    const dir = fs.mkdtempSync(path.join(TMP, "files-"));
    fs.writeFileSync(path.join(dir, "Tabler_0.1.7_universal.dmg"), "dmg");
    const args = ["--dir", dir, "--version", version, "--base-url", baseUrl];
    const unsigned = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.equal(unsigned.status, 0, unsigned.stderr);
    assert.ok(!fs.existsSync(path.join(dir, "latest.json")));

    for (const { name, signature } of files) {
      fs.writeFileSync(path.join(dir, name), "bundle");
      fs.writeFileSync(path.join(dir, `${name}.sig`), signature);
    }
    fs.writeFileSync(path.join(dir, "notes.txt"), "- feat: updates\n- fix: sidebar\n");
    const signed = spawnSync(
      process.execPath,
      [script, ...args, "--notes-file", path.join(dir, "notes.txt")],
      { encoding: "utf8" },
    );
    assert.equal(signed.status, 0, signed.stderr);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "latest.json"), "utf8"));
    assert.equal(manifest.version, version);
    assert.equal(manifest.notes, "- feat: updates\n- fix: sidebar");
    assert.ok(!Number.isNaN(Date.parse(manifest.pub_date)));
    assert.equal(Object.keys(manifest.platforms).length, 11);
  });
});
