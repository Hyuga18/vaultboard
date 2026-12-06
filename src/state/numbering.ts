import type { BoardCard, BoardFilterState, ParsedBoard } from "../types";

const TICKET_PARTS_RE = /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/;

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

export function collectTracks(board: ParsedBoard): string[] {
  const order: string[] = [];
  const seen = new Set<string>();
  for (const col of board.columns) {
    for (const card of col.cards) {
      if (!card.track) continue;
      const key = card.track.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        order.push(card.track);
      }
    }
  }
  return order;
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
  const map: Record<string, string> = {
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
  };
  if (map[key]) return map[key];

  // Deterministic palette fallback for custom user tags
  const keys = ["blue", "purple", "green", "amber", "pink", "teal", "cyan", "orange", "indigo", "slate"];
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return keys[hash % keys.length];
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
