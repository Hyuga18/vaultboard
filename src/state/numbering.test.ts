import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseBoardMarkdown } from "../parser/board-md";
import {
  cardMatchesFilters,
  collectTags,
  collectTracks,
  hasActiveFilters,
  inferPrefix,
  locateCardInBoard,
  nextTicketId,
  relocateCardInBoard,
  resolveTagPaletteKey,
  slugifyColumnStatus,
} from "./numbering";

const VAULT_DIR =
  process.env.OBSIDIAN_VAULT_DIR || "/Users/meinardga/Documents/Obsidian/Meinard";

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

  it("collects tags by frequency and tracks in first-seen order", () => {
    const tracked = parseBoardMarkdown(
      [
        "## Backlog",
        "",
        "- [ ] **AD-01** [v2] One #code",
        "- [ ] **AD-02** [v1] Two #eval #code",
        "- [ ] **AD-03** [v2] Three #paper",
      ].join("\n"),
    );
    expect(collectTags(tracked)).toEqual(["#code", "#eval", "#paper"]);
    expect(collectTracks(tracked)).toEqual(["v2", "v1"]);

    const c1 = tracked.columns[0].cards[0];
    expect(cardMatchesFilters(c1, { query: "ad-01", tag: "#code", track: "v2" })).toBe(true);
    expect(cardMatchesFilters(c1, { query: "", tag: "#eval", track: "" })).toBe(false);
    expect(cardMatchesFilters(c1, { query: "", tag: "", track: "v1" })).toBe(false);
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

  it("computes strictly max+1 ticket IDs on the live vault boards (when present)", () => {
    const checks: Array<{ path: string; prefix: string }> = [
      { path: join(VAULT_DIR, "15 Kanban/AniUgnay Board.md"), prefix: "AU" },
      { path: join(VAULT_DIR, "15 Kanban/AI Detector Paper Board.md"), prefix: "AD" },
    ];
    for (const { path, prefix } of checks) {
      if (!existsSync(path)) continue;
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
    }
  });

  it("slugifies column headings cleanly", () => {
    expect(slugifyColumnStatus("In progress")).toBe("in-progress");
    expect(slugifyColumnStatus("Waiting on Meinard")).toBe("waiting-on-meinard");
  });
});
