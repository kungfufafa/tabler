# Audit UI dan semua jendela Tabler

Tanggal audit: 30 November 2026  
Platform bukti pembanding: Windows, TablePlus 27.2.0 (412)  
Versi source yang ditinjau: checkout Tabler `ui/export-window`, commit `4e8dce4`; ada perubahan lokal pada `src-tauri/src/lib.rs` dan `src-tauri/src/windows.rs`.  
Status terbaru: **W01 picker dan W02 form MySQL sudah diperbaiki dan dicek pada build debug yang berjalan. Kedua alur membaik, tetapi belum 1:1; form masih belum mendukung SNI khusus/TLS version seperti TablePlus, tema runtime juga berbeda. Audit jendela lain belum selesai.**

## Ringkasan

Tabler punya jendela workspace utama, Welcome, Settings, dan Export Tables di desktop. Sebagian besar interaksi lain dirender sebagai dialog, alert dialog, atau sheet di dalam webview workspace. Inventaris source mencatat 79 titik render eksplisit pada 63 file: 50 `DialogContent`, 27 `AlertDialogContent`, dan 2 `SheetContent`. Angka ini titik JSX, bukan 79 jendela native atau 79 flow unik. Popover, menu konteks, dialog sistem pemilih file, dan window dinamis perlu inventarisasi terpisah.

Perbedaan UI berprioritas tertinggi yang terlihat dari bukti saat ini:

1. **Pemilih koneksi dan form koneksi:** TablePlus Windows membuka jendela terpisah untuk pemilih dan form koneksi. Tabler kini membangun child window untuk picker dan, dari picker tersebut, form koneksi baru. Kode form baru belum diverifikasi visual; alur edit dan pintasan lain masih memakai dialog renderer.
2. **Quick Look:** TablePlus menyediakan `Open in Window`; Tabler menawarkan `Detach`, yang source-nya membuat floating panel di webview, bukan jendela OS terpisah. Gambar TablePlus menunjukkan tombolnya, tetapi aksi tersebut belum berhasil dijalankan dalam QA terdahulu. Ini kandidat gap 1:1 yang perlu verifikasi runtime.
3. **Export Tables:** TablePlus membuka jendela terpisah. Source Tabler saat ini membangun child window native yang dimiliki workspace. Kesetaraan ini belum diverifikasi pada build terbaru dengan video dan pengujian interaksi.
4. **Dialog lain:** jangan ubah semua dialog menjadi window native secara membabi buta. Bandingkan tiap alur dengan TablePlus: dialog konfirmasi singkat, editor besar, inspector, dan menu/popover punya pola perilaku berbeda.

## Cakupan dan metode

- Meninjau `src-tauri/tauri.conf.json`, `src-tauri/src/windows.rs`, `src-tauri/src/commands/app.rs`, `src/features`, `src/app`, dan inventaris JSX dialog.
- Membandingkan dengan dokumentasi resmi TablePlus tentang shortcut, alur awal, toolbar, SQL editor, menu, dan import/export. Sumber: [Shortcut Keys](https://tableplus.com/docs/utilities/shortcut-keys), [Getting Started](https://tableplus.com/docs/getting-started), [Toolbar](https://tableplus.com/docs/gui-tools/the-interface/toolbar), [Menu](https://tableplus.com/docs/gui-tools/the-interface/menu), [Import & Export](https://tableplus.com/docs/gui-tools/import-and-export).
- Menggunakan screenshot Windows historis TablePlus dan Tabler yang sudah ada di `docs/research/`. Gambar tersebut merupakan bukti statis dari sesi/commit berbeda dan tidak membuktikan interaksi.
- Audit ulang 30 November berhasil merekam W01 lewat Orca dan harness Win32. Screenshot Tabler W01 yang baru diambil merekam versi sebelum koreksi source kedua; setelah koreksi, screenshot gagal (`screenshot_failed`, GDI `CopyFromScreen` memberi `The handle is invalid`, dan window tidak bisa difokuskan). Karena itu screenshot setelah koreksi belum ada. Tidak ada video di direktori riset.

## Inventaris jendela dan permukaan UI

| Permukaan | Bentuk di Tabler menurut source | Bandingan TablePlus / hasil audit | Status |
| --- | --- | --- | --- |
| Workspace utama | Window `main`; multi-window workspace dibangun oleh `open_window`, dengan label dinamis dan handoff koneksi/tab. | TablePlus memakai workspace dengan tab dan beberapa window. Perilaku dasar ada di dokumentasi resmi. | Source ditemukan; belum ada rekaman interaksi berpasangan untuk build checkout ini. |
| Welcome / daftar koneksi | Window khusus `welcome`; dibuat bila belum ada window koneksi aktif. | TablePlus membuka Connection List window; screenshot historis menunjukkan picker Windows. | TablePlus teramati langsung; perilaku Tabler terbaru belum direkam. |
| Form koneksi dan SSH | Form baru yang dipilih dari native picker memakai `ConnectionDialog` di child window native; prompt/konfirmasi dirender di child itu. Jalur edit dan jalur lain tetap memakai dialog renderer. | TablePlus membuka form provider (contoh MySQL) sebagai window lain; SSH panel ada dalam screenshot historis. | **Source W02 baru diubah; runtime belum diverifikasi.** Bandingkan owner, fokus, close, Escape, Alt+Tab dan edit profile. |
| Settings | Satu window native yang dibuka kembali/fokus ulang; bagian settings dapat dipilih. | TablePlus Preferences terpisah; shortcut `Ctrl+,` di Windows menurut docs. | Bentuk sesuai pada source; ukuran, fokus, posisi, dan pengelompokan taskbar belum diuji. |
| Export Tables | Desktop: native child window `Export`, owned oleh workspace; renderer masih punya fallback dialog. | TablePlus Export Tables teramati sebagai window terpisah dan dapat dipindahkan melewati batas workspace. | Implementasi mengarah ke parity; perlu runtime QA terbaru. |
| Customize filename / nested export | Alur filename dan opsi ekspor ada dalam export UI. | TablePlus membuka `Customize file name` sebagai window tersendiri dalam pengamatan 30 Nov. | Perlu cek apakah Tabler menggunakan popup/dialog yang setara atau tidak; belum ada tes berpasangan. |
| Quick Look | Awal berupa dialog. `Detach` menjadi floating panel non-modal yang mengikuti sel terpilih, masih dalam webview. | TablePlus tombolnya bernama `Open in Window`; klik belum berhasil di QA terdahulu. | **Kandidat gap native-window**; perlu jalankan aksi pada TablePlus dan Tabler lalu cek daftar window OS. |
| Import / backup / restore | Wizard/import dan backup/restore masing-masing memiliki renderer dialog; pemanggilan dibuka melalui feature stores. | TablePlus dokumentasikan import CSV/JSON/SQL dump, backup/restore, dan opsi ekspor. | Flow fungsional dan pola window belum dibandingkan secara menyeluruh. |
| SQL viewer / hasil query / query parameters | Dialog atau tab/pane di dalam workspace bergantung pada flow; query editor utama memakai tab. | TablePlus SQL editor memiliki tab hasil, shortcut run, dan opsi split results. | Bandingkan fokus, multi-result, run/cancel, shortcut dan persistensi tab satu per satu. |
| Struktur, DDL, objek, admin | Dialog, sheet, atau panel di renderer untuk editor, preview, proses, pengguna, schema/database actions. | TablePlus punya tab Structure, DDL, process list dan tindakan objek. | 79 titik JSX mencakup banyak flow ini; modalitas dan perilaku tiap flow belum diberi hasil parity. |
| Konfirmasi keselamatan, perubahan belum tersimpan, password/host-key | Alert/dialog renderer; mencakup guard dan draft changes. | TablePlus memakai konfirmasi untuk mode aman dan perubahan yang berisiko. | Harus diuji untuk keyboard, urutan fokus, Escape, default action dan pencegahan eksekusi. |
| Popover/menu konteks, filter/pagination, file picker | Tidak dihitung sebagai titik dialog; dapat melibatkan komponen renderer atau dialog sistem. | TablePlus memakai popover/pop-up untuk kolom, pagination, field actions dan pemilih file. | Inventaris khusus dan perbandingan visual/interaksi masih diperlukan. |

Source utama: [windows.rs](../../../src-tauri/src/windows.rs), [tauri.conf.json](../../../src-tauri/tauri.conf.json), [ConnectionDialog.tsx](../../../src/features/connections/ConnectionDialog.tsx), [QuickLook.tsx](../../../src/features/datagrid/quicklook/QuickLook.tsx), [ExportWindow.tsx](../../../src/features/export/ExportWindow.tsx), [SettingsDialog.tsx](../../../src/features/settings/SettingsDialog.tsx). Inventaris titik overlay yang dihitung pada checkout audit ini: [79 titik JSX pada 63 file](dialog-render-inventory.md).

## Temuan teknis terkait window

- Konfigurasi window dasar di `tauri.conf.json` menggunakan label `main`, 1280×820, minimum 620×600, title-bar overlay.
- `windows.rs` membuat window Welcome, Settings, Export, dan workspace baru; menangani pemusatan, batas work area, serta hubungan parent pada Export.
- Perubahan lokal pada checkout menambahkan `on_page_load` untuk menghancurkan Export child lama setelah workspace reload. Perubahan ini belum diuji runtime pada audit ini.
- `QuickLook.tsx` mendeskripsikan detach sebagai floating panel non-modal dan membungkus tampilan awal dengan `DialogContent`; belum ada native window Quick Look yang ditemukan pada jalur ini.
- Katalog dialog awal berasal dari checkout berbeda (`9df7e04`). Hitungan 79/63 berasal dari file inventaris tersebut. Perlu regenerasi inventaris pada commit yang akan dinilai sebelum menyatakan cakupan terbaru benar-benar lengkap.
- Branch remote `ui/export-window` tidak lagi tersedia untuk `git pull`; checkout lokal menyimpan perubahan yang belum dikomit. Catat commit + diff ini saat mengulang audit agar hasil bisa direproduksi.

## Matriks verifikasi untuk parity 1:1

Setiap langkah harus dijalankan pada TablePlus dan Tabler dengan OS/build, ukuran window, DPI, tema, fixture database, dan keadaan layar yang sama. Catat judul/label window sebelum/sesudah, fokus, modalitas, owner, posisi, ukuran, dan hasil shortcut. Uji tanpa menulis data kecuali skenario memang menguji edit; untuk edit gunakan database fixture yang dapat dibuang.

| ID | Alur yang dibandingkan | Pemeriksaan minimum | Bukti yang harus disimpan |
| --- | --- | --- | --- |
| W01 | Startup, Welcome, daftar koneksi | Jumlah window, ukuran, urutan fokus, pencarian, create/edit koneksi | Video buka aplikasi dan daftar koneksi; screenshot keadaan awal |
| W02 | Create/edit connection, provider, SSH | Picker → form, validasi, tab SSH/SSL, tab order, Escape/close, draft prompt | Video lengkap dan screenshot form/prompt |
| W03 | Multi-workspace/window | New window, buka profile di new window, handoff tab, tutup owner, restart | Video Alt+Tab/taskbar dan close/handoff |
| W04 | Settings | Open/raise satu instance, section routing, resize/posisi, close/shortcut | Video menu/shortcut serta tiap section utama |
| W05 | Grid, filter, inspector, Quick Look | Ctrl+Enter, Open in Window/Detach, pindah fokus grid, Escape, resize/owner | Video Quick Look modal → detached/window → tutup |
| W06 | Export table/query/current page | Pemicu dari beberapa konteks, opsi format, kolom, filename, folder picker, run/cancel | Video alur export utuh tanpa menyimpan output sensitif; screenshot opsi |
| W07 | Import CSV/JSON/SQL, backup/restore | Pemilih file, pemetaan/preview, cancel, validasi, success/error | Video sampai preview/cancel; bukti sukses pada fixture disposable |
| W08 | SQL editor, tabs, result sets, history | New query, run current/all, cancel, multi-results, history, save/open | Video keyboard dan perpindahan result tab |
| W09 | Structure / DDL / objects | Edit column/index/FK, preview SQL, cancel/apply, detail/diagram | Video staging→preview→discard; apply hanya di fixture |
| W10 | Konfirmasi/error/notification | Hierarki tombol, aksi default, Escape, fokus, durasi/dismiss, aksesibilitas | Video keyboard-only untuk tiap pola dialog |
| W11 | Menu/popover/file dialogs | Posisi/anchor, dismiss outside, keyboard navigation, monitor tepi layar | Video buka/tutup dan screenshot tiap state |
| W12 | Batas layar, monitor, DPI, tema | Min/max size, titlebar, taskbar, mixed DPI, dark/light, fullscreen | Video drag/resize dan screenshot tiap skala |

**Ambang lulus:** alur, urutan aksi, hasil, model window, fokus/keyboard, isi/label yang bermakna, serta state error/sukses menyamai TablePlus. Perbedaan implementasi internal dapat diterima hanya bila perilaku yang terlihat identik. Perbedaan yang disengaja harus dicatat sebagai pengecualian, bukan diberi status 1:1.

## Daftar media

Galeri [semua 107 gambar](media-index.html) memuat setiap PNG/JPEG/JPG/WebP/GIF yang ditemukan di `docs/research/`, dikelompokkan lewat nama folder dan caption path. Seluruh sumber asli tetap berada di folder masing-masing; file tidak disalin atau diubah.

Video: **0** file MP4/MOV/WebM/AVI/MKV ditemukan di `docs/research/`. Alur dinamis harus direkam pada sesi QA lanjutan. Jangan mengubah slideshow screenshot menjadi bukti video.

Screenshot paling relevan untuk pemeriksaan jendela:

- TablePlus vs Tabler pada tabel fixture yang sama: [TablePlus users](../windows-dialog-real-qa-2026-11-30/tableplus-users.jpg), [Tabler users](../windows-dialog-real-qa-2026-11-30/tabler-users.jpg).
- Quick Look: [TablePlus 1](../windows-dialog-real-qa-2026-11-30/tableplus-quicklook-0.jpg), [TablePlus 2](../windows-dialog-real-qa-2026-11-30/tableplus-quicklook-1.jpg), [Tabler modal](../windows-dialog-real-qa-2026-11-30/tabler-quicklook-modal.jpg).
- TablePlus Export Tables: [dialog export](../tableplus-windows-2026-11-06-transfer/screenshots/03-export-tables-dialog.jpeg), [customize filename](../tableplus-windows-2026-11-06-transfer/screenshots/08-filename-customization.jpeg), [folder picker](../tableplus-windows-2026-11-06-transfer/screenshots/09-export-folder-picker.jpeg), [column selection](../tableplus-windows-2026-11-06-transfer/screenshots/10-export-column-selection.jpeg).
- TablePlus connections/workspace: [provider picker](../tableplus-windows-2026-11-03/screenshots/02-provider-picker.jpg), [MySQL form](../tableplus-windows-2026-11-03/screenshots/03-mysql-connection.jpg), [SSH panel](../tableplus-windows-2026-11-03/screenshots/04-ssh-panel.jpg), [workspace](../tableplus-windows-2026-11-03/screenshots/05-workspace.jpg).
- Alur keyboard grid: [screenshot TablePlus 1–14](../tableplus-windows-2026-11-06/screenshots/01-grid-navigation.jpeg) dan file lain dalam galeri lengkap.

Detail batas bukti Windows yang sudah ada: [QA matrix](../windows-dialog-real-qa-matrix.md), [audit window sebelumnya](../window-dialog-audit-2026-11-30.md), [README QA](../windows-dialog-real-qa-2026-11-30/README.md).

## Batas dan langkah lanjut

Audit runtime ulang mengonfirmasi W01 dan form MySQL TablePlus, tetapi belum membuktikan parity penuh. Tidak ada video; semua klaim runtime dibatasi pada screenshot, daftar HWND, dan pohon aksesibilitas yang tercatat. W05, W06, dan alur lain tetap perlu dijalankan berdampingan.

## Tindak lanjut kode — W01 dan W02

Source W01 membangun picker sebagai child window desktop bernama `ConnectionListWindow`, menargetkan frame luar 764×490, dan memakai urutan, label, warna badge, serta footer dari bukti TablePlus. Audit visual menemukan titlebar native dan border tile yang berbeda; source kemudian dikoreksi untuk menyembunyikan titlebar Windows dan border tile yang tidak dipilih. Build debug baru berjalan, tetapi screenshot post-correction belum berhasil diambil. Pemilihan database masih membuka `ConnectionDialog` sebagai modal di window pemilik, bukan form child terpisah.

Status W01: **belum lulus QA 1:1**. Posisi dan ukuran child cocok sebelum koreksi; UI hasil koreksi masih perlu screenshot/runtime ulang.

Untuk W02, memilih provider dari picker kini meminta backend membuka child window form berukuran target 530×500, dimiliki window yang membuka picker. Form memakai ulang validasi dan field `ConnectionDialog`, dengan title row dan tombol close dalam window itu. Save mengirim refresh ke daftar pemilik; Connect merutekan profile ke window pemilik. Perubahan ini baru di source dan belum punya screenshot runtime. Edit profile dan entry point form lain belum diarahkan ke child window, jadi cakupan W02 masih parsial.

## Audit ulang runtime — 30 November 2026

Kesimpulan: **tidak, UI belum 1:1**. Pengukuran HWND menunjukkan ukuran dan posisi W01 cocok, tetapi screenshot sebelum koreksi memperlihatkan titlebar sistem dan border semua tile pada Tabler; TablePlus tidak menampilkan titlebar atau border pada tile yang tidak dipilih. Baris ketiga Tabler juga terpotong. Source telah dikoreksi untuk titlebar dan tile, tetapi build setelah koreksi belum bisa difoto.

| Pemeriksaan | Bukti runtime | Hasil |
| --- | --- | --- |
| W01 window/owner | TablePlus child `ConnectionListWindow`: `rect=58,27,764,490`, owner `rect=60,4,760,536`. Tabler sebelum koreksi: child `rect=1038,484,764,490`, owner `rect=1039,460,762,538`. | **Cocok**: keduanya 764×490 dan tepat di tengah owner masing-masing. |
| W01 provider | Pohon aksesibilitas TablePlus dan Tabler sama-sama memuat 20 provider dalam urutan yang sama. Badge inisial, warna, label, pencarian, dan teks footer juga cocok pada screenshot. | **Cocok sebagian**: border tile, jarak/layout, dan clipping berbeda sebelum koreksi. |
| W01 titlebar | Screenshot Tabler sebelum koreksi menunjukkan titlebar `ConnectionListWindow` beserta tombol sistem; TablePlus picker tidak menampilkan titlebar/tombol itu. | **Berbeda** sebelum koreksi; source sekarang mematikan dekorasi Windows, perlu rekam ulang. |
| Tema W01 | TablePlus sedang dark, Tabler sedang light. | **Tidak sebanding untuk warna permukaan**; screenshot ini tidak membuktikan kesetaraan tema. |
| W02 form | TablePlus membuka child berjudul `MySQL`, `rect=175,3,530,500`, owner Welcome; screenshot form menunjukkan form di window tersendiri. | Pada source saat rekaman, Tabler masih membuka `ConnectionDialog` modal. Follow-up source kini membuka form baru di native child 530×500 dari picker; **belum diverifikasi di runtime**. Edit profile dan entry point lain masih modal. |

Bukti baru: [Tabler W01 sebelum koreksi source](evidence/runtime-2026-11-30-W01-tabler-picker.png), [TablePlus W01](evidence/runtime-2026-11-30-W01-tableplus-picker.png), [TablePlus W02 MySQL form](evidence/runtime-2026-11-30-W02-tableplus-mysql-form.png). File lama `W02-tableplus-form.png` hitam; `W02-tableplus-windows-form.txt` byte-identik dengan daftar window W01. File screenshot post-correction `runtime-2026-11-30-W01-tabler-before-after-patch.png` juga hitam dan tidak dipakai sebagai bukti. Ketiganya bukan bukti visual yang valid untuk hasil post-correction.

Build debug yang binary-nya terlihat diperbarui hanya mencakup koreksi W01 sebelumnya (`tabler.exe` bertanggal 20:00:51); source W02 follow-up lebih baru dan belum terbukti masuk ke binary. Sesi layar gagal menangkap screenshot (Orca `screenshot_failed`, GDI `CopyFromScreen`: `The handle is invalid`, dan Windows tidak menerima `SetForegroundWindow`). Karena itu source W02 yang baru dibuat **belum diverifikasi atau dijalankan di runtime**. Tidak ada video; screenshot post-correction yang hitam tidak dipakai sebagai bukti. `pnpm exec tsc --noEmit`, `pnpm exec eslint` (0 error, 1 warning Fast Refresh), `cargo fmt --check`, dan `git diff --check` lulus. `cargo check` berhenti pada dependency `openssl-sys` karena Perl tidak memiliki modul `Locale::Maketext::Simple`, sebelum crate Tabler dikompilasi. Suite test tidak dijalankan.

## Recheck setelah perubahan source — 30 November 2026

Kesimpulan tetap: **belum bisa dinyatakan 1:1**. Pada recheck ini Tabler dijalankan dari `src-tauri/target/debug/tabler.exe` yang masih bertanggal 20:00:51, sedangkan perubahan source native terakhir lebih baru. Renderer di window itu memuat Vite `http://localhost:1420/`, jadi pemeriksaan ini memberi bukti terbatas untuk renderer W01, bukan untuk konfigurasi window native atau command Rust terbaru.

- **Geometri W01:** daftar HWND kembali menunjukkan picker TablePlus `764×490`, terpusat pada owner `760×536`; picker Tabler pada binary lama juga `764×490`, terpusat pada owner `762×538`. Posisi relatif terhadap owner cocok.
- **Konten W01:** accessibility tree kedua aplikasi memuat 20 provider dalam urutan yang sama. Pada renderer Tabler yang sedang berjalan, border tile yang tidak dipilih sudah hilang dan baris ketiga tidak tampak terpotong. Capture tidak disimpan karena screenshot owner ikut memperlihatkan nama profile yang tersimpan.
- **Dekorasi W01:** binary lama masih menampilkan titlebar native. Ini tidak memvalidasi atau membantah `decorations=false` pada source terbaru, sebab konfigurasi tersebut belum masuk ke executable yang diuji.
- **W02:** form child terbaru tidak dijalankan. Source Rust belum lolos kompilasi; `cargo check` berhenti di `openssl-sys` karena Perl tidak memiliki modul `Locale::Maketext::Simple`, sebelum crate Tabler dikompilasi.

Karena itu statusnya: **W01 renderer membaik dan geometri terukur cocok; titlebar dari source terbaru belum diverifikasi; W02 belum terverifikasi; parity seluruh UI belum terbukti.** Tidak ada screenshot recheck yang disimpan dan tidak ada video.

## Perbaikan dan verifikasi runtime — 30 November 2026

Bagian ini menggantikan status verifikasi yang lebih lama di atas untuk W01 dan W02.

- **W01 picker:** build berjalan membuka picker tanpa titlebar sistem; HWND `ConnectionListWindow` berukuran `764×490` dan tepat di tengah owner `762×538` (`x=388,y=184`, owner `x=389,y=160`). Runtime screenshot menunjukkan 20 provider dalam urutan 7/7/6, selected tile saja yang berborder, dan ketiga baris terlihat penuh. Screenshot: [Tabler picker setelah perbaikan](evidence/runtime-2026-11-30-W01-tabler-picker-fixed.png). TablePlus pembanding berada dalam tema dark, sedangkan Tabler tema light, jadi warna permukaan belum sebanding.
- **W02 form MySQL:** memilih MySQL dari picker membuka child native secara otomatis tanpa `ShowWindow` manual. Ukuran luar `530×500`, terpusat pada Welcome di `x=505,y=179`. Source merapikan field ke panel, memperlebar Host/IP, menyejajarkan Other options dengan User, mengecilkan password storage selector, dan menyembunyikan Group/Driver di Advanced. Screenshot: [Tabler form MySQL setelah perbaikan](evidence/runtime-2026-11-30-W02-tabler-mysql-form-fixed.png). Form ditutup tanpa menyimpan, mengetes, atau menghubungkan profil.
- **Sisa gap W02:** TablePlus mempunyai field `SNI Routing` dan pilihan TLS 1.1/1.2 yang belum didukung model profil/driver Tabler. Import TablePlus masih memberi catatan bahwa SNI tidak dipakai. Keduanya sengaja tidak ditampilkan sebagai kontrol palsu yang tidak berpengaruh pada koneksi. Status warna, tag, pemilihan host/socket, Bootstrap commands, SSL mode/keys, SSH, dan aksi Save/Test/Connect sudah ada, tetapi tiap perilaku belum diuji penuh.
- **Batas parity:** Tabler masih menggunakan tema light sementara TablePlus menggunakan dark; seluruh gaya warna karena itu belum dinyatakan 1:1. Edit profile dan entry point koneksi lain, serta alur W03–W12, belum diaudit ulang.
- **Pengecekan source:** `pnpm exec tsc --noEmit` lulus; ESLint 0 error dengan 1 warning Fast Refresh yang telah ada di `ConnectionDialog.tsx:557`; `cargo fmt --check` dan `git diff --check` lulus. Build debug Windows menjalankan source `windows.rs` yang memuat fallback show/focus pada PageLoad Finished. Tidak ada suite test atau video.
