# VaultBoard — v0.1 Specification

Agreed with Meinard on 2026-12-06 (Grilling Round 1, Q1–Q10, adapted from Ticketo's structural board and detail patterns with no Tito branding or code copied).

## Goal

A local, plain-Markdown Obsidian Kanban plugin (`vaultboard`) that gives Jira/Ticketo-style board clarity and card detail workflows (description, result, checks, clickable checklists, metadata rail, and dated comments/feedback with screenshot embeds) while keeping every board and ticket readable and editable by humans, Obsidian search, and AI assistants (Antigravity, Claude Code, Codex).

## Repo & install target

- **Plugin name / ID:** `VaultBoard` / `vaultboard`
- **Source folder:** `/Users/meinardga/Documents/Programing Files/vaultboard`
- **Obsidian install folder:** `/Users/meinardga/Documents/Obsidian/Meinard/.obsidian/plugins/vaultboard/` (`main.js`, `manifest.json`, `styles.css`)
- **Build command:** `pnpm build` (bundle with `esbuild`), `pnpm build:vault` (copies built files to the vault plugin folder).
- **Git:** Managed by Meinard (no `git init`, branches, commits, or pushes by assistants).

## Confirmed design decisions (Q1–Q10)

1. **Markdown compatibility & coexistence (Q2):**
   - Reads and writes existing board files (`## Column`, optional `**Complete**` marker, `- [ ]` / `- [x]` card items, `%% kanban:settings` JSON block).
   - Opens automatically for notes with `vaultboard: true` in frontmatter, plus a command/ribbon toggle to open any `kanban-plugin: board` note in VaultBoard without overwriting data.
   - Never moves to an opaque JSON store; external edits (by Obsidian editor or AI assistants) reload cleanly via vault `modify` events.
2. **Card detail modal (Q3, updated after Ticketo check):**
   - **Desktop:** wide centered 2-column split modal (`max-width: min(96vw, 72rem)`, `max-height: 92vh`, grid `1.65fr` main / `1fr` metadata rail), each pane independently scrollable.
   - **Narrow panes / mobile:** bottom sheet (`92dvh`) stacking metadata below main content.
   - Unsaved-changes guard when closing mid-edit.
3. **Detail modal contents & lazy card notes (Q4):**
   - *Left pane:* Checklist items (`## Acceptance criteria` and `## Pending / follow-ups`, clickable in place), **Description** (rendered Markdown preview + Edit toggle), **Result & Checks** (rendered Markdown preview + Edit toggle), and **Feedback & comments** thread with a bottom composer (`Cmd/Ctrl+Enter` appends `- **YYYY-MM-DD HH:mm · Meinard:** <text>` and supports `![[image.png]]` vault embeds).
   - *Right rail:* Column / Status dropdown (moves card between columns live), Tags (`#code`, `#security`, ...), Track (`[v1]`, `[v2]`, `[app]`), Frontmatter fields (`version`, `review`, `branch`, `pr`), Created / Updated dates, and **Open full note**.
   - *Lazy note creation:* untouched backlog cards remain single lines in the board `.md`. A card note (`15 Kanban/Cards/<Project>/<ID>.md`, matching `Templates/Kanban Card.md`) is created automatically only on the first detail save or posted comment, and the card's bold ID upgrades from `**AU-106**` to `**[[15 Kanban/Cards/AniUgnay/AU-106|AU-106]]**`.
4. **Bold ticket IDs & auto-numbering (Q5):**
   - Per-board prefix setting (`AU`, `AD`, ...), auto-inferred from existing cards when absent.
   - Adding a card via a column's `+` button scans both the board file and `new-note-folder` for the highest numeric ID and assigns the next unused integer (`**AU-107**`, `**AD-48**`).
   - Card keys render bold in accent color (high contrast in both light and dark themes; struck through and muted in `Done`).
5. **WIP limits (Q6):**
   - Parses `(max N)` in column headings (e.g. `In progress (max 3)`).
   - **Soft limit:** shows `count/max` in tabular numerals; amber at `count === max`, red with warning state when `count > max`. Drops remain allowed.
6. **Toolbar & filtering (Q7):**
   - Single compact row: live search (matches ID, title, tag, inline note), tag filter selector/pills, auto-detected `[track]` chips (when a board uses them), `filtered / total` counter, **Clear filters**, **Compact cards** toggle, **Hide Done** toggle, and **Open as Markdown**.
7. **Visual direction & A/B prototypes (Q8):**
   - Clean, flat geometry adapted from Ticketo (fixed `272–288px` columns, recessed board canvas, 3-row card layout, hairline borders, zero resting shadow), bound to Obsidian CSS theme variables so light and dark themes stay native.
   - Two side-by-side interactive HTML prototypes built first (`prototypes/prototype-a.html` with design skills; `prototypes/prototype-b.html` without), inspected before building the plugin.
8. **Platform & v0.1 non-goals (Q9):**
   - `isDesktopOnly: false`. Desktop gets full drag-and-drop (cards within and across columns; clicks on card key/title stop drag propagation to open the modal cleanly). Touch/mobile uses the modal's column selector instead of fragile touch dragging.
   - *Out of scope for v0.1:* Obsidian community store submission, swimlanes, calendar/timeline views, recurring cards, multi-select bulk actions, Jira/GitHub sync.

## Architecture (planned once prototype is chosen)

```text
vaultboard/
├── manifest.json
├── package.json
├── tsconfig.json
├── esbuild.config.mjs
├── scripts/install-vault.mjs   # copies main.js, manifest.json, styles.css to vault
├── docs/spec.md
├── prototypes/                 # throwaway A/B HTML mockups (removed or kept out of bundle)
└── src/
    ├── main.ts                 # plugin registration, FileView, commands, ribbon
    ├── types.ts                # Board, Column, Card, CardNote, BoardSettings
    ├── parser/
    │   ├── board-md.ts         # lossless Markdown <-> Board serializer + unit tests
    │   └── card-note.ts        # frontmatter + section parser/writer + comment appender + tests
    ├── state/
    │   └── numbering.ts        # next ticket ID scanner + filter logic + unit tests
    ├── ui/
    │   ├── BoardView.tsx       # toolbar, horizontal column grid, drag-and-drop
    │   ├── Column.tsx          # status header, WIP badge, inline + add card
    │   ├── Card.tsx            # 3-row flat card (normal + compact)
    │   └── CardModal.tsx       # 2-column split dialog + mobile bottom sheet + comment composer
    └── styles.css              # scoped .vb-* classes wired to Obsidian CSS vars
```
