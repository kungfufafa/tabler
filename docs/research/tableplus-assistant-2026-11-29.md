# Assistant TablePlus (Windows) vs Tabler — temuan dan usulan desain

Sumber: IL dump `C:\Program Files\TablePlus\TablePlus.exe` (refleksi .NET, string `ldstr` per metode),
daftar berkas instalasi, dan tangkapan `tableplus-windows-2026-11-03/screenshots/28-assistant.jpg`.

## 1. Apakah TablePlus memakai ACP? — Tidak

- Tidak ada satu pun jejak ACP (Agent Client Protocol) di `TablePlus.exe` maupun `tableplus-mcp.exe`:
  tidak ada `session/new`, `session/prompt`, `agent-client-protocol`, `--experimental-acp`, kelas `Acp*`.
- Yang ada: **adapter khusus per CLI**, masing-masing memakai protokol asli CLI itu, plus **MCP** untuk
  memberi agen akses ke database.

### Claude Code (`ClaudeCliService`)

- Satu proses per giliran: `claude -p --output-format stream-json --verbose --include-partial-messages
--no-session-persistence --tools "" --strict-mcp-config --permission-mode dontAsk
--mcp-config <tmp/tableplus-claude-N.json> --allowedTools mcp__tableplus__… [--disallowedTools …]
[--model opus|sonnet|haiku]`. Prompt lewat stdin.
- Percakapan tidak disimpan di CLI: setiap giliran mengirim ulang `Conversation:` (User:/Assistant:) +
  `Database context:` dalam prompt.
- `--tools ""` mematikan semua tool bawaan (shell, edit file); prompt juga melarangnya.
- Tool DB lewat **server MCP HTTP lokal** di dalam TablePlus (`ClaudeCliToolServer`,
  `http://127.0.0.1:{port}/mcp`, header `Authorization: Bearer …`). Berkas `--mcp-config` berisi
  `mcpServers.tableplus`.
- Status: `claude --version`, `claude auth status --text` ("not logged in"), tombol login → `claude auth login`.
  Path bisa diatur di AI settings.

### Codex CLI (`CodexCliService`)

- `codex app-server` (JSON-RPC 2.0 lewat stdio, protokol app-server milik Codex — **bukan** ACP).
  Notifikasi yang dipakai: `item/agentMessage/delta`, `item/completed`, `turn/started`, `turn/completed`,
  `thread/status/changed`, `thread/closed`; `turn/interrupt` untuk Stop.
- Permintaan server `item/commandExecution/requestApproval` dan `item/fileChange/requestApproval`
  dijawab `decline`; sandbox `read-only`. Tool DB lewat MCP URL yang sama.
- Pencarian exe: `TABLEPLUS_CODEX_CLI_PATH` / `CODEX_CLI_PATH`, `where.exe codex`, npm, paket Store
  `OpenAI.Codex_2p2nqsd0c76g0`; `.cmd/.bat` lewat `cmd.exe /d /s /c`. Status login: ChatGPT / API key.
- Pilihan model dari katalog Codex (`gpt-5.5`, `gpt-5.4`, `gpt-5.4-mini`, `gpt-5.3-codex-spark`), plus
  **reasoning effort** (Low/Medium/High/XHigh) dan **speed** (Normal/Fast).

### Penyedia HTTP (`AIVendorService`, `GoogleAIService`)

OpenAI, Anthropic, Google AI (Gemini lewat `/v1beta/openai`), DeepSeek, OpenRouter, Ollama,
GitHub Copilot (token `copilot_internal/v2`), Custom LLM. Semuanya dengan **function calling** memakai tool
yang sama. Gemini **CLI** tidak didukung.

### Tool untuk chat (`AIVendorConstant`)

| Tool                | Fungsi                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `connection_status` | driver, versi server, database/schema aktif, level safe mode                                  |
| `read_query`        | SQL read-only saja (ditolak bila bukan read); tetap lewat safe mode bila aktif                |
| `execute_query`     | SQL tulis: model wajib menampilkan SQL di chat dulu, lalu **popover persetujuan** + safe mode |

Popover persetujuan (`AssistantQueryApprovalPopover`): SQL, database saat ini, hitung mundur timeout;
hasil: Approved / User rejected / Safe Mode rejected / dibatalkan / diganti permintaan baru.
Batas jumlah panggilan tool per giliran ("Too many function calls").

Catatan: TablePlus juga punya **server MCP mandiri** (`tableplus-mcp.exe`, token, pairing, audit log,
jendela Integrations) agar agen eksternal (Claude Code dsb. di terminal) bisa memakai koneksi TablePlus.
Itu fitur terpisah dari panel Assistant dan di luar cakupan ini.

### UI composer (tangkapan 28)

- Kartu di bawah panel: chip **`@ Auto`** (konteks: Auto = konteks database aktif; popover pohon
  database/schema untuk memilih tabel/view/fungsi yang definisinya ikut dikirim — "Selected database object
  definitions"), textarea **"Ask anything…"**, baris bawah: combobox **penyedia** (OpenAI), combobox
  **model** (gpt 4o), menu **⋮**: New Chat, Clear Chat, History, Settings….
- Percakapan disimpan (folder `AIChat`), History dikelompokkan per tanggal; pesan bisa dikirim ulang / dihapus.

## 2. Tabler sekarang

- `src-tauri/src/assistant/`: HTTP langsung ke Anthropic / OpenAI-compatible / Ollama, streaming.
- Konteks: **struktur saja** (tidak pernah baris data). **Tidak ada tool**: model tidak bisa menjalankan
  query; balasan berisi blok SQL dengan tombol Insert / Run in New Tab / Copy (run lewat editor → safe mode).
- "Agents" = preset instruksi (SQL helper, Explain, Optimize, custom) di header; percakapan hanya di memori.

## 3. Usulan desain

### Backend (Rust, `src-tauri/src/assistant/`)

1. `tools.rs` — tiga tool TablePlus (`connection_status`, `read_query`, `execute_query`) sebagai logika biasa
   yang bisa di-unit-test. `read_query` menolak SQL non-read (klasifikasi yang sudah dipakai untuk koneksi
   read-only). Hasil query dibatasi (mis. 200 baris / 64 KB, teks tabel) sebelum dikirim ke agen.
2. `mcp_server.rs` — server MCP Streamable HTTP minimal (POST JSON-RPC: `initialize`, `tools/list`,
   `tools/call`, `ping`) di `127.0.0.1:<port acak>`, token Bearer acak per giliran, hanya hidup selama
   giliran agen berjalan, terikat ke satu koneksi.
3. `agent_cli/claude.rs` — spawn `claude -p … --output-format stream-json` persis seperti TablePlus,
   parse NDJSON stream → `AssistantEvent` (Delta, Thinking, ToolCall). Status/login/versi, path override.
4. `agent_cli/codex.rs` — `codex app-server` JSON-RPC: thread/turn, delta, interrupt, decline approvals,
   sandbox read-only, MCP URL. Model, reasoning effort, speed.
5. Penyedia di-generalisasi: `AssistantProvider` + `ClaudeCode`, `Codex`. Penyedia HTTP lama tetap
   (fase 2: function calling dengan tool yang sama, + Google AI / DeepSeek / OpenRouter).
6. Semua proses anak di-kill (pohon proses di Windows) saat Stop, tutup tab, atau keluar aplikasi.

### Keamanan / `guardExecution`

- Setiap `tools/call` yang akan mengirim SQL **berhenti di backend** dan memancarkan event
  `toolApproval {callId, tool, sql, database}` ke renderer. Renderer:
  - `execute_query`: tampilkan popover persetujuan (SQL, database, timeout) → bila Approve,
    **`await guardExecution({kind: "statements", …})`** (Alert/Safe mode, read-only) → `assistant_tool_respond`.
  - `read_query`: tanpa popover, tetapi tetap **`await guardExecution`** (sama seperti TablePlus:
    safe mode berlaku untuk read_query).
- Backend menjalankan SQL hanya setelah jawaban "approved" untuk `callId` itu; timeout/Stop = ditolak.
  Agen tidak pernah punya jalur lain ke DB (tool bawaan CLI dimatikan, sandbox read-only).
- Perubahan privasi: dengan tool, **baris data** hasil `read_query` dikirim ke penyedia AI (Tabler saat ini
  hanya mengirim struktur). Usul: tampilkan jelas di Settings dan di balasan ("Ran read_query · 12 rows").

### IPC (+ mock)

`assistant_agent_status(provider)` (installed/version/login), `assistant_agent_login(provider)`,
`assistant_agent_models(provider)`, `assistant_chat` (sudah ada; diperluas untuk penyedia CLI),
`assistant_tool_respond(requestId, callId, approved)`, event baru `toolCall` / `toolApproval` / `toolResult`.
Mock: agen palsu yang men-stream teks, meminta satu `read_query` dan satu `execute_query`.

### UI (`AssistantPanel.tsx`)

Composer seperti TablePlus: chip `@ Auto` + popover pemilih objek, textarea "Ask anything…", combobox
penyedia + model (+ reasoning/speed untuk Codex), menu ⋮ (New Chat, Clear Chat, History, Settings…).
Kartu tool call di percakapan ("Calling read_query…", SQL, jumlah baris), popover persetujuan.
Settings ▸ AI Assistant: bagian Claude Code / Codex (status, path, Login).

## 4. Keputusan dan implementasi (disetujui 2026-11-29)

- Protokol: tiru TablePlus (adapter asli Claude Code + Codex app-server, tool lewat MCP HTTP lokal),
  bukan ACP.
- Penyedia HTTP (Anthropic, OpenAI-compatible, Ollama) juga mendapat function calling dengan tiga
  tool yang sama, dalam PR yang sama.
- Privasi seperti TablePlus: `read_query` tanpa popover tetapi tetap lewat `guardExecution`
  (safe mode), hasil dibatasi 200 baris / 64 KB; `execute_query` selalu minta persetujuan.
- Preset "Agents" pindah ke menu ⋮ composer.

Kode: `src-tauri/src/assistant/{tools,approval,mcp_http,agents}.rs`, loop tool HTTP di
`assistant/mod.rs` (`chat_http`), perintah `assistant_tool_respond`, `assistant_agent_status`,
`assistant_agent_login`; renderer `AssistantPanel.tsx` (composer, kartu tool, Approve/Reject),
`store.ts` (`answerTool` → `guardExecution` → `toolRespond`), `AssistantSettings.tsx` (status CLI).

Belum diverifikasi terhadap CLI asli: Codex (tidak terpasang di mesin ini; skema app-server ditulis
dari dokumentasi), dan alur MCP penuh Claude Code (sesi login `claude` di mesin ini kedaluwarsa;
`claude_code_live` di `assistant/tool_tests.rs` adalah uji `#[ignore]` untuk itu).
