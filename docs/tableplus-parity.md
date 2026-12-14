# TablePlus parity roadmap (M8)

Tabler copies how TablePlus _behaves_, not how it is built. Everything here comes from TablePlus's
public docs (docs.tableplus.com), its changelog and maintainer comments on its GitHub issue
tracker, plus hands-on use.

Legend: ✅ done · 🟡 partial · ⬜ todo. **B1–B4** = implementation batch.

The [Windows runtime QA matrix](research/windows-dialog-real-qa-matrix.md) records the paired
TablePlus checks, Tabler-only regression runs, and conditions still open for Windows release verification.

## B1 — Muscle memory and layout ✅

Done in M8 B1. Every row below is the default behaviour now; the old Tabler keys stay as
alternatives where they do not collide (⌘L, ⌘N, ⌥⇧F, ⇧⌘[ / ⇧⌘]).

| TablePlus behaviour                                                                                                                                                                         | Tabler                                                                 | Status |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------ |
| Data / Structure toggle in the same tab (bottom segmented control, `⌃⌘[` / `⌃⌘]`)                                                                                                           | `setView` switches the tab in place; both views keep their staged work | ✅     |
| Preview tabs: a single click (or ↑/↓) in the sidebar reuses an _italic_ tab; editing, filtering, staged DDL or a double-click pins it; middle-click / "Open in New Tab" opens a regular tab | same                                                                   | ✅     |
| `⌘P` Open Anything (tables, tabs, schemas, databases, connections, actions), `⌘K` switch database, `⇧⌘K` switch connection                                                                  | palette modes; ↩ opens in the preview tab, ⌘↩ in a new tab             | ✅     |
| `⌘↩` runs the current statement (or the selection), `⇧⌘↩` runs all; the Run button's default is selectable                                                                                  | same                                                                   | ✅     |
| `⌘I` / `⇧⌘I` beautify / uglify the current statement                                                                                                                                        | same                                                                   | ✅     |
| `⌘I` inserts a row (grid) or a column (structure)                                                                                                                                           | same (`⌘N` kept)                                                       | ✅     |
| `⇧⌘P` preview SQL, `⇧⌘⌫` discard, `⌘Z` / `⇧⌘Z` undo / redo                                                                                                                                  | same; ⇧⌘P / ⇧⌘⌫ also answer in the SQL editor                          | ✅     |
| `Space` toggles the row-detail panel                                                                                                                                                        | opens the inspector on its Row view                                    | ✅     |
| `⌘[` / `⌘]` previous / next tab, `⌘0` toggle sidebar                                                                                                                                        | same                                                                   | ✅     |
| `⌘E` opens the SQL editor                                                                                                                                                                   | same, also in the SQL editor (Explain: ⌥⌘E)                            | ✅     |
| `⌥⌘R` reload current tab, `⇧⌘R` reconnect                                                                                                                                                   | same                                                                   | ✅     |
| `⇧⌘F` focuses the sidebar search                                                                                                                                                            | same                                                                   | ✅     |
| `⌥⌘F` column visibility                                                                                                                                                                     | opens the Columns menu                                                 | ✅     |
| ``⌃` `` toggles the query result pane                                                                                                                                                       | same                                                                   | ✅     |
| Set Value ▸ NULL / EMPTY / DEFAULT (also ⌥-click a cell); Quick filter from a cell (=, ≠, IN, NOT IN, IS NULL); "Filter with column"                                                        | same                                                                   | ✅     |
| Filter bar keys: ↩ / ⌘↩ apply, ⌘I duplicate, ⇧⌘I remove, ⎋ close                                                                                                                            | "filter" keymap scope                                                  | ✅     |
| Double-click the blank grid area inserts a row                                                                                                                                              | same                                                                   | ✅     |
| Sidebar "Recent" section (last 5 opened items)                                                                                                                                              | per connection and database                                            | ✅     |
| Console log (`⌃⌘C` on macOS; `Ctrl+Shift+C` on Windows) of executed SQL, filterable                                                                                                         | All / Data / Structure / Query, with timings, rows and errors          | ✅     |

## UX pass — TablePlus layout and flow ✅

Target and details: [`tableplus-ux.md`](tableplus-ux.md). Done:

- Toolbar with the action control (discard / preview / commit with a count), safe-mode lock,
  Databases and SQL buttons, the **status pill** tinted with the connection colour
  (`TAG │ PostgreSQL 17.6 : name : database : schema.table`), refresh, Open Anything and the
  left / bottom / right panel toggles. The window-wide status bar is gone.
- Workspace **rail** of open connections; **each connection is its own workspace** (the tab bar,
  ⌘1…9, ⌘[ / ⌘], Close Others / All stay inside it).
- macOS-style tab bar under the toolbar with ‹ › tab history.
- Sidebar: Items | History, collapsible sections, query history pane, bottom bar with settings,
  `+` and the schema picker.
- Table tab: no header row; TablePlus bottom bar (`Data | Structure`, `+ Row`, row summary, Filters,
  Columns, Export, `‹ ⚙ ›` with limit / offset); TablePlus filter rows. Structure view shares it.
- Right sidebar **Details** (editable row form, stages like the grid) and Cell views.
- Welcome screen (connection list with driver badges and tag pills, double-click to connect,
  New connection from URL, Copy as URL) and a one-page connection form (driver picker, Tag, colour,
  Over SSH, Advanced).
- Settings (⌘,) is a **window of its own**, like TablePlus's Settings / Preferences window (spec
  §10.1; `docs/research/tableplus-windows-2026-11-03/screenshots/20-settings-general.jpg`): one at
  most, 888×654 and centred on the window it was opened from, the section list on the left; on
  Windows no title bar, only a close button. ⌘, again (or a "Settings…" link anywhere) brings it to
  the front on the section asked for; ⌘W closes it, Esc does not. What it changes reaches every
  open window at once. The browser mock (`pnpm dev:mock`) keeps it as an in-window dialog.
- SQL tab: the editor bar sits under the editor (cursor position, run summary, row limit,
  Beautify, Explain, Run Current).
- Grid: 22px rows, centred semibold headers, right-aligned numbers, zebra rows, full-row selection,
  `NULL` / `EMPTY` placeholders.
- ⌘S commits straight away, staged structure included (Confirm before commit is off by default;
  ⇧⌘P previews; a table without a key and a view / function definition still preview first); ⌘N opens a
  new connection.

## Functional wave (B2–B4) ✅

Built from the public-source checklist in [`research/tableplus-functional-spec.md`](research/tableplus-functional-spec.md)
(363 items, each with its docs / changelog / issue source). Section numbers below refer to it.

### B2 — Safety, connections, session

| TablePlus behaviour (spec §)                                                              | Tabler                                                                                      | Status |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------ |
| Safe mode levels Silent / Alert 1 / Alert 2 / Safe 1 / Safe 2, per connection (§1.12, §9) | toolbar lock menu, alert and password prompts on every send path, default level in Security | ✅     |
| Connection tag, colour, URL import, Copy as URL (§1.2, §1.10)                             | done in the UX pass; Copy as URL also carries `env` / `safeModeLevel`                       | ✅     |
| Import / export connections, optionally with passwords and a file password (§1.9)         | `.tablerconnections`, AES-256-GCM + PBKDF2 when a file password is set                      | ✅     |
| Migrating from TablePlus: its `.tableplusconnection` exports (§1.9)                       | Import Connections… reads them (RNCryptor v3 + JSON, `src-tauri/src/tableplus/`)            | ✅     |
| Groups: New Group…, drag in / out, rename, delete, export a group (§1.8)                  | persisted group list with nested `A / B / C` paths, 24 icons or an image of your own        | ✅     |
| Password: Store in keychain / Ask every time / No password (§1.2)                         | same, termasuk autentikasi Command Line / IAM (login-shell; cache token 10 menit)           | ✅     |
| SSL Key… / Cert… / CA Cert…, Bootstrap commands… (§1.2, §1.6)                             | same; SQLite runs bootstrap SQL too                                                         | ✅     |
| SSH: `~/.ssh/config` fallback, local port, keep-alive (§1.7)                              | HostName / User / Port / IdentityFile from the config (`Include` and `Match` since wave 3)  | ✅     |
| Keep connection alive (ping every 30 s), query time out 300 s (§1.11)                     | prefs in Settings → Connections                                                             | ✅     |
| Reopen closed workspaces at startup, Auto Save SQL Query Tab (§2.1, §5.1)                 | Reopens previous workspaces by default; staged edits are never restored                     | ✅     |
| Editable row-detail panel with bulk edit ("Multiple values") (§3.5)                       | same                                                                                        | ✅     |
| Keymap: remap any shortcut (§10.1)                                                        | Settings → Shortcuts, also updates the native menu accelerators                             | ✅     |

### B3 — SQL workflow and objects

| TablePlus behaviour (spec §)                                                                         | Tabler                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Status |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Queries pane (favorites) with folders and keyword binding (§5.5, §5.2)                               | stored in the app DB (no `.sql` folder on disk, no Show in Finder)                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | ✅     |
| History pane, Add to Queries from history (§5.5)                                                     | same                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | ✅     |
| Query parameters with the six regex choices (§5.3)                                                   | same, with per-tab remembered values                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | ✅     |
| ⚙ editor menu, Return on Error, multiple carets, split pane, Save selected as (§5.1)                 | same                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | ✅     |
| Editable query results when the source table and PK are detectable (§5.4)                            | PG table OID, MySQL org_table, SQLite column metadata                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | ✅     |
| Results footer, pin result, append all results in one tab (§5.4)                                     | same                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | ✅     |
| Functions / procedures / sequences in the sidebar, open and drop (§2.3, §4.5)                        | same; open = definition in a SQL tab                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | ✅     |
| Table context menu order, Export submenu, Clone…, Truncate / Delete modifiers, Copy Script As (§2.4) | TablePlus 27.2 SQLite order observed; Tabler matches `New`, `New group`, and `Select top 100`, and keeps unsupported SQLite Function / Procedure / Materialized View choices visible but disabled. Laravel Migration and PostgreSQL/MySQL submenu comparison remain open                                                                                                                                                                                                                                                                  | 🟡     |
| Item Overview with editable comments (§11.2)                                                         | a large dialog, not a tab                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | ✅     |
| Open Anything over functions and saved queries (§11.1)                                               | same                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | ✅     |
| Filter operators incl. Contains / Has prefix / case variants, Any column, Apply All with OR (§3.8)   | same; filter defaults in the bar's ⚙                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | ✅     |
| Quick Look editor, Set Value ▸ NOW() / Add a file…, Copy Rows As formats (§3.3, §3.4, §3.6)          | Windows Ctrl+Enter, labels, and order verified. Menu removal after restore previously added 20 px to the window height every time it opened. At first open, the content viewport was 760 × 560 px. [Four native reopens at 96 DPI](research/windows-dialog-real-qa-matrix.md#quick-look-dibuka-ulang-empat-kali-di-windows-2026-12-11) retained 720 × 510 px content, a 736 × 549 px frame, and the same position. Each Escape returned focus to the original grid and SQLite session. TablePlus detach and mixed-DPI checks remain open. | 🟡     |
| Structure header, CHECKs, triggers, MySQL table options, view definitions (§4)                       | same; table-level CHECKs are shown too                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | ✅     |

Editor and commit gap-fix notes (wave 3, editor-commit): the History pane's click only selects and its
double-click opens a new SQL tab without running it (the editor's History sheet: double-click inserts,
⌘↩ runs); a
saved query's menu has Import… (its `.sql` file through the SQL import wizard) and the folder / +
menus say "Add Files to Queries…"; a new SQL tab starts at No limit (100 / 300 / 500 / 1,000 /
10,000 on offer, footer "N rows (auto limited N rows)") and the bar shows "Line, Column, Location";
an `.sql` file above 8 MB (2 MB gzipped) asks before it loads (first 5 MB as an unlinked copy, the
whole file, or the SQL import wizard), non-UTF-8 files open as Windows-1252 / UTF-16, a file over
512 MB is never read whole; MySQL row edits alone are one transaction and a failure says "All
changes were reverted"; ⌘S commits staged structure at once; a new / edited view, function or
routine is a pending workspace change (counted, ⇧⌘P, ⇧⌘⌫, one commit with the rest); and after a
commit every other open tab of a written table reloads.

### B4 — Data transfer and admin

| TablePlus behaviour (spec §)                                            | Tabler                                                                                                                                                                                                                                                                                                                                                                                                                                | Status |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Export CSV / JSON / SQL options, Gzip, Excel, multi-table export (§6.1) | CSV page and query-result exports, multi-table CSV / JSON / SQL / XLSX output, multi-database XLSX output, and Gzip SQL verified on Windows. Multi-database selection, table/page/query/filter exports, editable file names, tokens, CSV options, remembered patterns, and a native Windows filename editor are implemented                                                                                                           | 🟡     |
| Import CSV / JSON wizard, Import SQL dump (§6.2)                        | Windows runtime verified CSV / JSON mapping and preview plus SQL Auto Detect encoding and dump execution; paired comparison of post-file wizard behavior remains open                                                                                                                                                                                                                                                                 | 🟡     |
| Backup / Restore through dump binaries (§7)                             | uses the installed binaries (Homebrew, Postgres.app…) instead of bundled ones                                                                                                                                                                                                                                                                                                                                                         | ✅     |
| Sync Database between connections or folders (Windows 27.2)             | `Sync Database…` copies one or multiple whole databases or selected tables between saved connections; multi-database sync previews Skip / Replace / Create / Kept, supports skip / override / keep-both conflicts, and saves recovery backups for replaced targets                                                                                                                                                                    | 🟡     |
| Schedule Sync jobs and view task history (Windows 27.2)                 | saved hourly / daily / weekly / monthly / one-time / manual schedules, exact-plan approval, target table inventory checks, Run Now, bounded run history and launch catch-up; only the backend session-owner window polls schedules across workspaces and reloads their saved state before checking; recurring Create plans require explicit approval and a recovery folder before later runs replace targets created by that schedule | 🟡     |
| Create / rename / drop databases, schemas (§8.1)                        | from ⌘K; rename is PostgreSQL only, as in TablePlus                                                                                                                                                                                                                                                                                                                                                                                   | ✅     |
| Process list with Kill (§8.3)                                           | Running Queries (⌘.), Kill Query / Kill Connection                                                                                                                                                                                                                                                                                                                                                                                    | ✅     |
| User management (§8.2)                                                  | MySQL and PostgreSQL; passwords never reach history or the console                                                                                                                                                                                                                                                                                                                                                                    | ✅     |

### Review pass

Four adversarial reviews (security / safe mode, generated SQL, data integrity, renderer wiring)
found ~45 issues; all were fixed with regression tests. Notable behaviour that came out of it:

- Editable query results are read-only whenever the source row cannot be identified for sure:
  self-joins (PG / SQLite), set operations, views on SQLite, MySQL derived tables and CTEs, `CALL`.
- PG parameter casts drop the type modifier, so over-long values raise an error instead of being
  cut (import, grid edits, filters).
- SQL dumps run on their own short-lived connection; a dump that stops inside its own transaction
  is rolled back and reported; invalid UTF-8 is repaired per byte run, `_binary` blobs stay exact.
- PG exports create sequences, reset them after the data, keep partitioning and add foreign keys
  last (pg_dump order); serial → identity detaches the old sequence.
- Safe mode fails closed, refuses restores / imports on read-only connections, and protects
  Read-only / password changes of a Safe-level connection behind its password.
- MySQL literals follow the session's `NO_BACKSLASH_ESCAPES`; database GRANTs escape `_` / `%`;
  PG role passwords are sent as SCRAM-SHA-256 verifiers.

## Wave 2 — the "Still open" list ✅

| TablePlus behaviour (spec §)                                                              | Tabler                                                                                                                                                                                        | Status |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Password storage "Command Line (IAM authentication)" (§1.2, §1.3)                         | login-shell command; token cached 10 min and refreshed for new pool connections; MySQL needs TLS                                                                                              | ✅     |
| MySQL "Use socket" (§1.4)                                                                 | auto-detects the usual socket paths; backups use the socket too                                                                                                                               | ✅     |
| SSH keyboard-interactive / 2FA prompts (§1.7)                                             | the server's questions in a dialog; works without a saved SSH password                                                                                                                        | ✅     |
| SQLCipher (§1.5)                                                                          | bundled SQLCipher 4; key storage modes, compatibility 1–4, encrypted open/create, clear wrong-key errors and encrypted file copies are implemented; paired Windows runtime check remains open | 🟡     |
| Nested connection groups with icons or images; drag groups; export / import groups (§1.8) | `A / B / C` paths, 24 icons or an image of your own (64x64 PNG, up to 24 KB), `.tablerconnections` v2                                                                                         | ✅     |
| Sidebar groups with filter rules, per-table column list (§2.3)                            | rules (prefix / suffix / contains / regex / kind / schema) or manual folders; Show Columns                                                                                                    | ✅     |
| Staged truncate / drop from the sidebar, committed with ⌘S (§2.4, §9)                     | tables, functions / procedures and sequences; they belong to the connection (disconnect, database switch and quit ask)                                                                        | ✅     |
| Copy Script As ▸ Laravel Migration; ER diagram (§2.4, §11.4, §11.5)                       | migration classes; a native diagram with crow's-foot relations, auto layout, SVG / PNG export                                                                                                 | ✅     |
| Native menus incl. Navigate, ⌘F to the last filter, CSV default options (§0, §3.8, §10.1) | File shortcut now reads New Workspace; Connection has Import Connection; Tools includes scheduled-task history and MCP activity; Language runtime is verified, paired menu checks remain open | 🟡     |
| Search and replace in results, RAISE NOTICE, comment-driven charts (§3.9, §5.1, §5.3)     | find bar (⌘F in results), notice toasts + Messages, Bar / Line / Pie charts                                                                                                                   | ✅     |
| Re-run with staged result edits asks first (§5.4)                                         | "Discard N uncommitted result changes and run?"                                                                                                                                               | ✅     |
| PG trigger enable / disable, index INCLUDE columns (§4.4, §4.5)                           | staged; INCLUDE editable for new indexes                                                                                                                                                      | ✅     |
| Export: partitions with their own indexes / triggers, shared sequences (§6.1)             | pg_dump-like script                                                                                                                                                                           | ✅     |

Real-server checks (`docs/verify-servers.md`, compose services `pg-ssl` / `mysql-ssl`): client-certificate
SSL works with PEM keys (PKCS#8 / PKCS#1 / SEC1, leaf first); MySQL VERIFY-CA checks the chain but not the
host name (a patch of the vendored mysql_async since wave 3; it used to check the name too); MySQL / MariaDB warnings-as-errors on
CSV import and the dump import over SSH work. A second review pass fixed 23 more issues (MySQL IAM
needing the cleartext plugin, IAM tokens in pools, password commands in imported files, diagram
partitions, INCLUDE quoting, the staged-ops commit chain, chart tick hangs, find in hidden columns…).

## Follow-up gap audit and remaining verification

The post-wave-2 checklist audit was worked off in three groups. A second, independent line-by-line
audit of all 10 sections (about 700 items checked, with every reported gap re-checked by a skeptic)
then found 75 further gaps, mostly details; they are the "last audit" sections below. Partial rows and
runtime notes remain open where behavior differs or has not yet been verified. Highlights, by spec
section:

| TablePlus behaviour (spec §)                                                                                                                                                | Tabler                                                                                                                                                                                                                                                                                                                                                              | Status |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Multiple windows, Move Tab to New Window, ⌘N, Open in New Window (§0, §1.1, §2.1)                                                                                           | Windows verified Ctrl+N, Move Tab, reopen, and [Open in New Window](research/windows-dialog-real-qa-matrix.md#open-in-new-window-dari-welcome-di-windows-2026-12-11). Closing the second connection preserved the first draft, caret, and editor focus. Win32 foreground and the paired TablePlus check remain open.                                                | 🟡     |
| Each database in its own workspace, DB icon bar with reorder and name toggles (§2.1, §2.2, §8.1)                                                                            | ⌘K ↩ opens a new workspace (Open in Current Workspace keeps the old behaviour); rail icons persist their order                                                                                                                                                                                                                                                      | ✅     |
| Split workspace (§2.1)                                                                                                                                                      | ⇧⌘D (not in the SQL editor or a cell editor): two tab groups, drag tabs across; Set DEFAULT is ⌥⌘D                                                                                                                                                                                                                                                                  | ✅     |
| Item Overview as a tab (§11.2); generic tool tabs                                                                                                                           | `tool` tab kind with a registry (Overview, Metrics Board, SQL Viewer)                                                                                                                                                                                                                                                                                               | ✅     |
| SQLCipher, `.sqliterc`, custom tags, Ver. / SSL labels, CLEARTEXT, LOAD DATA LOCAL INFILE (§1.1–1.6)                                                                        | key stored like a password; compatibility 1–4; custom tags with colours; per-file Allow / Deny for LOCAL INFILE                                                                                                                                                                                                                                                     | ✅     |
| PG SSL negotiation Direct, channel binding, extra parameters; bootstrap CLI script (§1.3, §1.6)                                                                             | libpq-style `key=value` list; login-shell script with a 60 s limit run before connecting                                                                                                                                                                                                                                                                            | ✅     |
| Default connection at launch; View Using Encoding (§10.1, §11.7)                                                                                                            | pref + startup hook; per-connection encoding and a live switch with a tab reload                                                                                                                                                                                                                                                                                    | ✅     |
| SSH ProxyJump / ProxyCommand / IdentityAgent, password storage modes, debug log (§1.7, §0)                                                                                  | chain of `direct-tcpip` hops; the forwarded port only serves this process; Help ▸ Enable SSH Debug Log                                                                                                                                                                                                                                                              | ✅     |
| SQLite over SSH; MySQL socket over SSH (§1.5, §1.4)                                                                                                                         | SFTP cache with conflict check on upload; `direct-streamlocal` forwarding                                                                                                                                                                                                                                                                                           | ✅     |
| `open -a` URLs and every URL parameter, `+ssh` URLs, file associations (§1.5, §1.10, §11.7)                                                                                 | Info.plist schemes + `RunEvent::Opened`; extra libpq parameters (`jit=off`…), a custom `statusColor`, `windowMode=isolated` with the row filter and `lazyload` for saved connections all work; a raw SQL condition asks first (read-only connections apply it); a double-clicked encrypted SQLite file asks for its key; temporary profiles are deleted when closed | ✅     |
| Touch ID, passcode with auto lock, Copy as URL with password (§1.1, §1.12, §10.1)                                                                                           | LocalAuthentication; salted PBKDF2 hash; lock screen on idle / sleep / ⌃⌘L; confirm + password before the URL is copied                                                                                                                                                                                                                                             | ✅     |
| Customize Toolbar, status-pill details and recolour, auto-reconnect, console highlighting (§0, §1.8, §1.11, §11.3)                                                          | drag items, icon / text display; TLS / SSH segment; reconnect on focus or network return                                                                                                                                                                                                                                                                            | ✅     |
| Grid: sort cycle, per-table layout, rectangular selection, NULL vs EMPTY copy, PK-preserving paste, hex editing, Quick Look detach, geometry (§3, §10.1)                    | WKB / EWKB / MySQL spatial to WKT, hover preview, offline Map view                                                                                                                                                                                                                                                                                                  | ✅     |
| Foreign-key arrow: several keys ask which, composite and binary keys jump right (§3.7, §3.4)                                                                                | a menu of `table (column)` for the arrow, ⌘J and Generate JOIN; every key column filters; blobs by hex                                                                                                                                                                                                                                                              | ✅     |
| Blob decoded to text when possible; MySQL binary shows hex (§3.6 b272, §3.4 b270)                                                                                           | cell: text up to 256 B or `0x…` hex up to 32 B; Quick Look / Cell view: Text, Hex, Base64; Details: first 40 characters                                                                                                                                                                                                                                             | ✅     |
| JSON viewer with sorted keys (§3.6 b117, b210)                                                                                                                              | Sort keys in Quick Look (Json, Tree), the Cell view and Details; display only, literals and layout kept                                                                                                                                                                                                                                                             | ✅     |
| Auto convert empty Numeric, UUID, JSON or Array to NULL, in the Details fields too (§3.4, §10.1)                                                                            | follows the preference like the grid editor (off: the same error; NOT NULL keeps its own)                                                                                                                                                                                                                                                                           | ✅     |
| Multiple carets and syntax highlighting in fields (§3.5 b300)                                                                                                               | every text-like Details field (text, JSON, XML, enum, set, array, spatial; one line or many) is a compact Quick Look CodeMirror: ⌘-click carets, ⌃⇧↑ / ⌃⇧↓, ⌘F, JSON / XML colours; its undo history restarts with each row / value                                                                                                                                 | ✅     |
| ⌘S in a cell editor commits; ⇧⌘C copies selected cells in a grid (§10.2, §3.3)                                                                                              | editors stage the edit, then commit the tab (invalid text stays open); ⇧⌘C copies the selected range or focused cell                                                                                                                                                                                                                                                | ✅     |
| Exact count with a custom estimate threshold; "N of ~M rows selected" in the footer (§3.1)                                                                                  | the exact count lands under the shown count's key; the selection reads against the table total                                                                                                                                                                                                                                                                      | ✅     |
| Filter bar: ⌘I clones column + operator, SQL shows the generated query, ⌘↑ / ⌘↓ between bar and data (§3.8, §10.2)                                                          | blank value ready to type; full SELECT highlighted with Copy and a WHERE-only view; ⌘↑ on the first row / ⌘↓ on the last filter                                                                                                                                                                                                                                     | ✅     |
| Export result… in a result grid's right-click menu; ⌘V pastes CSV / TSV into the grid (§5.4, §6.2)                                                                          | Export Result… for the clicked result (pinned ones too); comma / semicolon CSV with RFC 4180 quotes, whole rows become new rows                                                                                                                                                                                                                                     | ✅     |
| Grid context menu order; **Paste to Selected Cells** (`Ctrl+Shift+V` / ⇧⌘V, TablePlus Windows 27.2)                                                                         | primary order and shortcut match; paste starts at range top-left, stays inside it, and reports skipped source values                                                                                                                                                                                                                                                | 🟡     |
| Editor: function completion, `alias.*`, JOIN suggestions, autocomplete options, `.sql.gz`, history search / retention, queries as `.sql` files, Locations (§3.7, §5, §10.1) | movable data folder with a safe fallback; one `.sql` file per saved query                                                                                                                                                                                                                                                                                           | ✅     |
| JSON import, multi-database export, file encodings, notifications, Homebrew help for dump tools (§6, §7, §11.7)                                                             | UTF-8 / BOM / UTF-16 / Windows-1252 / Latin-1; macOS notifications when Tabler is in the background                                                                                                                                                                                                                                                                 | ✅     |
| One commit for the whole workspace; server-side NOW(); routine ⌘S; column order and bulk edit (§9, §3.4, §4.5, §4.1, §4.2)                                                  | `apply_workspace_changes` in one transaction on PG / SQLite; whitelisted server expressions; DROP + CREATE with a preview                                                                                                                                                                                                                                           | ✅     |
| Lazy-load schema items, search menu, direct-stage ⌥⌫ / ⇧⌫ / ⌘⌫ (§1.3, §2.3, §2.4, §11.1)                                                                                    | schema nodes load on expand; ⌘P over loaded schemas plus "Load all schemas"; Undo toast after staging                                                                                                                                                                                                                                                               | ✅     |
| File ▸ Open Recent, New Workspace, ⌘R vs ⌥⌘R, ⌘↩ from non-SQL tabs, SQL Viewer, remappable comment keys (§0, §5.1, §10)                                                     | all keys listed in `docs/shortcuts.md`                                                                                                                                                                                                                                                                                                                              | ✅     |
| File ▸ Reopen last closed workspace… (§0)                                                                                                                                   | native File action reconnects the most recently closed profile/database and restores its saved tabs; Windows runtime verified with the local SQLite fixture                                                                                                                                                                                                         | ✅     |
| Metrics Board (§8.4)                                                                                                                                                        | boards of 8 object types with a 12-column canvas, variables, wiring, refresh modes, `.tablerboard` import / export                                                                                                                                                                                                                                                  | ✅     |
| Plugins (§0, §5.6, §11.4)                                                                                                                                                   | Web Worker sandbox, `context.*` API, ⌘L manager, built-ins: SQL Format, Open URL, Copy as UPDATE, Dummy Data, UUID                                                                                                                                                                                                                                                  | ✅     |
| LLM assistant (§3.5, §10.1, §11.6)                                                                                                                                          | right-sidebar tab; Enter sends / Shift+Enter inserts a line; Anthropic / OpenAI-compatible (OpenAI, Google AI, OpenRouter, DeepSeek presets) / Ollama / Claude Code / Codex / GitHub Copilot CLI; custom Copilot model IDs; database tools with approval and safe mode; searchable per-connection history saved in Tabler app data; ACP still public preview        | 🟡     |
| MCP server (§11.6)                                                                                                                                                          | `tabler --mcp`; read-only by default; one-click install for Claude Code, Codex, Cursor, VS Code (+ Insiders)                                                                                                                                                                                                                                                        | ✅     |
| Fonts & Colors, themes, change-marker colours (§9, §10.1)                                                                                                                   | Light / Dark / Solarized + custom `.tablertheme` files; editor and grid fonts; 12 syntax colours; AA contrast tests                                                                                                                                                                                                                                                 | ✅     |
| ALTERs of one table grouped into one statement for MySQL / PG; on an error "All changes were reverted" (§4.6 b388)                                                          | `ALTER TABLE t a, b, c` in op order (a clause the server would run out of order, a rename, comment, option or other table starts a new one); a MySQL plan of one statement is all or nothing, the Structure tab says "All changes were reverted"; several statements keep "stopped partway"                                                                         | ✅     |
| Double-click a blank row adds a column / index / trigger; Delete / right-click Delete on several columns (§4.2, §4.4, §4.5, §4.1)                                           | a blank row ends each grid (also "No …" and the empty space); a click on a row selects and focuses it, Delete / ⌘⌫ / **Delete N columns** act on the selection in one undo step                                                                                                                                                                                     | ✅     |
| MySQL index column length; ON UPDATE CURRENT_TIMESTAMP precision (§4.4 b228, §4.2)                                                                                          | a `len` field per char / text / blob chip (`name(10)`; TEXT / BLOB need one: the Preview refuses the plan); `datetime(3)` → `CURRENT_TIMESTAMP(3)` for ON UPDATE and DEFAULT, re-emitted when the type's precision changes                                                                                                                                          | ✅     |
| ⌘↩ from a structure tab; ⇧⌘[ / ⇧⌘] with a split editor or split workspace (§10.2)                                                                                           | opens the SQL editor; the panes cycle through both groups of a split workspace and both editors of a split SQL tab                                                                                                                                                                                                                                                  | ✅     |

### Reopen last closed workspace verified at runtime (Windows, 2026-12-05)

From the connection launcher, File ▸ Reopen last closed workspace… reopened the local `TABLER SAMPLE`
SQLite workspace and restored both `main.users` and the saved `Query 1` tab with its unsaved-change
marker. The grid showed all 61 fixture rows. No database data was changed.

Export (§5.4, §6.1, §10.1, §10.2), the last audit's fixes:

- Several results at once: a run with two or more finished results offers **This result / All results
  (N)** in the export dialog. Excel writes one workbook with a sheet per result (`Result 1`…), SQL one
  script, CSV / JSON a file per result (`<name>-1.csv`…) in a folder (`export_results`; the rows are
  the renderer's, nothing runs on the server). Results cut at the
  row limit or stopped early keep their warnings; a cut binary preview is refused as for one result.
- A result of an unknown table (a join, a computed column) exports as SQL into `untitled` without
  asking for a name (the field can still be typed in; the backend also writes `untitled` for an empty
  name).
- The file follows the grid's column order, also when columns were only dragged (the checkbox reads
  "Columns in grid order"; hidden columns still read "Only visible columns").
- "Export current page" from page 2 on is a slice of the table query (`ExportSource::Table.offset`,
  ordered by the sort then the primary key, else `rowid` / every selected column): hidden columns and
  generated columns work on every page.
- INSERT statements end at the row batch or at about 250 KB, whichever comes first (a row never
  splits). Scripts set the exporting session's time zone first (`SET TIME_ZONE` / `SET TIME ZONE`,
  restored at the end; MySQL `SYSTEM` becomes its `+HH:MM` offset; SQLite has none), so `TIMESTAMP`
  literals load as the same instants in a session of another zone.
- File encoding follows Connection ▸ View Using Encoding: `latin1` / `cp1252` / `UTF-16` connections
  preselect Latin-1 / Windows-1252 / UTF-16 LE ("Follows View Using Encoding (…)"), unless the select
  was changed in the dialog; UTF-8 connections keep the remembered choice. The text is still Unicode.
- CSV quote **Space** and a **custom decimal separator** (Other…, one ASCII character that is not a
  digit, a quote or the delimiter) in the export dialog, Settings ▸ General ▸ CSV default options,
  Copy as CSV and the CSV import (its quote select accepts a space too).
- ⇧⌘E / File ▸ Export… is the multi-table export ("Export tables") with the active table checked; the
  table tab's own Export buttons keep exporting that table's filtered rows.
- Single-table, result, and multi-table exports let the file name be edited and offer a Customize
  file name editor with TablePlus's connection/database/schema/table/tag/date/time and separator
  tokens, plus a live preview; multi-table export applies the pattern per table.
- Single-table and result export offer CSV, JSON, SQL, and Excel, with an optional comma-separated
  field list and an empty value to export all fields; HTML stays internal and is not offered by the
  dialog.
- Grid ▸ Export current page… opens a fixed-page dialog titled Export result, with no all-rows
  selector. Query result dialogs are also titled Export result and use `result_1`, `result_2`, … as
  file names.
- The CSV/JSON import controls are grouped as destination/import behavior and file parsing options;
  TablePlus-style CSV mapping and row preview remain in the same wizard.

Connections and Help (§0, §1.1, §1.4, §1.5, §1.7, §1.10, §1.11), the last audit's fixes:

- `~/.ssh/config`: `Include` (globs, `~/`, nesting up to 16, cycles skipped) and `Match all` / `host` /
  `originalhost` / `user` / `localuser` are evaluated; `exec` and the other criteria never match.
- MySQL Ver.: Old MySQL (`secure_auth` off for `mysql_old_password`, TLS 1.0 / 1.1 through Secure Transport,
  tested against a TLS 1.1-only fake server) and SingleStore DB (`driverVersion=3`); VERIFY-CA checks the chain
  but not the name (vendored `mysql_async`); socket auto-detection covers Intel Homebrew, MAMP, XAMPP and
  MacPorts; CLEARTEXT_PLUGIN works through an SSH tunnel; the connect timeout defaults to 60 s.
- New-connection sheet: Import from URL…; quitting closes every SQLite file (no `-wal` / `-shm` left);
  Help ▸ Changelog and Report a Bug / Send Feedback….

Not applicable to Tabler: the free-tier limits, TablePlus's update channel and beta updates, AppCenter crash
reporting, the DBngin companion app, and licensing.

### Still open

The previous checklist audit found no unimplemented items. The user's 2026-12-01 daily-use trial has
reopened this follow-up: improve transfer comfort and keep auditing real shortcut/context-menu use.
Known items still to close:

- On the Windows primary monitor at 96 DPI, Ctrl+, opens Settings with a 900×660 px outer frame
  centered in the 2880×1498 px work area. The measured Win32 client and WebView2 viewport are both
  884×651 px, with all nine sections present. Mixed-DPI placement still needs a desktop check.
- CSV export was rechecked end to end on the local SQLite fixture: Export current page wrote all
  61 rows and 16 fields, and the completion dialog reported 20.1 KB / 7 ms. Reading the scratch
  CSV back preserved the first and last IDs and large integer text. Windows runtime passes also
  verified CSV, JSON and SQL dump imports, multi-table JSON, SQL and Excel exports on SQLite,
  and multi-database Excel exports on PostgreSQL. A paired Windows check for one SQLite query
  result matched TablePlus for typed JSON records, data-only SQL replay and Excel headers and
  values. A paired multi-table SQLite check also matched JSON data and replayed SQL structure and
  rows. In Excel, TablePlus wrote a source NULL as empty text. Tabler preserves a blank cell for
  NULL and a text cell for an empty string. See the [paired Windows export QA](research/windows-dialog-real-qa-matrix.md#perbandingan-ekspor-json-sql-dan-excel-untuk-beberapa-tabel-2026-12-10).
  Export formats appear as tabs. CSV export provides Delimiter, Quote, Line break and Decimal
  dropdowns and accepts a custom delimiter. CSV import accepts custom delimiter and quote characters.
- TablePlus **Sync Database** is a distinct workflow from its legacy Backup / Restore actions. Its
  documented scope is PostgreSQL, MySQL and MariaDB: copy a whole database or selected tables
  between connections, or save/restore dumps through a folder. Tabler now copies whole databases or
  selected tables between saved connections, supports one or multiple source databases, saves
  source dumps to a folder, and restores one or more chosen dump files to mapped target databases. It previews Create /
  Replace / Kept for connection copies and Skip / Replace / Create / Kept for multi-database copies;
  multi-copy conflicts can skip, override, or keep both with a unique target name. It requires explicit replacement acknowledgement, saves a
  recovery dump for existing targets, reports progress/cancel, checks Safe Mode and refreshes target
  sessions. Folder restore accepts PostgreSQL custom and tar archives as well as plain PostgreSQL
  and MySQL SQL dumps. Selected-table sync now detects foreign-key
  requirements on PostgreSQL, MySQL and MariaDB, PostgreSQL view dependencies and partition
  families, and MySQL view dependencies when the server exposes `VIEW_TABLE_USAGE`. It offers
  Add dependencies, includes PostgreSQL partition children with their parent, and blocks references
  outside the selected database or visible source inventory. MariaDB and older MySQL servers warn
  when a selected view's dependencies cannot be inspected; user-defined types and other non-table
  objects still need to exist on the target. Scheduled runs can be set hourly, daily, weekly, monthly, once, or manual;
  they run while Tabler is open, catch up once at launch, and keep bounded history. They start paused
  until the user approves the exact plan. One-time schedules can Create a missing target and run
  once. Recurring schedules can Create a missing target after the user explicitly approves future
  replacement of only targets that schedule creates; each later replacement saves a recovery dump.
  Existing Replace actions still require their own acknowledgement and recovery folder. A target
  that appears from another source or gains/loses tables after approval pauses the schedule for
  review. A successful run refreshes the approved target-table inventory for its next run.
  Manual Sync with one source database now offers a choice of existing destination database
  alongside Automatic. The Windows PostgreSQL check copied a selected table into a differently
  named database on the same saved connection. A repeat in the same dialog refreshed the plan
  and required confirmation and a recovery archive for Replace.
  See the [Windows Sync check](research/windows-dialog-real-qa-matrix.md#sync-manual-ke-database-tujuan-yang-sudah-ada-di-windows-2026-12-10).
  Windows also verified Copy and Replace for an ordinary selected MySQL table mapped to a
  differently named database. Tabler can save a paused Copy or Replace schedule for selected
  tables from one source database to one existing destination. Approval shows the exact
  mapping and selected tables. A successful scheduled Copy pauses for review before any future
  replacement. A changed source selection or destination inventory also pauses for review.
  TablePlus retained the explicit destination and selected table after restart, with approval
  pending and zero runs. See the
  [mapped schedule evidence](research/windows-dialog-real-qa-matrix.md#jadwal-sync-untuk-tabel-dan-tujuan-pilihan-2026-12-10).
  A MySQL Sync to a differently named database validates its private input before Restore.
  Windows runtime verified that a trigger with a direct source database reference stops the
  restore. A locally scoped trigger restored and wrote to the destination audit table. See the
  [Windows trigger Sync check](research/windows-dialog-real-qa-matrix.md#perlindungan-trigger-mysql-saat-sync-ke-database-lain-di-windows-2026-12-10).
  See the official [Sync Database guide](https://tableplus.com/docs/gui-tools/sync-database) and
  [Schedule Tasks guide](https://tableplus.com/docs/gui-tools/schedule-tasks) for the workflow and
  scheduled runs.
- GitHub Copilot now runs through the local `copilot --acp --stdio` process. The settings link to
  GitHub's install guide when the CLI is missing, accept known model suggestions and custom model
  IDs, and launch the CLI's browser sign-in flow. The CLI stores credentials through Windows Credential
  Manager. The ACP integration is still public preview, so a Windows runtime
  pass remains open for sign-in, model selection, streaming, cancellation, and approved database
  tools. See GitHub's [ACP server guide](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server)
  and [authentication guide](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli).
- TablePlus opens **Customize file name** as a third native window above Export. Tabler now creates
  the matching owned native child on Windows, including the query/table preview, token insertion,
  accept/cancel return path, and owner-close cleanup. A paired Windows run verified that Export
  cannot receive input while the editor is open. Cancel preserved the original pattern, Apply
  used the draft, and focus returned to the export controls. On Tabler, repeating Export brought
  the existing editor forward and preserved the draft. Alt+Tab, workspace closure with the editor
  open, and placement on mixed-DPI monitors remain open. See the
  [paired Windows file-name editor QA](research/windows-dialog-real-qa-matrix.md#uji-ulang-editor-nama-file-ekspor-di-windows-2026-12-07).
- Quick Look's **Open in Window** is now an owned, resizable native window. It keeps the source row
  identity, stages edits back into the original table tab, supports full-value and FK reads, and
  reports an in-progress edit to the workspace close guard. A Windows runtime pass (2026-12-05)
  displayed the selected value in the native child and verified the `Ctrl+Enter` hint for Save. A
  later Windows pass at 96 DPI resized the client to 720×510. Four reopens kept that client size,
  a 736×549 outer frame, and the same position and owner. Escape returned WebView focus to the same
  grid without changing the SQLite data. Paired detached-window resize, focus, and editing in
  TablePlus remain open. See the [Windows Quick Look replay](research/windows-dialog-real-qa-matrix.md#quick-look-dibuka-ulang-empat-kali-di-windows-2026-12-11).
- In the native Windows workspace, returning from **Structure** to **Data** cleared the selected
  row and the Details panel on `main.users`. The renderer integration test passes after editing,
  discarding, and switching views. A TablePlus 27.2.0 (412) Windows run restores the `id = 6`
  selection, scroll, and Details after the same transition, so this is a confirmed Tabler parity regression. The renderer now
  saves the latest selection synchronously when the grid accepts it; `DataGrid.test.tsx` verifies
  that selection survives an immediate view unmount (164/164 tests pass). Replay on the updated
  native binary remains open. See the [native Data/Structure check](research/windows-dialog-real-qa-matrix.md#structure-ddl-dan-kembali-ke-data-native-tabler-windows-2026-12-14),
  [TablePlus Structure](research/tableplus-windows-2026-11-06/screenshots/02-structure.jpeg), and
  [TablePlus Data after return](research/tableplus-windows-2026-11-06/screenshots/03-data-after-structure.jpeg).
- SQL import uses TablePlus's **Import** action, leaves **Ignore errors and continue** unchecked,
  previews up to 100,000 raw decoded characters and offers an encoding selector. The Windows live
  pass verified the Auto Detect (UTF-8) preview and executed a two-statement dump successfully;
  paired comparison of the post-file wizard with TablePlus remains open.
- On macOS, `⌘H` now reaches the native Hide command like TablePlus; Query History remains available from the editor toolbar and More Query Actions menu. The source change still needs a live shortcut check.
- Removed Tabler's extra global `⌘B` sidebar toggle; `⌘B` now only checks or unchecks a filter, matching TablePlus's scope.
- The native menu now has a Tools menu for Process List, Diagram, Metrics, User Management, and Manage Plugins; on Windows/Linux Settings is a root item. Plugin commands remain under Plugins. Runtime menu parity still needs a paired check.
- File ▸ Open now uses TablePlus's **Open…** label and keeps its SQL-file action; runtime label parity still needs a paired check.
- Paired Windows runtime check on the sample SQLite fixture (TablePlus 27.2.0 (412), Tabler
  0.1.37-dev): TablePlus's cell context menu ends at Delete Rows. Tabler adds a Plugins submenu after
  a separator when a grid plugin is enabled. This conditional extension still needs a matched-plugin
  comparison before treating it as a parity defect. No sample data was changed.
- On the local fixture, Return opened the selected cell editor and Tab moved to the next cell; Escape
  left no staged changes. WebView2 on Windows also verified that F2 leaves the grid in navigation
  mode, **Copy Name** sends the header name, and **Copy All Column Values** sends the current page's
  values one per line. Text was quoted and numeric IDs were bare on the tested SQLite grid. Focus
  returned to the grid after the menu closed. The harness captured the clipboard write payload.
- TablePlus 27.2.0 on Windows uses Ctrl+Left and Ctrl+Right to jump to the first and last columns
  of the selected row. The paired Tabler check matched those jumps and verified Ctrl+Page Up and
  Ctrl+Page Down for paging. Tabler uses these page shortcuts as the Windows and Linux defaults.
- Removed Tabler-only `⌥⌘C`, the numbered format picker, and the extra Edit menu item for **Copy Rows As**. The grid's right-click submenu remains; runtime menu parity still needs a paired check.
- Review the remaining daily-use shortcuts and context menus against the current TablePlus build.

Other documented limits:

- One MySQL driver serves every "Ver." choice: Old MySQL adds the `mysql_old_password` login and platform-native
  TLS 1.0 / 1.1 fallback (not with a PEM client certificate). The Windows form stores **SNI Routing** and
  sends it separately from certificate identity checks on the regular Rustls path; platform TLS requires the
  SNI name to match Host/IP under `VERIFY-FULL` (use `VERIFY-CA` for a separate routing name). The **TLS
  versions** selector is enforced as a continuous protocol range (new Old MySQL profiles start with TLS 1.1 / 1.2):
  TLS 1.2 / 1.3 use Rustls, while ranges that include TLS 1.0 / 1.1 use platform TLS and cannot use PEM client
  certificates. SingleStore DB uses the MariaDB-style SSL list;
  `driverVersion` / `tLSMode` URL values are mapped by guess because TablePlus does not document them.
- The assistant uses its OpenAI-compatible provider for Google AI, OpenRouter and DeepSeek. GitHub Copilot is supported through the local Copilot CLI, so sign-in opens a terminal for the CLI's GitHub flow rather than using TablePlus's built-in connection UI; its ACP support is public preview. Conversation history can be searched and resumed per saved connection and database; it is stored in Tabler's app data and can be deleted from History. TablePlus's assistant providers are listed in its [LLM Plugin guide](https://tableplus.com/docs/llm-plugin).
- SpatiaLite / GeoPackage blobs stay binary.
- Not yet tried against real servers: SSH 2FA against a PAM / OTP bastion, IAM against RDS, PG
  `sslnegotiation=direct` against a live TLS server, PostGIS (parser unit-tested only).

Deliberate differences:

- TablePlus lets you pick the libssh version of the SSH tunnel; Tabler has one pure-Rust SSH client (russh),
  so there is nothing to choose.
- The official `pg_dump` / `mysqldump` binaries are not bundled: Backup and Restore run the ones installed
  on the Mac (version picker over the installed ones) and offer a Homebrew install helper when none is found.
- Plugins run in a Web Worker. Tauri sends the Content-Security-Policy header on HTML responses only, so the
  worker script has none and `new Function` works in it, while the page itself stays blocked from `eval` and
  a `blob:` worker cannot start. Checked in WebKit against the production CSP (`dev/csp-worker-check`); the
  sandbox removes the network APIs itself, since the CSP does not reach the worker.

- TablePlus reopens the workspaces of the last quit by default (since b556); Tabler now uses that as
  its default too. Users can still select **Show the welcome screen** or a specific connection in
  General ▸ Application ▸ At launch. Existing saved startup choices are preserved.

Out of scope: iCloud sync (Locations can point at an iCloud Drive folder instead).

## Wave 3 — runtime and console ✅

| TablePlus behaviour (spec §)                                                           | Tabler                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Status |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Force reconnect `⇧⌘R`, also Connection ▸ Reconnect (§1.11, §10.2 b136)                 | skips the ping and opens a new session from the profile, keeps tabs, staged edits and the current database, releases the old session and says when a running query was stopped; a failed attempt leaves the old session untouched; registered where it is always mounted (works in the Connection Manager). The banner button and auto-reconnect keep the ping-first path                                                                                                                                                                                                                                                                                                                                                                                                                         | ✅     |
| Query time out, default 300 s: TablePlus kills queries with no response (§1.11, §10.1) | applies to every query the app runs: editor runs, table page loads / filters / sorts, row counts, cell fetches and Explain; the backend reads the preference, cancels the statement on the server (`query_cancellable` on every driver) and fails with `QUERY_TIMEOUT` ("Query timed out after N s" + the hint); 0 = no limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | ✅     |
| Theme Light / Dark / Auto follows the whole app (§10.1)                                | the choice also sets the native appearance in every window (`setTheme`: menu bar, file panels, message boxes, title bar); Auto hands control back to macOS; custom themes use their own light / dark base                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | ✅     |
| SQL editor indent default "4 spaces" (§10.1)                                           | Tab size defaults to 4 (2 stays a choice)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | ✅     |
| Left sidebar font (§10.1 b432)                                                         | Settings ▸ Appearance ▸ Left sidebar: font family (empty = the UI font) next to the size; included in Reset Fonts & Colors                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | ✅     |
| Console log records executed queries; Meta / Data / All filter (§11.3 b320)            | the sessions record the statements they really send (catalog SELECTs, `COUNT(*)`, page loads, cell fetches, exports…, parameters inlined, with timing, rows and errors); the renderer logs them after each call, once; the Explain command (the wrapped `EXPLAIN`, and the `BEGIN` / `ROLLBACK` around an Analyze) and a SQL dump import (every statement, newest 500 kept) are recorded too (`run_statement_traced`; the SQL editor's own runs are logged by the renderer from the run's events, not twice); statements that carry a password (user management) are recorded with the literal masked and an error scrubbed of it (`drivers/redact.rs`), and the renderer masks the call's own password as a second lock; a call that ran no SQL (cached structure) is still a `-- …` description | ✅     |

## More databases (driver lanes)

The 16 databases beyond PostgreSQL, MySQL / MariaDB and SQLite come as driver lanes
(`docs/drivers/README.md`); each row is a lane that has landed in the default build. The lane's brief
lists what it does, its limits and its deliberate differences from TablePlus; `docs/verify-servers.md`
says how to check it on a real server.

| Lane            | Databases                               | Tabler                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Status |
| --------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `sqlite-remote` | LibSQL, Cloudflare D1                   | connect (LibSQL by host or URL over Hrana 2/3 with an auth token, Basic or a Command, SSH and TLS; D1 by account, API token and database name or UUID with a database picker), browse with paging, sort, filter and counts on request, staged edits as one guarded batch, the SQL editor with cancel and Explain, Show DDL, `libsql://` and `d1://` URLs; read-only enforced in the session. No structure editing, import, export or backup ([brief](drivers/sqlite-remote.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 🟡     |
| `sqlserver`     | SQL Server                              | connect (SQL Server, Windows NTLM or integrated login on Windows, an Entra ID token from a Command; SSH, TLS by SSL mode with CA and client certificate, TDS 8.0 strict, SQL Browser instances, the Azure redirect), the sidebar, the structure view, browse with paging, sort, filters and estimated or exact counts, staged edits as one guarded transaction, the SQL editor with `GO` batches, a row cap, cancel on the server, Explain and Explain Analyze, Show DDL, routines, Running Queries with Kill Connection, session details, `sqlserver://` / `mssql://` URLs and JDBC / ADO.NET strings in the form; read-only enforced in the session. No structure editing, import, backup, Format SQL, `GO n` repeats or edits of keyless tables ([brief](drivers/sqlserver.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 🟡     |
| `dynamodb`      | DynamoDB                                | connect (access keys, a named AWS profile with keys or `credential_process` and its `endpoint_url`, the environment, a Command, DynamoDB Local with dummy keys; any endpoint of its own; AWS endpoints always verified), the region's tables in the sidebar with every `ListTables` page, the structure view (keys, sampled attributes, GSI and LSI) and the table as its `CreateTable` request, browse by cursor pages (Scan, or Query when the filter fixes the partition key), sort by the sort key of a Query, 17 filter operators, the six-hourly estimate or an exact count, staged edits as conditional requests or transactions of at most 100 items with a result per change, a console of PartiQL and `Action {json}` API requests with a row cap and client-side cancel, an item inspector with DynamoDB JSON and plain JSON, Table Info and Browse Index, `dynamodb://` URLs; read-only enforced in the session by a default-deny classifier. No cancel on the server, raw filter, region switch, Session Token field, table or index editing, import, export or backup; MCP refused ([brief](drivers/dynamodb.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 🟡     |
| `elasticsearch` | Elasticsearch, OpenSearch               | connect (host and port, node URLs tried in order, or a Cloud ID, under a path prefix; Basic, API key, Bearer, SigV4 for Amazon OpenSearch Service with keys, a profile, the environment or a Command; SSH to one node, TLS by SSL mode with CA, client certificate and a CA fingerprint pin), indices, aliases and data streams in the sidebar, the structure view from the mapping and the index's `PUT` as its definition, a hits grid over the flattened mapping by cursor pages (from/size, then a point in time or a scroll past the result window), sort through keyword fields, every filter operator plus a Lucene or Query DSL raw filter, document counts or an exact `_count`, staged edits as one `_bulk` guarded by `if_seq_no` with a result per change, a Kibana-style console of requests and `SELECT` / `SHOW` / `DESCRIBE` through `_sql` with cursors, a row cap and cancel on the server, a JSON hit inspector, the index menu (settings, refresh, flush, force merge, clear cache, open, close, create, truncate, delete), Running Queries over `_tasks` with cancel, `elasticsearch://` and `opensearch://` URLs; read-only enforced in the session by a default-deny classifier. No page numbers, node sniffing, Show DDL, Explain, OpenSearch Serverless, structure editing, import, export or backup; MCP refused ([brief](drivers/elasticsearch.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 🟡     |
| `mongodb`       | MongoDB                                 | connect (host and port or a `mongodb://` / `mongodb+srv://` connection string; SCRAM, X.509, PLAIN and MONGODB-OIDC with the token from a Command; SSH to one node, TLS by SSL mode with CA and a client certificate with an encrypted key), the database's collections and views in the sidebar, the structure view from sampled fields, the indexes and the validator, the collection's create and index commands as its definition, a document grid by offset pages with sort, 23 filter operators and a raw JSON filter, the collection's own count or an exact `countDocuments`, staged edits by `_id` as one transaction on a replica set or mongos (in order, stopping at the first failure, on a standalone server) with `$currentDate` for `NOW()`, a mongosh-subset console (`find` and its chain, `aggregate`, counts, writes, `bulkWrite`, `use`, `show`) with a row cap and cancel on the server (`killOp`), a relaxed Extended JSON document inspector, the collection menu (stats, create and drop index, edit validator, rename, truncate, drop), Running Queries over `$currentOp` with kill, `mongodb://` and `mongodb+srv://` URLs; read-only enforced in the session by a default-deny classifier. No JavaScript in the console, cursor paging, MONGODB-AWS or GSSAPI sign-in, replica sets or SRV over SSH, TLS verification over SSH, Kill Connection, structure editing, import, export or backup; MCP refused ([brief](drivers/mongodb.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 🟡     |
| `pg-flavors`    | CockroachDB, Greenplum, Amazon Redshift | the PostgreSQL driver with each engine found at connect (`SELECT version()`), so connect, SSH, TLS, Command passwords, the pool, cancel and time outs are PostgreSQL's; per engine its session setup, catalog SQL, process list with kill, Show DDL, EXPLAIN form, routines and caps: CockroachDB (`defaultdb`, the hidden `rowid` key read-only, type modifiers, row estimates, sessions with `CANCEL QUERIES` / `CANCEL SESSION`, the server's CREATE statements, transactions run again on 40001, ER diagram), Greenplum 6, 7 and Cloudberry (catalog SQL by version, distribution, storage and partitions shown read-only in the structure view and the DDL, external tables, users and privileges), Redshift (Redshift SQL in the editor, grid and edits with no RETURNING, ON CONFLICT or savepoints, DISTSTYLE / SORTKEY / ENCODE, SUPER, GEOMETRY and VARBYTE shown as text, late-binding views, materialized views and Spectrum tables, `SHOW TABLE` / `VIEW` / `PROCEDURE`, `stv_sessions` or Serverless `sys_*` sessions, table exports, IAM credentials through a Command); `cockroachdb://`, `greenplum://` and `redshift://` URLs; read-only by the server on CockroachDB and Greenplum, by a default-deny classifier on Redshift. No structure editing, backup or restore, edits of keyless tables, Redshift users, session details or cancel on the server, or Greenplum 5 ([brief](drivers/pg-flavors.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 🟡     |
| `clickhouse`    | ClickHouse                              | connect over HTTP or HTTPS (host and port, user and password, HTTP Basic for a non-ASCII password, a Command password run again once after a refused sign-in, an X.509 client-certificate sign-in, roles and settings per connection; SSH, TLS by SSL mode with CA and client certificate), the server's databases as schemas in the sidebar with tables, views, materialized views and dictionaries, the structure view (columns, keys, indexes, sort key) and the server's `create_table_query` as Show DDL, browse by offset pages with sort, filters and a raw filter, the estimate of `system.tables` or an exact `count()`, staged edits by primary key only, each guarded by a count of its key's rows right before it (updates as mutations, lightweight `DELETE`, in order, stopping at the first failure), the SQL editor in an HTTP session of its own with a row cap, cancel on the server (`KILL QUERY`) and Explain, Running Queries with Kill Query, session details, `clickhouse://` and `clickhouses://` URLs; read-only enforced on every request (`readonly=2`) and in the session by a default-deny classifier; MCP read-only. No native protocol, transactions, Explain Analyze, Kill Connection, structure editing, create, rename, truncate or drop tables, import, export or backup; dictionaries show as foreign tables ([brief](drivers/clickhouse.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 🟡     |
| `cassandra`     | Cassandra, ScyllaDB                     | connect (contact point and port, no authentication or a password, a Command password read for each new connection; SSH to one node, single node on request, TLS by SSL mode with CA and client certificate checked for the profile's host; consistency, serial consistency, local datacenter, request time out, page size and compression per connection; startup commands), keyspaces as databases in the sidebar with tables and materialized views, the structure view (columns in key order with their roles, indexes, triggers, options, the size estimate), the server's `DESCRIBE` or DDL rebuilt from `system_schema` as Show DDL, browse by cursor pages (the driver's paging state), AND-only filters with `ALLOW FILTERING` and a raw WHERE, the size estimate or an exact `count(*)`, whole cells by full primary key, staged edits as lightweight transactions by the full key (`IF EXISTS` / `IF NOT EXISTS`, one by one, stopping at the first change that did not apply), the CQL editor with batches kept whole, cqlsh's `CONSISTENCY`, `SERIAL CONSISTENCY`, `TRACING`, `PAGING`, `EXPAND` and `USE`, a row cap, traces and server warnings as notices and client-side cancel, `cassandra://` URLs; read-only enforced in the session by a default-deny classifier. No sort, page numbers, OR or NULL filters, cancel on the server, Explain, counter edits, key changes, protocol v5, Astra bundles, Keyspaces SigV4, structure editing, users, process list, import, export or backup; MCP refused ([brief](drivers/cassandra.md))                                                                                                                                                                                                                                                                                                                                                                                                                              | 🟡     |
| `bigquery`      | BigQuery                                | connect over the REST API (a service-account key file read at connect and never stored, Application Default Credentials, or an access token from the Keychain or a Command such as `gcloud auth print-access-token`; HTTPS to Google or a private `googleapis.com` endpoint, any HTTPS endpoint for a token, loopback for the emulator), the project as the database with more projects listed, datasets as schemas with tables, views, materialized views, external tables and routines, the structure view from `tables.get` (nested columns, the declared key, partitioning and clustering), Show DDL and routine definitions on demand, free browsing of a native table by cursor pages over `tabledata.list`, sort, filters and a raw WHERE as one query job whose later pages are free, `numRows` or an exact `COUNT(*)`, whole cells, the GoogleSQL editor in one BigQuery session per connection (temp tables, variables and transactions last across runs; scripting blocks kept whole) with a row cap, what each job processed and billed as a notice and cancel on the server (`jobs.cancel`), a cost guard on every job (`maximumBytesBilled`, 1 GiB by default), Estimate Full Scan (a dry run), Running Queries with kill, `bigquery://` URLs; read-only enforced in the session by a default-deny classifier. No row edits, Explain, database switch, impersonation, workload identity or Drive scope, Storage Read API, structure editing, import, export or backup; MCP refused ([brief](drivers/bigquery.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 🟡     |
| `vertica`       | Vertica                                 | connect over Vertica's own protocol 3.x (host and port 5433, user and database; SHA-512, MD5, or a cleartext password over TLS only, an OAuth access token over TLS only, a TLS client certificate, a Command password run again once after a refused sign-in; SSH, TLS by SSL mode with CA and client certificate; client label, workload, time zone and startup commands per connection, Manual commit for the editor), the database with its schemas, tables, views, external, flex and temp tables in the sidebar, the structure view (columns with comments, the primary key, foreign keys, unique and check constraints, projections as indexes, the super projections' row count as the estimate), `EXPORT_OBJECTS` as Show DDL, view and routine text, browse by offset pages with sort, filters and a raw WHERE, the estimate or an exact count, whole cells, staged edits by primary key in one transaction checked by each statement's `OUTPUT` count, the first failure rolling back all, the SQL editor on a connection of its own with a row cap, one statement at a time, cancel on the server (a CancelRequest) and Explain, Running Queries with Kill Query (`INTERRUPT_STATEMENT`) and Kill Connection (`CLOSE_SESSION`), session details, `vertica://` and JDBC `jdbc:vertica://` URLs; read-only enforced by the server (`SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY`) and in the session by a default-deny classifier; MCP read-only. No COPY LOCAL or FROM STDIN, Kerberos, TOTP, load balancing, PROFILE, edits of keyless tables or complex types, DEFAULT values, database switch, structure editing, users, sequences, import, export or backup ([brief](drivers/vertica.md))                                                                                                                                                                                                                                                                   | 🟡     |
| `duckdb`        | DuckDB                                  | open a DuckDB file (Choose… or New…, or `:memory:` for a database in memory; an encryption key from the Keychain or a Command for an encrypted file, which opens read-only; startup SQL once per file, extension autoload per connection), one engine per file shared by every connection of it, the file's databases and schemas with tables and views in the sidebar, the structure view (columns with comments and ENUM labels, primary and unique keys, indexes, foreign keys, checks), DuckDB's `CREATE` text as Show DDL, macros and table macros as routines, browse by offset pages with sort, filters and a raw WHERE, the estimate or an exact count, whole cells, every DuckDB type (HUGEINT and integers past 2^53 as text, DECIMAL, BIGNUM, LIST / STRUCT / MAP / UNION as JSON text), staged edits by primary key in one transaction checked by each statement's count, the first failure rolling back all, the SQL editor on a connection of its own with a row cap, cancel inside the engine, Explain and Explain Analyze, database switch, session details, `duckdb://` URLs; read-only enforced by the engine (`access_mode=READ_ONLY`, external access and the local file system off, the configuration locked) and in the session by a default-deny classifier; MCP hardened the same way. No MotherDuck, httpfs or remote files, structure editing, edits of keyless tables, writing encrypted files, sequences, import, export or backup; plugin sessions on a read-write profile are not hardened, and a file's view or macro that switches DuckDB's logger stops that file until Tabler restarts ([brief](drivers/duckdb.md))                                                                                                                                                                                                                                                                                                                               | 🟡     |
| `redis`         | Redis, Valkey                           | connect (host and port with the DB index, an ACL user and password or a token from a Command, RESP3 with a RESP2 fallback; SSH, TLS by SSL mode with CA and client certificate; `CLIENT SETINFO`; bootstrap commands), the product and version in the status pill, every database as a table of keys in the sidebar with its key count, the database as JSON in the structure view, a key browser by SCAN cursor pages (key, type, TTL, size, value preview and memory) with glob filters, an exact key and a type filter, `DBSIZE` or a sampled count, whole cells, staged edits of strings, RedisJSON documents and TTLs, new and deleted keys, each change guarded by `WATCH` in its own `MULTI` … `EXEC` with a result per change, a value editor paging hashes, lists, sets, sorted sets and streams with element edits, New Key, Copy to…, Flush Database, Server Info and Slow Log, a redis-cli console (one command per line, `SELECT` and `MULTI` kept) with a row cap and cancel by `CLIENT KILL`, Running Queries over `CLIENT LIST` with kill, `redis://` and `rediss://` URLs; read-only enforced in the session by a default-deny classifier. No Cluster or Sentinel, sort, raw filter, namespace tree, blocking commands, pub/sub or `MONITOR`, cancel of a running command on the server, ACL user management, import, export or backup; MCP refused ([brief](drivers/redis.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 🟡     |
| `snowflake`     | Snowflake                               | connect over Snowflake's session API (the account pasted in any form, the user; a key pair from a PKCS#8 key file with an optional passphrase and its `SHA256:` fingerprint, a programmatic access token, an OAuth token from a Command, or a password with an MFA push; warehouse, role, database and schema with pickers, session parameters, a statement time out, a PrivateLink or proxy endpoint; HTTPS only), the version in the status pill, the databases, schemas, tables and views through `SHOW` (no warehouse, pages past 10,000 names), the structure view (columns, primary, unique and imported keys, a hybrid table's indexes, the metadata's row count), `GET_DDL` as Show DDL, view text, functions and procedures, browse by offset pages with sort, filters and a raw WHERE, the metadata's count or an exact one on request, whole cells, every Snowflake type (NUMBER past 2^53 as text, DECIMAL and DECFLOAT as text, timestamps as text, VARIANT / OBJECT / ARRAY as JSON), staged edits by primary key in one transaction checked by each statement's count (keys are informational), the first failure rolling back all, the SQL editor on a Snowflake session of its own (`USE`, `ALTER SESSION`, variables, temporary tables and transactions last across runs) with a row cap, cancel on the server and the time out the same way, `EXPLAIN USING TEXT`, database switch (it reconnects), Running Queries with Kill Query (`SYSTEM$CANCEL_QUERY`), session details, startup commands, `snowflake://` URLs; read-only enforced in the session by a default-deny classifier (`EXECUTE IMMEDIATE`, `CALL`, `SYSTEM$…`, stages are writes); MCP read-only. No external-browser SSO or MFA token cache (an MFA account shares one session between the editor and the grid), custom CA or client certificate, SSH, PUT / GET, AUTOCOMMIT off, Kill Connection, structure editing, sequences, users, import, export or backup ([brief](drivers/snowflake.md)) | 🟡     |

## Windows observation (3 November 2026) ✅

A walk through TablePlus 27.2.0 for Windows (`docs/research/tableplus-windows-2026-11-03/`, kept
out of the repository: its screenshots show the user's hosts) against the mock build, at 1280×752:

- Toolbar: the default set is TablePlus's again, the sidebar toggle first, then the ⋮ menu, the
  action control, the safe-mode lock and Databases / **SQL**; the panel switches on the right drop
  their own sidebar toggle while that item leads. A layout equal to the previous default moves.
- Panels: the sidebar opens at 224 px and the Details panel at 256 px (TablePlus ≈ 200 / 200),
  so the table footer shows its **Filters** / **Columns** labels at 1280 px instead of icons.
- New connection: a search field above the tiles, which run 7 to a row with the vendor logo and
  the full name under it (20 databases in a full build; `?mockDrivers=all` in the mock); ↩ in the
  search opens the matching database's form.
- Connection list: **+** and **New group** sit left of the search, in the list's own header, as
  well as in the welcome column.
- Structure footer: a **DDL** button next to Open in SQL (TablePlus: + Column, Triggers, DDL);
  the header keeps Triggers and Info.
- Table footer: the third **Index** segment (Data | Structure | Index). It is the structure view
  showing the indexes alone, with + Index, DDL and Refresh as its footer; Structure shows
  everything again. Read-only engines get the same switch over their index list.
- Not copied: the Chart tab of query results (the Charts feature has its own tab).
- Workspace rail: icons alone, as TablePlus's; the database and connection names moved to the
  tooltip (the right-click menu can still show either under the icon; a v1 store takes the new
  default). The sidebar starts with Items | Queries | History: the Show Connections / Show
  Databases buttons above it are gone (⇧⌘K and ⌘K still open the palettes, and the toolbar has
  Databases / SQL).
- Sidebar items: one list of tables, views and materialized views by name, their icons telling
  the kinds apart (TablePlus); ⚙ ▸ **Group Items by Type** brings the Tables / Views /
  Materialized views headers back. Functions and Sequences keep their sections.
- Toolbar right group: Metrics Board, Refresh, Open Anything and the panel switches, TablePlus's
  set; Show Workspaces and User Management left the default (still in Customize Toolbar…, and
  the rail and the admin menu reach both).
- Open database (⌘K): each database opens in a workspace of its own (TablePlus), or returns to
  the one already open; the palette and its rows say "Open". A login without a database (a
  server-only profile, or a driver that logs into its maintenance database) opens an empty
  workspace instead of browsing the fallback: the sidebar says "No database selected, press
  Ctrl+K to select a database" (TablePlus 27.2 on Windows, MySQL) and the list opens on ⌘K or
  the toolbar, never by itself. MySQL lists only the open database's objects.
- Dialog sizes follow TablePlus (Windows screenshots in `docs/research/`): sized to the task and
  the window, not shrink-wrapped. Confirmations 448px, forms 544px, list/tool panels 768px
  (Export tables puts the tables left and the options right, ~768×544), viewers and editors
  (DDL Info, JSON, trigger, Settings) 896×640; each capped at the window.
- Short windows: no dialog grows past the window (a base-layer cap; dialogs with their own
  fixed header and footer keep them). The sidebar search hides its shortcut badge where it would
  cover the placeholder, and the Structure footer's order button keeps only its icon when tight.

## Known differences found in the 2026-12-02 audit

- TablePlus Windows 27.2 has a root **Language** menu. Tabler offers those Windows choices plus Bahasa Indonesia in the menu and in Settings ▸ General. The selected language follows the workspace and auxiliary windows. The connection picker, connection form controls, and native and inline workspace pickers have labels in all supported languages. Catalogs also cover the app shell, launcher, common editor and grid controls, filter feedback, and parts of Settings. Native Windows runtime verification on 2026-12-05 confirmed French launcher labels and a return to English with Auto. The additional menu choice and picker labels have renderer and native-menu contract coverage. Full UI localization and a desktop pass for the additional labels remain open.

## TablePlus Windows 27.2 menu bar read at runtime (2026-12-02)

Read through UI Automation from a running TablePlus (build 412, no connection open; items marked
(off) were disabled). This is the first runtime evidence for the menu bar; earlier entries came from
screenshots.

- Root: File, Edit, View, Tools, Connection, Plugins, Navigate, Language, Settings…, Help.
- File: Open file… (off), New workspace… (off), Reopen last closed workspace…, Import, Close.
- Edit: Commit (off), Preview… (off), Discard (off).
- View: Increase font size, Decrease font size, Toggle Left / Right / Bottom Sidebar (all off).
- Tools: User management… (off), Process List… (off), Search in database… (off), Sync database…,
  Backup database (Legacy)…, Restore database (Legacy)…, Schedule Task History…, MCP Activity….
- Connection: New, Import Connection, Edit… (off), Reload (off), Reconnect (off), Open a database… (off),
  Open a connection… (off), Disconnect (off).
- Plugins: Manage Plugins…, Install Plugin From….
- Navigate: Open Anything… (off), Jump… (off).
- Language: Auto, English (United States), Tiếng Việt, Chinese (Simplified), Japanese, French, German.
- Help: About, Register license…, Changelogs, Check for updates…, Enable SSH Debug Log, Report an issue &
  request a feature.

Tabler after this pass: View now has Increase / Decrease Font Size (SQL editor font, like the
editor's ⌘+ / ⌘−). Tools ▸ MCP Activity… shows MCP tool calls and their SQL statements. Tool-call
records include the client name and a small allowlist of request fields; SQL arguments and tool
results are excluded from those records. It does not keep a live client-session list. Tools ▸
Schedule Task History… shows recent scheduled Sync Database runs; TablePlus's history also covers
task types Tabler does not schedule. A native Windows pass on 2026-12-05 confirmed the original Tabler
Language menu choices. Selecting French translated the launcher, and Auto returned it to English.
The menu now also offers Bahasa Indonesia. Common filter-bar, table, and data-grid labels have
catalogs and still need a desktop language pass.
Other screens and remaining grid notices still fall back to English. In a later native Windows pass, Connection ▸
Import Connection opened the Import Connections file picker; it was canceled without selecting a
file. TablePlus's import/export dialog details were not read at runtime: its update dialog blocked
synthetic clicks, and opening a connection was not attempted. Sync Database is available from File and the
command palette. Tools ▸ Search in Database… now exists (no default key). Tabler's Navigate menu holds
more items than TablePlus's two. TablePlus context menu items and its full import/export dialogs still
need paired runtime reads.

- File ▸ Open (⌘O) reuses an empty, clean query tab for the file instead of always opening a new tab (TablePlus: always a new tab). Kept on purpose: it avoids a stray empty tab.

## Removed in the Windows 27.2 alignment (not regressions)

The working-tree rework follows the TablePlus Windows 27.2 menus recorded in
`docs/research/tableplus-functional-spec.md`. These Tabler extras are gone on purpose:

- Tab menu: Keep Open and Duplicate Tab (TablePlus lists New Tab, Close Tab, Close other Tabs, Close Tabs to the Right, Close all Tabs, Rename Tab).
- Grid menu: the Copy as… popup with HTML and Raw formats (Copy Rows As lists Plain Text, JSON, Markdown Table, TSV, TSV with Header, CSV, CSV with Header, INSERT Statement) and the per-row Discard item (discard is in the toolbar and the Edit menu).
- Export dialog: the HTML format is not offered; "Only visible columns" and "Columns in grid order" are no longer choices (the grid's shown columns and order are always used).

If a user misses one of these, bring it back as an addition, not as a change to the TablePlus-shaped menu.

## Context menus compared at runtime (2026-12-02)

Tabler (mock mode, Windows, Chromium) against the stored TablePlus Windows 27.2 screenshots
(`tableplus-windows-2026-11-06-transfer/screenshots/01, 02, 14, 17`). Same items, same order, same
shortcuts; Tabler adds a trailing Plugins entry.

- Grid cell menu: Quick Look Editor (Ctrl+Enter), Set Value ▸, Refresh (Ctrl+Alt+R), Paste (Ctrl+V),
  Paste to Selected Cells (Ctrl+Shift+V), Add row (Ctrl+I), Duplicate (Ctrl+D), Copy Rows (Ctrl+C),
  Copy Rows As ▸, Copy Selected Cells (Ctrl+Shift+C), Copy Selected Cells As ▸, Copy All Column Values,
  Quick Filter ▸, Import ▸, Export current page…, Delete Rows (Delete).
- Sidebar table menu: Open in new tab, Open structure, Item overview, Show diagram, Copy name,
  Pin to top, Export ▸, Import ▸, New ▸, Copy Script As ▸, Clone…, Truncate…, Delete….
- Export ▸: Export Tables… (Ctrl+Shift+E), Export this Table with Column Selection…. Import ▸: From CSV…,
  From JSON…, From SQL dump….

Not compared at runtime: the export and import dialogs (screenshots 03-13, 18), the submenus Set Value,
Copy Rows As, Quick Filter, New and Copy Script As, and TablePlus with a connection open (synthetic input
into TablePlus is refused here).

### Submenus and the Export dialog (runtime, 2026-12-02)

- Copy Rows As ▸ and Copy Selected Cells As ▸ in Tabler list Plain Text, JSON, Markdown Table, TSV,
  TSV with Header, CSV, CSV with Header, INSERT Statement, as in screenshot 16.
- Set Value ▸ in Tabler: EMPTY, NULL (Ctrl+Shift+N), DEFAULT (Ctrl+Alt+D; disabled when the column has no
  default). Quick Filter ▸ on a cell: `column = value` and `column ≠ value`. TablePlus's own submenu
  contents were not captured, so only presence and Tabler's items are recorded.
- Export Tables (Ctrl+Shift+E) in Tabler: table list with checkboxes and search, File name + Customize,
  CSV / JSON / SQL / Excel tabs, CSV options Convert NULL to EMPTY (on), Convert line break to space,
  Put field names in the first row (on), Delimiter, Quote ("Quote if needed"), Line break (\n). This is
  the same set as screenshot 03. Layout differs on purpose: file name on top, Export… with
  Ctrl+Enter, row counts and an "Export Single Table…" link.
- Not compared: JSON / SQL / Excel option panes (screenshots 05-07), file-name customization (08),
  column selection (10-11), query-result export (12-13), current-page export (15), the import
  file pickers and wizards (17-18).

### Export dialog panes, compared at runtime (2026-12-02)

Against screenshots 05-08, 10, 12 and 15 of the Windows 27.2 transfer set.

- JSON: TablePlus has no options. Tabler adds Layout (Array / NDJSON), Pretty print and Encoding.
- Excel: TablePlus has no options. Tabler adds One file / One file per table (one workbook with a sheet per
  table) and "Put field names in the first row".
- CSV: same options as TablePlus plus Encoding.
- Customize file name: same patterns (connection name, database name, schema name, table name, tag, year,
  month, month pretty, day, hour, minute, second, `-`/`_`, `/`, space).
- Export Single Table… / Export result / Export current page…: file name, Customize, "Select fields to
  export (separate by , and without space)", format tabs and options, as in screenshots 10, 12 and 15.
- SQL: TablePlus lists Structure / Drop / Data checkboxes per table (screenshot 06). Closed: the table tree
  of Export Tables now has the same three columns for a ticked table (the options on the right set every
  table). `ExportTablesRequest.tableScripts` carries one `TableScriptFlags` per table; `script_layout`
  (`export/structure.rs`) drops, creates and loads rows per table. Covered by
  `sql_script_follows_per_table_choices` and `options.test.ts`; checked in the mock UI, not against a
  real server.
- Not compared: the query-result dialog in a SQL tab (only the single-table dialog was opened), the import
  wizards beyond the Import ▸ submenu, and the native file pickers.

### Import flows verified at runtime (Windows, 2026-12-04)

Used a disposable local SQLite file and fixtures under `src-tauri/target`; no saved production connection
was opened or changed.

- CSV (54 B): preview recognized the header and matched all three columns by name and order. Two rows
  imported with a comma inside the Unicode name, a doubled quote in the text field, and an unquoted empty
  field represented as `NULL`.
- JSON (48 B): preview read an array of two objects, mapped both keys to the matching table columns, and
  imported both rows. The wizard showed UTF-8 and documented that null or missing keys become `NULL`.
- SQL dump (139 B): Auto Detect selected UTF-8 and previewed both statements. Import created `sql_probe` and
  inserted two rows, including the apostrophe value `it's fine`; the table readback showed both rows.
- TablePlus's stored transfer evidence covers its import submenu and a JSON file picker, but not the
  post-file import wizards. Wizard parity therefore still needs a paired TablePlus runtime session.

### Export flows verified at runtime (Windows, 2026-12-04)

Using the same disposable SQLite connection, each output was saved under `src-tauri/target` and the
completion dialog reported the exported row count.

- JSON: exported `csv_probe` as a 139 B array with two rows; readback preserved Unicode, commas,
  escaped quotes, and `null`.
- SQL: exported the two `sql_probe` rows as an 85 B script; readback showed correctly quoted identifiers
  and escaped the apostrophe in `it's fine`.
- Excel: exported `sql_probe` to XLSX; the completion dialog reported two rows and 2.3 KB. Readback
  confirmed the `id` / `note` headers and both source rows in the worksheet.
- CSV page export of the 61-row, 16-field fixture is recorded in the Windows pass above. TablePlus's
  corresponding export dialogs have not been compared in a paired runtime pass.

### Gzip SQL export verified at runtime (Windows, 2026-12-05)

Using the disposable `TABLER SAMPLE` SQLite fixture, exported the `users` table with table content
included to `src-tauri/target/tabler-users-gzip-20261205.sql.gz`. The completion dialog reported 61 rows,
3.3 KB, and 9 ms. The saved file has the Gzip `1F-8B` signature; decompression produced a SQL INSERT
with 61 rows, from ID 1 through ID 61. No database data was changed.

### Query-result export verified at runtime (Windows, 2026-12-05)

Ran the read-only query `SELECT id, email, role FROM users ORDER BY id LIMIT 5;` on the disposable
`TABLER SAMPLE` SQLite fixture, then used the result grid's Export result action to save
`src-tauri/target/tabler-query-result-20261205.csv`. The completion dialog reported five rows,
143 B, and 7 ms. CSV readback confirmed the `id`, `email`, and `role` columns and IDs 1 through 5.
No database data was changed.

### Multi-table CSV export verified at runtime (Windows, 2026-12-05)

Selected `posts`, `tags`, and `users` in the multi-table export dialog and saved the three CSV files
to `src-tauri/target` using the default `{table}` name pattern. The completion dialog reported three
tables, 276 rows, 74.1 KB, and 21 ms. Readback confirmed `posts.csv` (200 rows), `tags.csv` (15),
and `users.csv` (61), with headers preserved. No database data was changed.

### Multi-table JSON, SQL and Excel export verified at runtime (Windows, 2026-12-10)

Two selected SQLite tables were exported as separate JSON and SQL files. Parsing JSON and replaying
the scripts into separate SQLite databases reproduced the source rows. Excel produced one workbook
with two worksheets and, in per-table mode, two workbooks with one worksheet each. Independent
OOXML inspection verified typed values. An unselected table stayed out of every export.

With two isolated PostgreSQL 18.4 databases selected, the Excel option changed to **One file per
database** and preserved the selected grouping. The controls remained usable at 768 px and at a
simulated 644 px viewport. Export produced two workbooks with the correct source values. The native
renderer and export backend handled the work. Destination dialogs used controlled replies for
Cancel and retry while the Windows desktop session was disconnected. See the [Windows export QA](research/windows-dialog-real-qa-matrix.md#ekspor-banyak-tabel-dan-database-2026-12-10).

## Decisions settled by the recorded evidence (2026-12-02)

- F2 / Rename in the sidebar: gone on purpose. The spec records that rename is not a sidebar shortcut or
  menu action in TablePlus (functional-spec line 309): a table is renamed through Structure's Name field.
- Copy as…: Tabler lists the eight formats of screenshot 16 (no HTML or Raw).
- Import: TablePlus evidence covers the Import ▸ submenu (From CSV…, From JSON…, From SQL dump…) and the
  JSON Open dialog filtered to `*.json` (flow-log §6, screenshots 17-18). Tabler's three import flows now
  have Windows runtime evidence above, including preview, mapping, options and results. TablePlus's
  post-file wizard behavior remains undocumented, so a paired runtime session is still needed to compare
  those details.

Per-table SQL script choices also run against the real SQLite driver in
`src-tauri/tests/export_per_table_sqlite.rs` (a scratch file; the script is loaded back into SQLite and
the row counts checked). PostgreSQL and MySQL were not exercised: their servers are not on this machine.

## Checks against a real PostgreSQL (2026-12-03)

Run against a scratch PostgreSQL 17.6 (official binaries, port 54399, removed afterwards) with
`TABLER_TEST_PG_URL=postgres://user:pass@host:port/db cargo test --test <name>`; each test skips with a notice
when the variable is unset.

- `search_path_pg.rs`: a selected schema applied as `SET search_path` resolves an unqualified name, the
  profile's own path still resolves behind it, and the restore puts the session's path back. Passed.
- `cancel_pg.rs`: Stop on a running `pg_sleep(60)` (editor run and cancellable execute) ends with `Cancelled`
  and the same session answers the next statement. Passed.
- `export_per_table_pg.rs`: per-table Structure / Drop / Data choices on a real catalog with a foreign key.
  Passed. The existing PostgreSQL tests (`fix_export_ddl`, `ddl_postgres`, `struct2`) also pass.

## Checks against a real MySQL (2026-12-03)

Run against a scratch MySQL 8.4.6 (official zip, port 33399, seeded from `dev/seed/mysql`, removed afterwards)
with `TABLER_TEST_MYSQL_URL=mysql://user:pass@host:port/db cargo test --test <name>`.

- `cancel_mysql.rs`: Stop on a long read (KILL QUERY) ends with `Cancelled` and the session answers the next
  statement. Note: MySQL answers a killed `SLEEP()` with a plain 1, not an error, so the test uses a heavy read.
- `export_per_table_mysql.rs`: per-table Structure / Drop / Data choices on a real catalog with a foreign key.
- `switch_failure_mysql.rs`: a session on a database that cannot be opened is refused and the session in use
  stays on its own database (the backend opens the new session before replacing the old one).
- The existing MySQL tests also pass: `ddl_mysql` (11), `fix_export_ddl`, `export` (22, incl. 100 000 rows and
  cancel), `commit3`, `admin`, `diagram`, `backup`.

Still not exercised: other servers (Greenplum, Redshift, CockroachDB, SQL Server and the rest), the frontend half
of a failed switch on a real server (only the mock), and cancel on drivers other than SQLite, PostgreSQL and
MySQL (best effort).
