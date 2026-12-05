# Matriks QA nyata: window, dialog dan panel Windows

Dokumen kerja untuk membandingkan interaksi TablePlus dengan Tabler pada Windows. **Belum ada hasil perbandingan berpasangan yang dinyatakan lulus dalam matriks ini.** Status `BELUM DIUJI` berarti skenario itu belum dilaksanakan dan didokumentasikan untuk kedua aplikasi dengan kondisi yang sebanding. Observasi lama menjadi petunjuk, bukan hasil uji baru. Kesesuaian menyeluruh baru dapat diklaim setelah semua skenario yang relevan diuji, perbedaan dinilai, dan bukti tersimpan.

## Dasar dan batas bukti

- [Audit 30 November 2026](window-dialog-audit-2026-11-30.md) mencatat pemilih koneksi, form MySQL, Export Tables, dan Customize file name TablePlus sebagai window terpisah; Export juga diseret melewati batas workspace. Modalitas, owner, fokus, dan taskbar belum dibuktikan hanya oleh observasi itu. Screenshot sesi 30 November tidak tersimpan; gambar historis yang ditautkan audit bukan rekaman baru.
- [Inventaris dialog Tabler](tabler-dialog-inventory-2026-11-30.md) mencatat 79 titik JSX pada checkout yang dicantumkan di sana. Ini bukan 79 flow unik dan tidak mencakup seluruh popover atau window native. Inventaris source dan [metadata executable](tableplus-windows-metadata-2026-11-30/README.md) membantu menemukan kandidat uji; keduanya tidak membuktikan perilaku runtime.
- [Reproduksi Quick Look](quicklook-viewport-repro-2026-11-30.md) adalah uji komponen jsdom, bukan bukti desktop atau hasil build saat ini.

### Status source setelah observasi historis

Pada working tree saat matriks ini diperbarui, `src/App.tsx` merutekan window `connection-picker` ke `ConnectionPickerWindow`, dan `src-tauri/src/windows.rs` membuat child window `ConnectionListWindow` yang dimiliki workspace. Implementasi ini berbeda dari runtime Tabler lama pada [run log sesi B](tabler-ui-audit-2026-11-30/runlog-2026-11-30-b.md), saat picker masih berada di webview Welcome dan terpotong. Ini temuan source, bukan bukti runtime saat ini. Baris W01 tetap `BELUM DIUJI` untuk working tree/build sekarang sampai urutan tindakan yang sama dijalankan dan direkam di TablePlus serta Tabler; bukti historis tidak boleh dianggap sebagai verifikasi implementasi baru.

## Pengamatan runtime Tabler sesi ini

Tabler dijalankan dalam mode development dari HEAD `9df7e04` dengan perubahan working tree; fixture SQLite yang sama dibuka pada tabel `users` dengan 61 baris ([tangkapan tabel](windows-dialog-real-qa-2026-11-30/tabler-users.jpg)). [Tangkapan Quick Look](windows-dialog-real-qa-2026-11-30/tabler-quicklook-modal.jpg) menunjukkan tampilan awal pada sel email baris pertama dengan tombol Detach; gambar itu bukan rekaman mode detached. Tombol Export untuk satu tabel teramati menampilkan dialog di dalam webview workspace; tidak terlihat window OS terpisah. Quick Look dalam mode detached juga teramati di dalam window OS workspace yang sama, tetapi screenshot mode tersebut tidak tersimpan. Upaya menyeret untuk mengubah ukuran window tidak mengubah ukuran; upaya ini tidak menghasilkan kesimpulan tentang perilaku resize.

Target tangkapan **instance TablePlus lama** tampak putih atau tidak tersedia. Pada instance TablePlus 27.2 baru, fixture SQLite nyata yang sama berhasil dibuka dan tabel `users` menampilkan `1–61/61` ([tangkapan tabel](windows-dialog-real-qa-2026-11-30/tableplus-users.jpg)). Pada sel email baris pertama, `Ctrl+Enter` membuka Quick Look dan tombol **Open in Window** terlihat ([tangkapan 0](windows-dialog-real-qa-2026-11-30/tableplus-quicklook-0.jpg), [tangkapan 1](windows-dialog-real-qa-2026-11-30/tableplus-quicklook-1.jpg)). Klik tombol itu gagal karena titik target tertutup window ChatGPT meskipun TablePlus telah diaktifkan kembali; tindakan detach dan perilakunya karenanya **belum diamati**.

Pada Tabler dev HEAD `9df7e04` dengan perubahan working tree, form New PostgreSQL diberi draft nama `QA`. `Alt+F4` menampilkan **Discard 1 pending change?**; Cancel mengembalikan form dengan nilai draft tetap ada. Selanjutnya Escape dan Discard membuang draft QA. Screenshot alur ini hanya tampil di tool dan tidak tersimpan. Ini observasi Tabler saja, belum merupakan perbandingan terhadap TablePlus.

### Observasi TablePlus saja (2026-12-05)

TablePlus 27.2.0 (412) membuka fixture SQLite lokal yang sama. Menu konteks `users` menampilkan urutan Open in new tab, Open structure, Item overview, Show diagram, Copy name, Pin to top, Export, Import, New, Copy Script As, Clone, Truncate, Delete. Submenu Export memuat Export Tables… (Ctrl+Shift+E) dan Export this Table with Column Selection…; submenu Import memuat From CSV…, From JSON…, From SQL dump…. Urutan dan label Export / Import ini cocok dengan model `tableMenu` di Tabler; ini belum membuktikan runtime Tabler atau isi submenu New / Copy Script As.

Pada sel email pertama, Ctrl+Enter membuka Quick Look dengan tombol Open in Window. Daftar window hanya mengembalikan workspace; tombol itu tidak berhasil diaktifkan, jadi perilaku window terpisah tetap belum diamati. Tombol ekspor di toolbar menampilkan pesan batas free trial karena filter lanjutan masih terisi; ekspor tidak dijalankan dan tidak ada file keluaran. Screenshot sesi ini hanya tampil di tool dan tidak tersimpan, sehingga catatan ini bukan hasil perbandingan berpasangan atau pass QA.

Pemicu export dan kondisi yang sama belum dapat diamati pada kedua aplikasi dalam sesi ini. Audit sebelumnya mencatat Export Tables TablePlus sebagai window native terpisah yang dapat diseret melewati workspace, tetapi kecocokan persisnya dengan pemicu export satu tabel pada sesi ini belum dipastikan. Karena itu perbedaan jenis window adalah **kandidat perbedaan yang perlu divalidasi**, bukan hasil perbandingan berpasangan yang terbukti. Lima gambar tersimpan dijelaskan dalam [README bukti](windows-dialog-real-qa-2026-11-30/README.md); tidak ada video yang dapat ditinjau ulang. Walaupun keduanya memakai tabel dan sel yang sama, tangkapan Quick Look memiliki ukuran/cakupan berbeda dan tidak membuktikan jenis window OS, owner, modalitas atau interaksi detached. Identitas binary Tabler, daftar perubahan working tree, ukuran workspace dan DPI belum tercatat di sini dan harus dicatat pada pengulangan.

## Kondisi dan cara menjalankan

1. Catat Windows build, resolusi dan skala masing-masing monitor; versi dan SHA-256 executable TablePlus; commit Tabler, status working tree, cara build dan identitas binary yang benar-benar dijalankan. Catat tema, ukuran serta posisi workspace dan ukuran window awal. Gunakan fixture SQLite lokal yang sama atau setara dengan data sintetis; untuk fitur server gunakan database QA yang dapat dibuang dan jelaskan perbedaannya.
2. Jalankan setiap ID pada TablePlus dahulu, lalu Tabler dengan keadaan awal dan urutan tindakan yang sama. Jangan menyimpulkan window terpisah dari tampilannya: catat identitas window OS, hubungan owner bila bisa diamati, dan hasil interaksi. Jika tidak tersedia, tulis `tidak teramati`.
3. Untuk setiap flow uji pembukaan, posisi awal, drag melewati induk, resize bila tersedia, klik/fokus induk ketika child terbuka, Alt+Tab/taskbar, Escape/X/Cancel, penutupan induk, pembukaan ulang dan state. Catat hasil aktual, termasuk apakah aksi tidak tersedia; jangan mengasumsikan semua kontrol perlu menjadi native window. Uji skenario bertingkat dengan child pertama tetap terbuka dan ulangi urutan tutup.
4. Lakukan putaran workspace kecil, 100% dan skala DPI lain, serta multi-monitor bila perangkat tersedia. Catat work area dan apakah title bar/tombol tutup tetap dapat dijangkau. Kondisi yang tidak tersedia ditandai `TERBLOKIR`, bukan lulus.
5. Rekam seluruh desktop atau window yang relevan untuk memperlihatkan interaksi dan keadaan sebelum/sesudah. Simpan screenshot, daftar window dan video jika alat perekaman tersedia; bila tidak, tulis `video tidak tersedia` dan simpan urutan screenshot. Jangan merekam password, token, host privat atau data produksi; gunakan nilai dummy dan periksa/redaksi artefak sebelum dibagikan.
6. Hindari perubahan server atau file pengguna. Untuk uji tulis, export, import, backup, DDL, dan konfirmasi destruktif gunakan hanya fixture dan direktori QA khusus; validasi hasil serta bersihkan hanya artefak QA yang dibuat oleh pengujian. Uji cancellation dan kegagalan sebelum tindakan berisiko. Jangan mematikan guard keselamatan.

## Matriks skenario

Semua baris di bawah berstatus **BELUM DIUJI secara berpasangan**, termasuk yang memiliki pengamatan historis. Prioritas P0: alur utama atau risiko kehilangan state; P1: alur sering digunakan dan posisi/fokus; P2: variasi, fitur khusus, dan lingkungan tambahan. Setiap baris memerlukan rekaman hasil untuk kedua aplikasi; satu screenshot tidak mencakup seluruh dimensi.

| ID | Prioritas | Flow dan pemicu | Hasil yang perlu dibandingkan secara langsung | Referensi awal / batas |
| --- | --- | --- | --- | --- |
| W01 | P0 | Welcome → Add a new connection / pemilih jenis database | Identitas dan jumlah window, posisi, drag, fokus induk dan keyboard; Cancel/X/Escape dan buka ulang. | [Picker TablePlus historis](tableplus-windows-2026-11-03/screenshots/02-provider-picker.jpg); child native Tabler ada di source kini (`ConnectionPickerWindow` / `open_connection_picker`), tetapi implementasi baru belum diverifikasi runtime. |
| W02 | P0 | Pilih MySQL → Create; buka/edit form koneksi | Window, posisi, owner/fokus, tab/keyboard, state isian setelah child/parent ditutup, validasi tanpa menyimpan profil nyata. | [Form historis](tableplus-windows-2026-11-03/screenshots/03-mysql-connection.jpg); window terpisah diamati, modalitas belum. |
| W03 | P0 | Form koneksi → SSH, password Ask, host-key, tags atau startup commands | Untuk setiap subflow catat urutan child dan owner, interaksi parent, fokus kembali, state tersimpan/batal, kegagalan dan keamanan input; uji SSH hanya pada fixture aman. | [Panel SSH historis](tableplus-windows-2026-11-03/screenshots/04-ssh-panel.jpg); jenis tiap child belum dibuktikan. |
| W04 | P0 | Tabel fixture → Export Tables | Identitas window, posisi dan drag keluar induk, klik parent, fokus, Escape/X/Cancel, buka ulang; jalankan ekspor hanya ke direktori QA dan periksa output. | [Export historis](tableplus-windows-2026-11-06-transfer/screenshots/03-export-tables-dialog.jpeg); window dan drag diamati 30 Nov. |
| W05 | P0 | Export Tables → Customize file name | Tiga tingkat workspace/export/customize: identitas, fokus, owner, penutupan berurutan, perubahan/batal dan pemulihan state setelah buka ulang. | [Customize historis](tableplus-windows-2026-11-06-transfer/screenshots/08-filename-customization.jpeg); window tambahan diamati, owner/modalitas belum. |
| W06 | P1 | Export → pilih folder dan pilih kolom; export hasil query | Bedakan file picker OS, kontrol terikat dan window; uji fokus kembali, Cancel, state dan output pada direktori QA. | [Folder](tableplus-windows-2026-11-06-transfer/screenshots/09-export-folder-picker.jpeg), [kolom](tableplus-windows-2026-11-06-transfer/screenshots/10-export-column-selection.jpeg), [hasil query](tableplus-windows-2026-11-06-transfer/screenshots/12-export-query-results.jpeg); perilaku belum tervalidasi. |
| W07 | P0 | Import → pilih sumber dan file CSV/JSON/SQL | Periksa setiap langkah, picker, back/cancel, error file tidak valid, fokus dan state; eksekusi hanya pada database QA lalu periksa hasilnya. | [Sumber](tableplus-windows-2026-11-06-transfer/screenshots/17-import-sources.jpeg), [picker JSON](tableplus-windows-2026-11-06-transfer/screenshots/18-import-json-file-picker.jpeg); operasi belum diuji. |
| W08 | P1 | Sel grid → Quick Look → Open in Window | Bandingkan panel awal dan window terpisah jika tersedia; drag, ubah ukuran, pindah sel, state, tutup dan buka ulang. Resize workspace kecil dan pastikan panel tetap terjangkau. | [Quick Look historis](tableplus-windows-2026-11-06-transfer/screenshots/20-quick-look-popup-1.jpeg); tindakan Open in Window belum diamati langsung. |
| W09 | P1 | Columns to Show, pagination, field actions dan menu terkait kontrol | Posisi terhadap anchor, pindah/resize workspace, keyboard/fokus, klik luar dan Escape; catat apakah panel terpotong dan cara membukanya kembali. | [Columns historis](tableplus-windows-2026-11-06-transfer/screenshots/22-columns-to-show-popup-1.jpeg); tampilan tidak menentukan jenis window. |
| W10 | P1 | Preferences/Settings dan child seperti theme picker | Identitas, posisi, owner, perpindahan fokus, shortcut pembuka, perubahan/batal, buka ulang dan perilaku ketika workspace ditutup. | [Preferences historis](tableplus-windows-2026-11-03/screenshots/20-settings-general.jpg); jenis dan modalitas belum dibuktikan. |
| W11 | P0 | Ada perubahan belum disimpan → tutup tab/workspace atau ganti koneksi | Urutan guard, pilihan save/discard/cancel, default fokus, Escape/X, state setelah cancel, dan kegagalan menyimpan. Gunakan data QA. | Inventaris Tabler memuat `UnsavedChangesDialog` dan `SafetyHost`; flow TablePlus harus diobservasi. |
| W12 | P0 | Perintah berisiko / safe mode → konfirmasi, batal, lalu uji pada fixture | Identitas dan susunan child, fokus/default, konfirmasi tambahan, cancel tidak menjalankan operasi; verifikasi hasil pada fixture dan uji error. | Metadata nama window tidak membuktikan flow runtime. |
| W13 | P1 | Structure/DDL → lihat DDL, create/rename/drop/truncate dan relasi | Masing-masing pemicu: posisi/window, nested confirmation, state dan fokus; operasi mutasi hanya pada fixture, termasuk cancel dan error. | [DDL historis](tableplus-windows-2026-11-03/screenshots/12-ddl.jpg); belum membuktikan modalitas. |
| W14 | P1 | SQL editor → parameter, find/replace, history, buka file besar dan hasil/error | Jenis panel, anchor/posisi, fokus editor, urutan keyboard, state saat tutup/buka kembali dan pesan error. | Kandidat source/metadata; perlu pemicu ekuivalen. |
| W15 | P1 | Backup/restore/sync dan log proses | Gunakan server/tujuan QA; amati dialog, picker, progress, cancel, error, penutupan parent dan state saat pekerjaan berjalan. | Kandidat metadata; belum ada bukti runtime. |
| W16 | P1 | Admin database/schema/user/process | Untuk setiap flow yang tersedia gunakan server QA, uji form, konfirmasi, fokus, pembatalan dan error; periksa perubahan hanya pada fixture. | Kandidat metadata; diperlukan server yang sesuai. |
| W17 | P1 | Command palette / workspace switcher / switch connection | Posisi pada workspace kecil/besar, navigasi keyboard, fokus kembali, pembatalan serta guard perubahan belum disimpan. | Padankan pemicu dan fungsi sebelum menilai kesesuaian. |
| W18 | P2 | Plugin, theme editor, diagram, object overview dan editor nilai | Inventarisasi pemicu yang tersedia pada kedua aplikasi; nilai interaksi window/panel, fokus dan state per flow, bukan hanya screenshot. | Inventaris Tabler mencakup titik JSX; padanan belum dibuktikan. |
| W19 | P0 | Dua workspace/owner berbeda; buka flow yang sama dari masing-masing | Owner yang tepat, fokus, state independen, tutup satu parent dan pemulihan child lain; ulangi pada koneksi dan export. | Belum ada bukti runtime. |
| W20 | P1 | Pindahkan/resize parent, minimize/restore, ganti monitor atau DPI ketika child terbuka | Bandingkan posisi relatif, visibility, akses tombol tutup, fokus dan pemulihan setelah monitor dilepas; ulangi W01, W04, W08 dan W10. | Lingkungan yang tidak tersedia ditandai terblokir. |
| W21 | P1 | Buka child saat terjadi error, koneksi putus, parent ditutup, atau pembukaan ulang cepat | Tidak ada window yatim/duplikat, state salah pemilik atau input hilang tanpa pilihan; bandingkan pesan dan alur pemulihan. | Jalankan hanya dengan fixture dan error terkontrol. |

Inventaris ini adalah kelompok alur, bukan jaminan semua titik implementasi sudah tercakup. Saat eksekusi, pecah satu baris menjadi beberapa kasus bila jenis child, pemicu, atau perilakunya berbeda; petakan setiap titik inventaris dan setiap flow TablePlus yang ditemukan ke ID yang sesuai atau tambahkan ID baru. Tandai fitur tanpa padanan sebagai `TIDAK ADA PADANAN` dengan bukti, bukan lulus.

## Format hasil per kasus

Salin blok ini untuk **setiap kombinasi ID, pemicu, dan kondisi**. Nama file bukti harus unik dan waktu lokal/UTC dinyatakan. Jangan menaruh rahasia dalam catatan atau artefak.

```text
ID / variasi / tanggal:
Fixture dan kondisi awal:
OS / monitor / resolusi / DPI / tema:
TablePlus versi + SHA-256:
Tabler commit + dirty status + build mode + identitas binary:
Langkah persis:
Observasi TablePlus (window ID/owner jika terlihat, posisi, fokus, respons tiap aksi):
Observasi Tabler (kondisi dan aksi yang sama):
Perbedaan teramati dan dampak:
Bukti TablePlus (screenshot awal/akhir, video atau urutan gambar, log window):
Bukti Tabler (screenshot awal/akhir, video atau urutan gambar, log window):
Hasil: BELUM DIUJI / SESUAI / BERBEDA / TERBLOKIR / TIDAK ADA PADANAN
Alasan hasil, keterbatasan dan tindak lanjut:
```

`SESUAI` hanya untuk interaksi dan kondisi spesifik yang benar-benar diuji pada kedua aplikasi dan dibuktikan artefak yang dapat ditinjau. `BERBEDA` mencatat perilaku aktual kedua sisi, termasuk perbedaan yang disengaja; keputusan produk dicatat terpisah. `TERBLOKIR` menyebut kebutuhan perangkat, akses, fitur atau tooling. Jangan menyimpulkan kesesuaian menyeluruh dari satu kasus, uji unit, nama kelas, atau screenshot statis.
