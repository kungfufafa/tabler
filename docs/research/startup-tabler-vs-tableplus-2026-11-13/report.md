# Buka/tutup aplikasi: Tabler 0.1.1 vs TablePlus 27.2.0 (Windows)

Tanggal: 13 November 2026 · Windows 11, layar 1920×1200, tema aplikasi Light (OS) · Tabler 0.1.1 dari GitHub release `v0.1.1` (`Tabler_0.1.1_x64-setup.exe`, dipasang di atas 0.1.0) · TablePlus 27.2.0 (412), free trial, dark.

Lingkup: hanya **awal** — meluncurkan aplikasi sampai layar Welcome siap, lalu menutup jendela Welcome (tombol ✕ = `WM_CLOSE`). Belum menguji buka koneksi, tutup workspace, atau quit dengan perubahan belum tersimpan.

## Cara ukur

Skrip PowerShell + Win32 (`EnumWindows`, `PrintWindow` dengan `PW_RENDERFULLCONTENT`) mengambil isi jendela kira-kira tiap 100 ms sejak `Start-Process`. Dicatat: kapan jendela pertama terlihat, ukuran/posisinya, kecerahan rata-rata (deteksi layar putih), dan kapan gambar berhenti berubah ("siap"). Tutup: `WM_CLOSE` ke jendela utama, lalu tunggu jendela hilang dan proses keluar. Tabler 3× jalan, TablePlus 2× (+1 jalan untuk diagnosis jaringan). Ini ukuran kasar per ~100 ms, bukan benchmark frame-rate.

## Hasil

|                                 | Tabler 0.1.1                                                                                             | TablePlus 27.2.0                                                        |
| ------------------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Jendela pertama terlihat        | 77–209 ms                                                                                                | ~17,2 s (lihat catatan jaringan)                                        |
| Isi Welcome siap                | 874–1008 ms                                                                                              | +0,4–0,5 s setelah jendela muncul                                       |
| Yang terlihat sebelum siap      | Jendela putih polos dengan title bar & **menu bar bawaan Windows** (File Edit View …), lalu putih kosong | Kerangka gelap langsung berbentuk final (toolbar, search, "Loading...") |
| Ukuran/posisi jendela saat buka | Berubah 2–3× dalam ~600 ms: 1942×1226 di 0,0 → (run 3: 1302×1201 di 317,22) → maximize                   | Tetap: 1140×804, di tengah, sejak frame pertama                         |
| Ukuran Welcome                  | Ikut ukuran workspace terakhir (di sini maximized); Welcome berupa kartu di tengah jendela besar         | Jendela Welcome sendiri, ukuran tetap                                   |
| Tutup ✕ → jendela hilang        | 12–30 ms                                                                                                 | 46–88 ms                                                                |
| Tutup ✕ → proses keluar         | 135–275 ms                                                                                               | ~2,1–2,2 s                                                              |
| Buka dua kali                   | Dua proses, dua jendela (keduanya pakai DB aplikasi yang sama)                                           | Dua proses, dua jendela Welcome                                         |

### Catatan jaringan TablePlus

17 detik itu bukan murni TablePlus. CPU-nya selesai ~2,3 s (dalam 4 s pertama), lalu diam sampai jendela muncul, sementara koneksi TCP ke alamat IPv6 (Cloudflare `2606:4700:…:443`, CloudFront `2600:9000:…:80`) tertahan di `SynSent`. Artinya TablePlus menunggu cek jaringan (lisensi/update) yang timeout di mesin ini. Di jaringan normal kemungkinan jendelanya muncul sekitar 2–4 s. Tabler tetap lebih cepat, tetapi angka 17 s jangan dipakai sebagai patokan.

## Bukti

| Tabler 77 ms                                          | Tabler ~506 ms                                       | Tabler ~874 ms                               |
| ----------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------- |
| ![](screenshots/tabler-01-77ms-native-menu-white.jpg) | ![](screenshots/tabler-02-506ms-maximized-blank.jpg) | ![](screenshots/tabler-03-874ms-welcome.jpg) |
| Title bar + menu bawaan Windows, isi putih            | Sudah maximize, masih putih                          | Welcome siap                                 |

TablePlus, frame pertama (17 182 ms): ![](screenshots/tableplus-01-17182ms-loading.jpg)

Screenshot TablePlus setelah siap tidak disertakan karena daftar koneksinya memuat host server.

## Penilaian: apakah sudah senyaman TablePlus?

**Kecepatan: ya, lebih cepat.** Tabler menampilkan jendela dalam <0,25 s, Welcome siap dalam <1 s, dan prosesnya keluar <0,3 s setelah ditutup. TablePlus butuh ~2 s hanya untuk keluar.

**Kehalusan visual: belum.** Di TablePlus, frame pertama sudah berbentuk final: ukuran tetap, warna tema, kerangka UI. Tabler selama ~0,6–0,9 s pertama menampilkan tiga hal yang terasa "kasar":

1. Title bar dan menu bar bawaan Windows muncul sebentar lalu hilang.
2. Jendela berpindah ukuran/posisi 2–3 kali (ukuran default → ukuran tersimpan → maximize).
3. Area putih polos sebelum React menggambar (di tema gelap akan jadi kilatan putih).

**Ukuran Welcome berbeda.** TablePlus: Welcome selalu jendela kecil yang sama. Tabler di Windows: Welcome ditampilkan di jendela utama, sehingga ikut maximized kalau workspace terakhir maximized.

## Penyebab di kode (dugaan kuat)

- `src-tauri/tauri.conf.json` → jendela `main` tidak memakai `"visible": false`, sehingga langsung tampil dengan dekorasi dan menu bawaan. Baru setelah itu `setup` memanggil `windows::own_title_bar` (lepas dekorasi, sembunyikan menu) lalu `windows::fit_to_work_area`/window-state (maximize) — `src-tauri/src/lib.rs` sekitar baris 1080–1088.
- Tidak ada `backgroundColor` pada jendela/webview, jadi sebelum halaman tergambar, warnanya putih.
- Jendela Welcome terpisah (`WELCOME_WINDOW`, ukuran tetap, di-denylist dari window-state) hanya dipakai di macOS (`src-tauri/src/windows.rs:390`).

Arah perbaikan yang sejalan dengan TablePlus: buat `main` tersembunyi dulu (`visible: false`), lepas dekorasi/menu, pulihkan ukuran/maximize, lalu `show()` setelah frontend selesai menggambar frame pertama. Beri warna latar sesuai tema. Pertimbangkan Welcome berukuran tetap di Windows juga.

## Sesudah perbaikan (build lokal dari `main` + perubahan ini, 13 November 2026)

Ukuran TablePlus Windows yang dipakai sebagai acuan (skala 150 %): Welcome berukuran tetap dengan area isi 1118×793 px (≈ 746×529 logis) di tengah layar. Membuka koneksi menghasilkan jendela workspace, dan Welcome ditutup. Workspace dibuka maximized lagi kalau terakhir maximized. Menutup workspace memunculkan Welcome kecil lagi.

|                                          | Tabler sebelum                                                          | Tabler sesudah                                                          | TablePlus                         |
| ---------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------- |
| Welcome                                  | Kartu di tengah jendela seukuran workspace terakhir (di sini maximized) | Jendela tetap, area isi 1119×794 px, di tengah                          | 1118×793 px, di tengah            |
| Frame pertama yang terlihat              | Putih + title bar dan menu bawaan Windows, ukuran berubah 2–3×          | Welcome final; tidak ada perubahan setelah frame pertama (0 dari 3 run) | Kerangka gelap "Loading…"         |
| Jendela muncul                           | 0,08–0,2 s (isi siap ~0,9 s)                                            | ~0,8 s, sudah final (beberapa start pertama setelah instal 1,7–2,1 s)   | ~17 s di mesin ini (jaringan)     |
| Buka file `.sqlite` langsung             | —                                                                       | Langsung workspace, tanpa Welcome dulu                                  | —                                 |
| Workspace terakhir maximized → buka lagi | Ukuran lompat, lalu maximize                                            | Langsung maximized di frame pertama                                     | Langsung maximized                |
| Workspace maximized → putus koneksi      | —                                                                       | Jendela besar memudar, Welcome kecil muncul (tanpa kedipan restore)     | Workspace ditutup, Welcome muncul |
| Tutup ✕ → proses keluar                  | 0,1–0,3 s                                                               | 0,08–0,4 s                                                              | ~2,2 s                            |

![Welcome Tabler sesudah perbaikan](screenshots/tabler-after-welcome.jpg)

Yang diubah: jendela Windows dibuat tersembunyi tanpa bingkai bawaan (`tauri.windows.conf.json`) dan baru ditampilkan oleh renderer setelah berbentuk final. Bentuk Welcome/workspace (`stores/windowShape`) yang sebelumnya hanya untuk macOS kini juga aktif di Windows. Status maximized workspace disimpan renderer (`rememberMaximized`); plugin window-state tidak lagi me-maximize jendela utama yang masih tersembunyi. Ukuran default workspace disesuaikan dengan layar. Izin `core:window:allow-maximize` ditambahkan; tanpa izin ini `maximize()` dari renderer selalu ditolak ACL.

Sisa perbedaan: menutup jendela workspace dengan ✕ masih menutup aplikasi (TablePlus kembali ke Welcome). Saat koneksi terakhir diputus, panel koneksi tampil ±0,2 s di jendela besar sebelum jendela mengecil.
