# GridCraft follow-up

## Logic issues for a separate change

| Where | What can happen today | Proposed fix and regression check |
| --- | --- | --- |
| [Headless spreadsheet edits](../scripts/mcp/estimate-core-ops.cjs), `editItemExcel` and `makeMultiItemExcel` | These headless editing commands write the legacy `spreadsheet` field. After an item has a GridCraft workbook, the desktop editor reads `gridcraft` first. A tool can report a successful edit while the desktop shows the old cell or quantity. | Route headless edits of migrated items through the GridCraft engine. Change a formula through the tool, reopen the same workbook on the desktop and check its value and the shared members’ totals. |
| [Headless project selection](../scripts/mcp/mcp-server.cjs), `ensureProject` | With project A active, requesting a missing path B can return A paired with B’s path. A later save can put A’s data at B. | Distinguish an explicit missing path from the current in-memory project. Exercise that sequence in a temporary directory and check both files. |
| [Project autosave](../src/renderer/src/App.tsx), `ProjectAutosaveController` | A background save rejection is swallowed. The project remains dirty, but a user who stops editing receives no explanation and the timer depends on another state change to retry. | Surface the error on the project that failed, retain unsaved state and offer retry. Check an unavailable folder followed by a successful retry. |
| [Detaching a shared item](../src/renderer/src/store/useStore.ts), `detachItemFromSharedSheet` | The detached item can still open the entire shared worksheet, including other items’ rows. | Track each merged block so detaching can recover its rows, formulas, and quantity cell as a standalone sheet. |

## Further performance options

- **Very large individual workbooks.** The embedded GridCraft engine still parses the selected XLSX and serializes edited XLSX data in its WebAssembly UI thread. A dedicated worker could move that work off the UI thread. It would need an engine-level handoff that preserves drafts, formula results, named cells and undo. The strongest reason to pursue this would be a long pause on one particular large sheet after the editor is warm. [Web Workers](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Using_web_workers)
- **Projects with thousands of expanded rows.** The Explorer now builds rows for expanded branches and uses each row’s neighbors for its move arrows. If showing thousands of rows at once becomes important, virtualize the flattened visible rows and preserve focus, renaming, shared groups, and tutorial anchors as rows scroll offscreen.
- **Very large project metadata.** Desktop saves update changed workbook blobs individually. The project tree and dashboard metadata still share one JSON manifest. Splitting that metadata into per-component records is a further option if saving a project with particularly large dashboards remains slow.
- **Excel export dimensions.** The item and component Excel writers currently request a full GridCraft JSON export to recover row heights, hidden rows and column widths. A native dimensions-only query would reduce temporary memory while exporting a long workbook. Preserve custom dimensions and hidden rows in the resulting XLSX.
- **More worksheet features in merges.** Merging now carries pictures, shapes, charts, and ordinary Excel tables with their rows. Incoming sheets with pivot tables, slicers, conditional formatting, standalone worksheet filters, or connected tables still need a transfer path that preserves those features.
- **Browser-only editing.** The browser project picker expands workbook data for a self-contained JSON save. The desktop has indexed workbook reads. A browser implementation targeting equally large projects could read selected blobs from a worker-backed persistent database, with a portable export when the user saves a copy.

## Storage choice

The desktop keeps each XLSX as an indexed binary entry in the same portable project file. SQLite transactions allow the manifest and changed workbooks to commit together. An ordinary SQLite table with a separate key index suits large binary entries and lets the application enumerate workbook IDs independently of the XLSX contents. Tauri carries the selected workbook as binary data across the desktop bridge. [SQLite application files](https://www.sqlite.org/appfileformat.html) · [SQLite guidance for large rows](https://sqlite.org/withoutrowid.html) · [Tauri binary requests and responses](https://v2.tauri.app/develop/calling-rust/)

## Editor build size

The original WebAssembly file was 51,388,955 bytes. With debugging names removed, the optimized editor is 40,322,084 bytes. A ThinLTO build of the updated editor produced 44,955,290 bytes. The release script keeps the smaller configuration. These figures describe file size only.
