# Inventaris titik dialog Tabler — 30 November 2026

Checkout: `9df7e04c29e237c3dbab80f945b427a6714a6082`. Ini daftar titik render JSX eksplisit di `src/features` dan `src/app`, tanpa file test. Bukan daftar window runtime dan tidak mencakup wrapper dinamis, popover, file picker native, atau window Tauri. Jumlah titik: 
79
 dalam 
63
 file.

Hitungan per komponen: 
AlertDialogContent: 27, DialogContent: 50, SheetContent: 2
.

Reproduksi: `rg -n '<(AlertDialogContent|DialogContent|SheetContent|DrawerContent)' src/features src/app --glob '!**/*.test.*'`

```text
src/app\CustomizeToolbar.tsx:282:      <DialogContent
src/features\import\SqlImportDialog.tsx:161:      <DialogContent
src/features\updater\UpdateDialog.tsx:108:      <DialogContent
src/features\import\CsvImportWizard.tsx:481:      <DialogContent
src/features\diagram\DiagramDialog.tsx:613:      <DialogContent
src/features\settings\SettingsDialog.tsx:32:        <DialogContent
src/features\deeplink\FilterConfirmDialog.tsx:33:      <AlertDialogContent className="data-[size=default]:sm:max-w-[34rem]">
src/features\safety\SafetyHost.tsx:300:      <AlertDialogContent
src/features\sqlviewer\SqlViewerHost.tsx:51:      <DialogContent
src/features\export\ExportDialog.tsx:747:      <DialogContent
src/features\metrics\BoardDialogs.tsx:75:      <DialogContent className="sm:max-w-md">
src/features\metrics\BoardDialogs.tsx:179:      <DialogContent className="sm:max-w-md">
src/features\metrics\BoardDialogs.tsx:228:      <AlertDialogContent className="data-[size=default]:sm:max-w-md">
src/features\table-tab\TableTab.tsx:1307:        <AlertDialogContent className="data-[size=default]:sm:max-w-md">
src/features\results\RerunConfirmDialog.tsx:35:      <AlertDialogContent
src/features\tabs\WorkspaceSwitcher.tsx:190:      <DialogContent
src/features\sidebar\HistoryPane.tsx:659:        <AlertDialogContent className="data-[size=default]:sm:max-w-md">
src/features\sidebar\HistoryPane.tsx:677:        <AlertDialogContent className="data-[size=default]:sm:max-w-md">
src/features\sidebar\HistoryPane.tsx:693:        <AlertDialogContent className="data-[size=default]:sm:max-w-[34rem]">
src/features\mcp\McpSettings.tsx:279:        <AlertDialogContent className="data-[size=default]:sm:max-w-[34rem]">
src/features\plugins\PluginPrompts.tsx:122:      <AlertDialogContent className="data-[size=default]:sm:max-w-md">
src/features\sidebar\GroupDialog.tsx:234:      <DialogContent className="sm:max-w-[34rem]">
src/features\tabs\UnsavedChangesDialog.tsx:119:      <AlertDialogContent
src/features\plugins\PluginManager.tsx:160:        <DialogContent className="flex h-[min(34rem,calc(100dvh-4rem))] flex-col sm:max-w-[min(48rem,calc(100%-2rem))]">
src/features\plugins\PluginManager.tsx:235:        <AlertDialogContent className="data-[size=default]:sm:max-w-md">
src/features\connections\ConnectionDialog.tsx:2425:      <DialogContent
src/features\connections\EditTagsDialog.tsx:137:      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-[34rem]">
src/features\datagrid\quicklook\QuickLook.tsx:847:      <DialogContent
src/features\connections\ConnectionUrlDialog.tsx:61:      <DialogContent
src/features\connections\BootstrapCommandsDialog.tsx:133:        <DialogContent className="flex flex-col sm:max-w-[34rem]" {...guard.contentProps}>
src/features\lock\SecuritySettings.tsx:92:      <DialogContent className="sm:max-w-md" data-scope="dialog">
src/features\backup\BackupDialog.tsx:482:      <DialogContent
src/features\plugins\DummyDataDialog.tsx:151:      <DialogContent className="flex h-[min(34rem,calc(100dvh-4rem))] flex-col sm:max-w-[min(48rem,calc(100%-2rem))]">
src/features\connections\EncodingDialog.tsx:86:      <DialogContent className="sm:max-w-[34rem]">
src/features\connections\ExportConnectionsDialog.tsx:85:      <DialogContent className="sm:max-w-[34rem]">
src/features\connections\ImportConnectionsDialog.tsx:290:      <DialogContent
src/features\connections\HostKeyPrompt.tsx:184:      <AlertDialogContent
src/features\queries\SavedQueryDialog.tsx:151:        <DialogContent className="sm:max-w-[34rem]" onKeyDown={onKeyDown} {...guard.contentProps}>
src/features\queries\QueriesPane.tsx:752:        <AlertDialogContent className="data-[size=default]:sm:max-w-md">
src/features\connections\GroupNameDialog.tsx:260:      <DialogContent className="sm:max-w-md">
src/features\commit\WorkspaceSheet.tsx:356:      <SheetContent
src/features\connections\Launcher.tsx:1159:        <AlertDialogContent className="data-[size=default]:sm:max-w-md">
src/features\connections\PasswordPrompt.tsx:44:      <DialogContent className="sm:max-w-md" showCloseButton={false}>
src/features\connections\SshPrompt.tsx:141:      <AlertDialogContent className="grid-cols-1 data-[size=default]:sm:max-w-[34rem]">
src/features\locations\LocationsSettings.tsx:259:        <AlertDialogContent className="data-[size=default]:sm:max-w-md">
src/features\datagrid\editors\JsonEditorDialog.tsx:70:      <DialogContent
src/features\editor\LargeFileDialog.tsx:33:      <AlertDialogContent className="data-[size=default]:sm:max-w-md">
src/features\structure\ShowDdlDialog.tsx:62:      <DialogContent
src/features\editor\HistorySheet.tsx:304:      <SheetContent
src/features\editor\HistorySheet.tsx:498:        <AlertDialogContent className="data-[size=default]:sm:max-w-md">
src/features\structure\TriggerEditorDialog.tsx:60:        <DialogContent
src/features\structure\KeyDialogs.tsx:254:      <DialogContent
src/features\palette\CommandPalette.tsx:220:      <DialogContent
src/features\editor\QueryParamsDialog.tsx:39:    <DialogContent className="sm:max-w-[34rem]" onKeyDown={onKeyDown}>
src/features\structure\TableDialogs.tsx:282:        <DialogContent
src/features\structure\TableDialogs.tsx:576:      <DialogContent className="sm:max-w-md">
src/features\structure\TableDialogs.tsx:653:      <AlertDialogContent className="data-[size=default]:sm:max-w-md">
src/features\structure\TableDialogs.tsx:733:      <AlertDialogContent
src/features\assistant\AgentDialog.tsx:65:      <DialogContent className="sm:max-w-[34rem]">
src/features\notify\DonePopup.tsx:35:      <AlertDialogContent
src/features\objects\ItemOverview.tsx:353:      <DialogContent className="flex h-[min(80dvh,calc(100dvh-4rem))] flex-col sm:max-w-[min(72rem,calc(100%-2rem))]">
src/features\admin\UserManagement.tsx:121:      <DialogContent className="flex h-[min(720px,calc(100dvh-4rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(980px,calc(100%-2rem))]">
src/features\admin\UserManagement.tsx:459:          <AlertDialogContent className="data-[size=default]:sm:max-w-md">
src/features\admin\UserManagement.tsx:487:          <AlertDialogContent className="data-[size=default]:sm:max-w-md">
src/features\admin\DatabaseDialogs.tsx:133:      <DialogContent className="sm:max-w-[34rem]" onKeyDown={onKeyDown}>
src/features\admin\DatabaseDialogs.tsx:320:      <DialogContent className="sm:max-w-md">
src/features\admin\DatabaseDialogs.tsx:397:      <AlertDialogContent
src/features\objects\ObjectDialogs.tsx:151:      <DialogContent
src/features\admin\SchemaDialogs.tsx:90:      <DialogContent className="sm:max-w-[34rem]">
src/features\admin\SchemaDialogs.tsx:187:      <AlertDialogContent className="data-[size=default]:sm:max-w-md">
src/features\admin\ProcessList.tsx:67:      <DialogContent className="flex h-[min(680px,calc(100dvh-4rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(1120px,calc(100%-2rem))]">
src/features\admin\ProcessList.tsx:506:      <AlertDialogContent className="data-[size=default]:sm:max-w-md">
src/features\appearance\ThemeEditorDialog.tsx:56:      <DialogContent
src/features\drivers\mongodb\QuestionDialog.tsx:46:      <DialogContent className="sm:max-w-[34rem]">
src/features\drivers\elasticsearch\QuestionDialog.tsx:46:      <DialogContent className="sm:max-w-[34rem]">
src/features\drivers\redis\NewKeyDialog.tsx:58:      <DialogContent className="sm:max-w-[34rem]">
src/features\drivers\redis\QuestionDialog.tsx:46:      <DialogContent className="sm:max-w-[34rem]">
src/features\drivers\dynamodb\TableDialogs.tsx:53:      <DialogContent className="sm:max-w-[34rem]">
src/features\drivers\dynamodb\TableDialogs.tsx:140:      <DialogContent className="flex h-[min(40rem,calc(100dvh-4rem))] flex-col sm:max-w-[min(56rem,calc(100%-2rem))]">
```
