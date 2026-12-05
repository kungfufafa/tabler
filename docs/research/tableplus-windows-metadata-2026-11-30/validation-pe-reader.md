# Validasi independen CIL melalui PEReader

Target TablePlus 27.2.0.0 SHA-256 `F3310CB3A7382E606ECB150E404B743EC299B0D012E984AA641C4BD7AC81BF3F`. Pembaca kedua menggunakan `System.Reflection.Metadata.PEReader` di PowerShell 7 untuk membaca method body dari PE dan me-resolve `MemberReference` ke `TypeReference`. Ini jalur API yang berbeda dari scan Windows PowerShell 5.1 `ReflectionOnlyLoadFrom`; kedua decoder tetap menggunakan tabel opcode .NET, sehingga ini bukan pembuktian oleh dua implementasi opcode yang sepenuhnya independen. Tidak ada kode TablePlus yang dijalankan.

## Hasil perbandingan

Script [validate-pe-window-calls.ps1](validate-pe-window-calls.ps1) memindai 89 tipe `TablePlus.*` yang terdaftar sebagai turunan langsung Window, memproses 3.095 body tanpa error batas instruksi. Bagi tujuh target `System.Windows.Window::{Show, ShowDialog, set_Owner, DragMove, set_Top, set_Left, set_WindowStartupLocation}`, seluruh **169 tuple** `(kelas, metode, offset IL, opcode, target)` sama persis dengan [scan reflection-only](all-window-members.json): selisih nol. Output lengkap tersimpan di [validation-pe-window-calls.json](validation-pe-window-calls.json).

Scanner PEReader dapat membaca byte body dua metode yang gagal dibaca reflection-only. Ini tidak membuktikan semua operand berhasil di-resolve: 2.635 referensi metode adalah parent selain `TypeReference` atau gagal di-resolve dalam rute terbatas tersebut; jangan menafsirkan angka itu sebagai 2.635 error. Metode pada tipe bersarang dan base type, `MethodSpec`, dispatch virtual, dan data flow tidak dicakup sebagai call graph lengkap. Hitungan hasil hanya untuk tujuh API di atas dan versi binary ber-hash tersebut.

## Trace pilihan

Script [validate-pe-selected-methods.ps1](validate-pe-selected-methods.ps1) membaca lima metode yang dipilih dengan token tetap dan memeriksa hash terlebih dahulu. Hasil instruksi terbatas ada di [validation-pe-selected-il.txt](validation-pe-selected-il.txt). Offset `ExportWindow.DragWindow` untuk `DragMove` (`0x12`) dan offset `FormConnection.ConnectionTagChanged` untuk owner (`0x49`) dan `ShowDialog` (`0x60`) cocok dengan scan semula.

Pada `QuickLookWindow.OpenInStickyQuicklook`, CIL memanggil `GetWindow` dan `Close`; kemudian jika field statik `Quicklook` kosong, instruksi membuat objek dengan constructor token `0x06006f84`, memanggil `Show` pada `0x48`, dan menyimpannya dalam field tersebut. Jika field tidak kosong, jalur lainnya memanggil `SetData`. Constructor token tersebut adalah `StickyQuicklookWindow` pada inventaris sebelumnya. Ini membuktikan jalur statis, bukan bahwa jalur pasti dieksekusi pada sesi pengguna tertentu.

Dalam constructor Sticky Quick Look, cabang setelah `StickyQuicklookRestorable` mengisi `Top`, `Left`, `Height`, dan `Width` dari field bernama `StickyQuicklookTop`, `StickyQuicklookLeft`, `StickyQuicklookHeight`, dan `StickyQuicklookWidth`. Cabang lain memuat `ldc.i4.1` diikuti `set_WindowStartupLocation`; pemeriksaan enum WPF lokal menunjukkan `1 = CenterScreen`. Ini belum membuktikan kondisi restorasi, pilihan monitor, clipping, owner, atau perilaku aktual saat monitor dan DPI berubah.

Untuk mengulang di PowerShell 7 dari direktori proyek:

```powershell
& '.\docs\research\tableplus-windows-metadata-2026-11-30\validate-pe-window-calls.ps1'
& '.\docs\research\tableplus-windows-metadata-2026-11-30\validate-pe-selected-methods.ps1'
```
