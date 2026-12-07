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
  addChecklistItem,
  appendComment,
  createCardNoteMarkdown,
  deleteChecklistItem,
  deleteComment,
  findMatchingChecklistItem,
  findMatchingComment,
  findSection,
  findSectionByHeading,
  findSections,
  formatYamlScalar,
  getChecklistItems,
  getComments,
  getFrontmatterValue,
  getSectionBodyText,
  isMultiLineFrontmatterField,
  parseCardNote,
  serializeCardNote,
  setCustomFrontmatterField,
  setFrontmatterField,
  setFrontmatterTags,
  setSectionBody,
  setSectionBodyByHeading,
  summarizeCardNote,
  toggleChecklistItem,
  updateChecklistItem,
  updateComment,
} from "./card-note";

const VAULT_DIR =
  process.env.OBSIDIAN_VAULT_DIR || "/Users/meinardga/Library/Mobile Documents/iCloud~md~obsidian/Documents/Meinard";

const SAMPLE_NOTE = `---
type: kanban-card
ticket: AU-20
project: "[[10 Projects/AniUgnay Capstone]]"
custom_owner: meinard
status: review-approved
version: "0.42.0"
review: Approved (Round 2)
branch: feat/sensitive-data-consent
pr: ""
created: 2026-12-06
updated: 2026-12-06
tags:
  - aniugnay
  - kanban-card
  - security
---

# AU-20 — Data Privacy Act

Board: [[15 Kanban/AniUgnay Board]]

## Description

Split consent for sensitive personal information.

## Decisions confirmed (2026-12-06)

1. Two separate checkboxes.

## Result (Playwright pre-check — 2026-12-06)

- Passed 20/20 mobile routes.

## Pending / physical phone checklist

- [ ] Group wording review:
  - DPO name monitored.
  - Retention sentence checked.
- [x] Pre-check done.

## Feedback & comments

- **2026-12-06 · Independent Reviewer (Round 1 — Request changes):**
  - *Required:* reset \`birthAgreed\` on role switch.
  - *Optional:* add DB assertions.
- **2026-12-06 · Independent Reviewer (Round 2 — Approve):** All fixes verified.`;

describe("card-note parser & serializer", () => {
  it("round-trips a note byte-for-byte including unknown frontmatter & custom H2 sections", () => {
    const parsed = parseCardNote(SAMPLE_NOTE);
    expect(parsed.meta.ticket).toBe("AU-20");
    expect(parsed.meta.project).toBe("[[10 Projects/AniUgnay Capstone]]");
    expect(parsed.meta.version).toBe("0.42.0");
    expect(parsed.meta.tags).toEqual(["aniugnay", "kanban-card", "security"]);
    expect(parsed.sections.map((s) => s.kind)).toEqual([
      "description",
      "other",
      "result",
      "pending",
      "comments",
    ]);
    expect(serializeCardNote(parsed)).toBe(SAMPLE_NOTE);
  });

  it("handles unindented YAML tags lists without leaving orphaned lines on rewrite", () => {
    const md = [
      "---",
      "ticket: AU-10",
      "tags:",
      "- kanban-card",
      "- security",
      "status: open",
      "---",
      "",
      "## Description",
      "",
      "Hi",
    ].join("\n");
    const parsed = parseCardNote(md);
    expect(parsed.meta.tags).toEqual(["kanban-card", "security"]);
    setFrontmatterTags(parsed, ["kanban-card", "code", "CODE"]);
    const out = serializeCardNote(parsed);
    expect(out).not.toContain("- security");
    expect(out).toContain("  - code");
    expect(out.match(/code/gi)?.length).toBe(1);
    expect(out).toContain("status: open");
  });

  it("toggles checkboxes in place without disturbing nested sub-bullets & ignores fenced checkboxes", () => {
    const md = `${SAMPLE_NOTE.replace(
      "- [x] Pre-check done.",
      "- [x] Pre-check done.\n\n```md\n- [ ] Not a real checkbox\n```",
    )}`;
    const parsed = parseCardNote(md);
    const items = getChecklistItems(parsed);
    expect(items).toHaveLength(2);
    expect(items[0].subLines).toEqual([
      "- DPO name monitored.",
      "- Retention sentence checked.",
    ]);

    const matched = findMatchingChecklistItem(parsed, {
      sectionHeading: items[0].sectionHeading,
      lineIndex: 999, // simulate shifted line after external edit
      text: items[0].text,
      checked: false,
    });
    expect(matched?.lineIndex).toBe(items[0].lineIndex);

    toggleChecklistItem(parsed, items[0].sectionIndex, items[0].lineIndex, "2026-12-07");
    const out = serializeCardNote(parsed);
    expect(out).toContain(
      "- [x] Group wording review:\n  - DPO name monitored.\n  - Retention sentence checked.",
    );
    expect(out).toContain("updated: 2026-12-07");
  });

  it("parses multi-line, em/en-dash, and block-leading comments and locates them after line shifts", () => {
    const parsed = parseCardNote(SAMPLE_NOTE);
    const comments = getComments(parsed);
    expect(comments).toHaveLength(2);

    const now = new Date(2026, 11, 6, 20, 15);
    appendComment(parsed, "Meinard", "- Bullet one\n\n  ```txt\n  code\n  ```", now);
    const dashNote = parseCardNote(
      "## Feedback & comments\n\n- **2026-12-06 — Alice:** Em-dash works\n- **2026-12-06 – Bob:** En-dash works",
    );
    expect(getComments(dashNote).map((c) => c.author)).toEqual(["Alice", "Bob"]);

    const afterAppend = getComments(parsed);
    expect(afterAppend).toHaveLength(3);
    const target = afterAppend[2];
    const located = findMatchingComment(parsed, { ...target, startLine: 999 });
    expect(located?.author).toBe("Meinard");

    updateComment(parsed, located!, "Updated note text", "2026-12-07");
    expect(getComments(parsed)[2].body).toBe("Updated note text");

    deleteComment(parsed, getComments(parsed)[2], "2026-12-07");
    expect(getComments(parsed)).toHaveLength(2);
  });

  it("replaces timestamped Author template stubs on appendComment", () => {
    const stub = "## Feedback & comments\n\n- **2026-12-06 09:00 · Author:** \n";
    const parsed = parseCardNote(stub);
    expect(getComments(parsed)).toHaveLength(0);
    appendComment(parsed, "Meinard", "First real note", new Date(2026, 11, 6, 10, 0));
    const out = serializeCardNote(parsed);
    expect(out).not.toContain("Author:");
    expect(out).toContain("Meinard:** First real note");
  });

  it("hardens YAML scalars against Unicode line separators, control chars, and YAML 1.1 literals", () => {
    expect(formatYamlScalar("[[10 Projects/Foo]]")).toBe('"[[10 Projects/Foo]]"');
    expect(formatYamlScalar("line1\ninjected: true")).toBe('"line1 injected: true"');
    expect(formatYamlScalar("a\u2028b\u2029c\u0085d\u0007")).toBe("a b c d");
    expect(formatYamlScalar("y")).toBe('"y"');
    expect(formatYamlScalar("n")).toBe('"n"');
    expect(formatYamlScalar(".inf")).toBe('".inf"');
    expect(formatYamlScalar(".nan")).toBe('".nan"');
    expect(formatYamlScalar("0x10")).toBe('"0x10"');
    expect(formatYamlScalar("2026-12-06")).toBe("2026-12-06");
    expect(formatYamlScalar("0.42.0", true)).toBe('"0.42.0"');
    expect(formatYamlScalar("")).toBe('""');

    const parsed = parseCardNote(SAMPLE_NOTE);
    setFrontmatterField(parsed, "review", "Approved: ship it\nevil: yes");
    const out = serializeCardNote(parsed);
    expect(out).toContain('review: "Approved: ship it evil: yes"');
    expect(out).not.toContain("\nevil: yes");
  });

  it("supports duplicate section kinds, CRLF, BOM, and notes without frontmatter", () => {
    const md = "\uFEFF# Plain note\r\n\r\n## Result (Round 1)\r\n\r\nFirst\r\n\r\n## Result (Round 2)\r\n\r\nSecond";
    const parsed = parseCardNote(md);
    expect(parsed.hasFrontmatter).toBe(false);
    expect(findSections(parsed, "result")).toHaveLength(2);
    expect(serializeCardNote(parsed)).toBe(md);
  });

  it("edits custom and duplicate H2 sections by exact heading & occurrence without dropping neighbors", () => {
    const md = [
      "## Decisions confirmed (2026-12-06)",
      "",
      "1. Original choice.",
      "",
      "## Notes",
      "",
      "First notes",
      "",
      "## Notes",
      "",
      "Second notes",
    ].join("\n");
    const parsed = parseCardNote(md);
    expect(setSectionBodyByHeading(parsed, "Decisions confirmed (2026-12-06)", 0, "1. Updated choice.", "2026-12-07")).toBe(true);
    expect(setSectionBodyByHeading(parsed, "Notes", 1, "Updated second notes", "2026-12-07")).toBe(true);
    expect(getSectionBodyText(findSectionByHeading(parsed, "Notes", 0)?.section)).toBe("First notes");
    expect(getSectionBodyText(findSectionByHeading(parsed, "Notes", 1)?.section)).toBe("Updated second notes");
    expect(setSectionBodyByHeading(parsed, "Missing heading", 0, "x")).toBe(false);

    // Strictly returns null when a duplicate occurrence was deleted externally (never clobbers index 0)
    const single = parseCardNote("## Notes\n\nOnly one left");
    expect(findSectionByHeading(single, "Notes", 1)).toBeNull();
    expect(setSectionBodyByHeading(single, "Notes", 1, "Should not overwrite")).toBe(false);
    expect(getSectionBodyText(findSectionByHeading(single, "Notes", 0)?.section)).toBe("Only one left");
  });

  it("updates checklist text while preserving sub-bullets, and deletes checklist items with attached sub-bullets", () => {
    const parsed = parseCardNote(SAMPLE_NOTE);
    const items = getChecklistItems(parsed);
    expect(updateChecklistItem(parsed, items[0].sectionIndex, items[0].lineIndex, "Updated wording review:", "2026-12-07")).toBe(true);
    const afterEdit = serializeCardNote(parsed);
    expect(afterEdit).toContain("- [ ] Updated wording review:\n  - DPO name monitored.\n  - Retention sentence checked.");
    expect(updateChecklistItem(parsed, items[0].sectionIndex, items[0].lineIndex, "   ")).toBe(false);

    const updatedItems = getChecklistItems(parsed);
    expect(deleteChecklistItem(parsed, updatedItems[0].sectionIndex, updatedItems[0].lineIndex, "2026-12-07")).toBe(true);
    const afterDelete = serializeCardNote(parsed);
    expect(afterDelete).not.toContain("Updated wording review:");
    expect(afterDelete).not.toContain("DPO name monitored.");
    expect(afterDelete).toContain("- [x] Pre-check done.");

    // Blank lines inside indented sub-blocks (e.g. fenced code) are removed with their parent item
    const fencedSub = parseCardNote(
      [
        "## Pending / follow-ups",
        "",
        "- [ ] Item with code block:",
        "  ```txt",
        "  line 1",
        "",
        "  line 2",
        "  ```",
        "- [ ] Survivor",
      ].join("\n"),
    );
    const fItems = getChecklistItems(fencedSub);
    expect(fItems).toHaveLength(2);
    expect(fItems[0].subLines).toContain("line 2");
    deleteChecklistItem(fencedSub, fItems[0].sectionIndex, fItems[0].lineIndex, "2026-12-07");
    const afterFenced = serializeCardNote(fencedSub);
    expect(afterFenced).not.toContain("```");
    expect(afterFenced).toContain("- [ ] Survivor");
  });

  it("reads and updates arbitrary safe custom frontmatter keys for per-board metadata-keys", () => {
    const parsed = parseCardNote(SAMPLE_NOTE);
    expect(getFrontmatterValue(parsed, "custom_owner")).toBe("meinard");
    expect(getFrontmatterValue(parsed, "version")).toBe("0.42.0");
    expect(getFrontmatterValue(parsed, "nonexistent")).toBe("");

    expect(setCustomFrontmatterField(parsed, "custom_owner", "alice: lead")).toBe(true);
    expect(setCustomFrontmatterField(parsed, "epic", "privacy-v2")).toBe(true);
    expect(setCustomFrontmatterField(parsed, "bad key!", "nope")).toBe(false);
    expect(setCustomFrontmatterField(parsed, "tags", "nope")).toBe(false);
    expect(setCustomFrontmatterField(parsed, "Tags", "nope")).toBe(false);

    const out = serializeCardNote(parsed);
    expect(out).toContain('custom_owner: "alice: lead"');
    expect(out).toContain("epic: privacy-v2");
  });

  it("refuses to overwrite multi-line YAML frontmatter lists or block scalars", () => {
    const md = `---
ticket: AU-40
aliases:
  - Privacy consent
  - Sensitive data
notes: |
  Line 1
  Line 2
---

# AU-40 — Test
`;
    const parsed = parseCardNote(md);
    expect(isMultiLineFrontmatterField(parsed, "aliases")).toBe(true);
    expect(isMultiLineFrontmatterField(parsed, "notes")).toBe(true);
    expect(isMultiLineFrontmatterField(parsed, "ticket")).toBe(false);
    expect(getFrontmatterValue(parsed, "aliases")).toBe("");
    expect(getFrontmatterValue(parsed, "notes")).toBe("");
    expect(setCustomFrontmatterField(parsed, "aliases", "overwrite")).toBe(false);
    expect(setCustomFrontmatterField(parsed, "notes", "overwrite")).toBe(false);
    expect(serializeCardNote(parsed)).toBe(md);
  });

  it("preserves exact annotated H2 heading when editing body & inserts missing section before comments", () => {
    const parsed = parseCardNote(SAMPLE_NOTE);
    setSectionBody(parsed, "result", "Result", "Updated result text", "2026-12-07");
    expect(findSection(parsed, "result")?.heading).toBe(
      "Result (Playwright pre-check — 2026-12-06)",
    );

    setSectionBody(parsed, "checks", "Checks", "- `tsc --noEmit` green", "2026-12-07");
    const kinds = parsed.sections.map((s) => s.kind);
    expect(kinds.indexOf("checks")).toBeLessThan(kinds.indexOf("comments"));
  });

  it("creates clean new card notes with sanitized dates and case-insensitive tag dedupe", () => {
    const md = createCardNoteMarkdown({
      ticketId: "AU-106",
      title: "Fix welcome banner",
      boardLinkPath: "15 Kanban/AniUgnay Board.md",
      statusSlug: "up-next",
      tags: ["#code", "#CODE", "#kanban-card"],
      today: "2026-12-06\nevil: true",
    });
    expect(md).not.toContain("\nevil: true");
    const parsed = parseCardNote(md);
    expect(parsed.meta.tags).toEqual(["kanban-card", "code"]);

    addChecklistItem(parsed, "Verify at 390px viewport", "2026-12-06");
    const summary = summarizeCardNote(
      "15 Kanban/Cards/AniUgnay/AU-106.md",
      serializeCardNote(parsed),
      100,
    );
    expect(summary.checklistTotal).toBe(1);
    expect(summary.checklistDone).toBe(0);
  });

  it("ignores ## headings inside 4-backtick and tilde fenced code blocks", () => {
    const md = `## Description\n\n\`\`\`\`md\n\`\`\`\n## Not a section\n\`\`\`\n\`\`\`\`\n\n## Result\n\nDone`;
    const parsed = parseCardNote(md);
    expect(parsed.sections).toHaveLength(2);
    expect(parsed.sections[0].heading).toBe("Description");
    expect(parsed.sections[1].heading).toBe("Result");
  });

  const liveNotes = [
    { label: "AU-20.md", path: join(VAULT_DIR, "15 Kanban/Cards/AniUgnay/AU-20.md") },
    { label: "AU-19.md", path: join(VAULT_DIR, "15 Kanban/Cards/AniUgnay/AU-19.md") },
  ];
  for (const { label, path: filePath } of liveNotes) {
    it.skipIf(!isReadableFile(filePath))(
      `round-trips live card note ${label} byte-for-byte`,
      () => {
        const raw = readFileSync(filePath, "utf8");
        const parsed = parseCardNote(raw);
        expect(serializeCardNote(parsed)).toBe(raw);
      },
    );
  }
});
