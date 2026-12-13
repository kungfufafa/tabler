# Sticky Quick Look: perpindahan data (CIL statis)

Analisis ini membaca metadata dan CIL `C:\Program Files\TablePlus\TablePlus.exe` versi assembly `27.2.0.0`, SHA-256 `F3310CB3A7382E606ECB150E404B743EC299B0D012E984AA641C4BD7AC81BF3F`. Token dan offset hanya berlaku untuk binary tersebut. Lihat juga [validasi jalur pembukaan](validation-pe-reader.md).

- `StickyQuicklookWindow.SetData` (`0x06006f8f`) memanggil `CommitCurrentValue` pada IL `0x0001`, sebelum mengganti field seperti `Table`, `Column`, dan `Row`.
- `CommitCurrentValue` (`0x06006f88`) langsung kembali jika `HasBoundData` tidak aktif; jika aktif, jalurnya memanggil `CommitPendingEdit` pada JSON editor bila tersedia, `UpdateJsonRawIfNeeded`, dan `UpdateChangeData`.
- `UpdateChangeData` (`0x06006f89`) membandingkan `LastRaw` dan `GetEditedValue`. Pada jalur tertentu saat nilai berbeda dan tabel tersedia, CIL memanggil `Row.Update`, `Table.AddUpdateRow`, dan `AcceptCommittedValue` (`0x018d`–`0x01bd`). Jalur lain menangani kondisi tidak berubah, data tidak tersedia, dan kasus khusus.

Ini menunjukkan **jalur statis yang dapat menyimpan perubahan terdahulu ke model perubahan** sebelum data pengganti dipasang. Ini belum membuktikan pemicu `SetData` saat pengguna mengganti sel, jenis nilai yang didukung, kegagalan validasi, perilaku fokus, atau bahwa setiap jalur menyimpan edit. `AddUpdateRow` juga tidak dengan sendirinya membuktikan commit ke database. Jangan menganggapnya sebagai hasil pengujian runtime atau bukti kesetaraan interaksi.

[Dump instruksi](sticky-quicklook-data-il.txt) dihasilkan oleh [skrip reproduksi](inspect-sticky-quicklook-data.ps1), yang memverifikasi SHA sebelum membaca metadata dengan `PEReader`. Jalankan di PowerShell dari root repository:

```powershell
& .\docs\research\tableplus-windows-metadata-2026-11-30\inspect-sticky-quicklook-data.ps1
```

Skrip menggunakan tabel opcode .NET dan hanya melabeli nama operand method/field; tidak melakukan analisis aliran data otomatis. Pengujian langsung masih diperlukan untuk memeriksa kapan jalur dipanggil dan bagaimana edit, pergantian tab, penutupan, serta kegagalan validasi ditangani.
