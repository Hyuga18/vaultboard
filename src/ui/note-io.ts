import {
  Component,
  MarkdownRenderer,
  TFile,
  TFolder,
  normalizePath,
  type App,
} from "obsidian";
import {
  ensureMdExtension,
  isSafeVaultPath,
  stripMdExtension,
} from "../parser/board-md";
import { createCardNoteMarkdown } from "../parser/card-note";
import { slugifyColumnStatus } from "../state/numbering";
import type { BoardCard, BoardColumn, ParsedBoard } from "../types";

const SAFE_TICKET_FILENAME_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const MAX_FOLDER_SCAN_DEPTH = 8;
let renderSeq = 0;

/**
 * Resolves the card notes folder for a board without stripping leading `/` before
 * `isSafeVaultPath` (so absolute paths are properly rejected, not silently converted).
 */
export function resolveCardsFolder(
  board: ParsedBoard,
  boardFile: Pick<TFile, "basename">,
  defaultCardsFolder: string,
): string {
  const configured = board.settings["new-note-folder"];
  if (typeof configured === "string") {
    const trimmed = configured.trim().replace(/\/+$/g, "");
    if (trimmed && isSafeVaultPath(trimmed)) {
      return normalizePath(trimmed);
    }
  }

  const rootCandidate = defaultCardsFolder.trim().replace(/\/+$/g, "");
  const safeRoot =
    rootCandidate && isSafeVaultPath(rootCandidate) ? rootCandidate : "15 Kanban/Cards";

  const projectName = boardFile.basename
    .replace(/\s+Board$/i, "")
    .replace(/[\\/:*?"<>|[\]#^]+/g, "-")
    .replace(/^\.+|\.+$/g, "")
    .trim();

  if (projectName) {
    const candidate = `${safeRoot}/${projectName}`;
    if (isSafeVaultPath(candidate)) {
      return normalizePath(candidate);
    }
  }

  return normalizePath(safeRoot);
}

export async function ensureFolderExists(app: App, folderPath: string): Promise<void> {
  const clean = folderPath.trim().replace(/\/+$/g, "");
  if (!isSafeVaultPath(clean)) {
    throw new Error(`Unsafe folder path rejected: ${folderPath}`);
  }
  const segments = clean.split("/");
  let acc = "";
  for (const seg of segments) {
    acc = acc ? `${acc}/${seg}` : seg;
    const normalized = normalizePath(acc);
    const existing = app.vault.getAbstractFileByPath(normalized);
    if (!existing) {
      try {
        await app.vault.createFolder(normalized);
      } catch (err) {
        if (!app.vault.getAbstractFileByPath(normalized)) {
          throw err;
        }
      }
    } else if (!(existing instanceof TFolder)) {
      throw new Error(`Expected folder at ${normalized}, found a file.`);
    }
  }
}

function isMarkdownFile(file: unknown): file is TFile {
  return file instanceof TFile && file.extension.toLowerCase() === "md";
}

/** Resolves a linked card note, strictly returning only Markdown (`.md`) files. */
export function resolveCardNoteFile(
  app: App,
  card: Pick<BoardCard, "notePath">,
  boardFile: Pick<TFile, "path">,
): TFile | null {
  if (!card.notePath || !isSafeVaultPath(card.notePath)) return null;
  const directPath = normalizePath(ensureMdExtension(card.notePath));
  const direct = app.vault.getAbstractFileByPath(directPath);
  if (isMarkdownFile(direct)) return direct;

  const resolved = app.metadataCache.getFirstLinkpathDest(card.notePath, boardFile.path);
  return isMarkdownFile(resolved) ? resolved : null;
}

export function plannedNotePathForCard(
  board: ParsedBoard,
  boardFile: Pick<TFile, "basename">,
  card: Pick<BoardCard, "notePath" | "ticketId">,
  defaultCardsFolder: string,
): string | null {
  if (card.notePath && isSafeVaultPath(card.notePath)) {
    return stripMdExtension(card.notePath);
  }
  if (!card.ticketId || !SAFE_TICKET_FILENAME_RE.test(card.ticketId)) {
    return null;
  }
  const folder = resolveCardsFolder(board, boardFile, defaultCardsFolder);
  const candidate = normalizePath(`${folder}/${card.ticketId}`);
  return isSafeVaultPath(candidate) ? candidate : null;
}

/** Collects `.md` basenames recursively under the card folder (including archive subfolders). */
export function listExistingCardNoteNames(app: App, folderPath: string): string[] {
  if (!isSafeVaultPath(folderPath)) return [];
  const root = app.vault.getAbstractFileByPath(normalizePath(folderPath));
  if (!(root instanceof TFolder)) return [];

  const names: string[] = [];
  const walk = (folder: TFolder, depth: number) => {
    if (depth > MAX_FOLDER_SCAN_DEPTH) return;
    for (const child of folder.children) {
      if (isMarkdownFile(child)) {
        names.push(child.basename);
      } else if (child instanceof TFolder) {
        walk(child, depth + 1);
      }
    }
  };
  walk(root, 0);
  return names;
}

export async function getOrCreateCardNote(options: {
  app: App;
  board: ParsedBoard;
  boardFile: TFile;
  column: BoardColumn;
  card: BoardCard;
  defaultCardsFolder: string;
  linkOnBoard: (notePathWithoutExt: string) => Promise<void>;
}): Promise<{ file: TFile; created: boolean }> {
  const { app, board, boardFile, column, card, defaultCardsFolder, linkOnBoard } = options;

  const existing = resolveCardNoteFile(app, card, boardFile);
  if (existing) {
    return { file: existing, created: false };
  }

  const targetWithoutExt = plannedNotePathForCard(board, boardFile, card, defaultCardsFolder);
  if (!targetWithoutExt || !card.ticketId) {
    throw new Error("Only ticket cards with a valid ID can create linked card notes.");
  }

  const slashIdx = targetWithoutExt.lastIndexOf("/");
  if (slashIdx > 0) {
    await ensureFolderExists(app, targetWithoutExt.slice(0, slashIdx));
  }

  const fullPath = normalizePath(ensureMdExtension(targetWithoutExt));
  let file = app.vault.getAbstractFileByPath(fullPath);
  let created = false;

  if (!file) {
    const content = createCardNoteMarkdown({
      ticketId: card.ticketId,
      title: card.title,
      boardLinkPath: stripMdExtension(boardFile.path),
      statusSlug: slugifyColumnStatus(column.title),
      tags: card.tags,
    });
    try {
      file = await app.vault.create(fullPath, content);
      created = true;
    } catch (err) {
      // Handle race where note was created concurrently outside this call
      const raced = app.vault.getAbstractFileByPath(fullPath);
      if (isMarkdownFile(raced)) {
        file = raced;
      } else {
        throw err;
      }
    }
  }

  if (!isMarkdownFile(file)) {
    throw new Error(`Path ${fullPath} exists and is not a Markdown note.`);
  }

  if (card.notePath !== targetWithoutExt) {
    await linkOnBoard(targetWithoutExt);
  }

  return { file, created };
}

/**
 * Safely renders Markdown via Obsidian's native MarkdownRenderer (preserving `![[embeds]]`
 * and wiring internal `[[wikilinks]]` + hover Page Preview). Guards against stale async races
 * and detached containers.
 */
export async function renderMarkdownInto(
  app: App,
  container: HTMLElement,
  markdown: string,
  sourcePath: string,
  component: Component,
): Promise<void> {
  renderSeq += 1;
  const seq = String(renderSeq);
  container.dataset.vbRenderSeq = seq;
  container.empty();

  const temp = document.createElement("div");
  await MarkdownRenderer.render(app, markdown, temp, sourcePath, component);

  if (!container.isConnected || container.dataset.vbRenderSeq !== seq) {
    return;
  }

  while (temp.firstChild) {
    container.appendChild(temp.firstChild);
  }

  const links = container.querySelectorAll<HTMLAnchorElement>("a.internal-link");
  links.forEach((link) => {
    const href = link.getAttribute("data-href") ?? link.getAttribute("href");
    if (!href) return;
    component.registerDomEvent(link, "click", (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      const newLeaf = evt.metaKey || evt.ctrlKey;
      void app.workspace.openLinkText(href, sourcePath, newLeaf);
    });
    component.registerDomEvent(link, "mouseover", (evt) => {
      app.workspace.trigger("hover-link", {
        event: evt,
        source: "vaultboard",
        hoverParent: component,
        targetEl: link,
        linktext: href,
        sourcePath,
      });
    });
  });
}

/**
 * Renders lightweight single-line card title text safely via DOM APIs (zero innerHTML):
 * turns `` `code` `` into `<code>` and `[[path|alias]]` into clean readable link text.
 */
export function appendInlineCardText(container: HTMLElement, raw: string): void {
  const tokenRe = /(`[^`]+`|\[\[[^\]]+\]\])/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null = tokenRe.exec(raw);

  while (match !== null) {
    if (match.index > lastIndex) {
      container.appendText(raw.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      container.createEl("code", { text: token.slice(1, -1), cls: "vb-inline-code" });
    } else if (token.startsWith("[[") && token.endsWith("]]")) {
      const inner = token.slice(2, -2);
      const pipe = inner.indexOf("|");
      let label: string;
      if (pipe !== -1) {
        label = inner.slice(pipe + 1).trim();
      } else {
        const target = inner.trim();
        const slash = target.lastIndexOf("/");
        label = stripMdExtension(slash === -1 ? target : target.slice(slash + 1));
      }
      container.createSpan({ text: label, cls: "vb-inline-link" });
    }
    lastIndex = match.index + token.length;
    match = tokenRe.exec(raw);
  }

  if (lastIndex < raw.length) {
    container.appendText(raw.slice(lastIndex));
  }
}
