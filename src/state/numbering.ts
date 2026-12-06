import { nextUid } from "../parser/board-md";
import type { BoardCard, BoardColumn, BoardFilterState, ParsedBoard } from "../types";

const TICKET_PARTS_RE = /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/;
const VERSION_TRACK_RE = /^v(\d+(?:\.\d+)*)$/i;
const ISO_DATE_EXACT_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_META_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const FORBIDDEN_MAP_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const RESERVED_DEV_KEYS = new Set(["tags", "ticket", "status", "type", "created", "updated"]);
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MONTH_MAP: Record<string, number> = Object.assign(Object.create(null), {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
});

const TAG_PALETTE_MAP: Record<string, string> = Object.assign(Object.create(null), {
  code: "blue",
  security: "purple",
  release: "green",
  eval: "green",
  paper: "amber",
  decision: "red",
  design: "pink",
  watermark: "pink",
  pilot: "teal",
  data: "teal",
  perf: "cyan",
  devices: "cyan",
  ops: "orange",
  setup: "orange",
  users: "indigo",
  research: "purple",
  defense: "amber",
  housekeeping: "slate",
  future: "slate",
});

export type MoveDateMap = Record<string, Record<string, string>>;

export function isSafeMapKey(key: string): boolean {
  return key.length > 0 && !FORBIDDEN_MAP_KEYS.has(key);
}

/** Validates persisted `moveDates` from `data.json` into null-prototype maps, blocking prototype pollution. */
export function sanitizeMoveDates(raw: unknown): MoveDateMap {
  const out: MoveDateMap = Object.create(null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [boardPath, entries] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSafeMapKey(boardPath)) continue;
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
    const cleanBucket: Record<string, string> = Object.create(null);
    for (const [ticketId, date] of Object.entries(entries as Record<string, unknown>)) {
      if (!isSafeMapKey(ticketId)) continue;
      if (typeof date === "string" && ISO_DATE_EXACT_RE.test(date)) {
        cleanBucket[ticketId] = date;
      }
    }
    if (Object.keys(cleanBucket).length > 0) {
      out[boardPath] = cleanBucket;
    }
  }
  return out;
}

export interface DevFieldSpec {
  key: string;
  label: string;
  placeholder: string;
  mono: boolean;
}

export const DEFAULT_DEV_FIELDS: DevFieldSpec[] = [
  { key: "version", label: "Version", placeholder: "e.g. 0.42.0", mono: true },
  { key: "review", label: "Review", placeholder: "e.g. Approved (Round 2)", mono: false },
  { key: "branch", label: "Branch", placeholder: "e.g. feat/my-change", mono: true },
  { key: "pr", label: "PR", placeholder: "e.g. #129 or https://...", mono: true },
];

const KNOWN_DEV_PLACEHOLDERS: Record<string, { placeholder: string; mono: boolean; label: string }> =
  Object.assign(Object.create(null), {
    version: { label: "Version", placeholder: "e.g. 0.42.0", mono: true },
    review: { label: "Review", placeholder: "e.g. Approved (Round 2)", mono: false },
    branch: { label: "Branch", placeholder: "e.g. feat/my-change", mono: true },
    pr: { label: "PR", placeholder: "e.g. #129 or https://...", mono: true },
  });

/** Resolves board `metadata-keys` safely, deduplicating and excluding managed keys case-insensitively. */
export function resolveDevFields(board: ParsedBoard): DevFieldSpec[] {
  const configured = board.settings["metadata-keys"];
  if (!Array.isArray(configured) || configured.length === 0) {
    return DEFAULT_DEV_FIELDS;
  }
  const fields: DevFieldSpec[] = [];
  const seen = new Set<string>();
  for (const item of configured) {
    if (!item || typeof item.metadataKey !== "string") continue;
    const key = item.metadataKey.trim();
    const lower = key.toLowerCase();
    if (!SAFE_META_KEY_RE.test(key) || RESERVED_DEV_KEYS.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    const known = KNOWN_DEV_PLACEHOLDERS[lower];
    const label =
      typeof item.label === "string" && item.label.trim()
        ? item.label.trim()
        : known?.label ?? key;
    fields.push({
      key,
      label,
      placeholder: known?.placeholder ?? "—",
      mono: known?.mono ?? false,
    });
  }
  return fields.length > 0 ? fields : DEFAULT_DEV_FIELDS;
}

/** Verifies an undo snapshot still matches both the active slot and current board markdown. */
export function canApplyUndo<T extends { afterMarkdown: string }>(
  currentMarkdown: string,
  activeSnapshot: T | null,
  expectedSnapshot?: T,
): activeSnapshot is T {
  if (!activeSnapshot) return false;
  if (expectedSnapshot && activeSnapshot !== expectedSnapshot) return false;
  return currentMarkdown === activeSnapshot.afterMarkdown;
}

export function slugifyColumnStatus(columnTitle: string): string {
  return (
    columnTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "backlog"
  );
}

/**
 * Infers ticket prefix from `settings["vaultboard-prefix"]` or the most frequent prefix
 * appearing on board cards (fallback: `"TASK"`).
 */
export function inferPrefix(board: ParsedBoard, fallback = "TASK"): string {
  const configured = board.settings["vaultboard-prefix"];
  if (typeof configured === "string" && /^[A-Za-z][A-Za-z0-9]*$/.test(configured.trim())) {
    return configured.trim().toUpperCase();
  }

  const counts = new Map<string, number>();
  for (const col of board.columns) {
    for (const card of col.cards) {
      if (!card.ticketId) continue;
      const m = card.ticketId.match(TICKET_PARTS_RE);
      if (!m) continue;
      const p = m[1].toUpperCase();
      counts.set(p, (counts.get(p) ?? 0) + 1);
    }
  }

  let best = "";
  let bestCount = 0;
  for (const [prefix, count] of counts) {
    if (count > bestCount) {
      best = prefix;
      bestCount = count;
    }
  }
  return best || fallback;
}

/**
 * Scans BOTH board card IDs and existing note basenames inside the board's card folder
 * so deleted or archived ticket numbers are never reused.
 */
export function nextTicketId(
  board: ParsedBoard,
  existingNoteBasenames: Iterable<string>,
  prefix?: string,
): string {
  const activePrefix = (prefix ?? inferPrefix(board)).toUpperCase();
  let maxNum = 0;
  let minPadWidth = 2;

  const inspect = (token: string | null | undefined) => {
    if (!token) return;
    const clean = token.replace(/\.md$/i, "").trim();
    const m = clean.match(TICKET_PARTS_RE);
    if (!m) return;
    if (m[1].toUpperCase() !== activePrefix) return;
    const num = Number.parseInt(m[2], 10);
    if (Number.isFinite(num) && num > maxNum) {
      maxNum = num;
    }
    if (m[2].length > minPadWidth && m[2].startsWith("0")) {
      minPadWidth = m[2].length;
    }
  };

  for (const col of board.columns) {
    for (const card of col.cards) {
      inspect(card.ticketId);
      if (card.notePath) {
        const slash = card.notePath.lastIndexOf("/");
        inspect(slash === -1 ? card.notePath : card.notePath.slice(slash + 1));
      }
    }
  }

  for (const name of existingNoteBasenames) {
    inspect(name);
  }

  const next = maxNum + 1;
  const formatted = String(next).padStart(minPadWidth, "0");
  return `${activePrefix}-${formatted}`;
}

export function collectTags(board: ParsedBoard): string[] {
  const counts = new Map<string, { label: string; count: number }>();
  for (const col of board.columns) {
    for (const card of col.cards) {
      for (const tag of card.tags) {
        const key = tag.toLowerCase();
        const entry = counts.get(key);
        if (entry) {
          entry.count += 1;
        } else {
          counts.set(key, { label: tag, count: 1 });
        }
      }
    }
  }
  return Array.from(counts.values())
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .map((e) => e.label);
}

function compareVersionParts(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10));
  const pb = b.split(".").map((n) => Number.parseInt(n, 10));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da - db;
  }
  return 0;
}

/** Sorts version-like tracks (`v1`, `v2`, `v10`, `v1.2`) numerically first, then others alphabetically. */
export function collectTracks(board: ParsedBoard): string[] {
  const items: string[] = [];
  const seen = new Set<string>();
  for (const col of board.columns) {
    for (const card of col.cards) {
      if (!card.track) continue;
      const key = card.track.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        items.push(card.track);
      }
    }
  }
  return items.sort((a, b) => {
    const ma = a.match(VERSION_TRACK_RE);
    const mb = b.match(VERSION_TRACK_RE);
    if (ma && mb) return compareVersionParts(ma[1], mb[1]);
    if (ma) return -1;
    if (mb) return 1;
    return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
  });
}

export function cardMatchesFilters(card: BoardCard, filters: BoardFilterState): boolean {
  if (filters.tag) {
    const wanted = filters.tag.toLowerCase();
    if (!card.tags.some((t) => t.toLowerCase() === wanted)) return false;
  }

  if (filters.track) {
    if (!card.track || card.track.toLowerCase() !== filters.track.toLowerCase()) {
      return false;
    }
  }

  const q = filters.query.trim().toLowerCase();
  if (q) {
    const haystack = [
      card.ticketId ?? "",
      card.track ? `[${card.track}]` : "",
      card.title,
      card.dueNote ?? "",
      card.inlineNote ?? "",
      card.tags.join(" "),
      card.doneDate ?? "",
    ]
      .join(" ")
      .toLowerCase();
    if (!haystack.includes(q)) return false;
  }

  return true;
}

export function hasActiveFilters(filters: BoardFilterState): boolean {
  return Boolean(filters.query.trim() || filters.tag || filters.track);
}

export function resolveTagPaletteKey(tag: string): string {
  const key = tag.replace(/^#/, "").toLowerCase();
  if (TAG_PALETTE_MAP[key]) return TAG_PALETTE_MAP[key];

  // Deterministic palette fallback for custom user tags
  const keys = ["blue", "purple", "green", "amber", "pink", "teal", "cyan", "orange", "indigo", "slate"];
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return keys[hash % keys.length];
}

/**
 * Matches explicit approval statuses only (`Approved`, `Approved (Round 2)`, `review-approved`).
 * Rejects negations or future intent like `"not approved"` or `"will approve after fixes"`.
 */
export function isApprovedReview(review: string | undefined | null): boolean {
  if (!review) return false;
  const clean = review.trim().toLowerCase();
  return /^(?:review-approved|approved)(?:\s*\([^)]*\))?$/.test(clean);
}

function makeValidatedLocalDate(year: number, monthIdx: number, day: number): Date | null {
  if (year < 1900 || year > 2999 || monthIdx < 0 || monthIdx > 11 || day < 1 || day > 31) {
    return null;
  }
  const d = new Date(year, monthIdx, day);
  if (d.getFullYear() !== year || d.getMonth() !== monthIdx || d.getDate() !== day) {
    return null;
  }
  return d;
}

function startOfLocalDay(d: Date): number {
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
}

/**
 * Parses exact due dates (`YYYY-MM-DD`, `Dec 9`, `December 9, 2026`, `9 Dec 2026`).
 * Rejects vague ranges like `Jan–Feb 2027` or `Q1 2027` so those stay neutral.
 */
export function parseDueDate(raw: string | null | undefined, now = new Date()): Date | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /[–—]/.test(trimmed)) return null;

  const iso = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) {
    return makeValidatedLocalDate(
      Number.parseInt(iso[1], 10),
      Number.parseInt(iso[2], 10) - 1,
      Number.parseInt(iso[3], 10),
    );
  }

  let monthIdx: number | undefined;
  let day: number | null = null;
  let explicitYear: number | null = null;

  const mdy = trimmed.match(/^([A-Za-z]+)\.?\s+(\d{1,2})(?:(?:,\s*|\s+)(\d{4}))?$/);
  if (mdy) {
    monthIdx = MONTH_MAP[mdy[1].toLowerCase()];
    day = Number.parseInt(mdy[2], 10);
    explicitYear = mdy[3] ? Number.parseInt(mdy[3], 10) : null;
  } else {
    const dmy = trimmed.match(/^(\d{1,2})\s+([A-Za-z]+)\.?(?:(?:,\s*|\s+)(\d{4}))?$/);
    if (dmy) {
      day = Number.parseInt(dmy[1], 10);
      monthIdx = MONTH_MAP[dmy[2].toLowerCase()];
      explicitYear = dmy[3] ? Number.parseInt(dmy[3], 10) : null;
    }
  }

  if (monthIdx === undefined || day === null) return null;
  if (explicitYear !== null) {
    return makeValidatedLocalDate(explicitYear, monthIdx, day);
  }

  // Without a year, pick the candidate nearest to `now` (handles Dec -> Jan rollover cleanly)
  const baseYear = now.getFullYear();
  const nowUtc = startOfLocalDay(now);
  let best: Date | null = null;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const yr of [baseYear - 1, baseYear, baseYear + 1]) {
    const cand = makeValidatedLocalDate(yr, monthIdx, day);
    if (!cand) continue;
    const diff = Math.abs(startOfLocalDay(cand) - nowUtc);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = cand;
    }
  }
  return best;
}

export type DueUrgency = "overdue" | "soon" | "neutral";

export function classifyDueUrgency(
  dueNote: string | null | undefined,
  now = new Date(),
): DueUrgency | null {
  if (!dueNote || !dueNote.trim()) return null;
  const parsed = parseDueDate(dueNote, now);
  if (!parsed) return "neutral";
  const diffDays = Math.round((startOfLocalDay(parsed) - startOfLocalDay(now)) / MS_PER_DAY);
  if (diffDays < 0) return "overdue";
  if (diffDays <= 3) return "soon";
  return "neutral";
}

/** Returns whole local days elapsed since an ISO `YYYY-MM-DD` date, or null if invalid / in the future. */
export function computeDaysSince(isoDate: string | null | undefined, now = new Date()): number | null {
  if (!isoDate) return null;
  const parsed = parseDueDate(isoDate.trim(), now);
  if (!parsed || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate.trim())) return null;
  const diff = Math.round((startOfLocalDay(now) - startOfLocalDay(parsed)) / MS_PER_DAY);
  return diff >= 0 ? diff : null;
}

function parseSafeHttpUrl(raw: string | null | undefined): URL | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    u.username = "";
    u.password = "";
    return u;
  } catch {
    return null;
  }
}

/**
 * Resolves a safe `http(s)` PR URL: accepts direct URLs, or `#123` / `PR #123` / `123`
 * only when a valid `http(s)` `repoUrl` is supplied. Blocks `javascript:` / `data:` URLs.
 */
export function resolvePrUrl(
  pr: string | null | undefined,
  repoUrl?: string | null,
): string | null {
  if (!pr || !pr.trim()) return null;
  const trimmed = pr.trim();
  const direct = parseSafeHttpUrl(trimmed);
  if (direct) return direct.toString();

  const numMatch = trimmed.match(/^(?:(?:pr|mr)\s*)?#?(\d+)$/i);
  if (!numMatch) return null;
  const repo = parseSafeHttpUrl(repoUrl);
  if (!repo) return null;
  const base = `${repo.origin}${repo.pathname.replace(/\/+$/, "").replace(/\.git$/i, "")}`;
  const isGitLab = repo.hostname.toLowerCase().includes("gitlab");
  return isGitLab
    ? `${base}/-/merge_requests/${numMatch[1]}`
    : `${base}/pull/${numMatch[1]}`;
}

export function isArchiveColumn(col: Pick<BoardColumn, "title">): boolean {
  return col.title.trim().toLowerCase() === "archive";
}

/** Collects non-rule Done cards whose `doneDate` is strictly older than `olderThanDays`. */
export function findArchiveCandidates(
  board: ParsedBoard,
  olderThanDays: number,
  today = new Date(),
): Array<{ column: BoardColumn; card: BoardCard }> {
  const threshold = Number.isFinite(olderThanDays)
    ? Math.max(1, Math.floor(olderThanDays))
    : 1;
  const out: Array<{ column: BoardColumn; card: BoardCard }> = [];
  for (const col of board.columns) {
    if (col.category !== "done" || isArchiveColumn(col)) continue;
    for (const card of col.cards) {
      if (card.isRuleOrNote || !card.doneDate) continue;
      const age = computeDaysSince(card.doneDate, today);
      if (age !== null && age > threshold) {
        out.push({ column: col, card });
      }
    }
  }
  return out;
}

/**
 * Moves eligible Done cards older than `olderThanDays` into an `## Archive` column
 * at the end of the board (created if absent). Returns moved cards in order.
 */
export function archiveOldDoneCards(
  board: ParsedBoard,
  olderThanDays: number,
  today = new Date(),
): BoardCard[] {
  const candidates = findArchiveCandidates(board, olderThanDays, today);
  if (candidates.length === 0) return [];

  let archiveCol = board.columns.find((c) => isArchiveColumn(c));
  if (!archiveCol) {
    archiveCol = {
      id: nextUid("col"),
      rawHeading: "## Archive",
      headingText: "Archive",
      title: "Archive",
      subtitle: "",
      wipLimit: null,
      category: "done",
      hasCompleteMarker: false,
      leadingLines: [""],
      interleavedBlocks: [],
      extraTrailingLines: [],
      trailingBlankLines: ["", ""],
      preserveTrailingBlankCount: false,
      hadCardsInitially: false,
      cards: [],
    };
    // Ensure previous last column separates cleanly from newly added Archive column
    const prevLast = board.columns[board.columns.length - 1];
    if (prevLast && prevLast.trailingBlankLines.length === 0) {
      prevLast.trailingBlankLines = ["", ""];
    }
    board.columns.push(archiveCol);
  }

  const moved: BoardCard[] = [];
  for (const { column, card } of candidates) {
    const idx = column.cards.indexOf(card);
    if (idx === -1) continue;
    column.cards.splice(idx, 1);
    moved.push(card);
  }
  archiveCol.cards.unshift(...moved);
  return moved;
}

export interface CardLocator {
  uid: string;
  ticketId: string | null;
  notePath: string | null;
  rawLine: string;
}

/** Resolves a card across board re-parses (e.g. concurrent external edits) without stale object refs. */
export function locateCardInBoard(
  board: ParsedBoard,
  locator: CardLocator,
): { column: ParsedBoard["columns"][number]; card: BoardCard; index: number } | null {
  for (const column of board.columns) {
    const idx = column.cards.findIndex((c) => c.uid === locator.uid);
    if (idx !== -1) return { column, card: column.cards[idx], index: idx };
  }
  if (locator.ticketId) {
    const targetId = locator.ticketId.toUpperCase();
    for (const column of board.columns) {
      const idx = column.cards.findIndex((c) => c.ticketId?.toUpperCase() === targetId);
      if (idx !== -1) return { column, card: column.cards[idx], index: idx };
    }
  }
  if (locator.notePath) {
    for (const column of board.columns) {
      const idx = column.cards.findIndex((c) => c.notePath === locator.notePath);
      if (idx !== -1) return { column, card: column.cards[idx], index: idx };
    }
  }
  for (const column of board.columns) {
    const idx = column.cards.findIndex((c) => c.rawLine === locator.rawLine);
    if (idx !== -1) return { column, card: column.cards[idx], index: idx };
  }
  return null;
}

/** Pure card relocation used by drag-and-drop; returns null on no-op or missing card. */
export function relocateCardInBoard(
  board: ParsedBoard,
  fromColId: string,
  cardUid: string,
  toColId: string,
  anchorUid: string | null,
  insertBefore: boolean,
): { moved: BoardCard; fromCol: ParsedBoard["columns"][number]; toCol: ParsedBoard["columns"][number]; crossColumn: boolean } | null {
  const fromCol = board.columns.find((c) => c.id === fromColId);
  const toCol = board.columns.find((c) => c.id === toColId);
  if (!fromCol || !toCol) return null;

  const fromIdx = fromCol.cards.findIndex((c) => c.uid === cardUid);
  if (fromIdx === -1) return null;
  if (anchorUid === cardUid) return null;

  const crossColumn = fromCol.id !== toCol.id;

  // Compute destination index after removing from source without mutating on no-op
  let targetIdx = crossColumn ? toCol.cards.length : toCol.cards.length - 1;
  if (anchorUid !== null) {
    const anchorIdxBefore = toCol.cards.findIndex((c) => c.uid === anchorUid);
    if (anchorIdxBefore !== -1) {
      const adjustedAnchor =
        !crossColumn && fromIdx < anchorIdxBefore ? anchorIdxBefore - 1 : anchorIdxBefore;
      targetIdx = insertBefore ? adjustedAnchor : adjustedAnchor + 1;
    }
  }

  if (!crossColumn && targetIdx === fromIdx) {
    return null;
  }

  const [moved] = fromCol.cards.splice(fromIdx, 1);
  toCol.cards.splice(targetIdx, 0, moved);
  return { moved, fromCol, toCol, crossColumn };
}
