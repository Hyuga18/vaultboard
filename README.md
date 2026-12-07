# VaultBoard (`v0.2.2`)

Plain-Markdown Obsidian Kanban plugin with bold ticket ID pills, collapsible columns, soft WIP limits, wide 2-column card detail modals, editable checklists, tag chip autocomplete, screenshot pasting (`Ctrl/⌘+V`), and dated comment threads with native `![[image.png]]` embed rendering.

## Compatibility

- Reads and writes existing `obsidian-kanban` Markdown boards (`## Column`, `**Complete**`, `- [ ]` / `- [x]`, `%% kanban:settings` JSON) without moving data to a database or opaque JSON store.
- Keeps untouched lines byte-identical on round-trip. Ignores numeric PR references like `(#129)` when scanning `#tags`.
- Creates linked card notes lazily in `new-note-folder` on the first detail edit or comment, upgrading `**AU-106**` to `**[[15 Kanban/Cards/AniUgnay/AU-106|AU-106]]**`.
- Preserves unknown YAML frontmatter fields, annotated `##` headings, custom `##` sections, and nested bullet sub-items in card notes.

## Coexistence with `obsidian-kanban`

By default, VaultBoard auto-opens notes with `vaultboard: true` in frontmatter and leaves `kanban-plugin: board` notes to your existing Kanban plugin.

To open an existing board in VaultBoard:
- Right-click the file in Obsidian → **Open with VaultBoard**, or
- Run **VaultBoard: Open active file as board** from the command palette, or
- Click the columns ribbon icon.

Once you want VaultBoard to open every `kanban-plugin: board` note automatically, enable **Auto-open kanban-plugin boards** in **Settings → VaultBoard**.

## Local development

```bash
npm install
npm run typecheck
npm test
npm run build:vault
```

`build:vault` copies `dist/{main.js,manifest.json,styles.css}` into `$OBSIDIAN_VAULT_DIR/.obsidian/plugins/vaultboard/` (defaults to `/Users/meinardga/Library/Mobile Documents/iCloud~md~obsidian/Documents/Meinard`).
