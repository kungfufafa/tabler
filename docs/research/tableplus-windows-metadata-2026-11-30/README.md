# Metadata dan resource TablePlus Windows

## Identitas dan kelas window

REA `inspect-managed-artifact` evidence `ev_6391717a8a63f8d395f674b6ebb21091f94f613bf228a56ec8230bb6573969ba` mengidentifikasi PE x64 IL-only, .NET Framework 4.8.1 dan referensi WPF. [Ringkasan evidence](rea-summary.json) menyertakan identitas dan keterbatasannya. Inspeksi member REA `ev_258c90aa1eb15b356b1dd13a6d44bd3d5e04e45f9a44b104805a858d16d47c16` terhenti pada batas representasi 64 MiB. Ghidra 12.1.4 tersedia, tetapi metadata .NET lebih tepat untuk inventaris kelas target managed ini.

[window-types.json](window-types.json) adalah hasil `ReflectionOnlyLoadFrom` melalui [inspect-window-types.ps1](inspect-window-types.ps1): 6.638 tipe termuat, 17 loader exceptions, 90 turunan langsung `System.Windows.Window`, termasuk satu tipe pihak ketiga. Daftar tidak mencakup turunan tidak langsung atau tipe yang gagal dimuat; deklarasi tidak membuktikan runtime, modalitas, owner atau posisi. Token hanya berlaku pada binary ber-hash ini.

## Pendalaman CIL terbatas

[selected-window-members.json](selected-window-members.json) dan [inspect-window-members.ps1](inspect-window-members.ps1) memuat nama member dan operand call CIL terfilter dari lima kelas, tanpa eksekusi target. `ExportWindow.DragWindow` memanggil `Window.DragMove` pada offset `0x12`. `QuickLookWindow.OpenInStickyQuicklook` memuat call `Window.Close` dan `Window.Show`; constructor `StickyQuicklookWindow` memuat setter posisi, ukuran dan `WindowStartupLocation`. `FormConnection.ConnectionTagChanged` memuat `set_Owner` dan `ShowDialog`; `PreferencesWindow.ImportThemeFromGit` juga memuat keduanya. Pemanggilan statis tidak membuktikan nilai, cabang atau penerima dan tidak menetapkan modalitas seluruh flow. Nested class, lambda, base class dan operand yang gagal di-resolve tidak tercakup.

Untuk mengulang kedua inventaris reflection-only dengan Windows PowerShell 5.1:

```powershell
& "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -File .\inspect-window-types.ps1
& "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -File .\inspect-window-members.ps1
```

## Inventaris BAML

Artefak yang diperiksa: `C:\Program Files\TablePlus\TablePlus.exe`, assembly `TablePlus` versi `27.2.0.0`, SHA-256 `F3310CB3A7382E606ECB150E404B743EC299B0D012E984AA641C4BD7AC81BF3F`. Ini adalah versi lokal yang diperiksa pada 30 November 2026, bukan klaim untuk semua rilis atau platform.

Pembacaan PE metadata menunjukkan resource embedded `TablePlus.g.resources` dengan **301 nama resource**, termasuk **212 nama berakhiran `.baml`**. Daftar lengkap nama BAML ada di [baml-resource-keys.txt](baml-resource-keys.txt). BAML adalah resource markup WPF yang dikompilasi. Inventaris ini hanya membaca nama, tanpa memuat assembly atau menjalankan aplikasinya.

Contoh nama resource yang relevan untuk menentukan prioritas observasi:

| Kelompok                | Nama BAML                                                                                                                                          | Status bukti                                                                                              |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Koneksi                 | `source/windows/main/connectionlistwindow.baml`, `source/windows/form/formmysql.baml` serta form driver lain                                       | Picker dan MySQL teramati sebagai window tersendiri pada sesi interaksi 30 November.                      |
| Export                  | `exportwindow.baml`, `exporttablewindow.baml`, `exportresultwindow.baml`, `exportfilenamecustomizewindow.baml`, `exportmultipleresultswindow.baml` | Export Tables dan Customize teramati sebagai window terpisah; varian lain perlu dibuktikan satu per satu. |
| Import dan transfer     | `importcsvwindow.baml`, `importjsonwindow.baml`, `importsqlwindow.baml`, `databasebackupwindow.baml`, `databaserestorewindow.baml`                 | Nama layout statis; jenis dan perilaku runtime belum diverifikasi.                                        |
| Quick Look              | `quicklookwindow.baml`, `stickyquicklookwindow.baml`, `binaryquicklookwindow.baml`                                                                 | Nama layout statis; jangan menyimpulkan perilaku detached atau owner tanpa uji.                           |
| Struktur dan operasi    | `previewsqlwindow.baml`, `tabledefinitionwindow.baml`, `foreignkeywindow.baml`, `tableclonewindow.baml`, `truncatevalidationwindow.baml`           | Nama layout statis; perilaku runtime dan modalitas belum diverifikasi.                                    |
| Preferensi dan utilitas | `preferenceswindow.baml`, `queryparamswindow.baml`, `openanythingwindow.baml`, `historyretentionwindow.baml`, `sshdebuglogwindow.baml`             | Nama layout statis; perlu cocokkan jalur pengguna dan window yang muncul.                                 |
| Peringatan              | `alertwindow.baml`, `alertinputwindow.baml`, `confirmationwindow.baml`, `safemodeconfirmwindow.baml`, `secureconfirmationwindow.baml`              | Nama layout statis; tidak membuktikan semua pesan menggunakan implementasi yang sama.                     |

Nama resource menunjukkan adanya layout tertanam, **bukan bukti bahwa setiap layout selalu menghasilkan HWND atau dapat digeser**, maupun bukti modalitas, posisi, owner, lifecycle, taskbar atau penggunaan pada driver tertentu. Nama yang tidak ditemukan juga tidak membuktikan fitur tidak ada. Uji alur runtime, catat daftar window, focus, parent/owner, ukuran dan posisi, serta sebelum/sesudah drag. Audit interaksi sebelumnya dan batasnya ada di [window-dialog-audit-2026-11-30.md](../window-dialog-audit-2026-11-30.md).

## Reproduksi

Pada PowerShell 7 dengan `System.Reflection.Metadata` tersedia:

```powershell
& '.\docs\research\tableplus-windows-metadata-2026-11-30\inventory-resources.ps1'
```

Opsional: berikan `-AssemblyPath` dan `-OutputPath` untuk versi atau lokasi lain. Script menulis daftar nama BAML ke file output, serta menampilkan hash SHA-256, versi assembly dan jumlah resource. Script menggunakan `PEReader` dan `ResourceReader` untuk membaca nama resource; ia tidak memuat assembly target sebagai kode atau mengekstrak isi markup. Jika hash berbeda, hasilnya merupakan inventaris file lain dan harus dicatat terpisah.

## Call CIL pada kelas window

`window-types.json` dihasilkan dengan Windows PowerShell 5.1 reflection-only: 6.638 tipe terbaca, 17 loader exceptions, 90 turunan langsung `System.Windows.Window` termasuk satu tipe pihak ketiga. Tipe yang gagal dimuat dan turunan tidak langsung tidak termasuk. `rea-summary.json` mencatat identity evidence REA `ev_6391717a8a63f8d395f674b6ebb21091f94f613bf228a56ec8230bb6573969ba` dan kegagalan managed member scan REA karena batas representasi 64 MiB. Token dan offset berlaku untuk SHA target di atas.

`selected-window-members.json` mencatat lima kelas; `all-window-members.json` memperluas filter yang sama ke 89 kelas `TablePlus.*` dalam inventaris. Ada 414 metode/constructor dengan hasil filter atau catatan error. Dua metode gagal membaca body: `BinaryQuickLookWindow.ShowPdf` dan `PluginWindow.InstallPluginAsync`. Kegagalan `ResolveMethod` dilewati tanpa penghitung. Pemanggilan dalam base type atau nested type dapat terlewat; beberapa lambda yang dideklarasikan langsung pada tipe ikut tercatat.

Dalam hasil yang berhasil di-resolve terdapat 36 lokasi pemanggilan `System.Windows.Window.Show`, 24 `ShowDialog`, 42 `set_Owner`, 31 `DragMove`, 10 `set_Top`, 8 `set_Left`, dan 18 `set_WindowStartupLocation`. Ini **operand call statis**, bukan jumlah window yang dijalankan atau jumlah flow modal. Misalnya, `ExportWindow.DragWindow` memuat `Window.DragMove` pada IL `0x12`; `QuickLookWindow.OpenInStickyQuicklook` memuat `Close` pada `0x06` dan `Show` pada `0x48`; constructor `StickyQuicklookWindow` memuat setter posisi dan ukuran. Nilai, penerima, kondisi, virtual dispatch dan perilaku fokus memerlukan analisis data-flow atau observasi runtime.

Untuk mengulang dengan binary yang memiliki SHA tersebut:

```powershell
& "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -File .\inspect-window-types.ps1
& "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -File .\inspect-all-window-members.ps1
```

Reflection-only membaca metadata dan body CIL tanpa menjalankan target. Filter dan skrip tidak membentuk dekompilasi atau call graph lengkap; data disimpan sebagai nama member, token, offset dan target call, tanpa nilai profil atau isi database.
