# TablePlus Windows — direct interaction recording

Follow-up: [Export, Import, Details, Columns and pagination flows](../tableplus-windows-2026-11-06-transfer/flow-log.md), observed in the same installed app on November 6.

Observed on 6 November 2026 (Asia/Jakarta), using installed TablePlus 27.2.0 (412), free trial, dark theme. SQLite 3.51.1; existing TABLER SAMPLE connection to this repository's dev/fixtures/sample.sqlite. Workspace maximized to 1280 × 752 logical pixels.

This is a step-by-step observation log with screenshots, not a video or latency benchmark. Inputs were sent through Windows Computer Use. Workspace accessibility returned null, so workspace outcomes below are based on visible screenshots and subsequent keyboard responses. No database edits were typed or committed. Only the local SQLite connection was opened; production connections were not used.

Existing state matters: users had a visible Raw SQL filter draft `role = 'admin'`, but the table displayed all 61 rows. We did not apply or clear this draft. The SQL editor already contained `SELECT id, name, role FROM users WHERE role = 'admin' LIMIT 10;`. This existing SELECT was executed once.

## Initial interaction sequence

1. Launch TablePlus. Welcome shows Version 27.2.0 (412), free trial, and saved connections.
2. Double-click TABLER SAMPLE. A separate workspace window opens with the object sidebar and an empty center; Details says No row selected.
3. Single-click users in the sidebar. A users tab appears; Data shows 61 rows. This observation does not establish a universal preview-tab policy.
4. Maximize the window.
5. Click users row id=5, name. The whole row becomes blue, the focused cell has a red outline and handle, Details shows id=5, and the footer says one row selected.
6. Press Right. The focused cell becomes nickname (NULL), retaining the row selection.
7. Press Enter. An inline editor replaces the NULL placeholder with an empty editing surface.
8. Press Escape. NULL is shown again; the cell and row remain selected. No value was entered.
9. Scroll down 450 wheel units over the grid. Row 12 is near the top; Details still shows id=5 even though that row is offscreen.
10. Single-click posts in the sidebar. A second tab opens; users remains available. Posts shows its own unselected grid and No row selected in Details.
11. Click the users tab. Its scrolled position is retained (row 12 near the top), the footer still reports one selected row, and Details again shows id=5. It does not jump to reveal the offscreen selection.
12. Press Down without clicking the grid. Selection advances to id=6, nickname; the grid scrolls to reveal it and Details changes to id=6. This is behavioral evidence of keyboard continuity, not an accessibility-focus measurement.
13. Press Tab in selection mode. Focus advances to role on id=6 without opening an inline editor. Evidence: [01](screenshots/01-grid-navigation.jpeg).

## Saved transition evidence

| Step | Input                           | Visible result                                                                                                                               | Screenshot                                                     |
| ---- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| 14   | Click Structure                 | Structure replaces Data inside users; Details says No row selected.                                                                          | [02](screenshots/02-structure.jpeg)                            |
| 15   | Click Data                      | Restores id=6 role selection, scroll position, and Details.                                                                                  | [03](screenshots/03-data-after-structure.jpeg)                 |
| 16   | Click Filters                   | Existing filter bar disappears; selected row remains and viewport gains height. No filter is applied.                                        | [04](screenshots/04-filter-toggle.jpeg)                        |
| 17   | Click SQL toolbar button        | SQL Query tab opens with the existing SELECT text and editor controls.                                                                       | [05](screenshots/05-sql-editor.jpeg)                           |
| 18   | Click Run Current               | Returns 10 admin rows. Footer displays 116 ms for this run. This is one displayed query duration, not an interaction-latency benchmark.      | [06](screenshots/06-select-results.jpeg)                       |
| 19   | Click users tab                 | Restores id=6 role selection, Details, and hidden filter-bar state.                                                                          | [07](screenshots/07-table-return-after-query.jpeg)             |
| 20   | Scroll down 450 units           | Row 17 near viewport top; selected id=6 is offscreen. Details still shows id=6.                                                              | [08](screenshots/08-selection-offscreen.jpeg)                  |
| 21   | Click posts tab                 | Posts shows its own grid, starting near row 1, with no row selected.                                                                         | [09](screenshots/09-switch-to-posts.jpeg)                      |
| 22   | Click users tab                 | Row 17 remains near viewport top. Details still shows id=6; footer still says one selected row. Selection is not forcibly revealed.          | [10](screenshots/10-return-preserves-offscreen-selection.jpeg) |
| 23   | Press Down immediately          | Advances from id=6 to id=7 in role; reveals row 7 and updates Details. No grid click is needed.                                              | [11](screenshots/11-down-restores-keyboard-continuity.jpeg)    |
| 24   | Press Enter                     | Opens inline editor on id=7 role. Existing text `editor` is visibly selected.                                                                | [12](screenshots/12-enter-opens-inline-editor.jpeg)            |
| 25   | Press Tab without changing text | Moves to is_active on the same row AND opens its inline editor. Raw boolean value `1` is visibly selected instead of the display label TRUE. | [13](screenshots/13-tab-from-inline-editor.jpeg)               |
| 26   | Press Escape                    | Exits editing; is_active displays TRUE again, with row and cell selection retained.                                                          | [14](screenshots/14-escape-returns-to-selection.jpeg)          |

Final application state: users Data tab, id=7 is_active selected, editor closed, Filters hidden; users, posts, and SQL Query tabs remain open. Query execution may update TablePlus history; database contents were not intentionally changed.

## Contracts for Tabler

- Keep viewport, selection, Details context, and filter-bar visibility independently per table tab.
- Returning to a tab preserves viewport even when selection is offscreen. A navigation key subsequently reveals the newly focused cell.
- Returning by clicking a tab supports immediate arrow navigation in its grid.
- Data → Structure → Data restores the data browsing context.
- Tab has different behavior by mode: selection mode moves focus; edit mode continues editing in the next cell.
- Escape exits inline editing and preserves the cell selection and the original NULL/boolean display form.

Since this recording, `DataGrid.finishEdit` now stages the current edit and opens the next editable cell on Tab (or the previous one on Shift+Tab), matching steps 24–25; `DataGrid.test.tsx` covers next-cell editing, the row boundary, reverse navigation, and Escape. The implementation and regression test are present, but the test was not run in this goal turn. Tabler's viewport restoration also now has a source test for selection and both scroll axes; a live Windows check of keyboard continuity after a tab switch remains open.

## Limits and corrections

This session did not test changed-value staging, commit/discard, undo, selection ranges, horizontal viewport restoration, sort/filter application, reconnection, network latency, or other database drivers. No claim of complete TablePlus parity follows from these 26 steps. Screenshots are point-in-time evidence, not proof of frame rate or absence of flicker.

An earlier direct-app report already exists in ../tableplus-windows-2026-11-03/report.md (untracked in this checkout). The earlier chat answer saying there was no direct recording was too broad: the old functional spec was public-source research, but that separate November 3 report was already present. This November 6 session independently re-observed interaction details rather than treating the older report as live evidence.
