# Inventaris render overlay pada checkout audit

Tanggal: 30 November 2026
Checkout: `ui/export-window`, `4e8dce4` ditambah perubahan working tree yang belum dikomit.

Daftar otomatis dari source saat ini untuk titik render JSX `DialogContent`, `AlertDialogContent`, `SheetContent`, dan `DrawerContent`. Ini menghitung titik render, bukan jendela OS atau flow produk. Popover, menu, native file picker, wrapper runtime/dinamis tidak dihitung.

Jumlah: 79 titik pada 63 file.

| Komponen | Titik |
| --- | ---: |
| `<DialogContent>` | 50 |
| `<AlertDialogContent>` | 27 |
| `<SheetContent>` | 2 |
| `<DrawerContent>` | 0 |

## Semua titik render

| Baris source |
| --- |
| [`src/app/CustomizeToolbar.tsx:282`](../../../src/app/CustomizeToolbar.tsx#282) — `<DialogContent>` |
| [`src/features/mcp/McpSettings.tsx:279`](../../../src/features/mcp/McpSettings.tsx#279) — `<AlertDialogContent>` |
| [`src/features/sidebar/HistoryPane.tsx:659`](../../../src/features/sidebar/HistoryPane.tsx#659) — `<AlertDialogContent>` |
| [`src/features/sidebar/HistoryPane.tsx:677`](../../../src/features/sidebar/HistoryPane.tsx#677) — `<AlertDialogContent>` |
| [`src/features/sidebar/HistoryPane.tsx:693`](../../../src/features/sidebar/HistoryPane.tsx#693) — `<AlertDialogContent>` |
| [`src/features/updater/UpdateDialog.tsx:108`](../../../src/features/updater/UpdateDialog.tsx#108) — `<DialogContent>` |
| [`src/features/lock/SecuritySettings.tsx:92`](../../../src/features/lock/SecuritySettings.tsx#92) — `<DialogContent>` |
| [`src/features/sidebar/GroupDialog.tsx:234`](../../../src/features/sidebar/GroupDialog.tsx#234) — `<DialogContent>` |
| [`src/features/sqlviewer/SqlViewerHost.tsx:51`](../../../src/features/sqlviewer/SqlViewerHost.tsx#51) — `<DialogContent>` |
| [`src/features/safety/SafetyHost.tsx:300`](../../../src/features/safety/SafetyHost.tsx#300) — `<AlertDialogContent>` |
| [`src/features/deeplink/FilterConfirmDialog.tsx:33`](../../../src/features/deeplink/FilterConfirmDialog.tsx#33) — `<AlertDialogContent>` |
| [`src/features/structure/KeyDialogs.tsx:254`](../../../src/features/structure/KeyDialogs.tsx#254) — `<DialogContent>` |
| [`src/features/locations/LocationsSettings.tsx:259`](../../../src/features/locations/LocationsSettings.tsx#259) — `<AlertDialogContent>` |
| [`src/features/palette/CommandPalette.tsx:220`](../../../src/features/palette/CommandPalette.tsx#220) — `<DialogContent>` |
| [`src/features/table-tab/TableTab.tsx:1307`](../../../src/features/table-tab/TableTab.tsx#1307) — `<AlertDialogContent>` |
| [`src/features/export/ExportDialog.tsx:755`](../../../src/features/export/ExportDialog.tsx#755) — `<DialogContent>` |
| [`src/features/tabs/WorkspaceSwitcher.tsx:211`](../../../src/features/tabs/WorkspaceSwitcher.tsx#211) — `<DialogContent>` |
| [`src/features/results/RerunConfirmDialog.tsx:35`](../../../src/features/results/RerunConfirmDialog.tsx#35) — `<AlertDialogContent>` |
| [`src/features/backup/BackupDialog.tsx:482`](../../../src/features/backup/BackupDialog.tsx#482) — `<DialogContent>` |
| [`src/features/tabs/UnsavedChangesDialog.tsx:119`](../../../src/features/tabs/UnsavedChangesDialog.tsx#119) — `<AlertDialogContent>` |
| [`src/features/structure/ShowDdlDialog.tsx:62`](../../../src/features/structure/ShowDdlDialog.tsx#62) — `<DialogContent>` |
| [`src/features/objects/ObjectDialogs.tsx:151`](../../../src/features/objects/ObjectDialogs.tsx#151) — `<DialogContent>` |
| [`src/features/import/SqlImportDialog.tsx:161`](../../../src/features/import/SqlImportDialog.tsx#161) — `<DialogContent>` |
| [`src/features/objects/ItemOverview.tsx:353`](../../../src/features/objects/ItemOverview.tsx#353) — `<DialogContent>` |
| [`src/features/structure/TableDialogs.tsx:282`](../../../src/features/structure/TableDialogs.tsx#282) — `<DialogContent>` |
| [`src/features/structure/TableDialogs.tsx:576`](../../../src/features/structure/TableDialogs.tsx#576) — `<DialogContent>` |
| [`src/features/structure/TableDialogs.tsx:653`](../../../src/features/structure/TableDialogs.tsx#653) — `<AlertDialogContent>` |
| [`src/features/structure/TableDialogs.tsx:733`](../../../src/features/structure/TableDialogs.tsx#733) — `<AlertDialogContent>` |
| [`src/features/import/CsvImportWizard.tsx:481`](../../../src/features/import/CsvImportWizard.tsx#481) — `<DialogContent>` |
| [`src/features/structure/TriggerEditorDialog.tsx:60`](../../../src/features/structure/TriggerEditorDialog.tsx#60) — `<DialogContent>` |
| [`src/features/commit/WorkspaceSheet.tsx:356`](../../../src/features/commit/WorkspaceSheet.tsx#356) — `<SheetContent>` |
| [`src/features/connections/ConnectionDialog.tsx:2432`](../../../src/features/connections/ConnectionDialog.tsx#2432) — `<DialogContent>` |
| [`src/features/connections/BootstrapCommandsDialog.tsx:133`](../../../src/features/connections/BootstrapCommandsDialog.tsx#133) — `<DialogContent>` |
| [`src/features/connections/ConnectionUrlDialog.tsx:61`](../../../src/features/connections/ConnectionUrlDialog.tsx#61) — `<DialogContent>` |
| [`src/features/settings/SettingsDialog.tsx:32`](../../../src/features/settings/SettingsDialog.tsx#32) — `<DialogContent>` |
| [`src/features/connections/EditTagsDialog.tsx:137`](../../../src/features/connections/EditTagsDialog.tsx#137) — `<DialogContent>` |
| [`src/features/connections/EncodingDialog.tsx:86`](../../../src/features/connections/EncodingDialog.tsx#86) — `<DialogContent>` |
| [`src/features/connections/ExportConnectionsDialog.tsx:85`](../../../src/features/connections/ExportConnectionsDialog.tsx#85) — `<DialogContent>` |
| [`src/features/connections/GroupNameDialog.tsx:260`](../../../src/features/connections/GroupNameDialog.tsx#260) — `<DialogContent>` |
| [`src/features/notify/DonePopup.tsx:35`](../../../src/features/notify/DonePopup.tsx#35) — `<AlertDialogContent>` |
| [`src/features/datagrid/quicklook/QuickLook.tsx:896`](../../../src/features/datagrid/quicklook/QuickLook.tsx#896) — `<DialogContent>` |
| [`src/features/assistant/AgentDialog.tsx:65`](../../../src/features/assistant/AgentDialog.tsx#65) — `<DialogContent>` |
| [`src/features/queries/SavedQueryDialog.tsx:151`](../../../src/features/queries/SavedQueryDialog.tsx#151) — `<DialogContent>` |
| [`src/features/connections/HostKeyPrompt.tsx:184`](../../../src/features/connections/HostKeyPrompt.tsx#184) — `<AlertDialogContent>` |
| [`src/features/queries/QueriesPane.tsx:752`](../../../src/features/queries/QueriesPane.tsx#752) — `<AlertDialogContent>` |
| [`src/features/connections/ImportConnectionsDialog.tsx:290`](../../../src/features/connections/ImportConnectionsDialog.tsx#290) — `<DialogContent>` |
| [`src/features/editor/HistorySheet.tsx:304`](../../../src/features/editor/HistorySheet.tsx#304) — `<SheetContent>` |
| [`src/features/editor/HistorySheet.tsx:498`](../../../src/features/editor/HistorySheet.tsx#498) — `<AlertDialogContent>` |
| [`src/features/connections/Launcher.tsx:1159`](../../../src/features/connections/Launcher.tsx#1159) — `<AlertDialogContent>` |
| [`src/features/datagrid/editors/JsonEditorDialog.tsx:70`](../../../src/features/datagrid/editors/JsonEditorDialog.tsx#70) — `<DialogContent>` |
| [`src/features/editor/QueryParamsDialog.tsx:39`](../../../src/features/editor/QueryParamsDialog.tsx#39) — `<DialogContent>` |
| [`src/features/connections/PasswordPrompt.tsx:44`](../../../src/features/connections/PasswordPrompt.tsx#44) — `<DialogContent>` |
| [`src/features/editor/LargeFileDialog.tsx:33`](../../../src/features/editor/LargeFileDialog.tsx#33) — `<AlertDialogContent>` |
| [`src/features/connections/SshPrompt.tsx:141`](../../../src/features/connections/SshPrompt.tsx#141) — `<AlertDialogContent>` |
| [`src/features/metrics/BoardDialogs.tsx:75`](../../../src/features/metrics/BoardDialogs.tsx#75) — `<DialogContent>` |
| [`src/features/metrics/BoardDialogs.tsx:179`](../../../src/features/metrics/BoardDialogs.tsx#179) — `<DialogContent>` |
| [`src/features/metrics/BoardDialogs.tsx:228`](../../../src/features/metrics/BoardDialogs.tsx#228) — `<AlertDialogContent>` |
| [`src/features/admin/UserManagement.tsx:121`](../../../src/features/admin/UserManagement.tsx#121) — `<DialogContent>` |
| [`src/features/admin/UserManagement.tsx:459`](../../../src/features/admin/UserManagement.tsx#459) — `<AlertDialogContent>` |
| [`src/features/admin/UserManagement.tsx:487`](../../../src/features/admin/UserManagement.tsx#487) — `<AlertDialogContent>` |
| [`src/features/admin/SchemaDialogs.tsx:90`](../../../src/features/admin/SchemaDialogs.tsx#90) — `<DialogContent>` |
| [`src/features/admin/SchemaDialogs.tsx:187`](../../../src/features/admin/SchemaDialogs.tsx#187) — `<AlertDialogContent>` |
| [`src/features/appearance/ThemeEditorDialog.tsx:56`](../../../src/features/appearance/ThemeEditorDialog.tsx#56) — `<DialogContent>` |
| [`src/features/admin/ProcessList.tsx:67`](../../../src/features/admin/ProcessList.tsx#67) — `<DialogContent>` |
| [`src/features/admin/ProcessList.tsx:506`](../../../src/features/admin/ProcessList.tsx#506) — `<AlertDialogContent>` |
| [`src/features/plugins/DummyDataDialog.tsx:151`](../../../src/features/plugins/DummyDataDialog.tsx#151) — `<DialogContent>` |
| [`src/features/plugins/PluginPrompts.tsx:122`](../../../src/features/plugins/PluginPrompts.tsx#122) — `<AlertDialogContent>` |
| [`src/features/plugins/PluginManager.tsx:160`](../../../src/features/plugins/PluginManager.tsx#160) — `<DialogContent>` |
| [`src/features/plugins/PluginManager.tsx:235`](../../../src/features/plugins/PluginManager.tsx#235) — `<AlertDialogContent>` |
| [`src/features/admin/DatabaseDialogs.tsx:133`](../../../src/features/admin/DatabaseDialogs.tsx#133) — `<DialogContent>` |
| [`src/features/admin/DatabaseDialogs.tsx:320`](../../../src/features/admin/DatabaseDialogs.tsx#320) — `<DialogContent>` |
| [`src/features/admin/DatabaseDialogs.tsx:397`](../../../src/features/admin/DatabaseDialogs.tsx#397) — `<AlertDialogContent>` |
| [`src/features/drivers/redis/NewKeyDialog.tsx:58`](../../../src/features/drivers/redis/NewKeyDialog.tsx#58) — `<DialogContent>` |
| [`src/features/drivers/redis/QuestionDialog.tsx:46`](../../../src/features/drivers/redis/QuestionDialog.tsx#46) — `<DialogContent>` |
| [`src/features/diagram/DiagramDialog.tsx:613`](../../../src/features/diagram/DiagramDialog.tsx#613) — `<DialogContent>` |
| [`src/features/drivers/mongodb/QuestionDialog.tsx:46`](../../../src/features/drivers/mongodb/QuestionDialog.tsx#46) — `<DialogContent>` |
| [`src/features/drivers/elasticsearch/QuestionDialog.tsx:46`](../../../src/features/drivers/elasticsearch/QuestionDialog.tsx#46) — `<DialogContent>` |
| [`src/features/drivers/dynamodb/TableDialogs.tsx:53`](../../../src/features/drivers/dynamodb/TableDialogs.tsx#53) — `<DialogContent>` |
| [`src/features/drivers/dynamodb/TableDialogs.tsx:140`](../../../src/features/drivers/dynamodb/TableDialogs.tsx#140) — `<DialogContent>` |

