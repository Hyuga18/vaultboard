import {
  Component,
  MarkdownRenderer,
  Notice,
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
const MAX_PASTED_IMAGE_BYTES = 25 * 1024 * 1024;
const ALLOWED_IMAGE_MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};
let renderSeq = 0;

/** Maps safe raster image MIME types to file extensions (explicitly excludes SVG and prototype keys). */
export function imageExtensionForMime(mime: string): string | null {
  const key = mime.split(";")[0].trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(ALLOWED_IMAGE_MIME_EXT, key)
    ? ALLOWED_IMAGE_MIME_EXT[key]
    : null;
}

export function buildPastedImageFilename(ext: string, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join("");
  return `Pasted image ${stamp}.${ext}`;
}

export function validatePastedImageBlob(blob: Pick<Blob, "type" | "size">): string {
  const ext = imageExtensionForMime(blob.type);
  if (!ext) {
    throw new Error(`Unsupported image type: ${blob.type || "unknown"}`);
  }
  if (blob.size <= 0) {
    throw new Error("Pasted image is empty.");
  }
  if (blob.size > MAX_PASTED_IMAGE_BYTES) {
    throw new Error("Pasted image exceeds the 25 MB limit.");
  }
  return ext;
}

export async function savePastedImageToVault(
  app: App,
  blob: Blob,
  sourcePath: string,
  now = new Date(),
): Promise<{ file: TFile; embedMarkdown: string }> {
  const ext = validatePastedImageBlob(blob);

  const filename = buildPastedImageFilename(ext, now);
  const rawDest = await app.fileManager.getAvailablePathForAttachment(filename, sourcePath);
  const rawTrimmed = rawDest.trim().replace(/\/+$/g, "");
  if (!isSafeVaultPath(rawTrimmed)) {
    throw new Error(`Unsafe attachment path rejected: ${rawDest}`);
  }
  const destPath = normalizePath(rawTrimmed);
  if (!isSafeVaultPath(destPath)) {
    throw new Error(`Unsafe attachment path rejected: ${destPath}`);
  }

  const slashIdx = destPath.lastIndexOf("/");
  if (slashIdx > 0) {
    await ensureFolderExists(app, destPath.slice(0, slashIdx));
  }

  const bytes = await blob.arrayBuffer();
  const created = await app.vault.createBinary(destPath, bytes);
  const rawLink = app.fileManager.generateMarkdownLink(created, sourcePath);
  const embedMarkdown = rawLink.startsWith("!") ? rawLink : `!${rawLink}`;
  return { file: created, embedMarkdown };
}

/** Inserts text at a textarea's selection range without breaking surrounding draft text. */
export function insertAtTextareaCursor(ta: HTMLTextAreaElement, snippet: string): void {
  const start = ta.selectionStart ?? ta.value.length;
  const end = ta.selectionEnd ?? ta.value.length;
  const before = ta.value.slice(0, start);
  const after = ta.value.slice(end);
  const needSpaceBefore = before.length > 0 && !/[\s\n]$/.test(before);
  const needSpaceAfter = after.length > 0 && !/^[\s\n]/.test(after);
  const inserted = `${needSpaceBefore ? " " : ""}${snippet}${needSpaceAfter ? " " : ""}`;
  ta.value = `${before}${inserted}${after}`;
  const cursor = start + inserted.length;
  ta.selectionStart = cursor;
  ta.selectionEnd = cursor;
}

/**
 * Enables direct `Ctrl/Cmd+V` screenshot pasting into a `<textarea>`.
 * Leaves plain text paste untouched when no raster image is present in the clipboard.
 */
export function attachImagePasteHandler(
  app: App,
  ta: HTMLTextAreaElement,
  getSourcePath: () => string,
  onValueUpdated: (value: string) => void,
): void {
  let pasting = false;
  ta.addEventListener("paste", (evt) => {
    const dt = evt.clipboardData;
    if (!dt) return;

    const images: File[] = [];
    if (dt.items) {
      for (let i = 0; i < dt.items.length; i += 1) {
        const item = dt.items[i];
        if (item.kind === "file" && imageExtensionForMime(item.type)) {
          const file = item.getAsFile();
          if (file) images.push(file);
        }
      }
    }
    if (images.length === 0 && dt.files) {
      for (let i = 0; i < dt.files.length; i += 1) {
        const file = dt.files[i];
        if (imageExtensionForMime(file.type)) images.push(file);
      }
    }

    if (images.length === 0) return;

    evt.preventDefault();
    if (pasting) return;

    // Validate all images before writing any file so invalid multi-image pastes leave no orphans
    try {
      for (const img of images) validatePastedImageBlob(img);
    } catch (err) {
      new Notice(`Could not paste image: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    pasting = true;
    const sourcePath = getSourcePath();
    void (async () => {
      const embeds: string[] = [];
      let pasteErr: unknown = null;
      try {
        for (const img of images) {
          const { embedMarkdown } = await savePastedImageToVault(app, img, sourcePath);
          embeds.push(embedMarkdown);
        }
      } catch (err) {
        pasteErr = err;
      } finally {
        pasting = false;
      }

      if (ta.isConnected && embeds.length > 0) {
        insertAtTextareaCursor(ta, embeds.join("\n"));
        onValueUpdated(ta.value);
        ta.focus();
      }

      if (pasteErr) {
        new Notice(
          `Could not paste image: ${pasteErr instanceof Error ? pasteErr.message : String(pasteErr)}`,
        );
      } else if (ta.isConnected && embeds.length > 0) {
        new Notice(
          embeds.length === 1
            ? "Saved pasted image to vault."
            : `Saved ${embeds.length} pasted images to vault.`,
        );
      }
    })();
  });
}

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
