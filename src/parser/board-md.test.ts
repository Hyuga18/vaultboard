import { accessSync, constants, readFileSync } from "node:fs";
import { join } from "node:path";

function isReadableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}
import { describe, expect, it } from "vitest";
import {
  applyColumnMoveToCard,
  createStarterBoardMarkdown,
  detectFrontmatterBoardFlags,
  extractTagsAndCleanText,
  formatCardLine,
  isSafeVaultPath,
  linkCardToNote,
  normalizeTagList,
  parseBoardMarkdown,
  parseCardLine,
  serializeBoardMarkdown,
  stepFenceState,
} from "./board-md";

const VAULT_DIR =
  process.env.OBSIDIAN_VAULT_DIR || "/Users/meinardga/Library/Mobile Documents/iCloud~md~obsidian/Documents/Meinard";

const SAMPLE_BOARD = `---

kanban-plugin: board

---

## Backlog

- [ ] **AU-01** Full security-audit of the whole app #security
- [ ] **AU-37** Run the pilot on production (due Jan–Feb 2027) #pilot
- [ ] **AD-31** [v2] Paired pre-2022 training with \`#not-a-tag\` and [[Note#Heading]] #data


## Up next (commitment point)

- [ ] **AU-106** Fix welcome banner cut off behind header (\`welcome-banner.tsx\`) #code


## In progress (max 3)

- [ ] **AU-18** Staging cleanup #release


## Review and check (max 3)



## Done (delivery point)

**Complete**
- [x] **[[15 Kanban/Cards/AniUgnay/AU-20|AU-20]]** 2026-12-06 · Data Privacy Act (0.42.0) #security<br>Pending: merge branch
- [x] Board rules: read [[15 Kanban/AniUgnay Kanban Rules]] before moving cards
- [x] **AU-54** 2026-12-06 · Commit and merge 0.41.0 (PR #129)
- [x] **AU-103** 2026-12-03 · Full audit fixes (#121–#126)


%% kanban:settings
\`\`\`
{"kanban-plugin":"board","new-note-folder":"15 Kanban/Cards/AniUgnay","custom-unknown":42}
\`\`\`
%%`;

describe("board-md parser & serializer", () => {
  it("round-trips a board byte-for-byte when unmodified", () => {
    const parsed = parseBoardMarkdown(SAMPLE_BOARD);
    expect(parsed.hasKanbanPluginFlag).toBe(true);
    expect(parsed.hasVaultBoardFlag).toBe(false);
    expect(parsed.columns).toHaveLength(5);
    expect(parsed.settings["custom-unknown"]).toBe(42);
    expect(serializeBoardMarkdown(parsed)).toBe(SAMPLE_BOARD);
  });

  it("round-trips CRLF, UTF-8 BOM, empty files, and zero trailing blank lines", () => {
    const crlf = "\uFEFF---  \r\nvaultboard: \"true\"\r\n---\r\n## Col A\r\n- [ ] **AU-01** Item\r\n## Col B\r\n- [ ] **AU-02** Item";
    const parsed = parseBoardMarkdown(crlf);
    expect(parsed.eol).toBe("\r\n");
    expect(parsed.bom).toBe("\uFEFF");
    expect(parsed.hasVaultBoardFlag).toBe(true);
    expect(serializeBoardMarkdown(parsed)).toBe(crlf);

    const empty = parseBoardMarkdown("");
    expect(empty.columns).toHaveLength(0);
    expect(serializeBoardMarkdown(empty)).toBe("");
  });

  it("preserves unindented subheadings/prose between cards without moving them", () => {
    const md = [
      "## Backlog",
      "",
      "- [ ] **AU-01** First",
      "",
      "### Later batch",
      "",
      "- [ ] **AU-02** Second",
      "",
    ].join("\n");
    const parsed = parseBoardMarkdown(md);
    expect(parsed.columns[0].cards).toHaveLength(2);
    expect(serializeBoardMarkdown(parsed)).toBe(md);

    // Moving AU-01 out keeps ### Later batch in Backlog instead of losing it
    parsed.columns[0].cards.shift();
    const afterMove = serializeBoardMarkdown(parsed);
    expect(afterMove).toContain("### Later batch");
    expect(afterMove).toContain("**AU-02** Second");
  });

  it("does not duplicate ticket ID/tags when an empty-title ticket card is marked dirty", () => {
    const card = parseCardLine("- [ ] **AU-10** #code")!;
    expect(card.ticketId).toBe("AU-10");
    expect(card.title).toBe("");
    expect(card.tags).toEqual(["#code"]);
    card.dirty = true;
    expect(formatCardLine(card)).toBe("- [ ] **AU-10** #code");
  });

  it("does not mis-parse `(due to ...)` prose, nested parens, or `<br>` inside backticks", () => {
    const dueProse = parseCardLine("- [ ] **AU-11** Retry failed job (due to flaky CI) #ops")!;
    expect(dueProse.dueNote).toBeNull();
    expect(dueProse.title).toBe("Retry failed job (due to flaky CI)");

    const nestedDue = parseCardLine("- [ ] **AU-12** Ship draft (due Jan (tentative)) #paper")!;
    expect(nestedDue.dueNote).toBeNull();
    expect(nestedDue.title).toBe("Ship draft (due Jan (tentative))");

    const codeBr = parseCardLine("- [ ] **AU-13** Handle `<br>` tag safely #code<br>Real note")!;
    expect(codeBr.title).toBe("Handle `<br>` tag safely");
    expect(codeBr.tags).toEqual(["#code"]);
    expect(codeBr.inlineNote).toBe("Real note");
  });

  it("handles 4-backtick fences, mismatched fences, and single-line triple-backtick spans", () => {
    const md = [
      "## Backlog",
      "",
      "- [ ] **AU-01** Use ```inline``` carefully #code",
      "",
      "````md",
      "```",
      "## Not a column",
      "```",
      "````",
      "",
      "~~~",
      "```",
      "## Still not a column",
      "~~~",
      "",
      "## Done",
      "",
    ].join("\n");
    const parsed = parseBoardMarkdown(md);
    expect(parsed.columns.map((c) => c.title)).toEqual(["Backlog", "Done"]);
    expect(stepFenceState("```inline```", null)).toBeNull();
  });

  it("extracts tags strictly on letter-leading tokens outside code, wikilinks, and URLs", () => {
    const res = extractTagsAndCleanText(
      "Fix (#129) and #121–#126 plus `#sensitive` and [[Doc#Section]] https://ex.com#top #code #security",
    );
    expect(res.tags).toEqual(["#code", "#security"]);
    expect(res.text).toBe(
      "Fix (#129) and #121–#126 plus `#sensitive` and [[Doc#Section]] https://ex.com#top",
    );
  });

  it("parses ticket IDs, tracks, due notes, linked notes, inline <br> summaries, and non-ticket rows", () => {
    const parsed = parseBoardMarkdown(SAMPLE_BOARD);

    const au37 = parsed.columns[0].cards[1];
    expect(au37.ticketId).toBe("AU-37");
    expect(au37.dueNote).toBe("Jan–Feb 2027");
    expect(au37.title).toBe("Run the pilot on production");
    expect(au37.tags).toEqual(["#pilot"]);
    au37.dirty = true;
    expect(formatCardLine(au37)).toBe(
      "- [ ] **AU-37** Run the pilot on production (due Jan–Feb 2027) #pilot",
    );

    const ad31 = parsed.columns[0].cards[2];
    expect(ad31.ticketId).toBe("AD-31");
    expect(ad31.track).toBe("v2");
    expect(ad31.tags).toEqual(["#data"]);

    const doneCol = parsed.columns[4];
    expect(doneCol.category).toBe("done");
    expect(doneCol.hasCompleteMarker).toBe(true);

    const au20 = doneCol.cards[0];
    expect(au20.ticketId).toBe("AU-20");
    expect(au20.notePath).toBe("15 Kanban/Cards/AniUgnay/AU-20");
    expect(au20.doneDate).toBe("2026-12-06");
    expect(au20.tags).toEqual(["#security"]);
    expect(au20.inlineNote).toBe("Pending: merge branch");

    const rulesRow = doneCol.cards[1];
    expect(rulesRow.isRuleOrNote).toBe(true);
    expect(rulesRow.ticketId).toBeNull();
  });

  it("parses WIP limits, column categories, and quoted frontmatter flags", () => {
    const parsed = parseBoardMarkdown(SAMPLE_BOARD);
    expect(parsed.columns[1].title).toBe("Up next");
    expect(parsed.columns[1].subtitle).toBe("commitment point");
    expect(parsed.columns[1].wipLimit).toBeNull();
    expect(parsed.columns[2].title).toBe("In progress");
    expect(parsed.columns[2].wipLimit).toBe(3);
    expect(parsed.columns[2].category).toBe("progress");

    expect(detectFrontmatterBoardFlags("---\nvaultboard: 'board'\n---").hasVaultBoardFlag).toBe(true);
    expect(detectFrontmatterBoardFlags('---\nkanban-plugin: "board"\n---').hasKanbanPluginFlag).toBe(
      true,
    );
  });

  it("stamps Done date once on move into Done and preserves untouched card text", () => {
    const card = parseCardLine("- [ ] **AU-106** Fix welcome banner #code")!;
    applyColumnMoveToCard(card, "done", true, "2026-12-06");
    expect(card.done).toBe(true);
    expect(card.doneDate).toBe("2026-12-06");
    expect(formatCardLine(card)).toBe("- [x] **AU-106** 2026-12-06 · Fix welcome banner #code");

    applyColumnMoveToCard(card, "progress", true, "2026-12-07");
    expect(formatCardLine(card)).toBe("- [ ] **AU-106** 2026-12-06 · Fix welcome banner #code");
    applyColumnMoveToCard(card, "done", true, "2026-12-07");
    expect(formatCardLine(card)).toBe("- [x] **AU-106** 2026-12-06 · Fix welcome banner #code");
  });

  it("upgrades plain bold ticket ID safely even with $1/$&/$$ in folder names and stays clean when re-linked", () => {
    const card = parseCardLine("- [ ] **AU-106** Fix welcome banner #code")!;
    linkCardToNote(card, "15 Kanban/$100 $& $$ Fund/AU-106.md");
    expect(card.notePath).toBe("15 Kanban/$100 $& $$ Fund/AU-106");
    expect(card.dirty).toBe(false);
    expect(formatCardLine(card)).toBe(
      "- [ ] **[[15 Kanban/$100 $& $$ Fund/AU-106|AU-106]]** Fix welcome banner #code",
    );

    // Re-linking with identical path must not flip dirty to true
    linkCardToNote(card, "15 Kanban/$100 $& $$ Fund/AU-106");
    expect(card.dirty).toBe(false);
  });

  it("rejects traversal, whitespace-padded dots, hidden config dirs, and wikilink-breaking chars", () => {
    expect(isSafeVaultPath("15 Kanban/Cards/AniUgnay/AU-20")).toBe(true);
    expect(isSafeVaultPath("../secret")).toBe(false);
    expect(isSafeVaultPath("a/ .. /b")).toBe(false);
    expect(isSafeVaultPath("a/ . /b")).toBe(false);
    expect(isSafeVaultPath(".obsidian/plugins/x")).toBe(false);
    expect(isSafeVaultPath("foo/.git/config")).toBe(false);
    expect(isSafeVaultPath("15 Kanban/My [v2] Board/AU-01")).toBe(false);
    expect(isSafeVaultPath("15 Kanban/A|B/AU-01")).toBe(false);
    expect(isSafeVaultPath("15 Kanban/A#B/AU-01")).toBe(false);
    expect(isSafeVaultPath("15 Kanban/A^B/AU-01")).toBe(false);
    expect(isSafeVaultPath("/abs/path")).toBe(false);
    expect(isSafeVaultPath("foo\\bar")).toBe(false);
    expect(isSafeVaultPath("C:foo")).toBe(false);
    expect(isSafeVaultPath("foo\0bar")).toBe(false);

    expect(normalizeTagList("code, #security #129, CODE #ui-ux")).toEqual([
      "#code",
      "#security",
      "#ui-ux",
    ]);
  });

  it("serializes dirty board settings and adds footer when absent", () => {
    const parsed = parseBoardMarkdown(SAMPLE_BOARD);
    parsed.settings["vaultboard-prefix"] = "AU";
    parsed.settingsDirty = true;
    const out = serializeBoardMarkdown(parsed);
    expect(out).toContain('"vaultboard-prefix":"AU"');
    expect(out).toContain('"custom-unknown":42');

    const minimal = parseBoardMarkdown("## Backlog\n\n- [ ] **VB-01** Hello\n");
    minimal.settings["vaultboard-prefix"] = "VB";
    minimal.settingsDirty = true;
    expect(serializeBoardMarkdown(minimal)).toContain("%% kanban:settings");
  });

  it("round-trips list-collapse updates while preserving unrelated kanban:settings keys", () => {
    const parsed = parseBoardMarkdown(SAMPLE_BOARD);
    parsed.settings["list-collapse"] = [true, false, false, false, true];
    parsed.settingsDirty = true;
    const serialized = serializeBoardMarkdown(parsed);
    const reparsed = parseBoardMarkdown(serialized);
    expect(reparsed.settings["list-collapse"]).toEqual([true, false, false, false, true]);
    expect(reparsed.settings["custom-unknown"]).toBe(42);
    expect(reparsed.settings["new-note-folder"]).toBe("15 Kanban/Cards/AniUgnay");
  });

  it("adds blank line after heading when moving a card into a previously empty column", () => {
    const parsed = parseBoardMarkdown(SAMPLE_BOARD);
    const card = parsed.columns[2].cards.pop()!;
    parsed.columns[3].cards.push(card);
    const out = serializeBoardMarkdown(parsed);
    expect(out).toContain("## Review and check (max 3)\n\n- [ ] **AU-18** Staging cleanup #release");
  });

  it("creates a valid starter board that parses with vaultboard flag", () => {
    const md = createStarterBoardMarkdown("Demo", "15 Kanban/Cards/Demo", "DM");
    const parsed = parseBoardMarkdown(md);
    expect(parsed.hasVaultBoardFlag).toBe(true);
    expect(parsed.columns[0].cards[0].ticketId).toBe("DM-01");
    expect(parsed.settings["vaultboard-prefix"]).toBe("DM");
  });

  const liveBoards = [
    { label: "AniUgnay Board.md", path: join(VAULT_DIR, "15 Kanban/AniUgnay Board.md") },
    {
      label: "AI Detector Paper Board.md",
      path: join(VAULT_DIR, "15 Kanban/AI Detector Paper Board.md"),
    },
  ];
  for (const { label, path: filePath } of liveBoards) {
    it.skipIf(!isReadableFile(filePath))(
      `round-trips live vault board ${label} byte-for-byte`,
      () => {
        const raw = readFileSync(filePath, "utf8");
        const parsed = parseBoardMarkdown(raw);
        expect(parsed.columns.length).toBeGreaterThanOrEqual(6);
        expect(serializeBoardMarkdown(parsed)).toBe(raw);
        for (const col of parsed.columns) {
          for (const card of col.cards) {
            for (const tag of card.tags) {
              expect(tag).toMatch(/^#[a-zA-Z]/);
            }
          }
        }
      },
    );
  }
});
