import type { UiLocale } from "./languages";

const columns: Partial<Record<UiLocale, number>> = {
  id: 0,
  vi: 1,
  "zh-CN": 2,
  ja: 3,
  fr: 4,
  de: 5,
};

const messages: Record<string, readonly [string, string, string, string, string, string]> = {
  "Show in Finder": [
    "Tampilkan di Finder",
    "Hiển thị trong Finder",
    "在 Finder 中显示",
    "Finder で表示",
    "Afficher dans Finder",
    "Im Finder anzeigen",
  ],
  "Show in File Explorer": [
    "Tampilkan di File Explorer",
    "Hiển thị trong File Explorer",
    "在文件资源管理器中显示",
    "エクスプローラーで表示",
    "Afficher dans l’Explorateur de fichiers",
    "Im Datei-Explorer anzeigen",
  ],
  "Open Containing Folder": [
    "Buka folder lokasi",
    "Mở thư mục chứa",
    "打开所在文件夹",
    "保存先フォルダーを開く",
    "Ouvrir le dossier contenant le fichier",
    "Übergeordneten Ordner öffnen",
  ],
  "Show the connections and settings file in {fileManager}": [
    "Tampilkan file koneksi dan pengaturan di {fileManager}",
    "Hiển thị tệp kết nối và cài đặt trong {fileManager}",
    "在 {fileManager} 中显示连接和设置文件",
    "{fileManager} で接続と設定のファイルを表示",
    "Afficher le fichier des connexions et des paramètres dans {fileManager}",
    "Verbindungs- und Einstellungsdatei in {fileManager} anzeigen",
  ],
  "Show the queries folder in {fileManager}": [
    "Tampilkan folder kueri di {fileManager}",
    "Hiển thị thư mục truy vấn trong {fileManager}",
    "在 {fileManager} 中显示查询文件夹",
    "{fileManager} でクエリフォルダーを表示",
    "Afficher le dossier des requêtes dans {fileManager}",
    "Abfrageordner in {fileManager} anzeigen",
  ],
};

export function fileManagerMessage(message: string, locale: UiLocale): string | undefined {
  const column = columns[locale];
  return column === undefined || !Object.hasOwn(messages, message)
    ? undefined
    : messages[message]?.[column];
}
