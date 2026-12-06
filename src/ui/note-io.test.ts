import { describe, expect, it } from "vitest";
import { TFile, TFolder, type App } from "obsidian";
import { parseBoardMarkdown } from "../parser/board-md";
import {
  listExistingCardNoteNames,
  plannedNotePathForCard,
  resolveCardNoteFile,
  resolveCardsFolder,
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
});
