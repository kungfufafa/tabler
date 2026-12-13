# Bukti QA Windows — 30 November 2026

Status: **belum terverifikasi sebagai kesesuaian interaksi berpasangan**. Detail kondisi, observasi, dan langkah lanjutan tercatat dalam [matriks QA](../windows-dialog-real-qa-matrix.md).

| Artefak                                                                                                        | Isi yang terlihat                                                                          | Batas                                                                                 |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| [tableplus-users.jpg](tableplus-users.jpg)                                                                     | TablePlus 27.2: tabel `users` fixture SQLite, `1–61/61`.                                   | Screenshot statis; tidak membuktikan interaksi window.                                |
| [tableplus-quicklook-0.jpg](tableplus-quicklook-0.jpg), [tableplus-quicklook-1.jpg](tableplus-quicklook-1.jpg) | Quick Look sel email baris pertama dan kontrol Open in Window, dibuka dengan `Ctrl+Enter`. | Tombol belum berhasil diklik; detach, owner dan modalitas belum teramati.             |
| [tabler-users.jpg](tabler-users.jpg)                                                                           | Tabler dev HEAD `9df7e04` dengan perubahan working tree: tabel `users`, 61 baris.          | Identitas binary dan rincian perubahan belum dicatat.                                 |
| [tabler-quicklook-modal.jpg](tabler-quicklook-modal.jpg)                                                       | Quick Look awal sel email baris pertama dengan kontrol Detach.                             | Tidak menunjukkan mode detached; screenshot statis tidak membuktikan perilaku window. |

Fixture dan sel sebanding, tetapi cakupan gambar, ukuran workspace, DPI dan keadaan lengkap belum dikendalikan atau dicatat. Tidak ada video tersimpan. Screenshot tidak membuktikan fokus, owner, drag, keyboard, modalitas maupun hubungan window OS. Ulangi setiap interaksi pada kedua aplikasi dengan kondisi tercatat dan simpan bukti sebelum menyimpulkan kesesuaian.
