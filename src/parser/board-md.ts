import type {
  BoardCard,
  BoardColumn,
  BoardSettings,
  ColumnCategory,
  InterleavedBlock,
  ParsedBoard,
} from "../types";

const TICKET_ID_EXACT = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const TASK_LINE_RE = /^-\s+\[([ xX])\]\s+(.*)$/;
const BOLD_WIKILINK_RE = /^\*\*\[\[([^\]|]+)(?:\|([^\]]+))?\]\]\*\*(?:\s+(.*)|$)/;
const PLAIN_WIKILINK_RE = /^\[\[([^\]|]+)(?:\|([^\]]+))?\]\](?:\s+(.*)|$)/;
const BOLD_ID_RE = /^\*\*([A-Za-z][A-Za-z0-9]*-\d+)\*\*(?:\s+(.*)|$)/;
const PLAIN_ID_RE = /^([A-Za-z][A-Za-z0-9]*-\d+)(?:\s+(.*)|$)/;
const DONE_DATE_RE = /^(\d{4}-\d{2}-\d{2})\s*[·•]\s*(.*)$/;
const TRACK_TOKEN_RE = /^\[([A-Za-z0-9._-]+)\](?:\s+(.*)|$)/;
const WIP_PAREN_RE = /\(\s*max\s+(\d+)\s*\)/i;
// Avoid unanchored leading \s* and ignore prose like "(due to flaky CI)"
const DUE_PAREN_RE = /\(due(?::\s*|\s+(?!to\b))([^()]+)\)/i;
const FORBIDDEN_VAULT_SEGMENTS = new Set([".obsidian", ".git"]);
const WIKILINK_UNSAFE_RE = /[\[\]|#^]/;

export interface FenceState {
  char: "`" | "~";
  len: number;
}

/**
 * CommonMark-compatible fenced code block state transition.
 * Handles 4+ backtick fences, mismatched ``` / ~~~, and single-line ```code``` spans.
 */
export function stepFenceState(line: string, current: FenceState | null): FenceState | null {
  if (current === null) {
    const bt = line.match(/^ {0,3}(`{3,})([^`]*)$/);
    if (bt) return { char: "`", len: bt[1].length };
    const tl = line.match(/^ {0,3}(~{3,})(.*)$/);
    if (tl) return { char: "~", len: tl[1].length };
    return null;
  }
  const closeRe = current.char === "`" ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/;
  const close = line.match(closeRe);
  if (close && close[1].length >= current.len) {
    return null;
  }
  return current;
}

let uidCounter = 0;

export function nextUid(prefix = "vb"): string {
  uidCounter += 1;
  return `${prefix}-${uidCounter}`;
}

/**
 * Validates vault-relative paths strictly:
 * rejects absolute paths, backslashes, Windows drive letters, control chars,
 * wikilink-breaking chars (`[]|#^`), dot/whitespace-padded dot segments,
 * and hidden repo/config folders (`.obsidian`, `.git`).
 */
export function isSafeVaultPath(raw: string): boolean {
  if (!raw || raw.trim() === "") return false;
  if (/[\u0000-\u001f\u007f]/.test(raw)) return false;
  const trimmed = raw.trim();
  if (trimmed.startsWith("/") || trimmed.includes("\\")) return false;
  if (/^[A-Za-z]:/.test(trimmed)) return false;
  if (WIKILINK_UNSAFE_RE.test(trimmed)) return false;
  const segments = trimmed.split("/");
  return segments.every((seg) => {
    const s = seg.trim();
    if (s === "" || s === "." || s === "..") return false;
    if (FORBIDDEN_VAULT_SEGMENTS.has(s.toLowerCase())) return false;
    return true;
  });
}

export function stripMdExtension(path: string): string {
  return path.replace(/\.md$/i, "");
}

export function ensureMdExtension(path: string): string {
  return /\.md$/i.test(path) ? path : `${path}.md`;
}

export function formatLocalDate(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function formatLocalDateTime(date = new Date()): string {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${formatLocalDate(date)} ${hh}:${mm}`;
}

export function inferColumnCategory(headingText: string): ColumnCategory {
  const lower = headingText.toLowerCase();
  if (/\b(done|complete|completed|shipped|archive|archived|closed|delivery)\b/.test(lower)) {
    return "done";
  }
  if (/\b(wait|waiting|blocked|hold|paused|pending|on hold|meinard)\b/.test(lower)) {
    return "waiting";
  }
  if (/\b(progress|doing|active|review|check|testing|qa|verif)\b/.test(lower)) {
    return "progress";
  }
  return "todo";
}

export function parseColumnHeading(rawHeading: string): {
  headingText: string;
  title: string;
  subtitle: string;
  wipLimit: number | null;
  category: ColumnCategory;
} {
  const headingText = rawHeading.replace(/^##\s+/, "").trim();
  const wipMatch = headingText.match(WIP_PAREN_RE);
  const parsedWip = wipMatch ? Number.parseInt(wipMatch[1], 10) : null;
  const wipLimit = parsedWip !== null && parsedWip > 0 ? parsedWip : null;

  let remainder = headingText.replace(WIP_PAREN_RE, "").trim();
  const subtitles: string[] = [];
  remainder = remainder
    .replace(/\(([^)]+)\)/g, (_m, inner: string) => {
      const clean = inner.trim();
      if (clean) subtitles.push(clean);
      return "";
    })
    .replace(/\s{2,}/g, " ")
    .trim();

  return {
    headingText,
    title: remainder || headingText,
    subtitle: subtitles.join(" · "),
    wipLimit,
    category: inferColumnCategory(headingText),
  };
}

/** Splits a card line on the first `<br>` / `<br/>` appearing outside inline backtick spans. */
function splitFirstBrOutsideCode(input: string): { head: string; tail: string | null } {
  let i = 0;
  while (i < input.length) {
    if (input[i] === "`") {
      let tickEnd = i;
      while (tickEnd < input.length && input[tickEnd] === "`") tickEnd += 1;
      const ticks = input.slice(i, tickEnd);
      const close = input.indexOf(ticks, tickEnd);
      if (close !== -1) {
        i = close + ticks.length;
        continue;
      }
      i = tickEnd;
      continue;
    }
    if (input[i] === "<") {
      const m = input.slice(i).match(/^<br\s*\/?>/i);
      if (m) {
        return {
          head: input.slice(0, i).trimEnd(),
          tail: input.slice(i + m[0].length).trim() || null,
        };
      }
    }
    i += 1;
  }
  return { head: input, tail: null };
}

/**
 * Extracts letter-leading `#tag` tokens outside backticks, `[[wikilinks]]`, and URLs.
 * Never treats numeric refs like `(#129)` or `#121–#126` as tags.
 */
export function extractTagsAndCleanText(input: string): {
  tags: string[];
  text: string;
} {
  const tags: string[] = [];
  const seen = new Set<string>();
  const out: string[] = [];
  let i = 0;

  while (i < input.length) {
    if (input[i] === "`") {
      let tickEnd = i;
      while (tickEnd < input.length && input[tickEnd] === "`") tickEnd += 1;
      const ticks = input.slice(i, tickEnd);
      const close = input.indexOf(ticks, tickEnd);
      if (close !== -1) {
        out.push(input.slice(i, close + ticks.length));
        i = close + ticks.length;
        continue;
      }
      out.push(ticks);
      i = tickEnd;
      continue;
    }

    if (input[i] === "[" && input[i + 1] === "[") {
      const close = input.indexOf("]]", i + 2);
      if (close !== -1) {
        out.push(input.slice(i, close + 2));
        i = close + 2;
        continue;
      }
    }

    if (
      (input.startsWith("http://", i) || input.startsWith("https://", i)) &&
      (i === 0 || /[\s(<[]/.test(input[i - 1]))
    ) {
      let end = i;
      while (end < input.length && !/[\s)>]/.test(input[end])) end += 1;
      out.push(input.slice(i, end));
      i = end;
      continue;
    }

    if (input[i] === "#" && (i === 0 || /\s/.test(input[i - 1]))) {
      const match = input.slice(i).match(/^#([a-zA-Z][a-zA-Z0-9_/-]*)/);
      if (match) {
        const tag = `#${match[1]}`;
        const lower = tag.toLowerCase();
        if (!seen.has(lower)) {
          seen.add(lower);
          tags.push(tag);
        }
        if (out.length > 0 && out[out.length - 1] === " ") {
          out.pop();
        }
        i += match[0].length;
        continue;
      }
    }

    out.push(input[i]);
    i += 1;
  }

  return {
    tags,
    text: out.join("").replace(/\s{2,}/g, " ").trim(),
  };
}

function basenameOf(path: string): string {
  const clean = stripMdExtension(path.trim());
  const slash = clean.lastIndexOf("/");
  return slash === -1 ? clean : clean.slice(slash + 1);
}

export function parseCardLine(line: string, trailingRawLines: string[] = []): BoardCard | null {
  const taskMatch = line.match(TASK_LINE_RE);
  if (!taskMatch) return null;

  const done = taskMatch[1].toLowerCase() === "x";
  const body = taskMatch[2];

  const { head: headPart, tail: inlineNote } = splitFirstBrOutsideCode(body);

  let ticketId: string | null = null;
  let notePath: string | null = null;
  let boldId = true;
  let rest = headPart;

  const boldWiki = headPart.match(BOLD_WIKILINK_RE);
  if (boldWiki) {
    const target = stripMdExtension(boldWiki[1].trim());
    const alias = boldWiki[2]?.trim();
    const candidate = alias || basenameOf(target);
    if (TICKET_ID_EXACT.test(candidate)) {
      ticketId = candidate;
      notePath = isSafeVaultPath(target) ? target : null;
      boldId = true;
      rest = (boldWiki[3] ?? "").trimStart();
    }
  } else {
    const plainWiki = headPart.match(PLAIN_WIKILINK_RE);
    if (plainWiki) {
      const target = stripMdExtension(plainWiki[1].trim());
      const alias = plainWiki[2]?.trim();
      const candidate = alias || basenameOf(target);
      if (TICKET_ID_EXACT.test(candidate)) {
        ticketId = candidate;
        notePath = isSafeVaultPath(target) ? target : null;
        boldId = false;
        rest = (plainWiki[3] ?? "").trimStart();
      }
    } else {
      const boldIdMatch = headPart.match(BOLD_ID_RE);
      if (boldIdMatch) {
        ticketId = boldIdMatch[1];
        boldId = true;
        rest = (boldIdMatch[2] ?? "").trimStart();
      } else {
        const plainIdMatch = headPart.match(PLAIN_ID_RE);
        if (plainIdMatch) {
          ticketId = plainIdMatch[1];
          boldId = false;
          rest = (plainIdMatch[2] ?? "").trimStart();
        }
      }
    }
  }

  let doneDate: string | null = null;
  let track: string | null = null;

  if (ticketId) {
    const dateFirst = rest.match(DONE_DATE_RE);
    if (dateFirst) {
      doneDate = dateFirst[1];
      rest = dateFirst[2].trimStart();
    }
    const trackMatch = rest.match(TRACK_TOKEN_RE);
    if (trackMatch) {
      track = trackMatch[1];
      rest = (trackMatch[2] ?? "").trimStart();
    }
    if (!doneDate) {
      const dateAfterTrack = rest.match(DONE_DATE_RE);
      if (dateAfterTrack) {
        doneDate = dateAfterTrack[1];
        rest = dateAfterTrack[2].trimStart();
      }
    }
  }

  const { tags, text: textWithoutTags } = extractTagsAndCleanText(rest);

  let dueNote: string | null = null;
  let title = textWithoutTags;
  const dueMatch = textWithoutTags.match(DUE_PAREN_RE);
  if (dueMatch) {
    dueNote = dueMatch[1].trim() || null;
    title = textWithoutTags
      .replace(DUE_PAREN_RE, "")
      .replace(/\s{2,}/g, " ")
      .trim();
  }

  return {
    uid: nextUid("card"),
    rawLine: line,
    dirty: false,
    trailingRawLines: [...trailingRawLines],
    done,
    isRuleOrNote: ticketId === null,
    ticketId,
    notePath,
    boldId,
    doneDate,
    track,
    // Keep empty string on ticket cards without a title so dirty serialization never duplicates ID/tags
    title: ticketId !== null ? title : title || headPart.trim(),
    dueNote,
    tags,
    inlineNote,
  };
}

export function normalizeTagList(raw: string): string[] {
  const parts = raw
    .split(/[\s,]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const clean = part.replace(/^#+/, "");
    if (!/^[a-zA-Z][a-zA-Z0-9_/-]*$/.test(clean)) continue;
    const tag = `#${clean}`;
    const lower = tag.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(tag);
    }
  }
  return out;
}

export function mergeTagsUnique(base: string[], added: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...base, ...added]) {
    const clean = raw.startsWith("#") ? raw : `#${raw}`;
    if (!/^#[a-zA-Z][a-zA-Z0-9_/-]*$/.test(clean)) continue;
    const lower = clean.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(clean);
    }
  }
  return out;
}

function sanitizeInlineLine(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

export function formatCardLine(card: BoardCard): string {
  if (!card.dirty) return card.rawLine;

  const box = card.done ? "[x]" : "[ ]";
  if (card.isRuleOrNote || !card.ticketId) {
    const cleanTitle = sanitizeInlineLine(card.title);
    const duePart = card.dueNote ? ` (due ${sanitizeInlineLine(card.dueNote)})` : "";
    const tagPart = card.tags.length > 0 ? ` ${card.tags.join(" ")}` : "";
    const notePart = card.inlineNote ? `<br>${sanitizeInlineLine(card.inlineNote)}` : "";
    return `- ${box} ${cleanTitle}${duePart}${tagPart}${notePart}`;
  }

  const cleanId = card.ticketId.trim();
  const safePath =
    card.notePath && isSafeVaultPath(card.notePath)
      ? stripMdExtension(card.notePath.trim())
      : null;
  const idCore = safePath ? `[[${safePath}|${cleanId}]]` : cleanId;
  const idToken = card.boldId ? `**${idCore}**` : idCore;

  const parts: string[] = [idToken];
  if (card.doneDate && /^\d{4}-\d{2}-\d{2}$/.test(card.doneDate)) {
    parts.push(`${card.doneDate} ·`);
  }
  if (card.track && /^[A-Za-z0-9._-]+$/.test(card.track.trim())) {
    parts.push(`[${card.track.trim()}]`);
  }

  const cleanTitle = sanitizeInlineLine(card.title);
  if (cleanTitle) parts.push(cleanTitle);

  if (card.dueNote && sanitizeInlineLine(card.dueNote)) {
    parts.push(`(due ${sanitizeInlineLine(card.dueNote)})`);
  }

  for (const tag of card.tags) {
    if (/^#[a-zA-Z][a-zA-Z0-9_/-]*$/.test(tag)) {
      parts.push(tag);
    }
  }

  let line = `- ${box} ${parts.join(" ")}`;
  if (card.inlineNote && sanitizeInlineLine(card.inlineNote)) {
    line += `<br>${sanitizeInlineLine(card.inlineNote)}`;
  }
  return line;
}

/**
 * Surgically updates checkbox and optional Done date when moving a card,
 * keeping untouched card bodies intact whenever possible.
 */
export function applyColumnMoveToCard(
  card: BoardCard,
  targetCategory: ColumnCategory,
  stampDoneDate: boolean,
  today = formatLocalDate(),
): void {
  const nextDone = targetCategory === "done";
  const shouldStamp =
    nextDone && stampDoneDate && !card.isRuleOrNote && !!card.ticketId && !card.doneDate;

  if (card.done === nextDone && !shouldStamp) {
    return;
  }

  card.done = nextDone;
  if (shouldStamp) {
    card.doneDate = today;
  }

  if (!card.dirty) {
    let updated = card.rawLine.replace(/^-\s+\[[ xX]\]/, () => (nextDone ? "- [x]" : "- [ ]"));
    if (shouldStamp && card.ticketId) {
      const m = updated.match(
        /^(-\s+\[x\]\s+(?:\*\*\[\[[^\]]+\]\]\*\*|\[\[[^\]]+\]\]|\*\*[A-Za-z][A-Za-z0-9]*-\d+\*\*|[A-Za-z][A-Za-z0-9]*-\d+))(\s+.*|$)$/,
      );
      if (m) {
        updated = m[2] ? `${m[1]} ${today} ·${m[2]}` : `${m[1]} ${today} ·`;
        card.rawLine = updated;
        return;
      }
      card.dirty = true;
      return;
    }
    card.rawLine = updated;
  }
}

/** Upgrades a card's leading ticket ID to `**[[notePath|ID]]**` using a replacer fn (safe for `$`). */
export function linkCardToNote(card: BoardCard, notePath: string): void {
  const cleanPath = stripMdExtension(notePath.trim());
  if (!card.ticketId || !isSafeVaultPath(cleanPath)) return;
  if (card.notePath === cleanPath && card.boldId) return;

  const ticketId = card.ticketId;
  card.notePath = cleanPath;
  card.boldId = true;
  if (!card.dirty) {
    const idPrefixRe =
      /^(-\s+\[[ xX]\]\s+)(?:\*\*\[\[[^\]]+\]\]\*\*|\[\[[^\]]+\]\]|\*\*[A-Za-z][A-Za-z0-9]*-\d+\*\*|[A-Za-z][A-Za-z0-9]*-\d+)(?=\s|$)/;
    let matched = false;
    const replaced = card.rawLine.replace(idPrefixRe, (_full, prefix: string) => {
      matched = true;
      return `${prefix}**[[${cleanPath}|${ticketId}]]**`;
    });
    if (matched) {
      card.rawLine = replaced;
      return;
    }
    card.dirty = true;
  }
}

export function detectFrontmatterBoardFlags(markdown: string): {
  hasVaultBoardFlag: boolean;
  hasKanbanPluginFlag: boolean;
} {
  const cleaned = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  const match = cleaned.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) return { hasVaultBoardFlag: false, hasKanbanPluginFlag: false };
  const fm = match[1];
  const hasVaultBoardFlag = /^\s*vaultboard\s*:\s*['"]?(?:true|board)['"]?\s*$/im.test(fm);
  const hasKanbanPluginFlag = /^\s*kanban-plugin\s*:\s*['"]?board['"]?\s*$/im.test(fm);
  return { hasVaultBoardFlag, hasKanbanPluginFlag };
}

export function parseBoardMarkdown(markdown: string): ParsedBoard {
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
  const frontmatterLines: string[] = [];
  if (allLines.length > 0 && /^---[ \t]*$/.test(allLines[0])) {
    let closeIdx = -1;
    for (let i = 1; i < allLines.length; i += 1) {
      if (/^---[ \t]*$/.test(allLines[i])) {
        closeIdx = i;
        break;
      }
    }
    if (closeIdx !== -1) {
      for (let i = 0; i <= closeIdx; i += 1) {
        frontmatterLines.push(allLines[i]);
      }
      cursor = closeIdx + 1;
    }
  }

  const { hasVaultBoardFlag, hasKanbanPluginFlag } = detectFrontmatterBoardFlags(markdown);

  // Locate %% kanban:settings footer outside fenced code blocks
  let footerStart = allLines.length;
  let fence: FenceState | null = null;
  for (let i = cursor; i < allLines.length; i += 1) {
    fence = stepFenceState(allLines[i], fence);
    if (fence === null && /^%%\s*kanban:settings\s*$/i.test(allLines[i].trim())) {
      footerStart = i;
      break;
    }
  }

  const footerLines = allLines.slice(footerStart);
  let settings: BoardSettings = {};
  let settingsJsonLineIndex = -1;
  if (footerLines.length > 0) {
    for (let i = 1; i < footerLines.length; i += 1) {
      const t = footerLines[i].trim();
      if (t.startsWith("{") && t.endsWith("}")) {
        try {
          const parsed: unknown = JSON.parse(t);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            settings = parsed as BoardSettings;
            settingsJsonLineIndex = i;
          }
        } catch {
          // Preserve malformed JSON verbatim inside footerLines.
        }
        break;
      }
    }
  }

  // Locate ## Column headings before footerStart outside fenced code blocks
  const bodyLines = allLines.slice(cursor, footerStart);
  const headingIndices: number[] = [];
  fence = null;
  for (let i = 0; i < bodyLines.length; i += 1) {
    const prevFence = fence;
    fence = stepFenceState(bodyLines[i], fence);
    if (prevFence === null && fence === null && /^##\s+\S/.test(bodyLines[i])) {
      headingIndices.push(i);
    }
  }

  const preambleLines =
    headingIndices.length > 0 ? bodyLines.slice(0, headingIndices[0]) : bodyLines;

  const columns: BoardColumn[] = [];
  for (let h = 0; h < headingIndices.length; h += 1) {
    const start = headingIndices[h];
    const end = h + 1 < headingIndices.length ? headingIndices[h + 1] : bodyLines.length;
    const rawHeading = bodyLines[start];
    const colLines = bodyLines.slice(start + 1, end);

    let contentEnd = colLines.length;
    while (contentEnd > 0 && colLines[contentEnd - 1].trim() === "") {
      contentEnd -= 1;
    }
    const trailingBlankLines = colLines.slice(contentEnd);
    const inner = colLines.slice(0, contentEnd);

    const leadingLines: string[] = [];
    const cards: BoardCard[] = [];
    const interleavedBlocks: InterleavedBlock[] = [];
    const extraTrailingLines: string[] = [];
    let hasCompleteMarker = false;
    let seenCard = false;

    let i = 0;
    while (i < inner.length) {
      const line = inner[i];
      if (!seenCard) {
        if (TASK_LINE_RE.test(line)) {
          seenCard = true;
        } else {
          if (line.trim() === "**Complete**") hasCompleteMarker = true;
          leadingLines.push(line);
          i += 1;
          continue;
        }
      }

      if (TASK_LINE_RE.test(line)) {
        const cont: string[] = [];
        let j = i + 1;
        while (j < inner.length && !TASK_LINE_RE.test(inner[j])) {
          if (/^\s+\S/.test(inner[j])) {
            cont.push(inner[j]);
            j += 1;
          } else if (inner[j].trim() === "") {
            let k = j;
            while (k < inner.length && inner[k].trim() === "") k += 1;
            if (k < inner.length && (TASK_LINE_RE.test(inner[k]) || /^\s+\S/.test(inner[k]))) {
              cont.push(inner[j]);
              j += 1;
            } else {
              break;
            }
          } else {
            break;
          }
        }
        const parsedCard = parseCardLine(line, cont);
        if (parsedCard) cards.push(parsedCard);
        i = j;
      } else {
        // Collect contiguous unindented non-task block (e.g. `### Subheading` or prose)
        const blockLines: string[] = [];
        let j = i;
        while (j < inner.length && !TASK_LINE_RE.test(inner[j])) {
          blockLines.push(inner[j]);
          j += 1;
        }
        if (j < inner.length) {
          // Appears between two cards: anchor after previous card so round-trip stays in place
          const prevUid = cards.length > 0 ? cards[cards.length - 1].uid : null;
          interleavedBlocks.push({ afterCardUid: prevUid, lines: blockLines });
        } else {
          extraTrailingLines.push(...blockLines);
        }
        i = j;
      }
    }

    const parsedHead = parseColumnHeading(rawHeading);
    columns.push({
      id: nextUid("col"),
      rawHeading,
      headingText: parsedHead.headingText,
      title: parsedHead.title,
      subtitle: parsedHead.subtitle,
      wipLimit: parsedHead.wipLimit,
      category: hasCompleteMarker ? "done" : parsedHead.category,
      hasCompleteMarker,
      leadingLines,
      interleavedBlocks,
      extraTrailingLines,
      trailingBlankLines,
      preserveTrailingBlankCount: true,
      hadCardsInitially: cards.length > 0,
      cards,
    });
  }

  return {
    bom,
    eol,
    hasTrailingNewline,
    frontmatterLines,
    preambleLines,
    hasVaultBoardFlag,
    hasKanbanPluginFlag,
    columns,
    settings,
    footerLines,
    settingsJsonLineIndex,
    settingsDirty: false,
  };
}

export function serializeBoardMarkdown(board: ParsedBoard): string {
  const lines: string[] = [];

  if (board.frontmatterLines.length > 0) {
    lines.push(...board.frontmatterLines);
  }
  if (board.preambleLines.length > 0) {
    lines.push(...board.preambleLines);
  }

  for (let c = 0; c < board.columns.length; c += 1) {
    const col = board.columns[c];
    lines.push(col.rawHeading);

    if (col.leadingLines.length === 0 && !col.hadCardsInitially && col.cards.length > 0) {
      lines.push("");
    } else {
      lines.push(...col.leadingLines);
    }

    const emittedBlocks = new Set<InterleavedBlock>();
    for (const card of col.cards) {
      lines.push(formatCardLine(card));
      if (card.trailingRawLines.length > 0) {
        lines.push(...card.trailingRawLines);
      }
      for (const blk of col.interleavedBlocks) {
        if (!emittedBlocks.has(blk) && blk.afterCardUid === card.uid) {
          lines.push(...blk.lines);
          emittedBlocks.add(blk);
        }
      }
    }

    // Preserve any interleaved block whose anchor card was moved out of this column
    for (const blk of col.interleavedBlocks) {
      if (!emittedBlocks.has(blk)) {
        lines.push(...blk.lines);
      }
    }

    if (col.extraTrailingLines.length > 0) {
      lines.push(...col.extraTrailingLines);
    }

    if (col.trailingBlankLines.length > 0) {
      lines.push(...col.trailingBlankLines);
    } else if (
      !col.preserveTrailingBlankCount &&
      (c < board.columns.length - 1 || board.footerLines.length > 0)
    ) {
      lines.push("", "");
    }
  }

  if (board.footerLines.length > 0) {
    if (board.settingsDirty && board.settingsJsonLineIndex >= 0) {
      const updatedFooter = [...board.footerLines];
      updatedFooter[board.settingsJsonLineIndex] = JSON.stringify(board.settings);
      lines.push(...updatedFooter);
    } else {
      lines.push(...board.footerLines);
    }
  } else if (board.settingsDirty) {
    lines.push("", "%% kanban:settings", "```", JSON.stringify(board.settings), "```", "%%");
  }

  const joined = lines.join(board.eol);
  const body = board.hasTrailingNewline ? `${joined}${board.eol}` : joined;
  return `${board.bom}${body}`;
}

export function createStarterBoardMarkdown(
  boardTitle: string,
  cardsFolder: string,
  prefix: string,
): string {
  const settings: BoardSettings = {
    "kanban-plugin": "board",
    "show-checkboxes": true,
    "move-dates": true,
    "new-note-folder": cardsFolder,
    "vaultboard-prefix": prefix,
  };
  return [
    "---",
    "vaultboard: true",
    "kanban-plugin: board",
    "---",
    "",
    "## Backlog",
    "",
    `- [ ] **${prefix}-01** Set up ${boardTitle} board`,
    "",
    "",
    "## Up next",
    "",
    "",
    "## In progress (max 3)",
    "",
    "",
    "## Review and check (max 3)",
    "",
    "",
    "## Waiting",
    "",
    "",
    "## Done",
    "",
    "**Complete**",
    "",
    "",
    "%% kanban:settings",
    "```",
    JSON.stringify(settings),
    "```",
    "%%",
    "",
  ].join("\n");
}
