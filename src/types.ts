export type ColumnCategory = "todo" | "progress" | "waiting" | "done";

export interface TagColorSetting {
  tagKey: string;
  color?: string;
  backgroundColor?: string;
}

export interface MetadataKeySetting {
  metadataKey: string;
  label?: string;
  shouldHideLabel?: boolean;
  containsMarkdown?: boolean;
}

export interface BoardSettings {
  "kanban-plugin"?: string;
  "list-collapse"?: boolean[];
  "show-checkboxes"?: boolean;
  "tag-colors"?: TagColorSetting[];
  "move-dates"?: boolean;
  "new-note-folder"?: string;
  "new-note-template"?: string;
  "metadata-keys"?: MetadataKeySetting[];
  "vaultboard-prefix"?: string;
  "repo-url"?: string;
  [key: string]: unknown;
}

export interface BoardCard {
  /** Runtime unique identifier for DOM/DnD tracking (not persisted). */
  uid: string;
  /** Exact source line before mutations (used for lossless round-trips). */
  rawLine: string;
  /** True when fields have changed and line must be regenerated on save. */
  dirty: boolean;
  /** Optional indented continuation lines directly below this card line. */
  trailingRawLines: string[];
  /** Checkbox state (`- [x]` vs `- [ ]`). */
  done: boolean;
  /** True for non-ticket checklist rows like `Board rules: ...`. */
  isRuleOrNote: boolean;
  /** Ticket identifier (e.g. `AU-20`, `AD-31`), null for non-ticket rows. */
  ticketId: string | null;
  /** Vault-relative note target inside wikilink without `.md` (if linked). */
  notePath: string | null;
  /** Whether the ID or wikilink was wrapped in `**...**`. */
  boldId: boolean;
  /** Completion date prefix `YYYY-MM-DD` (before `·`), if present. */
  doneDate: string | null;
  /** Optional bracketed track token (e.g. `v1`, `v2`, `paper`, `app`). */
  track: string | null;
  /** Card title text (excluding ID, date, track, trailing due note, tags, `<br>` note). */
  title: string;
  /** Optional text extracted from `(due ...)`. */
  dueNote: string | null;
  /** Letter-leading `#tag` tokens (never PR numbers like `#129`). */
  tags: string[];
  /** Inline secondary summary text following `<br>`, if present. */
  inlineNote: string | null;
}

export interface InterleavedBlock {
  /** UID of the card immediately preceding this unindented raw block, or null if unknown. */
  afterCardUid: string | null;
  lines: string[];
}

export interface BoardColumn {
  /** Runtime unique identifier. */
  id: string;
  /** Exact `## ...` heading line verbatim. */
  rawHeading: string;
  /** Text after `## `. */
  headingText: string;
  /** Clean display title without `(max N)` or parenthetical annotation. */
  title: string;
  /** Non-WIP parenthetical annotation, e.g. `commitment point`. */
  subtitle: string;
  /** Soft WIP limit extracted from `(max N)`, or null if none. */
  wipLimit: number | null;
  /** Accent/behavior bucket inferred from heading text. */
  category: ColumnCategory;
  /** Whether a literal `**Complete**` marker appeared before the cards. */
  hasCompleteMarker: boolean;
  /** Lines between `## Heading` and the first card (including blank lines and `**Complete**`). */
  leadingLines: string[];
  /** Unindented non-task blocks occurring between cards, anchored without moving with dragged cards. */
  interleavedBlocks: InterleavedBlock[];
  /** Non-card lines after the last card (excluding trailing blank lines). */
  extraTrailingLines: string[];
  /** Blank lines separating this column from the next column or footer. */
  trailingBlankLines: string[];
  /** Whether trailingBlankLines reflects the original parsed file (even if 0 lines). */
  preserveTrailingBlankCount: boolean;
  /** Whether the column already contained cards when parsed (avoids injecting blank lines on tight boards). */
  hadCardsInitially: boolean;
  cards: BoardCard[];
}

export interface ParsedBoard {
  bom: string;
  eol: "\n" | "\r\n";
  hasTrailingNewline: boolean;
  /** Raw YAML frontmatter lines (`---` ... `---`) verbatim, empty if absent. */
  frontmatterLines: string[];
  /** Lines between frontmatter and the first `## ` heading. */
  preambleLines: string[];
  /** Frontmatter flag checks. */
  hasVaultBoardFlag: boolean;
  hasKanbanPluginFlag: boolean;
  columns: BoardColumn[];
  /** Parsed `%% kanban:settings` JSON object (preserving unknown keys). */
  settings: BoardSettings;
  /** Exact raw footer lines starting at `%% kanban:settings` (or trailing lines). */
  footerLines: string[];
  /** Line index of the JSON payload inside `footerLines`, or -1 if absent. */
  settingsJsonLineIndex: number;
  /** Set true when `settings` object was modified and must be re-serialized. */
  settingsDirty: boolean;
}

export type CardSectionKind =
  | "description"
  | "acceptance"
  | "result"
  | "checks"
  | "pending"
  | "comments"
  | "other";

export interface FrontmatterEntry {
  key: string;
  rawLines: string[];
}

export interface CardNoteMeta {
  type: string;
  ticket: string;
  project: string;
  status: string;
  version: string;
  review: string;
  branch: string;
  pr: string;
  created: string;
  updated: string;
  tags: string[];
}

export interface CardNoteSection {
  /** Exact heading text after `## ` (preserved verbatim on save). */
  heading: string;
  kind: CardSectionKind;
  /** Raw lines inside the section (between `## Heading` and next `## Heading`). */
  lines: string[];
}

export interface ChecklistItem {
  sectionIndex: number;
  sectionHeading: string;
  lineIndex: number;
  checked: boolean;
  text: string;
  subLines: string[];
}

export interface CardComment {
  index: number;
  sectionIndex: number;
  startLine: number;
  /** Exclusive end line index within the comments section. */
  endLine: number;
  timestamp: string;
  author: string;
  /** Dedented Markdown body (safe to render with MarkdownRenderer). */
  body: string;
}

export interface ParsedCardNote {
  bom: string;
  eol: "\n" | "\r\n";
  hasTrailingNewline: boolean;
  hasFrontmatter: boolean;
  frontmatterEntries: FrontmatterEntry[];
  meta: CardNoteMeta;
  /** Lines between closing `---` and first `## ` heading (e.g. H1 + Board link). */
  preambleLines: string[];
  sections: CardNoteSection[];
}

export interface CardSummary {
  notePath: string;
  version: string;
  review: string;
  branch: string;
  pr: string;
  moved?: string;
  checklistDone: number;
  checklistTotal: number;
  commentCount: number;
  mtime: number;
}

export interface BoardFilterState {
  query: string;
  tag: string;
  track: string;
}

export interface VaultBoardPluginSettings {
  authorName: string;
  autoOpenKanbanPluginBoards: boolean;
  defaultCardsFolder: string;
  stampDoneDate: boolean;
  compactByDefault: boolean;
  archiveAfterDays: number;
}
