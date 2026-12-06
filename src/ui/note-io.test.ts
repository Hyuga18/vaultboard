import { describe, expect, it } from "vitest";
import { TFile, TFolder, type App } from "obsidian";
import { parseBoardMarkdown } from "../parser/board-md";
import {
  buildPastedImageFilename,
  imageExtensionForMime,
  listExistingCardNoteNames,
  plannedNotePathForCard,
  resolveCardNoteFile,
  resolveCardsFolder,
  savePastedImageToVault,
  validatePastedImageBlob,
} from "./note-io";

type MockFileCtor = new (path: string, ext?: string) => TFile;
type MockFolderCtor = new (path: string, children?: unknown[]) => TFolder;

const makeFile = (path: string, ext = "md"): TFile =>
  new (TFile as unknown as MockFileCtor)(path, ext);
const makeFolder = (path: string, children: unknown[] = []): TFolder =>
  new (TFolder as unknown as MockFolderCtor)(path, children);

describe("note-io safety helpers", () => {
  it("rejects leading-slash absolute paths and sanitizes wikilink-breaking board names", () => {
    const board = parseBoardMarkdown("## Backlog\n");
    board.settings["new-note-folder"] = "/Users/evil/outside";
    expect(resolveCardsFolder(board, { basename: "My [v2] Board" }, "15 Kanban/Cards")).toBe(
      "15 Kanban/Cards/My -v2-",
    );

    board.settings["new-note-folder"] = "../escape";
    expect(resolveCardsFolder(board, { basename: ".. Board" }, "/abs/default")).toBe(
      "15 Kanban/Cards",
    );

    board.settings["new-note-folder"] = "15 Kanban/Cards/AniUgnay/";
    expect(resolveCardsFolder(board, { basename: "AniUgnay Board" }, "15 Kanban/Cards")).toBe(
      "15 Kanban/Cards/AniUgnay",
    );
  });

  it("refuses non-Markdown files from direct lookups and metadataCache.getFirstLinkpathDest", () => {
    const pngFile = makeFile("Attachments/AU-20.png", "png");
    const mdFile = makeFile("15 Kanban/Cards/AU-21.md", "md");
    const fakeApp = {
      vault: {
        getAbstractFileByPath: (p: string) => (p === "Attachments/AU-20.png.md" ? pngFile : null),
      },
      metadataCache: {
        getFirstLinkpathDest: (link: string) => (link === "AU-20" ? pngFile : mdFile),
      },
    } as unknown as App;

    expect(resolveCardNoteFile(fakeApp, { notePath: "AU-20" }, { path: "board.md" })).toBeNull();
    expect(resolveCardNoteFile(fakeApp, { notePath: "AU-21" }, { path: "board.md" })).toBe(mdFile);
  });

  it("computes safe planned note paths and scans nested card archive subfolders", () => {
    const board = parseBoardMarkdown("## Backlog\n");
    expect(
      plannedNotePathForCard(
        board,
        { basename: "AniUgnay Board" },
        { notePath: null, ticketId: "AU-108" },
        "15 Kanban/Cards",
      ),
    ).toBe("15 Kanban/Cards/AniUgnay/AU-108");

    expect(
      plannedNotePathForCard(
        board,
        { basename: "AniUgnay Board" },
        { notePath: null, ticketId: null },
        "15 Kanban/Cards",
      ),
    ).toBeNull();

    const archive = makeFolder("Cards/Archive", [makeFile("Cards/Archive/AU-99.md", "md")]);
    const root = makeFolder("Cards", [
      makeFile("Cards/AU-01.md", "md"),
      makeFile("Cards/AU-200.png", "png"),
      archive,
    ]);
    const fakeApp = {
      vault: {
        getAbstractFileByPath: () => root,
      },
    } as unknown as App;

    expect(listExistingCardNoteNames(fakeApp, "Cards")).toEqual(["AU-01", "AU-99"]);
  });

  it("validates raster image MIME types, blocks SVG, and formats Obsidian-style paste filenames", () => {
    expect(imageExtensionForMime("image/png")).toBe("png");
    expect(imageExtensionForMime("image/jpeg; charset=binary")).toBe("jpg");
    expect(imageExtensionForMime("image/webp")).toBe("webp");
    expect(imageExtensionForMime("image/gif")).toBe("gif");
    expect(imageExtensionForMime("image/avif")).toBe("avif");
    expect(imageExtensionForMime("image/svg+xml")).toBeNull();
    expect(imageExtensionForMime("text/plain")).toBeNull();
    expect(imageExtensionForMime("toString")).toBeNull();
    expect(imageExtensionForMime("constructor")).toBeNull();

    const stamp = new Date(2026, 11, 6, 9, 5, 4);
    expect(buildPastedImageFilename("png", stamp)).toBe("Pasted image 20261206090504.png");
  });

  it("saves valid pasted images via fileManager and rejects SVG, empty, or unsafe paths", async () => {
    const saved: Array<{ path: string; size: number }> = [];
    const fakeApp = {
      vault: {
        getAbstractFileByPath: () => null,
        createFolder: async () => undefined,
        createBinary: async (path: string, data: ArrayBuffer) => {
          saved.push({ path, size: data.byteLength });
          return makeFile(path, "png");
        },
      },
      fileManager: {
        getAvailablePathForAttachment: async (name: string) => `99 Attachments/${name}`,
        generateMarkdownLink: (f: TFile) => `[[${f.basename}.${f.extension}]]`,
      },
    } as unknown as App;

    const pngBlob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" });
    const res = await savePastedImageToVault(
      fakeApp,
      pngBlob,
      "15 Kanban/Cards/AniUgnay/AU-20.md",
      new Date(2026, 11, 6, 21, 0, 0),
    );
    expect(res.embedMarkdown).toBe("![[Pasted image 20261206210000.png]]");
    expect(saved).toEqual([{ path: "99 Attachments/Pasted image 20261206210000.png", size: 4 }]);

    const svgBlob = new Blob(["<svg/>"], { type: "image/svg+xml" });
    await expect(savePastedImageToVault(fakeApp, svgBlob, "board.md")).rejects.toThrow(
      /Unsupported image type/,
    );

    const emptyBlob = new Blob([], { type: "image/png" });
    await expect(savePastedImageToVault(fakeApp, emptyBlob, "board.md")).rejects.toThrow(
      /empty/i,
    );

    const unsafeApp = {
      ...fakeApp,
      fileManager: {
        getAvailablePathForAttachment: async () => "../outside/shot.png",
        generateMarkdownLink: () => "[[shot.png]]",
      },
    } as unknown as App;
    await expect(savePastedImageToVault(unsafeApp, pngBlob, "board.md")).rejects.toThrow(
      /Unsafe attachment path/,
    );

    const absApp = {
      ...fakeApp,
      fileManager: {
        getAvailablePathForAttachment: async () => "/abs/outside/shot.png",
        generateMarkdownLink: () => "[[shot.png]]",
      },
    } as unknown as App;
    await expect(savePastedImageToVault(absApp, pngBlob, "board.md")).rejects.toThrow(
      /Unsafe attachment path/,
    );

    const oversized = { type: "image/png", size: 26 * 1024 * 1024 } as unknown as Blob;
    await expect(savePastedImageToVault(fakeApp, oversized, "board.md")).rejects.toThrow(/25 MB/);
    expect(validatePastedImageBlob({ type: "image/webp", size: 128 })).toBe("webp");
    expect(() => validatePastedImageBlob({ type: "image/svg+xml", size: 128 })).toThrow(
      /Unsupported image type/,
    );
    expect(() => validatePastedImageBlob({ type: "image/png", size: 0 })).toThrow(/empty/i);
  });
});
