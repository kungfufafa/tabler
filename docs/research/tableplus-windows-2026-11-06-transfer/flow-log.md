# TablePlus Windows — flow Export dan detail pendukung

Observasi langsung: 6 November 2026, Asia/Jakarta. TablePlus Windows 27.2.0 (412), free trial, dark theme; koneksi SQLite lokal TABLER SAMPLE, SQLite 3.51.1. Melanjutkan [rekaman navigasi dan editing](../tableplus-windows-2026-11-06/behavior-log.md).

Tujuan: acuan perilaku untuk pengembangan Tabler. Ini rekaman langkah dan screenshot aplikasi asli, bukan video, dokumentasi vendor, atau klaim parity. Workspace tidak mengekspos accessibility tree; hasil dinilai dari screenshot. Ukuran jendela berubah antara maximized dan restored saat beberapa dialog digunakan; koordinat bukan kontrak UI.

Status **UI teramati** berarti kontrol dan transisi benar-benar dibuka. **Sampai picker** berarti dialog tujuan/sumber dibuka lalu dibatalkan. **Terhalang trial** berarti ada bukti pesan lisensi. Tidak ada ekspor berkas, import data, perubahan nilai, perubahan schema, pembelian, ataupun koneksi production yang dijalankan pada sesi ini.

## Peta jalur

```text
Sidebar → klik kanan users → Export
  ├─ Export Tables… → daftar objek + format + opsi + nama → Export… → pilih folder
  └─ Export this Table with Column Selection…
       → daftar nama field + format + opsi + nama → Export… [belum dilanjutkan]

Grid tabel → klik kanan sel
  ├─ Export current page… → Export result → field + format + opsi + nama
  ├─ Copy Rows As → format clipboard
  ├─ Copy Selected Cells / Copy Selected Cells As
  └─ Import → From CSV… / From JSON… / From SQL dump…
                └─ From JSON… → pemilih berkas JSON → Cancel

SQL Query → hasil SELECT yang sudah ada → Export…
  → Export result → field + format + opsi + nama

Filters → bar filter → Export → pesan pembatasan Advanced Filter pada free trial → No

Pilih sel → Details → field value / menu nilai
                    └─ pilih beberapa baris → Multiple values
Pilih sel → Ctrl+Enter → Quick Look Editor → Escape
Columns → Columns to Show… → Add a column → kandidat field → Apply [tidak dijalankan]
Pagination gear → Limit + Offset → Go [tidak dijalankan]
```

## 1. Export Tables

**Flow:** sidebar, klik kanan users → Export → Export Tables… (menu menampilkan Ctrl+Shift+E).

Dialog berjudul Export. Daftar di kiri memuat database, tabel dan view; users tercentang saat dialog dibuka. Nama berkas awal `users`. Format di kanan: CSV, JSON, SQL, EXCEL. Tombol Customize mengatur pola nama. Tombol Export… pada CSV membuka **Browse For Folder**, bukan langsung menulis berkas dan bukan Save As untuk satu file. Cancel pada picker kembali ke konfigurasi Export; Cancel berikutnya kembali ke workspace.

**Status:** sampai picker. Belum memverifikasi file yang dihasilkan, jumlah baris ekspor, penanganan beberapa tabel, overwrite, progress, error atau cancellation saat transfer berlangsung.

| Format | Opsi yang terlihat pada sesi ini                                                                                                                                                                          | Batas bukti                                                                                                                                                        |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CSV    | Convert NULL to EMPTY: tercentang; Convert line break to space: tidak tercentang; Put field names in the first row: tercentang; Delimiter: koma; Quote: Quote if needed; Line break: `\n`; Decimal: titik | Nilai UI sesi ini, bukan klaim default instalasi baru. Daftar delimiter dibuka: koma, titik koma, Tab, Custom…. Daftar Quote, Line break dan Decimal belum dibuka. |
| JSON   | Pesan Export content as JSON; kontrol nama berkas dan tabel tetap ada                                                                                                                                     | Struktur JSON, tipe nilai dan encoding output belum diuji.                                                                                                         |
| SQL    | Daftar objek menambahkan checkbox Structure / Drop / Data. Pada users ketiganya terlihat tercentang; Compress the file using Gzip tercentang                                                              | Ada peringatan tidak semua fitur database didukung dan saran File → Backup untuk kompatibilitas penuh. Tidak ada dump yang dibuat.                                 |
| EXCEL  | Pesan Export data as Excel; kontrol tabel dan nama tetap ada                                                                                                                                              | Ekstensi, workbook, tipe sel dan batas baris output belum diverifikasi.                                                                                            |

### Customize file name

Klik Customize membuka Customize file name: preview `users`, area Patterns berisi token table name. Available patterns menampilkan connection name, database name, schema name, table name, tag, year, month, month pretty, day, hour, minute, second, underscore, slash, dan space. Ada tombol OK. Dialog ditutup dengan X tanpa mengubah pola.

Bukti: [01 menu tabel](screenshots/01-table-context.jpeg), [02 submenu](screenshots/02-export-submenu.jpeg), [03 CSV](screenshots/03-export-tables-dialog.jpeg), [04 delimiter](screenshots/04-csv-delimiters.jpeg), [05 JSON](screenshots/05-json-options.jpeg), [06 SQL](screenshots/06-sql-options.jpeg), [07 Excel](screenshots/07-excel-options.jpeg), [08 pola nama](screenshots/08-filename-customization.jpeg), [09 picker folder](screenshots/09-export-folder-picker.jpeg).

## 2. Export tabel dengan pemilihan field

**Flow:** sidebar, klik kanan users → Export → Export this Table with Column Selection… → dialog Export users.

- File name awal `users`, dengan Customize.
- Area Select fields to export memiliki petunjuk dipisahkan koma dan tanpa spasi; placeholder Export all fields…. Ini input nama field, bukan daftar checkbox pada layar yang diamati.
- Format CSV / JSON / SQL / EXCEL.
- CSV menampilkan opsi NULL, line break, header, delimiter, quote dan decimal yang sama seperti jalur pertama.
- SQL menampilkan Drop table if exists (tidak tercentang), Include table structure (tercentang), Include table content (tercentang), Compress the file using Gzip (tercentang).
- Peringatan kompatibilitas mengarahkan ke File → Backup.
- Cancel mengembalikan workspace. Tidak memasukkan field atau menekan Export pada jalur ini.

**Penting:** checkbox SQL pada jalur ini tidak sama dengan state Structure / Drop / Data yang terlihat pada dialog Export Tables. Simpan sebagai dua observasi terpisah; jangan menyimpulkan default global dari salah satunya.

Bukti: [10 pemilihan field](screenshots/10-export-column-selection.jpeg), [11 SQL tabel](screenshots/11-column-export-sql.jpeg).

## 3. Export hasil query

**Prasyarat:** tab SQL Query sudah memiliki hasil SELECT dari sesi sebelumnya: 10 baris dengan field id, name, role. Query tidak dijalankan ulang pada sesi ini.

**Flow:** SQL Query → footer hasil → Export… → Export result.

- Nama awal `result_1` dan tombol Customize.
- Select fields to export: dipisahkan koma tanpa spasi; placeholder Export all fields….
- CSV / JSON / SQL / EXCEL.
- CSV menampilkan opsi yang sama seperti dialog hasil tabel.
- Tab SQL hanya menyebut Export content as insert statements dan checkbox Gzip tercentang. Tidak menampilkan Include table structure atau Drop table if exists seperti ekspor tabel.
- Cancel kembali ke hasil query yang sudah ada.

**Status:** UI teramati, file belum dibuat. Nama tabel tujuan dalam INSERT, cakupan selected rows, format nilai dan validitas SQL output belum diuji.

Bukti: [12 hasil query ke CSV](screenshots/12-export-query-results.jpeg), [13 hasil query ke SQL](screenshots/13-query-export-sql.jpeg).

## 4. Export current page dari grid

**Flow:** users Data → klik kanan sel → Export current page… → Export result.

Dialog bernama Export result meskipun sumbernya grid tabel. Nama awal `users`; ada pemilihan field dan empat format. CSV memiliki kontrol NULL/header/delimiter/quote/line break/decimal. Ini entry point khusus halaman saat ini; jangan menyamakan dengan seluruh tabel atau hanya selection.

**Status:** UI teramati. Karena file tidak dibuat, batas cakupan datanya mengikuti label perintah, belum diverifikasi lewat isi output.

Bukti: [14 menu grid](screenshots/14-grid-context-menu.jpeg), [15 ekspor halaman](screenshots/15-export-current-page.jpeg).

## 5. Copy sebagai transfer cepat

**Flow:** pilih sel/baris → klik kanan → Copy Rows As → submenu.

Format yang benar-benar terlihat: Plain Text, JSON, Markdown Table, TSV, TSV with Header, CSV, CSV with Header, INSERT Statement. Menu induk juga menyediakan Copy Rows (Ctrl+C), Copy Selected Cells (Ctrl+Shift+C), Copy Selected Cells As, dan Copy All Column Values. Cabang Copy Selected Cells As tidak dibuka, jadi jangan mengasumsikan daftarnya identik dengan Copy Rows As.

**Status:** menu teramati; tidak menulis atau memeriksa clipboard. Escaping, NULL, nilai multiline, dan cakupan copy belum diuji.

Bukti: [16 format Copy Rows As](screenshots/16-copy-rows-formats.jpeg).

## 6. Import

**Flow yang diuji:** klik kanan sel grid → Import → From JSON… → dialog Open dengan filter JSON files (`*.json`) → Cancel → kembali ke grid.

Submenu juga menyediakan From CSV… dan From SQL dump…. Tidak memilih berkas, sehingga preview, field mapping, penanganan duplikat, validasi tipe, transaksi, progress, error dan hasil import **belum diketahui dari sesi ini**. Jalur import pada sidebar juga terlihat pada menu tabel, tetapi yang dibuka sampai picker adalah jalur grid.

Bukti: [17 jenis sumber](screenshots/17-import-sources.jpeg), [18 picker JSON](screenshots/18-import-json-file-picker.jpeg).

## 7. Details dan Quick Look

### Nilai satu baris

Klik sel users id=7 menampilkan form Details di kanan: nama field, tipe dan nilai. Tampilan boolean di grid berupa TRUE, sedangkan Details menampilkan `1`. Tiap field memiliki dropdown aksi. Pada field email dropdown menampilkan NULL, DEFAULT, EMPTY, PRETTIFY, MINIFY. Menu ditutup dengan Escape, tidak memilih aksi.

Bukti: [19 field Details](screenshots/19-details-field-actions.jpeg), [menu lengkap yang keluar dari batas jendela](screenshots/19-details-field-actions-popup-1.jpeg).

### Beberapa baris

Klik name pada id=7 lalu Shift+Down memperluas selection ke id=8. Details menampilkan Multiple values pada field yang terlihat. Tidak mengubah nilai dan tidak menyimpulkan bagaimana nilai bersama pada field identik akan ditampilkan.

Bukti: [27 multiselection](screenshots/27-details-multiple-rows.jpeg).

### Opsi pencarian Details

Di kanan Search for field terdapat menu: Matching strategy (submenu), Enable LLM Chat, Auto focus field. Dua opsi terakhir terlihat tercentang pada sesi ini. Hanya membaca menu, tidak mengubahnya atau mengirim apa pun ke AI. Daftar Matching strategy belum dibuka.

Bukti: [28 panel](screenshots/28-details-field-filter.jpeg), [menu lengkap](screenshots/28-details-field-filter-popup-1.jpeg).

### Quick Look

Pilih sel email → Ctrl+Enter → editor besar dengan isi `grace@example.com`, nomor baris, status Line 1 / column 18 / location 17 dan tombol Open in Window. Escape menutup editor. Tidak mengedit, menyimpan, atau menguji Open in Window. Setelah ditutup, capture memperlihatkan No row selected; penyebab reset selection/fokus ini belum diisolasi dari perilaku dialog/window pada sesi automation, sehingga tidak dianggap kontrak yang harus ditiru.

Bukti: [20 workspace](screenshots/20-quick-look.jpeg), [editor popup](screenshots/20-quick-look-popup-1.jpeg).

## 8. Columns dan pagination

**Columns:** footer → Columns → menu Columns to Show…, Jump to Column… (Ctrl+L), Search and Replace Within Table….

Columns to Show… membuka popover berisi dropdown Add a column, area daftar, Clear, Apply. Dropdown memuat All columns dan field seperti id, email, name, nickname, role, is_active, balance, big_id, uid, settings, tags, avatar, bio. Tidak memilih kandidat atau menekan Apply. Menutup popover dengan klik di luar. Ini konfigurasi tampilan, berbeda dengan daftar field di Export.

**Pagination:** gear footer membuka Limit (300 pada sesi ini), Offset (0), dan Go. Tidak mengubah atau menjalankan Go. Label users menunjukkan 1–61 of 61 rows. Tidak mengasumsikan nilai 300 adalah default instalasi baru.

Bukti: [21 menu Columns](screenshots/21-column-visibility.jpeg), [22 popover](screenshots/22-columns-to-show.jpeg), [23 kandidat](screenshots/23-column-candidates.jpeg), [24 pagination](screenshots/24-pagination-options.jpeg).

## 9. Export dari filter bar dan batas trial

**Flow:** footer Filters → bar filter terbuka dengan draft Raw SQL `role = 'admin'` yang sudah ada dari sesi terdahulu → Export.

Bar menampilkan enable checkbox, pemilih Raw SQL, input, Apply, minus/plus, Export, SQL, Clear, Apply All. Menekan Export menghasilkan pesan: advanced filter tidak tersedia pada free trial dan menawarkan pembelian lisensi. Memilih No menutup pesan. Tidak melanjutkan pembelian atau melewati batas lisensi.

**Status:** terhalang trial. Belum diketahui dari observasi ini apakah output menggunakan draft filter, applied filter, seluruh hasil, atau halaman tertentu. Export Tables / current page / query result tetap dapat membuka konfigurasi tanpa pesan tersebut.

Bukti: [25 bar filter](screenshots/25-filter-bar.jpeg), [26 pesan trial](screenshots/26-export-from-filter-bar.jpeg).

## Acuan implementasi dan pengujian Tabler

Ini daftar kontrak yang perlu diperiksa, bukan pernyataan bahwa Tabler belum mendukung semuanya.

1. Bedakan sumber export: objek tabel, tabel dengan field terpilih, halaman grid, hasil query, dan hasil filter. Tampilkan sumber dengan jelas sebelum memilih format.
2. Bedakan opsi SQL berdasarkan sumber: struktur/drop/content untuk tabel; INSERT hasil untuk result set.
3. Pertahankan konfigurasi saat pengguna membatalkan picker tujuan dan kembali ke dialog.
4. Pisahkan kolom yang terlihat di grid dari kolom yang diekspor.
5. Jelaskan transformasi NULL → EMPTY karena opsi ini dapat menghilangkan perbedaan makna pada output.
6. Sediakan nama berkas, preview pola nama, header, delimiter, quote, line break dan decimal pada alur yang sesuai.
7. Uji isi file, bukan hanya tombol dan dialog: jumlah baris per cakupan, selected fields, Unicode, CSV multiline/quotes, NULL/EMPTY, bigint/decimal, boolean, bytes, dan INSERT escaping.
8. Uji import dengan fixture terpisah: preview/mapping, invalid row, duplikat, transaksi dan hasil akhir; belum ada bukti end-to-end dari sesi ini.
9. Details perlu mendukung konteks single/multiple rows dan perbedaan bentuk display versus nilai edit.
10. Catat batas driver/lisensi sebelum menjanjikan alur yang tidak bisa diselesaikan.

## Inventaris dan keadaan akhir

Ada 28 tahap bukti bernomor. Beberapa tahap memiliki screenshot popup tambahan karena menu/editor melampaui batas jendela utama. Screenshot disimpan sebagai JPEG asli dari Computer Use.

Keadaan akhir: users Data terbuka, filter bar terlihat dengan draft lama, id=7–8 terseleksi, Details menampilkan Multiple values; tidak ada dialog terbuka. Tabs users, posts, SQL Query tetap ada. Tidak ada kode Tabler yang diubah untuk laporan ini.

Batas umum: hanya SQLite lokal dan versi Windows ini. Backup/restore, transfer server lain, ekspor/import end-to-end, isi clipboard, penyimpanan preferensi setelah restart, dan performa belum diverifikasi. Report 3 November memiliki tambahan menu Settings/diagram/history, tetapi bukan pengganti pengujian transfer aktual.
