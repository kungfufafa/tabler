# Reproduksi diagnostik posisi Quick Look detached

Source yang diperiksa: commit `9df7e04c29e237c3dbab80f945b427a6714a6082`, `src/features/datagrid/quicklook/QuickLook.tsx` tanpa perubahan lokal pada file tersebut. Tes ini menggunakan Vitest 5.0.3 dan jsdom, bukan aplikasi Tauri atau screenshot desktop.

## Status pada source sekarang

Reproduksi di bawah ini menggambarkan bug pada commit tersebut, bukan perilaku source saat ini. `QuickLook.tsx` sekarang membatasi koordinat panel melalui `fitFloatBox` saat pertama kali dibuka, ketika viewport berubah, dan setelah panel diseret. Ukuran pilihan pengguna disimpan ketika viewport sementara lebih kecil, lalu dipulihkan saat viewport membesar. `QuickLook.test.tsx` juga memuat cakupan komponen untuk resize, tutup/buka ulang pada viewport kecil, lalu kembali ke viewport besar. Tes itu tidak dijalankan pada audit ini.

Dengan demikian, temuan bahwa panel CSS dapat tertinggal di luar viewport sudah ditangani di renderer menurut source dan cakupan yang ada. Fixture di bawah sengaja mempertahankan urutan lama untuk menjelaskan bug historis; jangan pakai hasilnya sebagai gambaran perilaku checkout saat ini. Ini belum memverifikasi ukuran atau posisi Quick Look native Tauri, multi-monitor/DPI, maupun kesetaraan dengan TablePlus.

## Hasil

Ketika `window.innerWidth` diset ke 1280, Quick Look detached dibuka dengan `style.left = 796px`. Setelah lebar diset ke 620 dan event `resize` dikirim, nilai tetap `796px`, lebih besar dari lebar viewport. Setelah komponen di-unmount dan dibuka lagi dalam viewport 620, nilai juga tetap `796px`. Assertion ketiga kondisi lulus. Karena posisi sisi kiri saja berada di luar batas viewport, posisi tersebut tidak terjangkau dalam model posisi CSS viewport itu.

Output Vitest yang benar-benar dikembalikan:

```text
Test Files  1 passed (1)
     Tests  1 passed (1)
```

Kode di [quicklook-viewport-repro.test.tsx.fixture](quicklook-viewport-repro.test.tsx.fixture) sengaja menegaskan kondisi yang ditemukan, bukan perilaku yang diinginkan. Jangan masukkan fixture ini ke suite sebagai regression test setelah bug diperbaiki tanpa membalik assertion-nya.

## Menjalankan kembali

Salin fixture ke `src/features/datagrid/quicklook/__qa_viewport_position_20261130.test.tsx` hanya jika path itu belum ada; import `./QuickLook` bergantung pada lokasi tersebut. Di root repo jalankan `pnpm exec vitest run src/features/datagrid/quicklook/__qa_viewport_position_20261130.test.tsx`. Hapus hanya file tes sementara yang baru disalin setelah selesai. Fixture di `docs/research` tidak termasuk pola test aktif `src/**/*.test.{ts,tsx}`.

## Penjelasan dan batas bukti

Pada source, posisi awal dihitung dari `window.innerWidth` dan disimpan dalam variabel level modul `floatBox`; posisi tersimpan digunakan lagi ketika komponen dibuka ulang. `ResizeObserver` yang ada memperbarui lebar/tinggi panel, sedangkan clamp koordinat terjadi pada pointer drag. Dalam tes, event resize viewport tidak mengubah `left` dan reopen memakai nilai sebelumnya.

Ini membuktikan hasil komponen React dalam jsdom untuk urutan dan angka di atas. jsdom tidak menghitung layout atau menampilkan jendela, dan `ResizeObserver` pada setup tes adalah stub. Tes ini tidak membuktikan interaksi native, perilaku monitor/DPI, atau screenshot visual; perlu observasi Tauri dengan viewport yang sama untuk menutup batas tersebut.
