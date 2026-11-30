# Follow-up UI W01–W02

Tanggal: 30 November 2026. Pemeriksaan dilakukan di Windows 11 pada build debug Tabler yang sedang berjalan dan TablePlus 27.2.0 (412).

## W01 — pemilih koneksi

- Picker Tabler tidak lagi menampilkan titlebar sistem.
- Window picker berukuran `764×490`, terpusat pada Welcome `762×538` (posisi picker `x=388,y=184`, owner `x=389,y=160`).
- Pohon aksesibilitas memuat 20 provider. Screenshot menunjukkan susunan 7/7/6, baris ketiga utuh, dan border hanya pada tile pilihan.
- Bukti: [TablePlus](evidence/runtime-2026-11-30-W01-tableplus-picker.png), [Tabler setelah perbaikan](evidence/runtime-2026-11-30-W01-tabler-picker-fixed.png).

## W02 — form koneksi MySQL

- Memilih MySQL dari picker membuka child window secara otomatis. Pemeriksaan HWND menunjukkan ukuran luar `530×500`, terpusat pada Welcome di `x=505,y=179`; form tidak perlu ditampilkan manual.
- Layout form dirapikan agar lebih dekat ke TablePlus: panel field, Host/IP selebar panel, Other options sejajar dengan User, serta lebar label dan password storage disesuaikan. Group dan Driver ada di Advanced.
- Form ditutup tanpa menyimpan, mengetes, atau menghubungkan profil.
- Bukti: [TablePlus](evidence/runtime-2026-11-30-W02-tableplus-mysql-form.png), [Tabler setelah perbaikan](evidence/runtime-2026-11-30-W02-tabler-mysql-form-fixed.png).

## Batas hasil

W01 lulus pada geometri dan struktur provider yang diperiksa. W02 lulus pada pembukaan child window dan geometri; aksi simpan, tes, dan koneksi tidak dijalankan. UI belum 1:1: TablePlus menggunakan tema gelap, Tabler sedang memakai tema terang; Tabler juga belum mendukung SNI khusus dan pilihan versi TLS 1.1/1.2. Alur edit profile dan window W03–W12 belum dibandingkan ulang.

Pengecekan: `pnpm exec tsc --noEmit`, `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check`, dan `git diff --check` lulus. ESLint tidak menemukan error dan menyisakan satu peringatan Fast Refresh yang sudah ada di `ConnectionDialog.tsx`. Suite test dan video tidak dibuat.
