import {
  Modal,
  Notice,
  Plugin,
  Setting,
  TFile,
  normalizePath,
  type WorkspaceLeaf,
} from "obsidian";
import {
  createStarterBoardMarkdown,
  formatLocalDate,
  isSafeVaultPath,
} from "./parser/board-md";
import { DEFAULT_SETTINGS, VaultBoardSettingTab } from "./settings";
import { isSafeMapKey, sanitizeMoveDates, type MoveDateMap } from "./state/numbering";
import type { ColumnCategory, VaultBoardPluginSettings } from "./types";
import { VIEW_TYPE_VAULTBOARD, VaultBoardView } from "./ui/board-view";
import { ensureFolderExists } from "./ui/note-io";

const BOUNCE_WINDOW_MS = 2000;
const BOUNCE_MAX_SWITCHES = 3;

export default class VaultBoardPlugin extends Plugin {
  settings: VaultBoardPluginSettings = { ...DEFAULT_SETTINGS };
  private moveDates: MoveDateMap = Object.create(null);
  private settingsSaveQueue: Promise<void> = Promise.resolve();

  /** Tracks leaves explicitly switched to raw Markdown so auto-open does not bounce back. */
  private markdownBypass = new WeakMap<WorkspaceLeaf, string>();
  private switchingLeaves = new WeakSet<WorkspaceLeaf>();
  /** Per-leaf timestamps preventing view-type ping-pong with other Kanban plugins. */
  private autoSwitchHistory = new WeakMap<WorkspaceLeaf, number[]>();

  async onload(): Promise<void> {
    await this.loadSettings();

    this.registerView(
      VIEW_TYPE_VAULTBOARD,
      (leaf) =>
        new VaultBoardView(leaf, {
          getSettings: () => this.settings,
          switchLeafToMarkdown: (targetLeaf, file) =>
            this.switchLeafToMarkdown(targetLeaf, file),
          getMoveDate: (boardPath, ticketId) =>
            isSafeMapKey(boardPath) && isSafeMapKey(ticketId)
              ? (this.moveDates[boardPath]?.[ticketId] ?? null)
              : null,
          recordMoveDate: (boardPath, ticketId, category) =>
            this.recordMoveDate(boardPath, ticketId, category),
          setMoveDate: (boardPath, ticketId, date) =>
            this.setMoveDate(boardPath, ticketId, date),
          renameMoveDates: (oldPath, newPath) =>
            this.renameMoveDates(oldPath, newPath),
        }),
    );

    this.addSettingTab(new VaultBoardSettingTab(this.app, this));

    this.addRibbonIcon("columns-3", "Toggle active file with VaultBoard", () => {
      const target = this.getActiveMarkdownLeafAndFile();
      if (!target) {
        new Notice("Open a Markdown board note first.");
        return;
      }
      if (target.leaf.view.getViewType() === VIEW_TYPE_VAULTBOARD) {
        void this.switchLeafToMarkdown(target.leaf, target.file);
      } else {
        void this.openFileAsBoard(target.leaf, target.file);
      }
    });

    this.addCommand({
      id: "open-active-as-board",
      name: "Open active file as board",
      checkCallback: (checking) => {
        const target = this.getActiveMarkdownLeafAndFile();
        if (!target || target.leaf.view.getViewType() === VIEW_TYPE_VAULTBOARD) return false;
        if (!checking) {
          void this.openFileAsBoard(target.leaf, target.file);
        }
        return true;
      },
    });

    this.addCommand({
      id: "switch-board-to-markdown",
      name: "Switch board to Markdown",
      checkCallback: (checking) => {
        const target = this.getActiveMarkdownLeafAndFile();
        if (!target || target.leaf.view.getViewType() !== VIEW_TYPE_VAULTBOARD) return false;
        if (!checking) {
          void this.switchLeafToMarkdown(target.leaf, target.file);
        }
        return true;
      },
    });

    this.addCommand({
      id: "create-new-board",
      name: "Create new VaultBoard",
      callback: () => {
        new NewBoardModal(this).open();
      },
    });

    this.addCommand({
      id: "archive-old-done-cards",
      name: "Archive Done cards older than N days",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(VaultBoardView);
        if (!view) return false;
        if (!checking) {
          view.openArchiveDialog();
        }
        return true;
      },
    });

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!(file instanceof TFile) || file.extension.toLowerCase() !== "md") return;
        menu.addItem((item) => {
          item
            .setTitle("Open with VaultBoard")
            .setIcon("columns-3")
            .onClick(() => {
              const leaf = this.app.workspace.getLeaf(false);
              void this.openFileAsBoard(leaf, file);
            });
        });
      }),
    );

    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (!file || file.extension.toLowerCase() !== "md") return;
        const leaf = this.findLeafHoldingFile(file.path);
        if (leaf) void this.maybeAutoOpen(leaf, file);
      }),
    );

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        if (!leaf) return;
        const filePath = this.leafFilePath(leaf);
        if (!filePath) return;
        const file = this.app.vault.getAbstractFileByPath(filePath);
        if (file instanceof TFile && file.extension.toLowerCase() === "md") {
          void this.maybeAutoOpen(leaf, file);
        }
      }),
    );
  }

  onunload(): void {
    // Per Obsidian plugin guidelines, leave open view leaves intact across reloads/restarts.
  }

  async loadSettings(): Promise<void> {
    const raw = await this.loadData();
    const data =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Partial<VaultBoardPluginSettings> & { moveDates?: unknown })
        : {};
    const { moveDates, ...rest } = data;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, rest);
    if (
      !Number.isFinite(this.settings.archiveAfterDays) ||
      this.settings.archiveAfterDays < 1
    ) {
      this.settings.archiveAfterDays = DEFAULT_SETTINGS.archiveAfterDays;
    }
    this.moveDates = sanitizeMoveDates(moveDates);
  }

  async saveSettings(): Promise<void> {
    const task = () => this.saveData({ ...this.settings, moveDates: this.moveDates });
    const run = this.settingsSaveQueue.then(task, task);
    this.settingsSaveQueue = run.then(
      () => undefined,
      () => undefined,
    );
    await run;
  }

  private saveSettingsBackground(): void {
    void this.saveSettings().catch(() => {
      // Non-fatal background persistence for auxiliary move-date metadata.
    });
  }

  private setMoveDate(boardPath: string, ticketId: string, date: string | null): void {
    if (!isSafeMapKey(boardPath) || !isSafeMapKey(ticketId)) return;
    if (date) {
      if (!this.moveDates[boardPath]) {
        this.moveDates[boardPath] = Object.create(null);
      }
      this.moveDates[boardPath][ticketId] = date;
    } else if (this.moveDates[boardPath]) {
      delete this.moveDates[boardPath][ticketId];
      if (Object.keys(this.moveDates[boardPath]).length === 0) {
        delete this.moveDates[boardPath];
      }
    }
    this.saveSettingsBackground();
  }

  private recordMoveDate(boardPath: string, ticketId: string, category: ColumnCategory): void {
    const nextDate =
      category === "progress" || category === "waiting" ? formatLocalDate() : null;
    this.setMoveDate(boardPath, ticketId, nextDate);
  }

  private renameMoveDates(oldPath: string, newPath: string): void {
    if (!isSafeMapKey(oldPath) || !isSafeMapKey(newPath) || oldPath === newPath) return;
    const bucket = this.moveDates[oldPath];
    if (!bucket) return;
    this.moveDates[newPath] = bucket;
    delete this.moveDates[oldPath];
    this.saveSettingsBackground();
  }

  async openFileAsBoard(leaf: WorkspaceLeaf, file: TFile): Promise<void> {
    if (this.switchingLeaves.has(leaf)) return;
    this.markdownBypass.delete(leaf);
    this.switchingLeaves.add(leaf);
    try {
      await leaf.setViewState({
        type: VIEW_TYPE_VAULTBOARD,
        state: { file: file.path },
        active: true,
      });
    } finally {
      this.switchingLeaves.delete(leaf);
    }
  }

  async switchLeafToMarkdown(leaf: WorkspaceLeaf, file: TFile): Promise<void> {
    if (this.switchingLeaves.has(leaf)) return;
    this.markdownBypass.set(leaf, file.path);
    this.switchingLeaves.add(leaf);
    try {
      await leaf.setViewState({
        type: "markdown",
        state: { file: file.path },
        active: true,
      });
    } finally {
      this.switchingLeaves.delete(leaf);
    }
  }

  private leafFilePath(leaf: WorkspaceLeaf): string | null {
    const state = leaf.getViewState();
    return typeof state.state?.file === "string" ? state.state.file : null;
  }

  private getActiveMarkdownLeafAndFile(): { leaf: WorkspaceLeaf; file: TFile } | null {
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension.toLowerCase() !== "md") return null;
    const leaf = this.findLeafHoldingFile(file.path);
    return leaf ? { leaf, file } : null;
  }

  /** Matches only a leaf that actually displays `filePath`, preventing wrong-leaf hijacks. */
  private findLeafHoldingFile(filePath: string): WorkspaceLeaf | null {
    const recent = this.app.workspace.getMostRecentLeaf();
    if (recent && this.leafFilePath(recent) === filePath) {
      return recent;
    }
    let found: WorkspaceLeaf | null = null;
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (found) return;
      if (this.leafFilePath(leaf) === filePath) {
        found = leaf;
      }
    });
    return found;
  }

  private shouldAutoOpen(file: TFile): boolean {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    if (!fm) return false;
    const vbFlag: unknown = fm.vaultboard;
    if (vbFlag === true || vbFlag === "true" || vbFlag === "board") {
      return true;
    }
    if (this.settings.autoOpenKanbanPluginBoards && fm["kanban-plugin"] === "board") {
      return true;
    }
    return false;
  }

  private recordAutoSwitchAndCheckBounce(leaf: WorkspaceLeaf): boolean {
    const now = Date.now();
    const prev = this.autoSwitchHistory.get(leaf) ?? [];
    const recent = prev.filter((ts) => now - ts < BOUNCE_WINDOW_MS);
    if (recent.length >= BOUNCE_MAX_SWITCHES) {
      this.autoSwitchHistory.set(leaf, recent);
      return true;
    }
    recent.push(now);
    this.autoSwitchHistory.set(leaf, recent);
    return false;
  }

  private async maybeAutoOpen(leaf: WorkspaceLeaf, file: TFile): Promise<void> {
    if (this.switchingLeaves.has(leaf)) return;
    if (this.leafFilePath(leaf) !== file.path) return;

    const viewType = leaf.view.getViewType();
    if (viewType === VIEW_TYPE_VAULTBOARD) return;

    const bypassedPath = this.markdownBypass.get(leaf);
    if (bypassedPath === file.path) return;
    if (bypassedPath && bypassedPath !== file.path) {
      this.markdownBypass.delete(leaf);
    }

    if (viewType !== "markdown") {
      if (!(this.settings.autoOpenKanbanPluginBoards && viewType === "kanban")) {
        return;
      }
    }

    if (!this.shouldAutoOpen(file)) return;

    if (this.recordAutoSwitchAndCheckBounce(leaf)) {
      this.markdownBypass.set(leaf, file.path);
      new Notice(
        "VaultBoard paused auto-open on this tab because another plugin switched it back. Disable the other Kanban plugin or turn off auto-open in Settings → VaultBoard.",
      );
      return;
    }

    await this.openFileAsBoard(leaf, file);
  }
}

class NewBoardModal extends Modal {
  private readonly plugin: VaultBoardPlugin;
  private boardName = "New Project Board";
  private prefix = "PRJ";
  private folder = "15 Kanban";
  private cardsFolder = "";
  private creating = false;

  constructor(plugin: VaultBoardPlugin) {
    super(plugin.app);
    this.plugin = plugin;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("vb-new-board-modal");

    new Setting(contentEl).setName("Create new VaultBoard").setHeading();

    new Setting(contentEl)
      .setName("Board name")
      .addText((text) =>
        text.setValue(this.boardName).onChange((v) => {
          this.boardName = v;
        }),
      );

    new Setting(contentEl)
      .setName("Ticket ID prefix")
      .setDesc("Letters and digits only (e.g. AU, AD, VB).")
      .addText((text) =>
        text
          .setPlaceholder("PRJ")
          .setValue(this.prefix)
          .onChange((v) => {
            this.prefix = v;
          }),
      );

    new Setting(contentEl)
      .setName("Board folder")
      .addText((text) =>
        text
          .setPlaceholder("15 Kanban")
          .setValue(this.folder)
          .onChange((v) => {
            this.folder = v;
          }),
      );

    new Setting(contentEl)
      .setName("Card notes folder (optional)")
      .setDesc("Leave blank to place under default card notes folder.")
      .addText((text) =>
        text
          .setPlaceholder(`${this.plugin.settings.defaultCardsFolder}/New Project`)
          .onChange((v) => {
            this.cardsFolder = v;
          }),
      );

    new Setting(contentEl).addButton((btn) =>
      btn
        .setButtonText("Create board")
        .setCta()
        .onClick(() => {
          btn.setDisabled(true);
          void this.handleCreate().finally(() => btn.setDisabled(false));
        }),
    );
  }

  private async handleCreate(): Promise<void> {
    if (this.creating) return;

    const cleanName = this.boardName.replace(/[\\/:*?"<>|[\]#^]+/g, "").trim();
    if (!cleanName || cleanName === "." || cleanName === "..") {
      new Notice("Please enter a valid board name without path or wikilink symbols.");
      return;
    }

    const cleanPrefix = this.prefix.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(cleanPrefix)) {
      new Notice("Prefix must start with a letter and contain only letters/numbers.");
      return;
    }

    // Strip only trailing slashes so leading `/` is properly rejected
    const cleanFolder = this.folder.trim().replace(/\/+$/g, "");
    if (cleanFolder && !isSafeVaultPath(cleanFolder)) {
      new Notice("Invalid board folder path. Use a vault-relative path.");
      return;
    }

    const projectSlug = cleanName.replace(/\s+Board$/i, "").trim() || cleanName;
    const rawCards =
      this.cardsFolder.trim().replace(/\/+$/g, "") ||
      `${this.plugin.settings.defaultCardsFolder}/${projectSlug}`;
    if (!isSafeVaultPath(rawCards)) {
      new Notice("Invalid card notes folder path. Use a vault-relative path.");
      return;
    }

    const rawTarget = cleanFolder ? `${cleanFolder}/${cleanName}.md` : `${cleanName}.md`;
    if (!isSafeVaultPath(rawTarget)) {
      new Notice("Invalid board file path.");
      return;
    }

    const targetPath = normalizePath(rawTarget);
    if (this.app.vault.getAbstractFileByPath(targetPath)) {
      new Notice(`A file already exists at ${targetPath}.`);
      return;
    }

    this.creating = true;
    try {
      if (cleanFolder) await ensureFolderExists(this.app, cleanFolder);
      const md = createStarterBoardMarkdown(cleanName, normalizePath(rawCards), cleanPrefix);
      const created = await this.app.vault.create(targetPath, md);
      this.close();
      const leaf = this.app.workspace.getLeaf(false);
      await this.plugin.openFileAsBoard(leaf, created);
    } catch (err) {
      new Notice(`Could not create board: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.creating = false;
    }
  }
}
