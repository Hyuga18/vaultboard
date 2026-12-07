import { accessSync, constants, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseBoardMarkdown } from "../parser/board-md";
import {
  archiveOldDoneCards,
  canApplyUndo,
  cardMatchesFilters,
  classifyDueUrgency,
  collectTags,
  collectTracks,
  computeDaysSince,
  findArchiveCandidates,
  hasActiveFilters,
  inferPrefix,
  isApprovedReview,
  locateCardInBoard,
  nextTicketId,
  parseDueDate,
  relocateCardInBoard,
  resolveDevFields,
  resolvePrUrl,
  resolveTagPaletteKey,
  sanitizeMoveDates,
  slugifyColumnStatus,
} from "./numbering";

function isReadableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

const VAULT_DIR =
  process.env.OBSIDIAN_VAULT_DIR || "/Users/meinardga/Library/Mobile Documents/iCloud~md~obsidian/Documents/Meinard";

describe("numbering, filtering, relocation & card location", () => {
  const md = [
    "## Backlog",
    "",
    "- [ ] **AU-02** RLS tests #security",
    "- [ ] **AU-10** Upload cap #code",
    "- [ ] **AU-11** Hidden tag item #ops",
    "",
    "## Done",
    "",
    "- [x] **AU-09** Backup runbook #ops",
  ].join("\n");

  it("infers prefix and scans both board cards and existing folder note names (case-insensitive)", () => {
    const board = parseBoardMarkdown(md);
    expect(inferPrefix(board)).toBe("AU");
    expect(nextTicketId(board, [])).toBe("AU-12");
    expect(nextTicketId(board, ["au-15.md", "AD-99.md"])).toBe("AU-16");
  });

  it("pads 2-digit and 3+ digit zero-padded ticket IDs", () => {
    const empty = parseBoardMarkdown("## Backlog\n\n");
    expect(nextTicketId(empty, [], "VB")).toBe("VB-01");
    const pad3 = parseBoardMarkdown("## Backlog\n\n- [ ] **VB-007** Bond");
    expect(nextTicketId(pad3, [])).toBe("VB-008");
  });

  it("respects explicit vaultboard-prefix setting over inferred cards", () => {
    const board = parseBoardMarkdown(md);
    board.settings["vaultboard-prefix"] = "APP";
    expect(inferPrefix(board)).toBe("APP");
    expect(nextTicketId(board, [])).toBe("APP-01");
  });

  it("handles active filter checks and deterministic fallback tag palette keys", () => {
    expect(hasActiveFilters({ query: "   ", tag: "", track: "" })).toBe(false);
    expect(hasActiveFilters({ query: "au", tag: "", track: "" })).toBe(true);
    expect(resolveTagPaletteKey("#code")).toBe("blue");
    const customA = resolveTagPaletteKey("#custom-tag-xyz");
    const customB = resolveTagPaletteKey("#CUSTOM-TAG-XYZ");
    expect(customA).toBe(customB);
  });

  it("collects tags by frequency and sorts tracks with versions numerically first then alphabetically", () => {
    const tracked = parseBoardMarkdown(
      [
        "## Backlog",
        "",
        "- [ ] **AD-01** [v2] One #code",
        "- [ ] **AD-02** [v10] Two #eval #code",
        "- [ ] **AD-03** [paper] Three #paper",
        "- [ ] **AD-04** [app] Four #code",
        "- [ ] **AD-05** [v1] Five #eval",
        "- [ ] **AD-06** [v3] Six #eval",
      ].join("\n"),
    );
    expect(collectTags(tracked)).toEqual(["#code", "#eval", "#paper"]);
    expect(collectTracks(tracked)).toEqual(["v1", "v2", "v3", "v10", "app", "paper"]);

    const c1 = tracked.columns[0].cards[0];
    expect(cardMatchesFilters(c1, { query: "ad-01", tag: "#code", track: "v2" })).toBe(true);
    expect(cardMatchesFilters(c1, { query: "", tag: "#eval", track: "" })).toBe(false);
    expect(cardMatchesFilters(c1, { query: "", tag: "", track: "v1" })).toBe(false);
  });

  it("parses exact due dates, rejects vague ranges, and classifies urgency accurately", () => {
    const now = new Date(2026, 11, 6); // 2026-12-06
    expect(parseDueDate("2026-12-05", now)?.getDate()).toBe(5);
    expect(parseDueDate("2026-02-30", now)).toBeNull();
    expect(parseDueDate("Dec 9", now)?.getFullYear()).toBe(2026);
    expect(parseDueDate("December 9, 2026", now)?.getDate()).toBe(9);
    expect(parseDueDate("9 Dec 2026", now)?.getMonth()).toBe(11);
    expect(parseDueDate("Jan–Feb 2027", now)).toBeNull();
    expect(parseDueDate("Q1 2027", now)).toBeNull();

    // Year rollover: Jan 2 checked on Dec 30 is 3 days ahead (soon), not overdue
    const dec30 = new Date(2026, 11, 30);
    expect(classifyDueUrgency("Jan 2", dec30)).toBe("soon");

    expect(classifyDueUrgency("2026-12-05", now)).toBe("overdue");
    expect(classifyDueUrgency("2026-12-06", now)).toBe("soon");
    expect(classifyDueUrgency("2026-12-09", now)).toBe("soon");
    expect(classifyDueUrgency("2026-12-10", now)).toBe("neutral");
    expect(classifyDueUrgency("Jan–Feb 2027", now)).toBe("neutral");
    expect(classifyDueUrgency(null, now)).toBeNull();

    expect(computeDaysSince("2026-12-01", now)).toBe(5);
    expect(computeDaysSince("2026-12-06", now)).toBe(0);
    expect(computeDaysSince("2026-12-10", now)).toBeNull();
    expect(computeDaysSince("invalid", now)).toBeNull();
  });

  it("resolves safe PR URLs only for http(s) links or #num with a valid repo URL", () => {
    expect(resolvePrUrl("https://github.com/Hyuga18/AniUgnay/pull/129")).toBe(
      "https://github.com/Hyuga18/AniUgnay/pull/129",
    );
    expect(resolvePrUrl("javascript:alert(1)")).toBeNull();
    expect(resolvePrUrl("#129")).toBeNull();
    expect(resolvePrUrl("#129", "https://github.com/Hyuga18/AniUgnay")).toBe(
      "https://github.com/Hyuga18/AniUgnay/pull/129",
    );
    expect(resolvePrUrl("PR #42", "https://gitlab.com/org/repo/")).toBe(
      "https://gitlab.com/org/repo/-/merge_requests/42",
    );
    expect(resolvePrUrl("#12", "javascript:evil")).toBeNull();
  });

  it("archives Done cards older than N days into ## Archive without touching recent, undated, or rule rows", () => {
    const boardMd = [
      "## In progress",
      "",
      "- [ ] **AU-10** Active card",
      "",
      "## Done (delivery point)",
      "",
      "**Complete**",
      "- [x] Board rules: read [[Rules]]",
      "- [x] **AU-05** 2026-12-01 · Recent done",
      "- [x] **AU-04** 2026-11-22 · Exactly 14 days old (kept)",
      "- [x] **AU-03** 2026-11-21 · 15 days old (archived)",
      "- [x] **AU-02** 2026-10-01 · Very old (archived)",
      "- [x] **AU-01** Undated done (kept)",
    ].join("\n");
    const board = parseBoardMarkdown(boardMd);
    const today = new Date(2026, 11, 6); // 2026-12-06

    const moved = archiveOldDoneCards(board, 14, today);
    expect(moved.map((c) => c.ticketId)).toEqual(["AU-03", "AU-02"]);
    expect(board.columns.map((c) => c.title)).toEqual(["In progress", "Done", "Archive"]);
    expect(board.columns[1].cards.map((c) => c.ticketId)).toEqual([
      null,
      "AU-05",
      "AU-04",
      "AU-01",
    ]);
    expect(board.columns[2].cards.map((c) => c.ticketId)).toEqual(["AU-03", "AU-02"]);

    // Running again appends nothing and does not create a duplicate Archive column
    expect(archiveOldDoneCards(board, 14, today)).toEqual([]);
    expect(board.columns).toHaveLength(3);

    // Invalid / non-positive thresholds clamp safely to >= 1 day
    const freshBoard = parseBoardMarkdown(
      boardMd.replace("- [x] **AU-01** Undated done (kept)", "- [x] **AU-06** 2026-12-06 · Today\n- [x] **AU-01** Undated done (kept)"),
    );
    expect(findArchiveCandidates(freshBoard, Number.NaN, today).map((c) => c.card.ticketId)).toEqual(
      ["AU-05", "AU-04", "AU-03", "AU-02"],
    );
    expect(findArchiveCandidates(freshBoard, 0, today).map((c) => c.card.ticketId)).toEqual([
      "AU-05",
      "AU-04",
      "AU-03",
      "AU-02",
    ]);
    expect(findArchiveCandidates(freshBoard, -5, today).map((c) => c.card.ticketId)).toEqual([
      "AU-05",
      "AU-04",
      "AU-03",
      "AU-02",
    ]);
  });

  it("sanitizes moveDates into null-prototype maps and blocks __proto__/constructor pollution", () => {
    const poisoned = JSON.parse(
      '{"__proto__":{"board.md":"2026-12-01"},"constructor":{"AU-1":"2026-12-01"},"board.md":{"__proto__":"2026-12-01","constructor":"2026-12-01","AU-10":"2026-12-05","AU-11":"not-a-date"}}',
    );
    const clean = sanitizeMoveDates(poisoned);
    expect(Object.getPrototypeOf(clean)).toBeNull();
    expect(Object.getPrototypeOf(clean["board.md"])).toBeNull();
    expect(clean["board.md"]["AU-10"]).toBe("2026-12-05");
    expect(clean["board.md"]["AU-11"]).toBeUndefined();
    expect(clean["board.md"]["__proto__"]).toBeUndefined();
    expect(clean["board.md"]["constructor"]).toBeUndefined();
    expect(clean["constructor"]).toBeUndefined();
    expect(Object.keys(clean)).toEqual(["board.md"]);

    expect(Object.keys(sanitizeMoveDates(null))).toEqual([]);
    expect(Object.keys(sanitizeMoveDates(["bad"]))).toEqual([]);
  });

  it("guards undo snapshots against stale board content and older toast clicks", () => {
    const snapA = { beforeMarkdown: "v0", afterMarkdown: "v1" };
    const snapB = { beforeMarkdown: "v1", afterMarkdown: "v2" };
    expect(canApplyUndo("v1", snapA)).toBe(true);
    expect(canApplyUndo("v1", snapA, snapA)).toBe(true);
    expect(canApplyUndo("v1-external-edit", snapA)).toBe(false);
    expect(canApplyUndo("v2", snapB, snapA)).toBe(false);
    expect(canApplyUndo("v2", null)).toBe(false);
  });

  it("resolves dev metadata fields safely without prototype lookups or reserved/duplicate keys", () => {
    const board = parseBoardMarkdown(md);
    board.settings["metadata-keys"] = [
      { metadataKey: "Tags", label: "Tags" },
      { metadataKey: "status", label: "Status" },
      { metadataKey: "Ticket", label: "Ticket" },
      { metadataKey: "constructor", label: "Ctor" },
      { metadataKey: "version", label: "Release" },
      { metadataKey: "VERSION", label: "Dup" },
      { metadataKey: "owner", label: "Owner" },
    ];
    const resolved = resolveDevFields(board);
    expect(resolved.map((f) => f.key)).toEqual(["constructor", "version", "owner"]);
    expect(resolved[0]).toEqual({
      key: "constructor",
      label: "Ctor",
      placeholder: "—",
      mono: false,
    });
    expect(resolved[1]).toEqual({
      key: "version",
      label: "Release",
      placeholder: "e.g. 0.42.0",
      mono: true,
    });
  });

  it("handles prototype-named tags, prototype-named months, and sanitized PR/repo URLs", () => {
    expect(typeof resolveTagPaletteKey("#constructor")).toBe("string");
    expect(resolveTagPaletteKey("#constructor")).toMatch(/^[a-z]+$/);
    expect(parseDueDate("constructor 5")).toBeNull();
    expect(parseDueDate("toString 12")).toBeNull();

    expect(resolvePrUrl("#129", "https://github.com/Hyuga18/AniUgnay.git")).toBe(
      "https://github.com/Hyuga18/AniUgnay/pull/129",
    );
    expect(resolvePrUrl("#42", "https://github.com/org/repo?tab=readme#top")).toBe(
      "https://github.com/org/repo/pull/42",
    );
    expect(resolvePrUrl("#7", "https://user:secret@github.com/org/repo/")).toBe(
      "https://github.com/org/repo/pull/7",
    );
    expect(resolvePrUrl("https://user:secret@github.com/org/repo/pull/9")).toBe(
      "https://github.com/org/repo/pull/9",
    );
    expect(resolvePrUrl("//evil.example/pull/1", "https://github.com/org/repo")).toBeNull();
    expect(resolvePrUrl("javascript:alert(1)")).toBeNull();
    expect(resolvePrUrl("data:text/html,hi")).toBeNull();
  });

  it("relocates cards accurately, detects no-op same-column drops, and keeps hidden filtered cards intact", () => {
    const board = parseBoardMarkdown(md);
    const backlog = board.columns[0];
    const done = board.columns[1];
    const [c0, c1, c2] = backlog.cards;

    // No-op: dropping c0 right before c1 leaves order identical
    expect(relocateCardInBoard(board, backlog.id, c0.uid, backlog.id, c1.uid, true)).toBeNull();
    // No-op: dropping c2 at end of its own column
    expect(relocateCardInBoard(board, backlog.id, c2.uid, backlog.id, null, false)).toBeNull();

    // Drag c0 after c2 (simulating c1 hidden by filter) → [c1, c2, c0]
    const res = relocateCardInBoard(board, backlog.id, c0.uid, backlog.id, c2.uid, false);
    expect(res?.crossColumn).toBe(false);
    expect(backlog.cards.map((c) => c.ticketId)).toEqual(["AU-10", "AU-11", "AU-02"]);

    // Cross-column move to Done before AU-09
    const cross = relocateCardInBoard(
      board,
      backlog.id,
      c1.uid,
      done.id,
      done.cards[0].uid,
      true,
    );
    expect(cross?.crossColumn).toBe(true);
    expect(done.cards.map((c) => c.ticketId)).toEqual(["AU-10", "AU-09"]);
  });

  it("locates cards reliably after a fresh board re-parse (external edit resilience)", () => {
    const first = parseBoardMarkdown(md);
    const orig = first.columns[0].cards[0];
    const locator = {
      uid: orig.uid,
      ticketId: orig.ticketId,
      notePath: orig.notePath,
      rawLine: orig.rawLine,
    };

    const reparsed = parseBoardMarkdown(md.replace("RLS tests", "Updated RLS tests"));
    const hit = locateCardInBoard(reparsed, locator);
    expect(hit?.card.ticketId).toBe("AU-02");
    expect(hit?.card.title).toBe("Updated RLS tests");
  });

  it("matches explicit approval statuses and rejects negations or future intent", () => {
    expect(isApprovedReview("Approved")).toBe(true);
    expect(isApprovedReview("approved")).toBe(true);
    expect(isApprovedReview("Approved (Round 2)")).toBe(true);
    expect(isApprovedReview("review-approved")).toBe(true);
    expect(isApprovedReview("review-approved (Round 1)")).toBe(true);

    expect(isApprovedReview("not approved")).toBe(false);
    expect(isApprovedReview("unapproved")).toBe(false);
    expect(isApprovedReview("will approve after fixes")).toBe(false);
    expect(isApprovedReview("Request changes — not approved")).toBe(false);
    expect(isApprovedReview("Approved, pending fixes")).toBe(false);
    expect(isApprovedReview("Pre-check passed (phones pending)")).toBe(false);
    expect(isApprovedReview("")).toBe(false);
    expect(isApprovedReview(undefined)).toBe(false);
  });

  const liveChecks: Array<{ label: string; path: string; prefix: string }> = [
    {
      label: "AniUgnay Board.md",
      path: join(VAULT_DIR, "15 Kanban/AniUgnay Board.md"),
      prefix: "AU",
    },
    {
      label: "AI Detector Paper Board.md",
      path: join(VAULT_DIR, "15 Kanban/AI Detector Paper Board.md"),
      prefix: "AD",
    },
  ];
  for (const { label, path, prefix } of liveChecks) {
    it.skipIf(!isReadableFile(path))(
      `computes strictly max+1 ticket ID on live ${label}`,
      () => {
        const raw = readFileSync(path, "utf8");
        const board = parseBoardMarkdown(raw);
        expect(inferPrefix(board)).toBe(prefix);
        const nums = board.columns
          .flatMap((c) => c.cards)
          .map((c) => c.ticketId?.match(new RegExp(`^${prefix}-(\\d+)$`))?.[1])
          .filter((n): n is string => Boolean(n))
          .map((n) => Number.parseInt(n, 10));
        expect(nums.length).toBeGreaterThan(0);
        expect(nextTicketId(board, [])).toBe(`${prefix}-${Math.max(...nums) + 1}`);
      },
    );
  }

  it("slugifies column headings cleanly", () => {
    expect(slugifyColumnStatus("In progress")).toBe("in-progress");
    expect(slugifyColumnStatus("Waiting on Meinard")).toBe("waiting-on-meinard");
  });
});
