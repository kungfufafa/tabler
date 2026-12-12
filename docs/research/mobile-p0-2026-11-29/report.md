# Mobile P0: an Android build of Tabler, from a Windows machine

This report records the Android experiment for [the mobile plan](../../mobile.md) on 2026-11-29,
using the archived branch `claude/elated-visvesvaraya-8e8819` from commit `46c0bf1`. The timings and
emulator observations below apply to that build. The recovered Android project resolves the CLI
from the checkout. The current Rust core uses the Android SQLCipher configuration from PR #51.

## In short

- **Tabler builds for Android and starts in the emulator.** The launcher draws, a MySQL server on
  the host connects, and a SQLite file opens. Both ABIs asked for (`x86_64`, `aarch64`) build.
- **One Rust error in the whole build**: SQLCipher finds no OpenSSL. The `cfg(desktop)` gates
  written from the plan's table before the first compile were enough; nothing was missing from it.
- **Every optional driver type-checks for Android**, DuckDB included. Only the core drivers were
  linked and run.
- **Release size, core drivers:** native library 27.4 MB (x86_64) and 23.6 MB (aarch64); APK 29.1 MB
  and 25.3 MB.
- **Four obstacles were not in the plan**, all outside the Rust code: the CLI's symlink step on
  Windows, a generated Gradle task that calls the CLI wrongly, Gradle's temp folder, and the
  local-network permission (the plan knew the rule, the build shows how it fails: silently).
- **Not done:** PostgreSQL (no server on this machine; skipped by the owner's decision), a
  trustworthy release cold-start number, any optional driver linked or run, iOS.

## Where it was built

| What        | Value                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------ |
| Host        | Windows 11 IoT Enterprise LTSC 2024 (10.0.26100), 12 logical CPUs, 16 GB                   |
| Rust        | 1.99.1, host `x86_64-pc-windows-msvc`; the two Android targets added (145 MB each)         |
| Tauri       | `tauri` 2.12.3, `@tauri-apps/cli` 2.12.1, run as `node …\tauri.js` (no pnpm on PATH)       |
| Android SDK | NDK 27.1.12297006, platform 37, build-tools 36.0.0                                         |
| Gradle side | Gradle 9.6.1, Android Gradle Plugin 9.3.1, Kotlin plugin 2.2.10, JDK 21                    |
| Project     | `compileSdk` 37, `targetSdk` 37, `minSdk` 24 (the CLI template's values)                   |
| Emulator    | AVD `Medium_Phone_API_37.0`: Android 17, x86_64, WebView 145, 4 KB pages, WHPX, headless   |
| Environment | `ANDROID_HOME`, `NDK_HOME`, `CARGO_TARGET_DIR=C:\t\mob` set inside the build commands only |

Downloaded with the owner's approval: the two Rust targets, Gradle 9.6.1 and its plugins. Every
crate was already in the cargo cache.

## The plan's predictions against the build

| Prediction in `docs/mobile.md`                                                                           | Result                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tauri::menu`, `Builder::menu`, `on_menu_event` are desktop-only                                         | Confirmed. Gated; no error left                                                                                                                                                                  |
| Window methods (`set_decorations`, `set_shadow`, `hide_menu`, `maximize`, `unminimize`) are desktop-only | Confirmed, and the list was complete (`show`, `close`, `set_size`, `set_focus` exist on mobile)                                                                                                  |
| `tauri-plugin-window-state` is an empty crate on Android                                                 | Confirmed (`#![cfg(not(any(android, ios)))]`); its permission still resolves in the capability                                                                                                   |
| `tauri-plugin-updater` compiles and does nothing                                                         | Compiles. Not registered, it **panics** when the launch update check asks for its state (E6)                                                                                                     |
| SQLCipher finds no crypto library on Android                                                             | Confirmed (E1)                                                                                                                                                                                   |
| Vendored OpenSSL needs Perl and `make`                                                                   | Confirmed, and worse on Windows: it took seven tries (see below)                                                                                                                                 |
| `keyring` selects no store on Android                                                                    | It compiles. Not exercised: the debug build uses the file backend, as planned                                                                                                                    |
| `rustls-native-certs` returns no roots                                                                   | Not exercised. `disable`, `prefer` and `require` never read the roots (PostgreSQL and MySQL drivers), so unverified connections work; `verify-ca` and `verify-full` were not tried               |
| `reqwest` needs `rustls-platform-verifier` initialised                                                   | Not exercised: nothing in the test made an HTTPS request                                                                                                                                         |
| `aws-lc-rs` builds with the NDK alone, no CMake                                                          | Confirmed for both ABIs (cc builder, universal bindings)                                                                                                                                         |
| Local network is blocked at target 37 until `ACCESS_LOCAL_NETWORK` is granted                            | Confirmed, and the failure is a hang, not an error (E5)                                                                                                                                          |
| DuckDB on Android: unknown                                                                               | It type-checks for x86_64 (20 minutes). Not linked, not run                                                                                                                                      |
| How the CLI passes features to a mobile build (open question)                                            | `tauri android build … -- --no-default-features` reaches cargo; `--features` is a CLI option. A `mobile-drivers` feature built that way works; target-gated dependencies are not needed for this |

## Every error, its cause and the fix used

Core drivers (`--no-default-features`), in the order met.

### E1. SQLCipher finds no OpenSSL (the only Rust build error)

```
warning: libsqlite3-sys@0.38.2: sqlcipher/sqlite3.c:113738:10: fatal error: 'openssl/crypto.h' file not found
error: failed to run custom build command for `libsqlite3-sys v0.38.2`
```

- **Cause.** `Cargo.toml` asks for `bundled-sqlcipher` on every target and adds the vendored
  OpenSSL for Windows and Linux only.
- **Fix used.** Plain bundled SQLite on Android: the shared feature is now `bundled`, and
  `bundled-sqlcipher` moved under the macOS target. The SQLite driver only speaks `PRAGMA key`, so
  nothing else changes at compile time. **Encrypted SQLite files do not open in this build.**
- **Real fix.** `bundled-sqlcipher-vendored-openssl` for Android, built on Linux or macOS.

After E1, `cargo check --target x86_64-linux-android --no-default-features --lib` passes with one
warning (`unused import: Emitter` in `lib.rs`).

### E2. The generated Gradle task calls the CLI wrongly

`tauri android init`, run as `node <path>\tauri.js`, wrote `BuildTask.kt` with
`executable = C:\Program Files\nodejs\node` and `args = ("tauri", "android", "android-studio-script")`:
node would look for a script named `tauri`. Found by reading the file before the first build.
**Fix used:** the absolute path of `tauri.js` in `args`. A project generated through a package
manager does not have this; generate it that way for real.

### E3. The CLI cannot link the library into the Android project

```
failed to build Android app: Failed to create a symbolic link from "C:\t\mob\x86_64-linux-android\debug\libtabler_lib.so" …
Creation symbolic link is not allowed for this system. … You should use developer mode.
```

- **Cause.** Developer Mode is off and the account is not an administrator. The CLI has no copy
  fallback. cargo has finished by then, so the library exists.
- **Fix used.** Copy the `.so` into `gen/android/app/src/main/jniLibs/<abi>/` and run Gradle
  directly with the Rust tasks excluded (`-x rustBuildX86_64Debug -x rustBuildUniversalDebug`).
- **Real fix.** Turn Developer Mode on, or build on Linux or macOS.

### E4. Gradle: "Unable to establish loopback connection"

`java.net.SocketException: Invalid argument: connect` in `UnixDomainSockets.connect`. JDK 21 makes
a Unix domain socket in `%TEMP%`, which here is `C:\Users\DEVELO~1\…` (an 8.3 short name).
**Fix used:** `TEMP` and `TMP` set to `C:\t\mob\tmp` for Gradle. Whether the short name or the
path's length is the trigger was not isolated.

### E5. Connections to the host hang with no error

`test_connection` to `10.0.2.2:3306` never returned, and neither did one to a closed port.
**Cause:** target SDK 37 blocks sockets to private addresses until `ACCESS_LOCAL_NETWORK` is
granted, and CLI 2.12.1's template does not declare it. **Fix used:** the permission added to
`AndroidManifest.xml` and granted with `adb shell pm grant`. A real build has to ask at runtime,
and needs a connect timeout that turns the hang into a message.

### E6. A panic at launch

```
thread 'tokio-rt-worker' panicked at tauri-2.12.3\src\lib.rs:761:7:
state() called before manage() for tauri_plugin_updater::UpdaterState
```

The renderer's launch update check reaches `update_check`, which asks the unregistered plugin for
its state. It happens on a worker thread and the debug app keeps running; the release profile is
`panic = "abort"`, where this was not seen in the log but was not ruled out either. **Not fixed.**
The real fix is the plan's: `unsupported_reason` answers before the plugin is touched.

### Seen and not fixed

- Two `Uncaught (in promise) #<Object>` in the WebView console at start (not traced; most likely
  window calls that do not exist on mobile).
- `window main was still hidden: showing it` on every start: the renderer never shows the window
  itself on Android, so the 2.5 s fallback does.
- The launcher is the desktop Welcome window drawn at its fixed size and cut off at 411 CSS px:
  [`launcher-emulator.png`](launcher-emulator.png).

## Native code: which crate needed what

| Crate                     | In             | NDK | CMake | Perl + make          | Result                                                                                                                    |
| ------------------------- | -------------- | --- | ----- | -------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `aws-lc-sys` 0.45.0       | core           | yes | no    | no                   | Builds for both ABIs. Would need CMake and bindgen for x86_64 only if `all-bindings` were on (it is off in Tabler's tree) |
| `libsqlite3-sys` 0.38.2   | core           | yes | no    | no                   | Plain `bundled` builds for both ABIs                                                                                      |
| …with `bundled-sqlcipher` | core           | yes | no    | yes, through OpenSSL | E1                                                                                                                        |
| `openssl-sys` (vendored)  | SQLCipher only | yes | no    | yes                  | See the next section                                                                                                      |
| `libduckdb-sys` 1.10506.0 | `drv-duckdb`   | yes | no    | no                   | Its build script ran to the end (C++ through `cc`); not linked                                                            |
| everything else           |                |     |       |                      | Rust only. `ring` appears only as a host build dependency of DuckDB                                                       |

### OpenSSL from a Windows host

Tried in a scratch crate (`openssl-sys` 0.9.117 `vendored`, OpenSSL 3.6.3, x86_64 Android):

1. Git Bash perl: `Can't locate Locale/Maketext/Simple.pm`.
2. Strawberry Perl: refused by Configure, "This perl implementation doesn't produce Unix like paths".
3. to 5. Git Bash perl with modules copied from Strawberry: it lacks `Locale::Maketext`,
   `ExtUtils::MakeMaker` and all of `Pod::*`. With those, Configure passes.
4. `make` then fails: cc-rs turns the NDK's `…-clang.cmd` into `…/bin\clang.exe`, and `sh` drops the
   backslash. Fixed by pointing `CC` at `clang.exe` with forward slashes; then the nested `make`
   loses `PERL5LIB` to the MSYS path conversion.
5. With `MSYS2_ENV_CONV_EXCL=PERL5LIB` as well: **builds** (`libcrypto.a` 36 MB, `libssl.a` 9.5 MB).

So it can be done, with the NDK's `make.exe`, Git's `sh` and a patched-up perl, and it is not a
setup to ask of anyone. It was not wired into the app build: the spike kept plain SQLite. On Linux
or macOS none of this applies.

## Sizes

Core drivers only. Release is the repository's profile (`lto`, `codegen-units = 1`, `strip`).

| ABI       | `libtabler_lib.so` release | APK release (unsigned) | cargo time  |
| --------- | -------------------------- | ---------------------- | ----------- |
| x86_64    | 27.4 MB                    | 29.1 MB                | 15 min 02 s |
| arm64-v8a | 23.6 MB                    | 25.3 MB                | 14 min 40 s |
| both      |                            | 52.7 MB (universal)    |             |

Debug, x86_64: library 571.9 MB, APK 579.6 MB (unstripped), cargo 10 min 25 s. `dist` is 4.5 MB.
Sizes with optional drivers were not measured: none was linked.

## Cold start

`adb shell am start -W`, emulator, x86_64.

| Build   | TotalTime                              | Note                                                                                     |
| ------- | -------------------------------------- | ---------------------------------------------------------------------------------------- |
| Debug   | 3,665 ms first launch, 1,154 ms second | Two launches only                                                                        |
| Release | 8,487 to 15,536 ms over seven launches | **Not a usable number**: the emulator's load average was 38 and the host had 1.3 GB free |

One thing in the release log is worth a look on a quiet machine: 3 to 4.5 s pass between the
version line and "app database at", against 0.6 s in debug. Release builds turn Sentry on and use
the keychain backend; which of the two, if either, costs the time was not checked.

## In the emulator

Debug build. The checks called the backend commands through the WebView's DevTools
(`test_connection`, `save_profile`, `connect`, `list_tables`); the connection form was not driven
by touch.

| Check                          | Result                                                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Launcher                       | Draws; 411 × 914 CSS px; cut off (screenshot above)                                                                                         |
| MySQL 9.7.1 at `10.0.2.2:3306` | Connects as `root`, ssl `disable`; 38 tables listed in `mysql`; 1.06 s to connect                                                           |
| SQLite                         | `sample.sqlite`, copied into the app's data folder with `run-as`, opens; 12 tables                                                          |
| PostgreSQL                     | **Not tested.** No server on this machine; the owner chose to skip. The driver reached the host and got "Connection refused (os error 111)" |
| Secrets                        | File backend in debug, as the log says                                                                                                      |
| Memory                         | 93 MB PSS at the launcher (release)                                                                                                         |

## Optional drivers

`cargo check --target x86_64-linux-android --no-default-features --features <one>`: compiled, not
linked, not run.

| Feature                                                                                                   | Result | Time                                |
| --------------------------------------------------------------------------------------------------------- | ------ | ----------------------------------- |
| `drv-pg-flavors`, `-libsql`, `-d1`, `-clickhouse`, `-bigquery`, `-elasticsearch`, `-dynamodb`, `-vertica` | pass   | 29 to 85 s each (they add no crate) |
| `drv-redis`, `drv-cassandra`, `drv-sqlserver`, `drv-snowflake`                                            | pass   | 37 to 51 s each                     |
| `drv-mongodb`                                                                                             | pass   | 126 s                               |
| `drv-duckdb`                                                                                              | pass   | 1,193 s                             |
| all of the above except DuckDB, `aarch64-linux-android`                                                   | pass   | 305 s                               |

Open for each: whether it links, what it adds to the size, and whether it works on a device.
DuckDB for aarch64 was not checked.

## What this machine could not answer

- **iOS**: needs a Mac. Nothing in this report says anything about iOS.
- **PostgreSQL**, and verified TLS, the platform verifier and the Android keystore: not exercised.
- **A real device**: touch, the local-network prompt, suspension, the soft keyboard, 16 KB pages
  (the emulator image has 4 KB pages; NDK r27 needs linker flags for 16 KB).
- **The unpatched Tauri flow**: E2 and E3 come from this host (no pnpm, no Developer Mode). On
  Linux, macOS or CI `tauri android build` should run end to end; that was not tried.
- **A signed release** and Play's checks. The release APK was signed with the debug key to install it.

## Recommendation

**Go for P1, on the evidence for Android.** The risk P0 was meant to price, that the Rust core does
not cross-compile, did not materialise: one error, in a place the plan had named, and every driver
type-checks. The native library is about 25 MB per ABI. What the spike adds to the plan is build
plumbing, not design: do Android builds on Linux or in CI (it removes E2, E3, E4 and the OpenSSL
trouble at once), declare and request `ACCESS_LOCAL_NETWORK`, and answer `update_check` before the
plugin is touched. What it leaves open is real: SQLCipher was avoided rather than solved, the
release start time has no trustworthy number, and no optional driver was linked. The first P1 task
should be a Linux CI job that builds the APK with the vendored OpenSSL, which settles the first of
those. The larger cost of the port was never in this phase: it is the UI, and the screenshot shows
the starting point. None of this speaks for iOS.

## Left on this machine

- `C:\t\mob`: the cargo target directory, build logs, the OpenSSL scratch crates, a Gradle temp
  folder and the signed test APK. It follows the `C:\t\s0..s3` pattern; nobody approved this
  folder by name. Nothing depends on it: delete it to get the space back (a later Android build
  would then start from zero).
- The Rust targets `x86_64-linux-android` and `aarch64-linux-android` (145 MB each), and Gradle
  9.6.1 with its plugins in `~/.gradle`.
- In the AVD: the app `com.mekayastudio.tabler` (the release test build) and
  `/data/local/tmp/sample.sqlite`.

## Historical build procedure

These commands record the original Windows run. The recovered checkout includes the Android
project and its portable Gradle task.

```powershell
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:NDK_HOME = "$env:ANDROID_HOME\ndk\27.1.12297006"
$env:CARGO_TARGET_DIR = 'C:\t\mob'
$env:TEMP = $env:TMP = 'C:\t\mob\tmp'
$tauri = (Resolve-Path node_modules/@tauri-apps/cli/tauri.js).Path

rustup target add x86_64-linux-android aarch64-linux-android
node $tauri android init --ci --skip-targets-install        # then fix BuildTask.kt (E2)
node $tauri android build --debug --apk --target x86_64 --ci `
  --config docs/research/mobile-p0-2026-11-29/tauri.p0.conf.json -- --no-default-features   # stops at E3

Copy-Item C:\t\mob\x86_64-linux-android\debug\libtabler_lib.so `
  src-tauri\gen\android\app\src\main\jniLibs\x86_64\
cd src-tauri\gen\android
.\gradlew.bat assembleUniversalDebug -PabiList=x86_64 -ParchList=x86_64 -PtargetList=x86_64 `
  -x rustBuildX86_64Debug -x rustBuildUniversalDebug

adb install -r app\build\outputs\apk\universal\debug\app-universal-debug.apk
adb shell pm grant com.mekayastudio.tabler android.permission.ACCESS_LOCAL_NETWORK
adb shell am start -W -n com.mekayastudio.tabler/.MainActivity
```

Release: the same without `--debug`, then `assembleX86_64Release assembleArm64Release` with the
matching `-x rustBuild…Release` tasks.
