# Laporan observasi TablePlus Windows

Tanggal: 3 November 2026 · TablePlus 27.2.0 (412) · Free trial · Tema Dark.

Laporan ini berdasarkan penelusuran langsung aplikasi yang terpasang, bukan dokumentasi pemasaran. Ada 28 tahap observasi dan 29 screenshot JPEG (termasuk satu potongan menu tambahan). Database untuk penelusuran workspace adalah SQLite lokal TABLER SAMPLE / sample.sqlite, engine 3.51.1. Tidak ada koneksi production yang dibuka.

## Temuan utama

- Flow utama: Welcome → pilih koneksi / buat koneksi → workspace → buka objek → Data / Structure / Index → SQL Query → hasil → ekspor / history.
- Layout workspace memakai sidebar objek, area kerja bertab dan inspector kanan. Pada screenshot 1280×752 sebelum rail diagram dibuka, sidebar kiri sekitar 200 px, panel kanan sekitar 201 px, area tengah sekitar 879 px; toolbar global sekitar 54 px. Angka perkiraan dari screenshot, bukan spesifikasi ukuran tetap.
- Pemilih provider menampilkan 20 jenis database, termasuk Cloudflare D1 dan LibSQL. Pada versi Windows yang diamati, badge masih berupa singkatan berwarna. Tabler dapat mempertahankan perilakunya sambil memakai logo dan kontras yang lebih jelas.
- Pembacaan tabel, inspector, metadata, DDL, diagram dan SELECT berhasil diamati. Query contoh menghasilkan 10 baris dan tercatat di History.
- Advanced Filter diblokir lisensi free trial. Ekspor dan import baru diperiksa sampai UI pilihan, belum diverifikasi end-to-end.

## Peta flow

```text
Welcome
├─ + → provider → form koneksi → [Over SSH] → Test / Save / Connect
└─ koneksi tersimpan → workspace
   ├─ Items → tabel → Data → pilih baris → Details
   │                 ├─ Filters → [batas free trial pada sesi ini]
   │                 └─ Structure / Index → DDL
   ├─ SQL → editor → Run Current → hasil → Export
   │                              └─ History
   ├─ Queries → saved queries
   ├─ klik kanan objek → Import / Export / Show diagram / aksi objek
   └─ menu utama → Settings → kategori preferensi
```

## Inventaris provider yang terlihat

MySQL, MariaDB, SQLite, DuckDB, Cassandra, Cockroach, Snowflake, PostgreSQL, Greenplum, Amazon Redshift, Microsoft SQL Server, Redis (Beta), MongoDB, DynamoDB, Elasticsearch, Vertica, ClickHouse, BigQuery, LibSQL, Cloudflare D1. Ini daftar pilihan UI pada build ini, bukan verifikasi konektivitas semua provider.

## Cara membaca bukti

Setiap tahap berikut memuat jalur navigasi, tata letak, dan status verifikasi. Screenshot asli dapat memuat nama profil/host yang sudah tersimpan pada Welcome; simpan laporan sebagai bahan internal sebelum membagikannya. Tanggal/jam yang tampil di History mengikuti aplikasi/host, sedangkan tanggal laporan mengikuti sesi pengguna.

## Detail layar dan fungsi

### 01. Welcome dan daftar koneksi

**Flow:** Cari profil lalu klik ganda untuk membuka; tombol + masuk ke pilihan provider.

**Layout dan fungsi:** Panel kiri berisi brand, versi, status free trial, Purchase, Activate, dan Sync database. Panel kanan berisi tombol tambah koneksi, grup, pencarian, dan daftar profil.

**Verifikasi:** Terlihat; koneksi SQLite sampel berhasil dibuka.

![Welcome dan daftar koneksi](screenshots/01-welcome.jpg)

### 02. Pemilih provider database

**Flow:** Welcome → + → pilih database → Create.

**Layout dan fungsi:** Dialog dengan pencarian di atas, grid 7 kolom pada dua baris pertama dan 6 pada baris ketiga. Nama database selalu ditampilkan di bawah badge. Footer: Cancel, Import Connection, New group, Create.

**Verifikasi:** 20 pilihan terlihat. Pada build Windows ini badge memakai singkatan berwarna, bukan logo vendor.

![Pemilih provider database](screenshots/02-provider-picker.jpg)

### 03. Form koneksi MySQL

**Flow:** Pilih MySQL → Create → lengkapi koneksi → Test atau Connect.

**Layout dan fungsi:** Identitas di bagian atas: Name, Status color, Tag. Area utama: Host/IP, Port, SNI Routing, User, Password, Database, Bootstrap commands, SSL/TLS dan sertifikat. Footer: Over SSH, Save, Test, Connect.

**Verifikasi:** Form kosong ditinjau; tidak membuat profil atau menguji server MySQL.

![Form koneksi MySQL](screenshots/03-mysql-connection.jpg)

### 04. Panel koneksi melalui SSH

**Flow:** Form koneksi → Over SSH → panel tambahan muncul.

**Layout dan fungsi:** Over SSH memperluas form ke bawah. Tampak Server, Port, User, Password, pilihan penyimpanan, Use SSH Key dan pemilih private key. Form menjadi lebih tinggi daripada tampilan awal.

**Verifikasi:** Panel ditampilkan saja; tidak mengaktifkan tunnel atau mengisi kredensial.

![Panel koneksi melalui SSH](screenshots/04-ssh-panel.jpg)

### 05. Workspace setelah koneksi terbuka

**Flow:** Welcome → klik ganda TABLER SAMPLE → tampilkan sidebar.

**Layout dan fungsi:** Toolbar global di atas; sidebar Items/Queries/History di kiri; area kerja di tengah; Details/Assistant di kanan. Sidebar dapat ditampilkan lewat tombol kiri atas.

**Verifikasi:** Koneksi lokal SQLite 3.51.1 berhasil. Area tengah kosong sebelum objek dibuka.

![Workspace setelah koneksi terbuka](screenshots/05-workspace.jpg)

### 06. Data grid tabel users

**Flow:** Items → klik ganda users → Data.

**Layout dan fungsi:** Sidebar objek tetap terlihat; tab users di bagian atas area tengah. Grid memiliki header kolom, nomor baris, nilai NULL yang dibedakan, scroll horizontal, dan footer Data/Structure/Index, + Row, jumlah baris, Filters, Columns.

**Verifikasi:** 61 baris terbaca. Tidak melakukan edit, insert, atau delete.

![Data grid tabel users](screenshots/06-data-grid.jpg)

### 07. Pemilihan sel dan inspector baris

**Flow:** Klik sel pada baris → periksa Details.

**Layout dan fungsi:** Baris aktif disorot biru; sel aktif dibingkai. Panel Details kanan berubah dari No row selected menjadi daftar field, tipe, dan nilainya. Nilai panjang/JSON menggunakan area lebih tinggi.

**Verifikasi:** Seleksi baris berhasil; data sampel terlihat, termasuk nilai besar dan JSON.

![Pemilihan sel dan inspector baris](screenshots/07-row-inspector.jpg)

### 08. Panel filter di atas grid

**Flow:** Data → Filters → masukkan kondisi.

**Layout dan fungsi:** Filters membuka strip di atas grid: toggle kondisi, mode Raw SQL, input kondisi, Apply, tambah/hapus kondisi; baris kedua menampilkan Export, SQL, Clear, Apply All.

**Verifikasi:** Panel terlihat. Percobaan kondisi dicatat pada tahap berikutnya.

![Panel filter di atas grid](screenshots/08-filter-panel.jpg)

### 09. Batas Advanced Filter pada free trial

**Flow:** Masukkan role = 'admin' → Enter → dialog lisensi.

**Layout dan fungsi:** Dialog Error menutupi grid dan menawarkan No/Yes untuk membeli lisensi. Pesan menyatakan Advanced Filter tidak dapat dipakai pada free trial.

**Verifikasi:** Filter tidak berhasil diterapkan. Pilih No; tidak membuka pembelian atau mencoba melewati batas lisensi.

![Batas Advanced Filter pada free trial](screenshots/09-filter-trial-limit.jpg)

### 10. Struktur kolom tabel

**Flow:** Tab tabel → Structure.

**Layout dan fungsi:** Header memuat Name, Primary dan pencarian kolom. Grid memuat column name, data type, is nullable, column default, foreign key. Footer menyediakan Data/Structure/Index, + Column, Triggers, DDL.

**Verifikasi:** Metadata users terbaca; perubahan skema tidak dijalankan.

![Struktur kolom tabel](screenshots/10-structure.jpg)

### 11. Daftar index

**Flow:** Tab tabel → Index.

**Layout dan fungsi:** Header identitas tabel tetap. Grid index memuat index name, is unique dan column name. Footer + Index, Triggers, DDL.

**Verifikasi:** Index unik email sqlite_autoindex_users_1 terlihat.

![Daftar index](screenshots/11-indexes.jpg)

### 12. DDL tabel

**Flow:** Structure/Index → DDL.

**Layout dan fungsi:** Dialog users - Info menampilkan CREATE TABLE dengan nomor baris dan syntax highlighting; tombol tutup di kanan atas.

**Verifikasi:** DDL terlihat, termasuk primary key, UNIQUE, CHECK, DEFAULT dan komentar; tidak dieksekusi ulang.

![DDL tabel](screenshots/12-ddl.jpg)

### 13. SQL editor kosong

**Flow:** Toolbar SQL → tab SQL Query.

**Layout dan fungsi:** SQL membuka tab kerja baru di sebelah tab tabel. Editor berada di atas panel hasil. Toolbar memuat posisi kursor, No limit, Beautify dan Run Current.

**Verifikasi:** Editor terbuka; tinggi awal editor pada sesi ini hanya sekitar satu baris. Ini kondisi layout yang diamati, bukan batas fitur.

![SQL editor kosong](screenshots/13-sql-editor.jpg)

### 14. SELECT dan hasil query

**Flow:** Tulis SELECT id, name, role FROM users WHERE role = 'admin' LIMIT 10; → Run Current.

**Layout dan fungsi:** Query berada di atas; hasil berbentuk grid di bawah. Footer Data, Message, Chart, waktu eksekusi, jumlah baris dan Export.

**Verifikasi:** Berhasil: 10 baris, waktu yang ditampilkan 70 ms pada pengambilan ini. Angka ini bukan benchmark.

![SELECT dan hasil query](screenshots/14-query-results.jpg)

### 15. Menu eksekusi dan penyimpanan SQL

**Flow:** Panah di sebelah Run Current → lihat opsi.

**Layout dan fungsi:** Menu Run menyediakan Run All, Run Current, Add to Queries, Save SQL As dan Default. Shortcut tercetak di sisi kanan.

**Verifikasi:** Terlihat: Ctrl+Shift+Enter untuk Run All; Ctrl+Enter untuk Run Current; Ctrl+Shift+S untuk Save SQL As. Hanya Run Current yang diuji.

![Menu eksekusi dan penyimpanan SQL](screenshots/15-run-options.jpg)

### 16. Dialog ekspor hasil query

**Flow:** Hasil query → Export → pilih format dan opsi.

**Layout dan fungsi:** Dialog berisi nama file, Customize, daftar field, tab CSV/JSON/SQL/EXCEL dan footer Cancel/Export. CSV menyediakan konversi NULL, line break, header, delimiter, quote, line break dan decimal.

**Verifikasi:** Dialog diperiksa lalu dibatalkan. Belum memverifikasi file hasil ekspor atau semua format.

![Dialog ekspor hasil query](screenshots/16-export-result.jpg)

### 17. Riwayat SQL

**Flow:** Sidebar → History setelah menjalankan query.

**Layout dan fungsi:** Tab History mengganti isi sidebar dengan pencarian, grup tanggal dan potongan query. Area editor dan hasil tetap terlihat.

**Verifikasi:** Query SELECT sesi ini tercatat dalam grup tanggal.

![Riwayat SQL](screenshots/17-history.jpg)

### 18. Daftar saved queries

**Flow:** Sidebar → Queries; jalur Add to Queries juga terlihat di menu Run.

**Layout dan fungsi:** Tab Queries menggunakan sidebar yang sama. Pencarian di atas; saat kosong muncul petunjuk klik kanan untuk menambah query.

**Verifikasi:** Daftar kosong terlihat; tidak menyimpan query baru.

![Daftar saved queries](screenshots/18-saved-queries.jpg)

### 19. Menu utama aplikasi

**Flow:** Tombol titik tiga di toolbar kiri atas.

**Layout dan fungsi:** Menu vertikal berisi File, Edit, View, Tools, Connection, Plugins, Navigate, Language, Settings, Help. Submenu ditandai panah.

**Verifikasi:** Menu terlihat; Settings dibuka lewat menu ini.

![Menu utama aplikasi](screenshots/19-main-menu.jpg)

### 20. Settings — General

**Flow:** Menu utama → Settings → General.

**Layout dan fungsi:** Jendela preferensi memakai navigasi kategori di kiri dan konten di kanan. General memuat Language, Tab Mode serta default CSV.

**Verifikasi:** Terlihat Tab Mode Always open items in new tabs. Tidak mengganti preferensi.

![Settings — General](screenshots/20-settings-general.jpg)

### 21. Settings — Table

**Flow:** Settings → Table.

**Layout dan fungsi:** Kelompok Data Rendering memuat auto-hide scrollers, nomor baris tabel/hasil query dan ambang estimasi count. Kelompok Export memuat opsi membuka folder hasil.

**Verifikasi:** Nilai ambang yang terlihat 1.000.000 baris; perilaku pada tabel besar tidak diuji.

![Settings — Table](screenshots/21-settings-table.jpg)

### 22. Settings — Editor

**Flow:** Settings → Editor.

**Layout dan fungsi:** Kelompok SQL Editor, Indentation dan Query params. Opsi mencakup autosave, uppercase keywords, suggestions, prefix schema, spaces/tabs, gaya indentasi dan format variabel.

**Verifikasi:** Pengaturan terlihat; tidak mengubah nilai atau menguji parameter query.

![Settings — Editor](screenshots/22-settings-editor.jpg)

### 23. Settings — Fonts & Themes

**Flow:** Settings → Fonts & Themes.

**Layout dan fungsi:** Subtab SQL Editor/Data Table/Application. Bagian atas font dan preview; bagian bawah daftar tema dan warna token syntax. Ada Add theme dan Restore Defaults.

**Verifikasi:** Auto, Light, Dark dan tema bawaan terlihat. Tema aktif Dark; tidak mengganti tema.

![Settings — Fonts & Themes](screenshots/23-settings-themes.jpg)

### 24. Settings — Keymap

**Flow:** Settings → Keymap.

**Layout dan fungsi:** Daftar shortcut dikelompokkan menjadi Navigate, Table grid dan SQL Editor. Setiap baris memuat aksi, Reset dan shortcut; area konten dapat discroll.

**Verifikasi:** Shortcut dapat dikonfigurasi menurut petunjuk UI; tidak diremap pada sesi ini.

![Settings — Keymap](screenshots/24-settings-keymap.jpg)

### 25. Menu konteks objek tabel

**Flow:** Items → klik kanan tabel.

**Layout dan fungsi:** Klik kanan users menampilkan Open in new tab, Open structure, Item overview, Show diagram, Copy name, Pin to top, Export, Import, New, Copy Script As, Clone, Truncate, Delete.

**Verifikasi:** Menu terlihat. Aksi destruktif dan clone tidak dijalankan.

![Menu konteks objek tabel](screenshots/25-table-actions.jpg)

### 26. Pilihan import tabel

**Flow:** Klik kanan tabel → Import.

**Layout dan fungsi:** Submenu Import tampil di sisi menu konteks dengan From CSV, From JSON dan From SQL dump.

**Verifikasi:** Hanya pilihan sumber terlihat. Pemilihan berkas, mapping dan penulisan data belum diuji.

![Pilihan import tabel](screenshots/26-import-options.jpg)

### 27. Diagram tabel dan foreign key

**Flow:** Klik kanan users → Show diagram.

**Layout dan fungsi:** Canvas besar menampilkan kartu tabel berisi kolom dan tipe; garis panah menghubungkan relasi. Toolbar menyediakan arrange, add, refresh, zoom dan search tables. Rail workspace muncul di sisi kiri.

**Verifikasi:** Diagram terlihat: post_tags → posts, post_tags → tags, posts → users. Tidak mengubah hubungan atau menyimpan perubahan skema.

![Diagram tabel dan foreign key](screenshots/27-relationship-diagram.jpg)

### 28. Panel Assistant

**Flow:** Panel kanan → Assistant.

**Layout dan fungsi:** Tab Assistant mengganti panel Details di sisi kanan. Composer berada di bawah dengan Auto, Ask anything, pemilih provider OpenAI dan model gpt 4o yang terlihat.

**Verifikasi:** Hanya layout ditinjau; tidak mengirim prompt atau data ke layanan AI.

![Panel Assistant](screenshots/28-assistant.jpg)

## Implikasi untuk rancangan Tabler

Ini rekomendasi desain dari observasi, bukan hasil audit gap kode Tabler.

1. Pertahankan hierarki konteks: identitas koneksi selalu terlihat, objek di kiri, pekerjaan di tengah, detail baris di kanan.
2. Gunakan logo vendor bersama nama lengkap di pemilih provider. Jangan hanya mengandalkan warna atau singkatan untuk identifikasi.
3. Sediakan akses Data / Structure / Index yang konsisten tanpa memindahkan konteks objek. Akses DDL dekat metadata tabel.
4. Bedakan state belum memilih objek, belum memilih baris, daftar query kosong, hasil sukses dan fitur terkunci.
5. Pertahankan jalur keyboard yang terlihat di menu; Run Current dan Run All perlu dibedakan jelas.
6. Pastikan editor tidak terlipat menjadi satu baris secara tidak sengaja; gunakan tinggi minimum dan splitter yang mudah dikenali.
7. Tampilkan pembatasan lisensi atau kemampuan driver sebelum pengguna menyusun konfigurasi panjang.
8. Pakai daftar pemeriksaan transfer terpisah: pilihan format UI belum membuktikan file ekspor atau mapping import benar.

## Cakupan dan batas penelusuran

Teruji langsung: membuka koneksi SQLite sampel, membaca tabel users, seleksi dan inspector, menampilkan struktur/index/DDL, menjalankan SELECT, memeriksa History, membuka diagram.

UI ditinjau: formulir MySQL dan SSH, menu eksekusi, ekspor hasil, saved queries kosong, menu utama, lima kategori Settings, aksi objek, pilihan import, Assistant.

Belum diuji: PostgreSQL/MySQL/server remote dan provider lain; tunnel nyata; penyimpanan kredensial; write/staging/commit/rollback; perubahan DDL; create/clone/truncate/drop; import sampai selesai; berkas ekspor sampai selesai; scheduled backup/restore/sync; plugin; AI/MCP; konfigurasi keamanan; light theme dan semua shortcut. Tidak ada klaim cakupan seluruh fitur TablePlus atau kesetaraan versi macOS.

Perubahan sesi: membuka panel/tab dan ukuran jendela, satu query SELECT lokal yang masuk History, serta input filter sementara yang gagal diterapkan akibat lisensi. Tidak ada SQL penulisan atau pembelian yang dilakukan.

## Berkas pendamping

- report.html — laporan visual offline dengan navigasi/filter tahap dan screenshot yang dapat dibuka penuh.
- observations.json — manifest observasi agar mudah diperbarui.
- screenshots/ — bukti JPEG asli; nama bernomor mengikuti alur laporan.
