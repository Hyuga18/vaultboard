import type {
  CardComment,
  CardNoteMeta,
  CardNoteSection,
  CardSectionKind,
  CardSummary,
  ChecklistItem,
  FrontmatterEntry,
  ParsedCardNote,
} from "../types";
import {
  formatLocalDate,
  formatLocalDateTime,
  stepFenceState,
  type FenceState,
} from "./board-md";

const CHECKBOX_RE = /^-\s+\[([ xX])\](?:\s+(.*))?$/;
const COMMENT_HEAD_RE =
  /^-\s+\*\*(\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?)\s*[·•–—-]\s*([^*]+?)\*\*:?\s*(.*)$/;
const COMMENT_STUB_RE =
  /^-\s+\*\*(?:\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?|\{\{[^}]+\}\})\s*[·•–—-]\s*Author:?\*\*:?\s*$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const YAML_LINE_BREAKS_RE = /[\r\n\u0085\u2028\u2029]+/g;
const YAML_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

const EMPTY_META: CardNoteMeta = {
  type: "kanban-card",
  ticket: "",
  project: "",
  status: "",
  version: "",
  review: "",
  branch: "",
  pr: "",
  created: "",
  updated: "",
  tags: [],
};

export function classifySectionHeading(heading: string): CardSectionKind {
  const clean = heading.trim();
  if (/^description\b/i.test(clean)) return "description";
  if (/^acceptance\b/i.test(clean)) return "acceptance";
  if (/^result\b/i.test(clean)) return "result";
  if (/^checks?\b/i.test(clean)) return "checks";
  if (/^(pending|follow-?ups?|checklist)\b/i.test(clean)) return "pending";
  if (/^(feedback|comments?)\b/i.test(clean)) return "comments";
  return "other";
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '""' || trimmed === "''" || trimmed === "null" || trimmed === "~") {
    return "";
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : trimmed.slice(1, -1);
    } catch {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

/**
 * Formats a single-line YAML scalar safely, blocking injection via newlines,
 * Unicode line separators (`\u0085`, `\u2028`, `\u2029`), control chars, and YAML 1.1 keywords.
 */
export function formatYamlScalar(value: string, forceQuote = false): string {
  const singleLine = value
    .replace(YAML_LINE_BREAKS_RE, " ")
    .replace(YAML_CONTROL_RE, "")
    .trim();
  if (singleLine === "") return '""';
  if (forceQuote) return JSON.stringify(singleLine);
  if (ISO_DATE_RE.test(singleLine)) return singleLine;

  const isSpecialLiteral =
    /^(?:true|false|yes|no|y|n|on|off|null|~|[+-]?\.(?:inf|nan)|0[xo][0-9a-f_]+|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)$/i.test(
      singleLine,
    );
  const needsQuotes =
    isSpecialLiteral ||
    /[:#[\]{}&*!|>'"%@`,?]/.test(singleLine) ||
    singleLine.startsWith("-") ||
    singleLine.startsWith(" ");

  return needsQuotes ? JSON.stringify(singleLine) : singleLine;
}

function parseFrontmatterEntries(lines: string[]): {
  entries: FrontmatterEntry[];
  meta: CardNoteMeta;
} {
  const entries: FrontmatterEntry[] = [];
  const meta: CardNoteMeta = { ...EMPTY_META, tags: [] };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const keyMatch = line.match(/^([A-Za-z0-9_-]+)\s*:(.*)$/);
    if (!keyMatch) {
      entries.push({ key: "", rawLines: [line] });
      i += 1;
      continue;
    }

    const key = keyMatch[1];
    const rest = keyMatch[2].trim();
    const rawLines = [line];
    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j];
      if (/^\s+/.test(next)) {
        rawLines.push(next);
        j += 1;
      } else if (rest === "" && /^-\s+/.test(next)) {
        // Support valid unindented YAML sequence lines (`tags:\n- foo`)
        rawLines.push(next);
        j += 1;
      } else if (
        next.trim() === "" &&
        j + 1 < lines.length &&
        (/^\s+/.test(lines[j + 1]) || (rest === "" && /^-\s+/.test(lines[j + 1])))
      ) {
        rawLines.push(next);
        j += 1;
      } else {
        break;
      }
    }

    entries.push({ key, rawLines });

    switch (key) {
      case "type":
      case "ticket":
      case "project":
      case "status":
      case "version":
      case "review":
      case "branch":
      case "pr":
      case "created":
      case "updated":
        meta[key] = unquoteYamlScalar(rest);
        break;
      case "tags": {
        if (rest.startsWith("[") && rest.endsWith("]")) {
          meta.tags = rest
            .slice(1, -1)
            .split(",")
            .map((s) => unquoteYamlScalar(s).replace(/^#/, ""))
            .filter(Boolean);
        } else if (rest) {
          meta.tags = [unquoteYamlScalar(rest).replace(/^#/, "")].filter(Boolean);
        } else {
          const list: string[] = [];
          for (let k = 1; k < rawLines.length; k += 1) {
            const item = rawLines[k].match(/^\s*-\s+(.*)$/);
            if (item) {
              const cleaned = unquoteYamlScalar(item[1]).replace(/^#/, "");
              if (cleaned) list.push(cleaned);
            }
          }
          meta.tags = list;
        }
        break;
      }
      default:
        break;
    }

    i = j;
  }

  return { entries, meta };
}

export function setFrontmatterField(
  note: ParsedCardNote,
  key: Exclude<keyof CardNoteMeta, "tags">,
  value: string,
): void {
  const cleaned = value
    .replace(YAML_LINE_BREAKS_RE, " ")
    .replace(YAML_CONTROL_RE, "")
    .trim();
  const prev = note.meta[key];
  note.meta[key] = cleaned;
  note.hasFrontmatter = true;

  const forceQuote = key === "version" && cleaned.length > 0;
  const formatted = `${key}: ${formatYamlScalar(cleaned, forceQuote)}`;

  const existing = note.frontmatterEntries.find((e) => e.key === key);
  if (existing) {
    if (prev !== cleaned) {
      existing.rawLines = [formatted];
    }
  } else {
    note.frontmatterEntries.push({ key, rawLines: [formatted] });
  }
}

const SAFE_FRONTMATTER_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const KNOWN_SCALAR_META_KEYS = new Set<Exclude<keyof CardNoteMeta, "tags">>([
  "type",
  "ticket",
  "project",
  "status",
  "version",
  "review",
  "branch",
  "pr",
  "created",
  "updated",
]);

/** Returns true when a frontmatter key is stored across multiple YAML lines (list / block scalar). */
export function isMultiLineFrontmatterField(note: ParsedCardNote, key: string): boolean {
  if (!SAFE_FRONTMATTER_KEY_RE.test(key) || key.toLowerCase() === "tags") return false;
  const entry = note.frontmatterEntries.find((e) => e.key === key);
  return Boolean(entry && entry.rawLines.length > 1);
}

/** Reads a known or custom scalar frontmatter field safely without mutating the note. */
export function getFrontmatterValue(note: ParsedCardNote, key: string): string {
  if (!SAFE_FRONTMATTER_KEY_RE.test(key) || key.toLowerCase() === "tags") return "";
  if (isMultiLineFrontmatterField(note, key)) return "";
  if (KNOWN_SCALAR_META_KEYS.has(key as Exclude<keyof CardNoteMeta, "tags">)) {
    return note.meta[key as Exclude<keyof CardNoteMeta, "tags">];
  }
  const entry = note.frontmatterEntries.find((e) => e.key === key);
  if (!entry || entry.rawLines.length !== 1) return "";
  const m = entry.rawLines[0].match(/^[A-Za-z0-9_-]+\s*:(.*)$/);
  return m ? unquoteYamlScalar(m[1]) : "";
}

/** Updates or inserts any valid scalar frontmatter key (used for per-board `metadata-keys`). */
export function setCustomFrontmatterField(
  note: ParsedCardNote,
  key: string,
  value: string,
): boolean {
  if (!SAFE_FRONTMATTER_KEY_RE.test(key) || key.toLowerCase() === "tags") return false;
  const existing = note.frontmatterEntries.find((e) => e.key === key);
  if (existing && existing.rawLines.length > 1) {
    return false;
  }
  if (KNOWN_SCALAR_META_KEYS.has(key as Exclude<keyof CardNoteMeta, "tags">)) {
    setFrontmatterField(note, key as Exclude<keyof CardNoteMeta, "tags">, value);
    return true;
  }
  const cleaned = value
    .replace(YAML_LINE_BREAKS_RE, " ")
    .replace(YAML_CONTROL_RE, "")
    .trim();
  const prev = getFrontmatterValue(note, key);
  note.hasFrontmatter = true;
  const formatted = `${key}: ${formatYamlScalar(cleaned)}`;
  if (existing) {
    if (prev !== cleaned) {
      existing.rawLines = [formatted];
    }
  } else {
    note.frontmatterEntries.push({ key, rawLines: [formatted] });
  }
  return true;
}

export function setFrontmatterTags(note: ParsedCardNote, tags: string[]): void {
  const clean: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const t = raw
      .replace(/^#/, "")
      .replace(YAML_LINE_BREAKS_RE, "")
      .replace(YAML_CONTROL_RE, "")
      .trim();
    if (!t) continue;
    const lower = t.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      clean.push(t);
    }
  }
  note.meta.tags = clean;
  note.hasFrontmatter = true;
  const rawLines =
    clean.length === 0
      ? ["tags: []"]
      : ["tags:", ...clean.map((t) => `  - ${formatYamlScalar(t)}`)];
  const existing = note.frontmatterEntries.find((e) => e.key === "tags");
  if (existing) {
    existing.rawLines = rawLines;
  } else {
    note.frontmatterEntries.push({ key: "tags", rawLines });
  }
}

export function parseCardNote(markdown: string): ParsedCardNote {
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const withoutBom = bom ? markdown.slice(1) : markdown;
  const eol: "\n" | "\r\n" = withoutBom.includes("\r\n") ? "\r\n" : "\n";
  const hasTrailingNewline = withoutBom.endsWith("\n");
  const normalized = withoutBom.replace(/\r\n/g, "\n");
  const allLines = hasTrailingNewline
    ? normalized.slice(0, -1).split("\n")
    : normalized.length === 0
      ? []
      : normalized.split("\n");

  let cursor = 0;
  let hasFrontmatter = false;
  let frontmatterEntries: FrontmatterEntry[] = [];
  let meta: CardNoteMeta = { ...EMPTY_META, tags: [] };

  if (allLines.length > 0 && /^---[ \t]*$/.test(allLines[0])) {
    let closeIdx = -1;
    for (let i = 1; i < allLines.length; i += 1) {
      if (/^---[ \t]*$/.test(allLines[i])) {
        closeIdx = i;
        break;
      }
    }
    if (closeIdx !== -1) {
      hasFrontmatter = true;
      const parsedFm = parseFrontmatterEntries(allLines.slice(1, closeIdx));
      frontmatterEntries = parsedFm.entries;
      meta = parsedFm.meta;
      cursor = closeIdx + 1;
    }
  }

  const bodyLines = allLines.slice(cursor);
  const headingIndices: number[] = [];
  let fence: FenceState | null = null;
  for (let i = 0; i < bodyLines.length; i += 1) {
    const prevFence = fence;
    fence = stepFenceState(bodyLines[i], fence);
    if (prevFence === null && fence === null && /^##\s+\S/.test(bodyLines[i])) {
      headingIndices.push(i);
    }
  }

  const preambleLines =
    headingIndices.length > 0 ? bodyLines.slice(0, headingIndices[0]) : bodyLines;

  const sections: CardNoteSection[] = [];
  for (let h = 0; h < headingIndices.length; h += 1) {
    const start = headingIndices[h];
    const end = h + 1 < headingIndices.length ? headingIndices[h + 1] : bodyLines.length;
    const heading = bodyLines[start].replace(/^##\s+/, "").trim();
    sections.push({
      heading,
      kind: classifySectionHeading(heading),
      lines: bodyLines.slice(start + 1, end),
    });
  }

  return {
    bom,
    eol,
    hasTrailingNewline,
    hasFrontmatter,
    frontmatterEntries,
    meta,
    preambleLines,
    sections,
  };
}

export function serializeCardNote(note: ParsedCardNote): string {
  const lines: string[] = [];
  if (note.hasFrontmatter) {
    lines.push("---");
    for (const entry of note.frontmatterEntries) {
      lines.push(...entry.rawLines);
    }
    lines.push("---");
  }

  if (note.preambleLines.length > 0) {
    lines.push(...note.preambleLines);
  }

  for (const section of note.sections) {
    lines.push(`## ${section.heading}`);
    lines.push(...section.lines);
  }

  const joined = lines.join(note.eol);
  const body = note.hasTrailingNewline ? `${joined}${note.eol}` : joined;
  return `${note.bom}${body}`;
}

export function getSectionBodyText(section: CardNoteSection | undefined): string {
  if (!section) return "";
  let start = 0;
  let end = section.lines.length;
  while (start < end && section.lines[start].trim() === "") start += 1;
  while (end > start && section.lines[end - 1].trim() === "") end -= 1;
  return section.lines.slice(start, end).join("\n");
}

export function findSection(
  note: ParsedCardNote,
  kind: CardSectionKind,
): CardNoteSection | undefined {
  return note.sections.find((s) => s.kind === kind);
}

export function findSections(note: ParsedCardNote, kind: CardSectionKind): CardNoteSection[] {
  return note.sections.filter((s) => s.kind === kind);
}

/** Strictly finds the Nth (0-based) section matching an exact H2 heading; returns null if missing. */
export function findSectionByHeading(
  note: ParsedCardNote,
  heading: string,
  occurrence = 0,
): { section: CardNoteSection; index: number } | null {
  if (occurrence < 0) return null;
  let seen = 0;
  for (let i = 0; i < note.sections.length; i += 1) {
    if (note.sections[i].heading === heading) {
      if (seen === occurrence) return { section: note.sections[i], index: i };
      seen += 1;
    }
  }
  return null;
}

export function setSectionBodyByHeading(
  note: ParsedCardNote,
  heading: string,
  occurrence: number,
  newBody: string,
  today = formatLocalDate(),
): boolean {
  const hit = findSectionByHeading(note, heading, occurrence);
  if (!hit) return false;
  const trimmed = newBody.replace(/\r\n/g, "\n").trimEnd();
  const bodyLines = trimmed === "" ? [] : trimmed.split("\n");
  const trailing = hit.index === note.sections.length - 1 ? [] : [""];
  hit.section.lines = bodyLines.length > 0 ? ["", ...bodyLines, ...trailing] : trailing;
  setFrontmatterField(note, "updated", today);
  return true;
}

export function setSectionBody(
  note: ParsedCardNote,
  kind: Exclude<CardSectionKind, "other">,
  defaultHeading: string,
  newBody: string,
  today = formatLocalDate(),
): void {
  const trimmed = newBody.replace(/\r\n/g, "\n").trimEnd();
  const bodyLines = trimmed === "" ? [] : trimmed.split("\n");
  const existingIdx = note.sections.findIndex((s) => s.kind === kind);

  const isLast = (idx: number) => idx === note.sections.length - 1;

  if (existingIdx !== -1) {
    const trailing = isLast(existingIdx) ? [] : [""];
    note.sections[existingIdx].lines =
      bodyLines.length > 0 ? ["", ...bodyLines, ...trailing] : trailing;
  } else {
    const newSection: CardNoteSection = {
      heading: defaultHeading,
      kind,
      lines: bodyLines.length > 0 ? ["", ...bodyLines, ""] : [""],
    };
    const commentsIdx = note.sections.findIndex((s) => s.kind === "comments");
    if (kind !== "comments" && commentsIdx !== -1) {
      note.sections.splice(commentsIdx, 0, newSection);
    } else {
      const prev = note.sections[note.sections.length - 1];
      if (prev && (prev.lines.length === 0 || prev.lines[prev.lines.length - 1].trim() !== "")) {
        prev.lines.push("");
      }
      newSection.lines = bodyLines.length > 0 ? ["", ...bodyLines] : [];
      note.sections.push(newSection);
    }
  }

  setFrontmatterField(note, "updated", today);
}

export function getChecklistItems(note: ParsedCardNote): ChecklistItem[] {
  const items: ChecklistItem[] = [];
  for (let s = 0; s < note.sections.length; s += 1) {
    const section = note.sections[s];
    if (section.kind !== "acceptance" && section.kind !== "pending") continue;

    const lines = section.lines;
    let fence: FenceState | null = null;
    for (let i = 0; i < lines.length; i += 1) {
      const prevFence = fence;
      fence = stepFenceState(lines[i], fence);
      if (prevFence !== null || fence !== null) continue;

      const m = lines[i].match(CHECKBOX_RE);
      if (!m) continue;
      const text = (m[2] ?? "").trim();
      if (!text) continue;

      const subLines: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        if (/^\s+\S/.test(lines[j])) {
          subLines.push(lines[j].replace(/^ {2}|\t/, ""));
          j += 1;
        } else if (lines[j].trim() === "") {
          let k = j;
          while (k < lines.length && lines[k].trim() === "") k += 1;
          if (k < lines.length && /^\s+\S/.test(lines[k])) {
            subLines.push("");
            j += 1;
          } else {
            break;
          }
        } else {
          break;
        }
      }

      items.push({
        sectionIndex: s,
        sectionHeading: section.heading,
        lineIndex: i,
        checked: m[1].toLowerCase() === "x",
        text,
        subLines,
      });
    }
  }
  return items;
}

/** Finds a checklist item safely inside a freshly re-parsed note (handles shifted lines). */
export function findMatchingChecklistItem(
  note: ParsedCardNote,
  target: Pick<ChecklistItem, "sectionHeading" | "lineIndex" | "text" | "checked">,
): ChecklistItem | null {
  const items = getChecklistItems(note);
  const exact = items.find(
    (it) =>
      it.sectionHeading === target.sectionHeading &&
      it.lineIndex === target.lineIndex &&
      it.text === target.text,
  );
  if (exact) return exact;

  const sameHeadingAndState = items.find(
    (it) =>
      it.sectionHeading === target.sectionHeading &&
      it.text === target.text &&
      it.checked === target.checked,
  );
  if (sameHeadingAndState) return sameHeadingAndState;

  return items.find((it) => it.text === target.text) ?? null;
}

export function toggleChecklistItem(
  note: ParsedCardNote,
  sectionIndex: number,
  lineIndex: number,
  today = formatLocalDate(),
): boolean {
  const section = note.sections[sectionIndex];
  if (!section || lineIndex < 0 || lineIndex >= section.lines.length) return false;
  const line = section.lines[lineIndex];
  const m = line.match(CHECKBOX_RE);
  if (!m) return false;

  const nextChecked = m[1].toLowerCase() !== "x";
  section.lines[lineIndex] = line.replace(
    /^-\s+\[[ xX]\]/,
    nextChecked ? "- [x]" : "- [ ]",
  );
  setFrontmatterField(note, "updated", today);
  return true;
}

export function updateChecklistItem(
  note: ParsedCardNote,
  sectionIndex: number,
  lineIndex: number,
  newText: string,
  today = formatLocalDate(),
): boolean {
  const clean = newText.replace(/[\r\n]+/g, " ").trim();
  if (!clean) return false;
  const section = note.sections[sectionIndex];
  if (!section || lineIndex < 0 || lineIndex >= section.lines.length) return false;
  const line = section.lines[lineIndex];
  const m = line.match(CHECKBOX_RE);
  if (!m) return false;

  const box = m[1].toLowerCase() === "x" ? "[x]" : "[ ]";
  section.lines[lineIndex] = `- ${box} ${clean}`;
  setFrontmatterField(note, "updated", today);
  return true;
}

export function deleteChecklistItem(
  note: ParsedCardNote,
  sectionIndex: number,
  lineIndex: number,
  today = formatLocalDate(),
): boolean {
  const section = note.sections[sectionIndex];
  if (!section || lineIndex < 0 || lineIndex >= section.lines.length) return false;
  if (!CHECKBOX_RE.test(section.lines[lineIndex])) return false;

  let end = lineIndex + 1;
  while (end < section.lines.length) {
    if (/^\s+\S/.test(section.lines[end])) {
      end += 1;
    } else if (section.lines[end].trim() === "") {
      let k = end;
      while (k < section.lines.length && section.lines[k].trim() === "") k += 1;
      if (k < section.lines.length && /^\s+\S/.test(section.lines[k])) {
        end += 1;
      } else {
        break;
      }
    } else {
      break;
    }
  }
  section.lines.splice(lineIndex, end - lineIndex);
  setFrontmatterField(note, "updated", today);
  return true;
}

export function addChecklistItem(
  note: ParsedCardNote,
  text: string,
  today = formatLocalDate(),
): boolean {
  const clean = text.replace(/[\r\n]+/g, " ").trim();
  if (!clean) return false;

  let targetIdx = note.sections.findIndex((s) => s.kind === "pending");
  if (targetIdx === -1) {
    targetIdx = note.sections.findIndex((s) => s.kind === "acceptance");
  }

  if (targetIdx === -1) {
    const newSec: CardNoteSection = {
      heading: "Pending / follow-ups",
      kind: "pending",
      lines: ["", `- [ ] ${clean}`, ""],
    };
    const commentsIdx = note.sections.findIndex((s) => s.kind === "comments");
    if (commentsIdx !== -1) {
      note.sections.splice(commentsIdx, 0, newSec);
    } else {
      const prev = note.sections[note.sections.length - 1];
      if (prev && (prev.lines.length === 0 || prev.lines[prev.lines.length - 1].trim() !== "")) {
        prev.lines.push("");
      }
      newSec.lines = ["", `- [ ] ${clean}`];
      note.sections.push(newSec);
    }
  } else {
    const sec = note.sections[targetIdx];
    const stubIdx = sec.lines.findIndex((l) => /^-\s+\[ \]\s*$/.test(l));
    if (stubIdx !== -1) {
      sec.lines[stubIdx] = `- [ ] ${clean}`;
    } else {
      let insertAt = sec.lines.length;
      while (insertAt > 0 && sec.lines[insertAt - 1].trim() === "") insertAt -= 1;
      if (insertAt === 0) {
        sec.lines.splice(0, 0, "", `- [ ] ${clean}`);
      } else {
        sec.lines.splice(insertAt, 0, `- [ ] ${clean}`);
      }
    }
  }

  setFrontmatterField(note, "updated", today);
  return true;
}

function dedentLines(lines: string[]): string[] {
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) return [];
  let minIndent = Number.POSITIVE_INFINITY;
  for (const l of nonEmpty) {
    const m = l.match(/^( *|\t)/);
    const len = m ? (m[1] === "\t" ? 2 : m[1].length) : 0;
    if (len < minIndent) minIndent = len;
  }
  if (!Number.isFinite(minIndent) || minIndent <= 0) return lines;
  return lines.map((l) => {
    if (l.trim() === "") return "";
    if (l.startsWith("\t")) return l.slice(1);
    return l.slice(Math.min(minIndent, l.search(/\S|$/)));
  });
}

function formatCommentLines(timestamp: string, author: string, body: string): string[] {
  const cleanAuthor = author.replace(/[\r\n*]+/g, " ").trim() || "Author";
  const normalized = body.replace(/\r\n/g, "\n").trim();
  const rawLines = normalized.split("\n");
  const headPrefix = `- **${timestamp} · ${cleanAuthor}:**`;

  if (rawLines.length === 1 && !/^([-*+]|\d+\.|```|~~~|>|#)/.test(rawLines[0])) {
    return [`${headPrefix} ${rawLines[0]}`];
  }

  const firstIsBlock = /^([-*+]|\d+\.|```|~~~|>|#)/.test(rawLines[0]);
  if (firstIsBlock) {
    return [headPrefix, ...rawLines.map((l) => (l === "" ? "" : `  ${l}`))];
  }
  return [
    `${headPrefix} ${rawLines[0]}`,
    ...rawLines.slice(1).map((l) => (l === "" ? "" : `  ${l}`)),
  ];
}

export function getComments(note: ParsedCardNote): CardComment[] {
  const comments: CardComment[] = [];
  for (let s = 0; s < note.sections.length; s += 1) {
    const section = note.sections[s];
    if (section.kind !== "comments") continue;

    const lines = section.lines;
    let i = 0;
    while (i < lines.length) {
      const m = lines[i].match(COMMENT_HEAD_RE);
      if (!m) {
        i += 1;
        continue;
      }

      const timestamp = m[1].trim();
      const author = m[2].trim().replace(/:$/, "").trim();
      const firstLine = m[3] ?? "";

      let j = i + 1;
      const contRaw: string[] = [];
      while (j < lines.length) {
        if (COMMENT_HEAD_RE.test(lines[j])) break;
        if (/^\s+\S/.test(lines[j])) {
          contRaw.push(lines[j]);
          j += 1;
        } else if (lines[j].trim() === "") {
          let k = j;
          while (k < lines.length && lines[k].trim() === "") k += 1;
          if (k < lines.length && /^\s+\S/.test(lines[k])) {
            contRaw.push("");
            j += 1;
          } else {
            break;
          }
        } else {
          break;
        }
      }

      const dedented = dedentLines(contRaw);
      const bodyParts = firstLine.trim() ? [firstLine.trim(), ...dedented] : dedented;
      const body = bodyParts.join("\n").trim();

      if (body === "" && author.toLowerCase() === "author") {
        i = j;
        continue;
      }

      comments.push({
        index: comments.length,
        sectionIndex: s,
        startLine: i,
        endLine: j,
        timestamp,
        author,
        body,
      });
      i = j;
    }
  }
  return comments;
}

/** Finds a comment safely in a freshly re-parsed note so concurrent edits never delete/overwrite the wrong one. */
export function findMatchingComment(
  note: ParsedCardNote,
  target: Pick<CardComment, "timestamp" | "author" | "body" | "startLine">,
): CardComment | null {
  const all = getComments(note);
  const exact = all.find(
    (c) =>
      c.startLine === target.startLine &&
      c.timestamp === target.timestamp &&
      c.author === target.author &&
      c.body === target.body,
  );
  if (exact) return exact;
  return (
    all.find(
      (c) =>
        c.timestamp === target.timestamp &&
        c.author === target.author &&
        c.body === target.body,
    ) ?? null
  );
}

export function appendComment(
  note: ParsedCardNote,
  author: string,
  body: string,
  now = new Date(),
): boolean {
  const trimmed = body.replace(/\r\n/g, "\n").trim();
  if (!trimmed) return false;

  const timestamp = formatLocalDateTime(now);
  const newLines = formatCommentLines(timestamp, author, trimmed);

  const secIdx = note.sections.findIndex((s) => s.kind === "comments");
  if (secIdx === -1) {
    const prev = note.sections[note.sections.length - 1];
    if (prev && (prev.lines.length === 0 || prev.lines[prev.lines.length - 1].trim() !== "")) {
      prev.lines.push("");
    }
    note.sections.push({
      heading: "Feedback & comments",
      kind: "comments",
      lines: ["", ...newLines],
    });
  } else {
    const sec = note.sections[secIdx];
    const stubIdx = sec.lines.findIndex((l) => COMMENT_STUB_RE.test(l));
    if (stubIdx !== -1) {
      sec.lines.splice(stubIdx, 1, ...newLines);
    } else {
      let insertAt = sec.lines.length;
      while (insertAt > 0 && sec.lines[insertAt - 1].trim() === "") insertAt -= 1;
      if (insertAt === 0) {
        sec.lines.splice(0, 0, "", ...newLines);
      } else {
        sec.lines.splice(insertAt, 0, ...newLines);
      }
    }
  }

  setFrontmatterField(note, "updated", formatLocalDate(now));
  return true;
}

export function updateComment(
  note: ParsedCardNote,
  comment: CardComment,
  newBody: string,
  today = formatLocalDate(),
): boolean {
  const trimmed = newBody.replace(/\r\n/g, "\n").trim();
  if (!trimmed) return false;
  const sec = note.sections[comment.sectionIndex];
  if (!sec || comment.startLine < 0 || comment.endLine > sec.lines.length) return false;
  const replacement = formatCommentLines(comment.timestamp, comment.author, trimmed);
  sec.lines.splice(comment.startLine, comment.endLine - comment.startLine, ...replacement);
  setFrontmatterField(note, "updated", today);
  return true;
}

export function deleteComment(
  note: ParsedCardNote,
  comment: CardComment,
  today = formatLocalDate(),
): boolean {
  const sec = note.sections[comment.sectionIndex];
  if (!sec || comment.startLine < 0 || comment.endLine > sec.lines.length) return false;
  sec.lines.splice(comment.startLine, comment.endLine - comment.startLine);
  setFrontmatterField(note, "updated", today);
  return true;
}

export function updateNoteHeadingTitle(
  note: ParsedCardNote,
  ticketId: string | null,
  newTitle: string,
): void {
  const clean = newTitle.replace(/[\r\n]+/g, " ").trim();
  const h1 = ticketId ? `# ${ticketId} — ${clean}` : `# ${clean}`;
  const idx = note.preambleLines.findIndex((l) => /^#\s+/.test(l));
  if (idx !== -1) {
    note.preambleLines[idx] = h1;
  } else {
    note.preambleLines.unshift("", h1);
  }
}

export function summarizeCardNote(
  notePath: string,
  markdown: string,
  mtime: number,
): CardSummary {
  const parsed = parseCardNote(markdown);
  const checks = getChecklistItems(parsed);
  const comments = getComments(parsed);
  return {
    notePath,
    version: parsed.meta.version,
    review: parsed.meta.review,
    branch: parsed.meta.branch,
    pr: parsed.meta.pr,
    moved: getFrontmatterValue(parsed, "moved") || undefined,
    checklistDone: checks.filter((c) => c.checked).length,
    checklistTotal: checks.length,
    commentCount: comments.length,
    mtime,
  };
}

export function createCardNoteMarkdown(options: {
  ticketId: string;
  title: string;
  boardLinkPath: string;
  statusSlug: string;
  tags: string[];
  today?: string;
  project?: string;
}): string {
  const todayFormatted = formatYamlScalar(options.today ?? formatLocalDate());
  const cleanTitle = options.title.replace(/[\r\n]+/g, " ").trim();
  const boardLink = options.boardLinkPath.replace(/\.md$/i, "");
  const cleanTags: string[] = [];
  const seen = new Set<string>();
  for (const raw of ["kanban-card", ...options.tags]) {
    const t = raw.replace(/^#/, "").trim();
    if (!t) continue;
    const lower = t.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      cleanTags.push(t);
    }
  }

  const tagLines = cleanTags.map((t) => `  - ${formatYamlScalar(t)}`);

  return [
    "---",
    "type: kanban-card",
    `ticket: ${formatYamlScalar(options.ticketId)}`,
    `project: ${formatYamlScalar(options.project ?? "")}`,
    `status: ${formatYamlScalar(options.statusSlug || "backlog")}`,
    'version: ""',
    'review: ""',
    'branch: ""',
    'pr: ""',
    `created: ${todayFormatted}`,
    `updated: ${todayFormatted}`,
    "tags:",
    ...tagLines,
    "---",
    "",
    `# ${options.ticketId} — ${cleanTitle}`,
    "",
    `Board: [[${boardLink}]]`,
    "",
    "## Description",
    "",
    "## Result",
    "",
    "## Checks",
    "",
    "## Pending / follow-ups",
    "",
    "## Feedback & comments",
    "",
  ].join("\n");
}
