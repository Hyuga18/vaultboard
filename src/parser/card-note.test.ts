import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  addChecklistItem,
  appendComment,
  createCardNoteMarkdown,
  deleteComment,
  findMatchingChecklistItem,
  findMatchingComment,
  findSection,
  findSections,
  formatYamlScalar,
  getChecklistItems,
  getComments,
  parseCardNote,
  serializeCardNote,
  setFrontmatterField,
  setFrontmatterTags,
  setSectionBody,
  summarizeCardNote,
  toggleChecklistItem,
  updateComment,
} from "./card-note";

const VAULT_DIR =
  process.env.OBSIDIAN_VAULT_DIR || "/Users/meinardga/Documents/Obsidian/Meinard";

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

  it("round-trips live AU-20.md and AU-19.md byte-for-byte (when present)", () => {
    const files = [
      join(VAULT_DIR, "15 Kanban/Cards/AniUgnay/AU-20.md"),
      join(VAULT_DIR, "15 Kanban/Cards/AniUgnay/AU-19.md"),
    ];
    for (const filePath of files) {
      if (!existsSync(filePath)) continue;
      const raw = readFileSync(filePath, "utf8");
      const parsed = parseCardNote(raw);
      expect(serializeCardNote(parsed)).toBe(raw);
    }
  });
});
