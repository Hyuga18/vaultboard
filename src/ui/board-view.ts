import {
  Modal,
  Notice,
  Platform,
  Setting,
  TAbstractFile,
  TFile,
  TextFileView,
  setIcon,
  type ViewStateResult,
  type WorkspaceLeaf,
} from "obsidian";
import {
  applyColumnMoveToCard,
  ensureMdExtension,
  extractTagsAndCleanText,
  formatCardLine,
  formatLocalDate,
  isSafeVaultPath,
  mergeTagsUnique,
  nextUid,
  parseBoardMarkdown,
  serializeBoardMarkdown,
} from "../parser/board-md";
import {
  parseCardNote,
  serializeCardNote,
  setFrontmatterField,
  summarizeCardNote,
} from "../parser/card-note";
import {
  archiveOldDoneCards,
  canApplyUndo,
  cardMatchesFilters,
  classifyDueUrgency,
  collectTags,
  collectTracks,
  computeDaysSince,
  findArchiveCandidates,
  hasActiveFilters,
  isApprovedReview,
  locateCardInBoard,
  nextTicketId,
  relocateCardInBoard,
  resolveTagPaletteKey,
  slugifyColumnStatus,
  type CardLocator,
} from "../state/numbering";
import type {
  BoardCard,
  BoardColumn,
  BoardFilterState,
  CardSummary,
  ColumnCategory,
  ParsedBoard,
  VaultBoardPluginSettings,
} from "../types";
import { CardDetailModal, type LiveCardContext } from "./card-modal";
import {
  appendInlineCardText,
  listExistingCardNoteNames,
  resolveCardNoteFile,
  resolveCardsFolder,
} from "./note-io";

export const VIEW_TYPE_VAULTBOARD = "vaultboard";

export interface BoardViewHost {
  getSettings: () => VaultBoardPluginSettings;
  switchLeafToMarkdown: (leaf: WorkspaceLeaf, file: TFile) => Promise<void>;
  getMoveDate: (boardPath: string, ticketId: string) => string | null;
  recordMoveDate: (boardPath: string, ticketId: string, category: ColumnCategory) => void;
  setMoveDate: (boardPath: string, ticketId: string, date: string | null) => void;
  renameMoveDates: (oldPath: string, newPath: string) => void;
}

interface DragPayload {
  cardUid: string;
  fromColId: string;
}

interface UndoSnapshot {
  label: string;
  beforeMarkdown: string;
  afterMarkdown: string;
  afterUndo?: () => void;
}

interface PersistedLeafViewState {
  vbStateFile?: unknown;
  vbQuery?: unknown;
  vbTag?: unknown;
  vbTrack?: unknown;
  vbCompact?: unknown;
  vbHideDone?: unknown;
}

export class VaultBoardView extends TextFileView {
  private readonly host: BoardViewHost;
  private board: ParsedBoard | null = null;
  private rawFallback = "";
  private lastSavedText: string | null = null;
  private saveQueue: Promise<void> = Promise.resolve();
  private loadedFilePath: string | null = null;
  private restoredStateForPath: string | null = null;

  private filters: BoardFilterState = { query: "", tag: "", track: "" };
  private compact: boolean;
  private hideDone = false;
  private quickAddColId: string | null = null;
  private quickAddDraft = "";

  private lastUndo: UndoSnapshot | null = null;
  private undoing = false;

  private dragPayload: DragPayload | null = null;
  private isDragging = false;
  private pendingColumnsRender = false;

  /** Keyed strictly by resolved vault `noteFile.path` (handles both full & short wikilinks). */
  private summaryCache = new Map<string, CardSummary>();
  /** O(1) membership set of linked note paths so unrelated vault saves never scan the board. */
  private linkedNotePaths = new Set<string>();
  private cachedCardsFolder = "";
  private cachedFolderKey = "";
  private pendingSummaryFiles = new Set<TFile>();
  private refreshTimer: number | null = null;
  private overflowObserver: ResizeObserver | null = null;

  private titleEl: HTMLElement | null = null;
  private pathEl: HTMLElement | null = null;
  private compactBtn: HTMLButtonElement | null = null;
  private hideDoneBtn: HTMLButtonElement | null = null;
  private searchInput: HTMLInputElement | null = null;
  private searchClearBtn: HTMLButtonElement | null = null;
  private tagSelect: HTMLSelectElement | null = null;
  private trackPillsEl: HTMLElement | null = null;
  private clearFiltersBtn: HTMLButtonElement | null = null;
  private counterEl: HTMLElement | null = null;
  private boardWrapEl: HTMLElement | null = null;
  private boardEl: HTMLElement | null = null;
  private shellBuilt = false;

  constructor(leaf: WorkspaceLeaf, host: BoardViewHost) {
    super(leaf);
    this.host = host;
    this.compact = host.getSettings().compactByDefault;
  }

  getViewType(): string {
    return VIEW_TYPE_VAULTBOARD;
  }

  getDisplayText(): string {
    return this.file ? this.file.basename : "VaultBoard";
  }

  getIcon(): string {
    return "columns-3";
  }

  getState(): Record<string, unknown> {
    const base = super.getState();
    if (this.file) {
      base.vbStateFile = this.file.path;
      base.vbQuery = this.filters.query;
      base.vbTag = this.filters.tag;
      base.vbTrack = this.filters.track;
      base.vbCompact = this.compact;
      base.vbHideDone = this.hideDone;
    }
    return base;
  }

  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const rec =
      state && typeof state === "object" ? (state as Record<string, unknown>) : {};
    const targetFile = typeof rec.file === "string" ? rec.file : null;
    const saved = rec as PersistedLeafViewState;

    if (targetFile && saved.vbStateFile === targetFile) {
      this.filters = {
        query: typeof saved.vbQuery === "string" ? saved.vbQuery : "",
        tag: typeof saved.vbTag === "string" ? saved.vbTag : "",
        track: typeof saved.vbTrack === "string" ? saved.vbTrack : "",
      };
      this.compact =
        typeof saved.vbCompact === "boolean"
          ? saved.vbCompact
          : this.host.getSettings().compactByDefault;
      this.hideDone = typeof saved.vbHideDone === "boolean" ? saved.vbHideDone : false;
      this.restoredStateForPath = targetFile;
      if (this.searchInput) this.searchInput.value = this.filters.query;
    } else if (targetFile && targetFile !== this.loadedFilePath) {
      this.restoredStateForPath = null;
      this.filters = { query: "", tag: "", track: "" };
      this.compact = this.host.getSettings().compactByDefault;
      this.hideDone = false;
      if (this.searchInput) this.searchInput.value = "";
    }

    try {
      await super.setState(state, result);
    } finally {
      this.restoredStateForPath = null;
    }

    if (this.shellBuilt && this.board) {
      this.syncToolbar();
      this.renderColumnsOrDefer();
    }
  }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("vb-root");
    this.buildShell();

    const win = this.contentEl.win;
    const doc = this.contentEl.ownerDocument;

    // Pop-out window-safe dragend safeguard so detaching a dragged card never wedges clicks
    this.registerDomEvent(win, "dragend", () => {
      if (this.isDragging || this.dragPayload !== null) {
        this.resetDragState();
      }
    });
    this.registerDomEvent(win, "resize", () => this.updateBoardOverflow());

    // Board keyboard shortcuts: `/`, `n`, arrows, `Enter`, `Alt+←/→`, `Cmd/Ctrl+Z` undo
    this.registerDomEvent(doc, "keydown", (evt) => {
      this.handleBoardKeydown(evt, doc);
    });

    const isRelevantNote = (file: TFile): boolean => {
      if (!this.board || !this.file || file.extension.toLowerCase() !== "md") return false;
      const folder = this.getCardsFolderCached();
      if (folder && file.path.startsWith(`${folder}/`)) return true;
      return this.linkedNotePaths.has(file.path) || this.summaryCache.has(file.path);
    };

    const onVaultChange = (abstractFile: TAbstractFile) => {
      if (abstractFile instanceof TFile && isRelevantNote(abstractFile)) {
        this.scheduleSummaryRefresh(abstractFile);
      }
    };

    this.registerEvent(this.app.vault.on("modify", onVaultChange));
    this.registerEvent(this.app.vault.on("create", onVaultChange));
    this.registerEvent(
      this.app.vault.on("delete", (af) => {
        if (this.summaryCache.delete(af.path)) {
          this.renderColumnsOrDefer();
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (af, oldPath) => {
        if (this.file && af.path === this.file.path) {
          if (oldPath && oldPath !== this.file.path) {
            this.host.renameMoveDates(oldPath, this.file.path);
          }
          this.loadedFilePath = this.file.path;
          this.cachedFolderKey = "";
          this.syncToolbar();
        }
        const wasLinked = this.linkedNotePaths.delete(oldPath);
        if (wasLinked && af instanceof TFile && af.extension.toLowerCase() === "md") {
          this.linkedNotePaths.add(af.path);
        }
        const removed = this.summaryCache.delete(oldPath);
        if (af instanceof TFile && isRelevantNote(af)) {
          this.scheduleSummaryRefresh(af);
        } else if (removed) {
          this.renderColumnsOrDefer();
        }
      }),
    );
  }

  async onClose(): Promise<void> {
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.overflowObserver?.disconnect();
    this.overflowObserver = null;
    this.pendingSummaryFiles.clear();
    this.summaryCache.clear();
    this.linkedNotePaths.clear();
    this.cachedFolderKey = "";
    this.lastUndo = null;
    this.dragPayload = null;
    this.isDragging = false;
    this.pendingColumnsRender = false;
    this.shellBuilt = false;
    this.contentEl.empty();
  }

  getViewData(): string {
    if (!this.board) return this.rawFallback;
    return serializeBoardMarkdown(this.board);
  }

  setViewData(data: string, clear: boolean): void {
    this.rawFallback = data;
    const currentPath = this.file?.path ?? null;
    const fileChanged = currentPath !== this.loadedFilePath;

    if (!fileChanged && this.lastSavedText !== null && data === this.lastSavedText) {
      this.lastSavedText = null;
      return;
    }
    this.lastSavedText = null;
    // Any non-echo external edit invalidates pending undo so Cmd/Ctrl+Z never wipes newer edits
    this.lastUndo = null;

    if (clear || fileChanged) {
      const keepRestored =
        currentPath !== null && this.restoredStateForPath === currentPath;
      this.restoredStateForPath = null;
      this.loadedFilePath = currentPath;
      if (!keepRestored) {
        this.filters = { query: "", tag: "", track: "" };
        this.compact = this.host.getSettings().compactByDefault;
        this.hideDone = false;
      }
      this.quickAddColId = null;
      this.quickAddDraft = "";
      this.lastUndo = null;
      this.summaryCache.clear();
      this.linkedNotePaths.clear();
      this.cachedFolderKey = "";
      this.resetDragState(false);
      if (this.searchInput) this.searchInput.value = this.filters.query;
    }

    this.board = parseBoardMarkdown(data);
    if (!this.shellBuilt) this.buildShell();
    this.syncToolbar();
    this.renderColumnsOrDefer();
    void this.loadAllCardSummaries();
  }

  clear(): void {
    this.board = null;
    this.rawFallback = "";
    this.lastSavedText = null;
    this.lastUndo = null;
    this.summaryCache.clear();
    this.linkedNotePaths.clear();
    this.cachedFolderKey = "";
    this.pendingSummaryFiles.clear();
    this.quickAddColId = null;
    this.quickAddDraft = "";
    this.resetDragState(false);
    if (this.boardEl) this.boardEl.empty();
    this.updateBoardOverflow();
  }

  /** Prompts with exact count and moves Done cards older than `archiveAfterDays` into `## Archive`. */
  openArchiveDialog(): void {
    if (!this.board || !this.file) {
      new Notice("No board loaded.");
      return;
    }
    const expectedPath = this.file.path;
    const days = Math.max(1, Math.floor(this.host.getSettings().archiveAfterDays || 14));
    const candidates = findArchiveCandidates(this.board, days);
    if (candidates.length === 0) {
      new Notice(`No Done cards older than ${days} days to archive.`);
      return;
    }
    new ConfirmArchiveModal(this.app, {
      days,
      candidates: candidates.map((c) => c.card),
      onConfirm: () => this.executeArchive(days, expectedPath),
    }).open();
  }

  private async executeArchive(days: number, expectedPath: string): Promise<void> {
    if (!this.board || this.file?.path !== expectedPath) {
      new Notice("Board changed before archiving; cancelled.");
      return;
    }
    const boardRef = this.board;
    const prevMarkdown = serializeBoardMarkdown(boardRef);
    const moved = archiveOldDoneCards(boardRef, days);
    if (moved.length === 0) {
      new Notice(`No Done cards older than ${days} days to archive.`);
      return;
    }

    const label = `Archived ${moved.length} ${moved.length === 1 ? "card" : "cards"}`;
    try {
      await this.commitBoardSave();
      if (this.board !== boardRef || this.file?.path !== expectedPath) return;
      const afterMarkdown = serializeBoardMarkdown(boardRef);
      const snapshot = this.recordUndo(label, prevMarkdown, afterMarkdown);
      this.syncToolbar();
      this.renderColumnsOnly();
      this.showUndoNotice(`${label} to Archive.`, snapshot);
    } catch (err) {
      if (this.board === boardRef) {
        this.board = parseBoardMarkdown(prevMarkdown);
        this.syncToolbar();
        this.renderColumnsOnly();
      }
      new Notice(`Could not archive cards: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private recordUndo(
    label: string,
    beforeMarkdown: string,
    afterMarkdown: string,
    afterUndo?: () => void,
  ): UndoSnapshot {
    const snapshot: UndoSnapshot = { label, beforeMarkdown, afterMarkdown, afterUndo };
    this.lastUndo = snapshot;
    return snapshot;
  }

  private showUndoNotice(message: string, snapshot: UndoSnapshot): void {
    const frag = document.createDocumentFragment();
    const wrap = document.createElement("div");
    wrap.className = "vb-notice-row";
    const span = document.createElement("span");
    span.textContent = message;
    wrap.appendChild(span);

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "vb-notice-undo";
    btn.textContent = "Undo";
    wrap.appendChild(btn);
    frag.appendChild(wrap);

    const notice = new Notice(frag, 6000);
    btn.addEventListener("click", () => {
      notice.hide();
      void this.performUndo(snapshot);
    });
  }

  private async performUndo(expectedSnapshot?: UndoSnapshot): Promise<void> {
    if (this.undoing || !this.board) return;
    const boardRef = this.board;
    const boardPath = this.file?.path ?? null;
    const currentMarkdown = serializeBoardMarkdown(boardRef);
    if (!canApplyUndo(currentMarkdown, this.lastUndo, expectedSnapshot)) {
      if (!expectedSnapshot || this.lastUndo === expectedSnapshot) {
        this.lastUndo = null;
      }
      new Notice("Cannot undo: the board changed since this action.");
      return;
    }

    const snapshot = this.lastUndo;
    const restoredBoard = parseBoardMarkdown(snapshot.beforeMarkdown);
    this.undoing = true;
    this.board = restoredBoard;
    try {
      await this.commitBoardSave();
      if (this.board !== restoredBoard || this.file?.path !== boardPath) return;
      this.lastUndo = null;
      snapshot.afterUndo?.();
      this.syncToolbar();
      this.renderColumnsOnly();
      void this.loadAllCardSummaries();
      new Notice(`Undid: ${snapshot.label}`);
    } catch (err) {
      if (this.board === restoredBoard) {
        this.board = parseBoardMarkdown(currentMarkdown);
        this.renderColumnsOnly();
      }
      new Notice(`Could not undo: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.undoing = false;
    }
  }

  private notifyLayoutStateChanged(): void {
    this.app.workspace.requestSaveLayout();
  }

  private resetDragState(flushPending = true): void {
    this.clearDropIndicators();
    this.dragPayload = null;
    this.isDragging = false;
    if (flushPending && this.pendingColumnsRender) {
      this.pendingColumnsRender = false;
      this.renderColumnsOrDefer();
    }
  }

  private hasActiveQuickAddDraft(): boolean {
    if (!this.quickAddColId) return false;
    if (this.quickAddDraft.trim().length > 0) return true;
    const active = this.contentEl.ownerDocument.activeElement;
    return Boolean(active && this.boardEl?.contains(active) && active.closest(".vb-qa-box"));
  }

  private renderColumnsOrDefer(restoreFocusUid?: string | null): void {
    if (this.isDragging || this.hasActiveQuickAddDraft()) {
      this.pendingColumnsRender = true;
      return;
    }
    this.pendingColumnsRender = false;
    this.renderColumnsOnly(restoreFocusUid);
  }

  private flushDeferredRender(): void {
    if (this.pendingColumnsRender && !this.isDragging && !this.hasActiveQuickAddDraft()) {
      this.pendingColumnsRender = false;
      this.renderColumnsOnly();
    }
  }

  private resolveLiveCard(locator: CardLocator): LiveCardContext | null {
    if (!this.board) return null;
    const hit = locateCardInBoard(this.board, locator);
    if (!hit) return null;
    return { board: this.board, column: hit.column, card: hit.card, index: hit.index };
  }

  private async mutateBoardForCard(
    locator: CardLocator,
    mutator: (ctx: LiveCardContext) => boolean | void,
    undoLabel?: string,
  ): Promise<LiveCardContext | null> {
    if (!this.board) return null;
    const boardRef = this.board;
    const boardPath = this.file?.path ?? null;
    const ctx = this.resolveLiveCard(locator);
    if (!ctx) return null;

    const prevMarkdown = serializeBoardMarkdown(boardRef);
    const prevCol = ctx.column;
    const prevTicketId = ctx.card.ticketId;
    const prevMoveDate =
      boardPath && prevTicketId ? this.host.getMoveDate(boardPath, prevTicketId) : null;

    const result = mutator(ctx);
    if (result === false) return ctx;

    if (ctx.card.dirty) {
      ctx.card.rawLine = formatCardLine(ctx.card);
      ctx.card.dirty = false;
    }

    try {
      await this.commitBoardSave();
    } catch (err) {
      if (this.board === boardRef) {
        this.board = parseBoardMarkdown(prevMarkdown);
        this.syncToolbar();
        this.renderColumnsOrDefer();
      }
      throw err;
    }

    if (this.board !== boardRef || this.file?.path !== boardPath) {
      return null;
    }

    if (undoLabel) {
      const afterMarkdown = serializeBoardMarkdown(boardRef);
      const movedAcrossColumns = !prevCol.cards.includes(ctx.card);
      const movedCardSnapshot = ctx.card;
      const afterUndo = movedAcrossColumns
        ? () => {
            if (boardRef.settings["move-dates"] && boardPath && prevTicketId) {
              this.host.setMoveDate(boardPath, prevTicketId, prevMoveDate);
            }
            if (movedCardSnapshot.notePath && this.file) {
              void this.syncLinkedNoteStatus(movedCardSnapshot, prevCol.title);
            }
          }
        : undefined;
      const snapshot = this.recordUndo(undoLabel, prevMarkdown, afterMarkdown, afterUndo);
      this.showUndoNotice(undoLabel, snapshot);
    } else {
      this.lastUndo = null;
    }
    this.syncToolbar();
    this.renderColumnsOrDefer();
    return ctx;
  }

  private handleBoardKeydown(evt: KeyboardEvent, doc: Document): void {
    if (evt.defaultPrevented || evt.isComposing) return;
    if (this.app.workspace.getActiveViewOfType(VaultBoardView) !== this) return;
    if (
      doc.querySelector(".modal-container, .menu, .suggestion-container") ||
      (doc !== document && document.querySelector(".modal-container"))
    ) {
      return;
    }

    const target = evt.target as HTMLElement | null;
    const inView = Boolean(target && this.containerEl.contains(target));
    const onDocumentRoot =
      target === null || target === doc.body || target === doc.documentElement;
    const leafIsActive = Boolean(this.containerEl.closest(".workspace-leaf.mod-active"));
    if (!inView && !(onDocumentRoot && leafIsActive)) return;

    const inEditable = Boolean(
      target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable),
    );
    if (inEditable) return;

    // One-step undo: Cmd/Ctrl+Z (without Shift)
    if ((evt.metaKey || evt.ctrlKey) && !evt.altKey && !evt.shiftKey && evt.key.toLowerCase() === "z") {
      if (!this.lastUndo) return;
      evt.preventDefault();
      void this.performUndo();
      return;
    }

    // `/` focuses search
    if (evt.key === "/" && !evt.metaKey && !evt.ctrlKey && !evt.altKey) {
      if (!this.searchInput) return;
      evt.preventDefault();
      this.searchInput.focus();
      this.searchInput.select();
      return;
    }

    // `n` opens quick-add on focused column (else first visible column)
    if (evt.key.toLowerCase() === "n" && !evt.metaKey && !evt.ctrlKey && !evt.altKey) {
      if (!this.board || this.board.columns.length === 0) return;
      const col = this.findColumnForQuickAddShortcut(doc);
      if (!col) return;
      evt.preventDefault();
      const boardRef = this.board;
      const colIdx = boardRef.columns.indexOf(col);
      if (colIdx !== -1 && this.isColumnCollapsed(colIdx)) {
        void this.toggleColumnCollapse(colIdx).then((saved) => {
          if (!saved || this.board !== boardRef) return;
          this.quickAddColId = col.id;
          this.quickAddDraft = "";
          this.renderColumnsOnly();
        });
      } else {
        this.quickAddColId = col.id;
        this.quickAddDraft = "";
        this.renderColumnsOnly();
      }
      return;
    }

    // `Alt+ArrowLeft` / `Alt+ArrowRight` moves focused card across visible columns
    if (evt.altKey && !evt.metaKey && !evt.ctrlKey && (evt.key === "ArrowLeft" || evt.key === "ArrowRight")) {
      const cardEl = this.getActiveCardElement(doc);
      const cardUid = cardEl?.dataset.cardUid;
      const colEl = cardEl?.closest<HTMLElement>(".vb-col[data-col-id]");
      const fromColId = colEl?.dataset.colId;
      if (!cardUid || !fromColId || !this.board) return;

      const visibleCols = this.board.columns.filter(
        (c) => !(this.hideDone && c.category === "done"),
      );
      const curIdx = visibleCols.findIndex((c) => c.id === fromColId);
      if (curIdx === -1) return;
      const nextIdx = evt.key === "ArrowRight" ? curIdx + 1 : curIdx - 1;
      if (nextIdx < 0 || nextIdx >= visibleCols.length) return;

      evt.preventDefault();
      const targetCol = visibleCols[nextIdx];
      const firstAnchor = targetCol.cards[0]?.uid ?? null;
      void this.moveCardRelative(
        { cardUid, fromColId },
        targetCol.id,
        firstAnchor,
        firstAnchor !== null,
        true,
      );
      return;
    }

    // Arrow key focus movement between rendered cards
    if (
      !evt.metaKey &&
      !evt.ctrlKey &&
      !evt.altKey &&
      (evt.key === "ArrowDown" ||
        evt.key === "ArrowUp" ||
        evt.key === "ArrowLeft" ||
        evt.key === "ArrowRight")
    ) {
      if (!this.boardEl) return;
      const colLists = Array.from(
        this.boardEl.querySelectorAll<HTMLElement>(".vb-col:not(.is-collapsed) .vb-col-list"),
      ).map((list) => Array.from(list.querySelectorAll<HTMLElement>(".vb-card[data-card-uid]")));

      const nonEmpty = colLists.filter((cards) => cards.length > 0);
      if (nonEmpty.length === 0) return;

      const currentCard = this.getActiveCardElement(doc);
      evt.preventDefault();
      if (!currentCard) {
        this.focusCardElement(nonEmpty[0][0]);
        return;
      }

      let curCol = -1;
      let curRow = -1;
      for (let c = 0; c < nonEmpty.length; c += 1) {
        const r = nonEmpty[c].indexOf(currentCard);
        if (r !== -1) {
          curCol = c;
          curRow = r;
          break;
        }
      }
      if (curCol === -1) {
        this.focusCardElement(nonEmpty[0][0]);
        return;
      }

      if (evt.key === "ArrowDown") {
        const nextRow = Math.min(curRow + 1, nonEmpty[curCol].length - 1);
        this.focusCardElement(nonEmpty[curCol][nextRow]);
      } else if (evt.key === "ArrowUp") {
        const prevRow = Math.max(curRow - 1, 0);
        this.focusCardElement(nonEmpty[curCol][prevRow]);
      } else if (evt.key === "ArrowRight") {
        const nextCol = Math.min(curCol + 1, nonEmpty.length - 1);
        const clampedRow = Math.min(curRow, nonEmpty[nextCol].length - 1);
        this.focusCardElement(nonEmpty[nextCol][clampedRow]);
      } else if (evt.key === "ArrowLeft") {
        const prevCol = Math.max(curCol - 1, 0);
        const clampedRow = Math.min(curRow, nonEmpty[prevCol].length - 1);
        this.focusCardElement(nonEmpty[prevCol][clampedRow]);
      }
      return;
    }

    // Enter on focused `.vb-card` opens modal
    if (evt.key === "Enter" && !evt.metaKey && !evt.ctrlKey && !evt.altKey) {
      const active = doc.activeElement as HTMLElement | null;
      if (active && active.classList.contains("vb-card") && this.boardEl?.contains(active)) {
        evt.preventDefault();
        active.click();
      }
    }
  }

  private getActiveCardElement(doc: Document): HTMLElement | null {
    const active = doc.activeElement as HTMLElement | null;
    if (!active || !this.boardEl?.contains(active)) return null;
    return active.closest<HTMLElement>(".vb-card[data-card-uid]");
  }

  private focusCardElement(el: HTMLElement | null): void {
    if (!el) return;
    el.focus();
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  private findColumnForQuickAddShortcut(doc: Document): BoardColumn | null {
    if (!this.board) return null;
    const active = doc.activeElement as HTMLElement | null;
    const activeColId =
      active && this.boardEl?.contains(active)
        ? active.closest<HTMLElement>(".vb-col[data-col-id]")?.dataset.colId
        : undefined;
    if (activeColId) {
      const match = this.board.columns.find((c) => c.id === activeColId);
      if (match) return match;
    }
    const visible = this.board.columns.filter(
      (c) => !(this.hideDone && c.category === "done"),
    );
    const firstExpanded = visible.find((c) => {
      const idx = this.board?.columns.indexOf(c) ?? -1;
      return idx !== -1 && !this.isColumnCollapsed(idx);
    });
    return firstExpanded ?? visible[0] ?? null;
  }

  private buildShell(): void {
    this.overflowObserver?.disconnect();
    this.overflowObserver = null;
    this.contentEl.empty();
    this.contentEl.addClass("vb-root");

    const topbar = this.contentEl.createDiv({ cls: "vb-topbar" });

    const row1 = topbar.createDiv({ cls: "vb-topbar-row" });
    const titleGroup = row1.createDiv({ cls: "vb-title-group" });
    this.titleEl = titleGroup.createEl("h1", { cls: "vb-board-title", text: "VaultBoard" });
    this.pathEl = titleGroup.createSpan({ cls: "vb-board-file" });

    const actions = row1.createDiv({ cls: "vb-actions" });

    this.compactBtn = actions.createEl("button", {
      cls: "vb-btn",
      type: "button",
      attr: { "aria-pressed": String(this.compact) },
    });
    const compactIcon = this.compactBtn.createSpan({ cls: "vb-icon" });
    setIcon(compactIcon, "list");
    this.compactBtn.createSpan({ text: "Compact" });
    this.compactBtn.addEventListener("click", () => {
      this.compact = !this.compact;
      this.syncToolbar();
      this.renderColumnsOnly();
      this.notifyLayoutStateChanged();
    });

    this.hideDoneBtn = actions.createEl("button", {
      cls: "vb-btn",
      type: "button",
      attr: { "aria-pressed": String(this.hideDone) },
    });
    const doneIcon = this.hideDoneBtn.createSpan({ cls: "vb-icon" });
    setIcon(doneIcon, "eye-off");
    this.hideDoneBtn.createSpan({ text: "Hide Done" });
    this.hideDoneBtn.addEventListener("click", () => {
      this.hideDone = !this.hideDone;
      this.syncToolbar();
      this.renderColumnsOnly();
      this.notifyLayoutStateChanged();
    });

    const mdBtn = actions.createEl("button", {
      cls: "vb-btn",
      type: "button",
    });
    const mdIcon = mdBtn.createSpan({ cls: "vb-icon" });
    setIcon(mdIcon, "file-text");
    mdBtn.createSpan({ text: "Open Markdown" });
    mdBtn.addEventListener("click", () => {
      if (this.file) {
        void this.host.switchLeafToMarkdown(this.leaf, this.file);
      }
    });

    const row2 = topbar.createDiv({ cls: "vb-filter-row" });

    const searchBox = row2.createDiv({ cls: "vb-search-box" });
    const searchIcon = searchBox.createSpan({ cls: "vb-search-icon" });
    setIcon(searchIcon, "search");
    this.searchInput = searchBox.createEl("input", {
      type: "text",
      attr: {
        placeholder: "Search ID, title, tag, note... (/)",
        "aria-label": "Search cards",
      },
    });
    this.searchInput.value = this.filters.query;
    this.searchClearBtn = searchBox.createEl("button", {
      cls: "vb-search-clear",
      type: "button",
      attr: { "aria-label": "Clear search" },
    });
    setIcon(this.searchClearBtn, "x");
    this.searchClearBtn.hidden = true;

    this.searchInput.addEventListener("input", () => {
      this.filters.query = this.searchInput?.value ?? "";
      this.updateFilterIndicators();
      this.renderColumnsOnly();
      this.notifyLayoutStateChanged();
    });
    this.searchInput.addEventListener("keydown", (evt) => {
      if (evt.key !== "Escape") return;
      if (this.filters.query) {
        evt.preventDefault();
        this.filters.query = "";
        if (this.searchInput) this.searchInput.value = "";
        this.updateFilterIndicators();
        this.renderColumnsOnly();
        this.notifyLayoutStateChanged();
      } else {
        this.searchInput?.blur();
      }
    });
    this.searchClearBtn.addEventListener("click", () => {
      this.filters.query = "";
      if (this.searchInput) {
        this.searchInput.value = "";
        this.searchInput.focus();
      }
      this.updateFilterIndicators();
      this.renderColumnsOnly();
      this.notifyLayoutStateChanged();
    });

    this.tagSelect = row2.createEl("select", {
      cls: "vb-filter-select",
      attr: { "aria-label": "Filter by tag" },
    });
    this.tagSelect.addEventListener("change", () => {
      this.filters.tag = this.tagSelect?.value ?? "";
      this.updateFilterIndicators();
      this.renderColumnsOnly();
      this.notifyLayoutStateChanged();
    });

    this.trackPillsEl = row2.createDiv({ cls: "vb-track-pills" });

    this.clearFiltersBtn = row2.createEl("button", {
      cls: "vb-btn vb-btn-ghost",
      type: "button",
      text: "Clear filters",
    });
    this.clearFiltersBtn.hidden = true;
    this.clearFiltersBtn.addEventListener("click", () => {
      this.filters = { query: "", tag: "", track: "" };
      if (this.searchInput) this.searchInput.value = "";
      this.syncToolbar();
      this.renderColumnsOnly();
      this.notifyLayoutStateChanged();
    });

    this.counterEl = row2.createSpan({ cls: "vb-counter" });

    // Wrapper provides soft right-edge fade when columns overflow horizontally
    this.boardWrapEl = this.contentEl.createDiv({ cls: "vb-board-wrap" });
    this.boardEl = this.boardWrapEl.createDiv({ cls: "vb-board" });
    this.boardEl.addEventListener("scroll", () => this.updateBoardOverflow(), { passive: true });
    if (typeof ResizeObserver !== "undefined") {
      this.overflowObserver = new ResizeObserver(() => this.updateBoardOverflow());
      this.overflowObserver.observe(this.boardEl);
    }

    this.shellBuilt = true;
  }

  private updateBoardOverflow(): void {
    const wrap = this.boardWrapEl;
    const el = this.boardEl;
    if (!wrap || !el) return;
    const hasMoreRight = el.scrollWidth - el.clientWidth - el.scrollLeft > 4;
    wrap.toggleClass("has-overflow-right", hasMoreRight);
  }

  private syncToolbar(): void {
    if (this.titleEl) {
      this.titleEl.textContent = this.file ? this.file.basename : "VaultBoard";
    }
    if (this.pathEl) {
      this.pathEl.textContent = this.file ? this.file.path : "";
    }
    if (this.searchInput && this.searchInput.value !== this.filters.query) {
      this.searchInput.value = this.filters.query;
    }
    if (this.compactBtn) {
      this.compactBtn.toggleClass("is-active", this.compact);
      this.compactBtn.setAttribute("aria-pressed", String(this.compact));
    }
    if (this.hideDoneBtn) {
      this.hideDoneBtn.toggleClass("is-active", this.hideDone);
      this.hideDoneBtn.setAttribute("aria-pressed", String(this.hideDone));
    }

    if (this.board && this.tagSelect) {
      const tags = collectTags(this.board);
      if (
        this.filters.tag &&
        !tags.some((t) => t.toLowerCase() === this.filters.tag.toLowerCase())
      ) {
        this.filters.tag = "";
      }
      this.tagSelect.empty();
      this.tagSelect.createEl("option", { value: "", text: "All tags" });
      for (const tag of tags) {
        const opt = this.tagSelect.createEl("option", { value: tag, text: tag });
        if (tag.toLowerCase() === this.filters.tag.toLowerCase()) opt.selected = true;
      }
      this.tagSelect.hidden = tags.length === 0;
    }

    if (this.board && this.trackPillsEl) {
      const tracks = collectTracks(this.board);
      if (
        this.filters.track &&
        !tracks.some((t) => t.toLowerCase() === this.filters.track.toLowerCase())
      ) {
        this.filters.track = "";
      }
      this.trackPillsEl.empty();
      this.trackPillsEl.hidden = tracks.length === 0;
      for (const track of tracks) {
        const isActive = this.filters.track.toLowerCase() === track.toLowerCase();
        const pill = this.trackPillsEl.createEl("button", {
          cls: `vb-track-pill${isActive ? " is-active" : ""}`,
          type: "button",
          text: `[${track}]`,
          attr: { "aria-pressed": String(isActive) },
        });
        pill.addEventListener("click", () => {
          this.filters.track = isActive ? "" : track;
          this.syncToolbar();
          this.renderColumnsOnly();
          this.notifyLayoutStateChanged();
        });
      }
    }

    this.updateFilterIndicators();
  }

  private updateFilterIndicators(): void {
    if (this.searchClearBtn) {
      this.searchClearBtn.hidden = this.filters.query.length === 0;
    }
    if (this.clearFiltersBtn) {
      this.clearFiltersBtn.hidden = !hasActiveFilters(this.filters);
    }
  }

  private renderColumnsOnly(restoreFocusUid?: string | null): void {
    const boardEl = this.boardEl;
    if (!boardEl || !this.board || !this.shellBuilt) return;

    const prevScrollLeft = boardEl.scrollLeft;
    const prevColScroll = new Map<string, number>();
    boardEl.querySelectorAll<HTMLElement>(".vb-col-list[data-col-id]").forEach((list) => {
      const id = list.dataset.colId;
      if (id) prevColScroll.set(id, list.scrollTop);
    });

    boardEl.empty();

    if (this.board.columns.length === 0) {
      const empty = boardEl.createDiv({ cls: "vb-board-empty" });
      empty.createEl("p", {
        text: "No columns found. Add ## Backlog headings in Markdown to start a board.",
      });
      if (this.counterEl) this.counterEl.textContent = "0 cards";
      this.updateBoardOverflow();
      return;
    }

    let totalVisiblePool = 0;
    let shownCount = 0;
    let hiddenDoneCount = 0;
    const filtering = hasActiveFilters(this.filters);
    const today = new Date();
    const showMoveAge = Boolean(this.board.settings["move-dates"]);

    for (let colIdx = 0; colIdx < this.board.columns.length; colIdx += 1) {
      const col = this.board.columns[colIdx];
      const ticketCardsCount = col.cards.filter((c) => !c.isRuleOrNote).length;
      if (this.hideDone && col.category === "done") {
        hiddenDoneCount += ticketCardsCount;
        continue;
      }

      const matching = col.cards.filter((c) => cardMatchesFilters(c, this.filters));
      const matchedTickets = matching.filter((c) => !c.isRuleOrNote).length;
      totalVisiblePool += ticketCardsCount;
      shownCount += matchedTickets;

      const isCollapsed = this.isColumnCollapsed(colIdx);
      const wipState =
        col.wipLimit === null
          ? ""
          : ticketCardsCount > col.wipLimit
            ? " is-over"
            : ticketCardsCount === col.wipLimit
              ? " is-at"
              : "";
      const wipLabel =
        col.wipLimit !== null
          ? `${ticketCardsCount}/${col.wipLimit}`
          : String(ticketCardsCount);

      const hasHiddenSearchHits = isCollapsed && filtering && matchedTickets > 0;
      const colEl = boardEl.createDiv({
        cls: `vb-col${isCollapsed ? " is-collapsed" : ""}${hasHiddenSearchHits ? " has-filter-hits" : ""}`,
        attr: { "data-cat": col.category, "data-col-id": col.id },
      });

      colEl.createDiv({ cls: "vb-col-accent" });

      if (isCollapsed) {
        const badgeText = filtering ? `${matchedTickets}/${ticketCardsCount}` : wipLabel;
        const expandBtn = colEl.createEl("button", {
          cls: "vb-col-collapsed-btn",
          type: "button",
          attr: {
            "aria-expanded": "false",
            "aria-label": `Expand ${col.title} column (${badgeText})`,
            title: filtering
              ? `Expand ${col.title} (${matchedTickets} matching of ${ticketCardsCount})`
              : `Expand ${col.title}`,
          },
        });
        const chevron = expandBtn.createSpan({ cls: "vb-col-collapse-icon" });
        setIcon(chevron, "chevron-right");
        expandBtn.createSpan({
          cls: `vb-col-wip${hasHiddenSearchHits ? " is-hit" : wipState}`,
          text: badgeText,
        });
        expandBtn.createSpan({
          cls: "vb-col-name-vert",
          text: col.title,
        });
        expandBtn.addEventListener("click", () => {
          void this.toggleColumnCollapse(colIdx);
        });
        if (!Platform.isMobile) {
          this.wireColumnDropZone(colEl, colEl, col);
        }
        continue;
      }

      const head = colEl.createDiv({ cls: "vb-col-head" });
      const headLeft = head.createDiv({ cls: "vb-col-head-left" });
      headLeft.createEl("h2", {
        cls: "vb-col-name",
        text: col.title,
        attr: col.subtitle ? { title: `${col.title} (${col.subtitle})` } : undefined,
      });

      headLeft.createSpan({
        cls: `vb-col-wip${wipState}`,
        text: wipLabel,
        attr:
          col.wipLimit !== null
            ? { title: `Soft WIP limit: ${col.wipLimit}` }
            : undefined,
      });

      const headActions = head.createDiv({ cls: "vb-col-head-actions" });
      const collapseBtn = headActions.createEl("button", {
        cls: "vb-col-add vb-col-collapse",
        type: "button",
        attr: {
          "aria-expanded": "true",
          "aria-label": `Collapse ${col.title} column`,
          title: `Collapse ${col.title}`,
        },
      });
      setIcon(collapseBtn, "chevron-left");
      collapseBtn.addEventListener("click", () => {
        void this.toggleColumnCollapse(colIdx);
      });

      const addBtn = headActions.createEl("button", {
        cls: "vb-col-add",
        type: "button",
        attr: { "aria-label": `Add card to ${col.title}`, title: `Add card to ${col.title}` },
      });
      setIcon(addBtn, "plus");
      addBtn.addEventListener("click", () => {
        if (this.quickAddColId === col.id) {
          this.quickAddColId = null;
          this.quickAddDraft = "";
        } else {
          this.quickAddColId = col.id;
          this.quickAddDraft = "";
        }
        this.renderColumnsOnly();
      });

      const listEl = colEl.createDiv({
        cls: "vb-col-list",
        attr: { "data-col-id": col.id },
      });

      if (!Platform.isMobile) {
        this.wireColumnDropZone(colEl, listEl, col);
      }

      if (this.quickAddColId === col.id) {
        this.renderQuickAdd(listEl, col);
      }

      if (matching.length === 0 && this.quickAddColId !== col.id) {
        listEl.createDiv({
          cls: "vb-col-empty",
          text: filtering ? "No matching cards" : "Empty column",
        });
      } else {
        for (const card of matching) {
          this.renderCard(colEl, listEl, col, card, showMoveAge, today);
        }
      }

      const savedTop = prevColScroll.get(col.id);
      if (savedTop !== undefined) listEl.scrollTop = savedTop;
    }

    boardEl.scrollLeft = prevScrollLeft;

    if (this.counterEl) {
      const base = filtering
        ? `Showing ${shownCount} / ${totalVisiblePool}`
        : `${totalVisiblePool} ${totalVisiblePool === 1 ? "card" : "cards"}`;
      this.counterEl.textContent =
        hiddenDoneCount > 0 ? `${base} · ${hiddenDoneCount} Done hidden` : base;
    }

    if (restoreFocusUid) {
      const escaped = restoreFocusUid.replace(/"/g, '\\"');
      const cardEl = boardEl.querySelector<HTMLElement>(`.vb-card[data-card-uid="${escaped}"]`);
      if (cardEl) {
        this.focusCardElement(cardEl);
      } else {
        const ownerCol = this.board.columns.find((c) =>
          c.cards.some((card) => card.uid === restoreFocusUid),
        );
        if (ownerCol) {
          const escCol = ownerCol.id.replace(/"/g, '\\"');
          const expandBtn = boardEl.querySelector<HTMLElement>(
            `.vb-col[data-col-id="${escCol}"] .vb-col-collapsed-btn`,
          );
          expandBtn?.focus();
        }
      }
    }

    requestAnimationFrame(() => this.updateBoardOverflow());
  }

  private renderQuickAdd(listEl: HTMLElement, col: BoardColumn): void {
    if (!this.board || !this.file) return;

    const previewId = this.computeFreshTicketId();

    const box = listEl.createDiv({ cls: "vb-qa-box" });
    const top = box.createDiv({ cls: "vb-qa-head" });
    top.createSpan({ cls: "vb-id-pill", text: previewId });
    top.createSpan({ cls: "vb-qa-hint", text: "Auto-numbered" });

    const ta = box.createEl("textarea", {
      attr: {
        rows: "2",
        placeholder: "Card title (Enter to add, Esc to cancel)...",
        "aria-label": `New card title for ${col.title}`,
      },
    });
    ta.value = this.quickAddDraft;
    ta.addEventListener("input", () => {
      this.quickAddDraft = ta.value;
    });

    const foot = box.createDiv({ cls: "vb-qa-foot" });
    const pickers = foot.createDiv({ cls: "vb-qa-pickers" });

    const tags = collectTags(this.board);
    const tagSel = pickers.createEl("select", { attr: { "aria-label": "Tag" } });
    tagSel.createEl("option", { value: "", text: "No tag" });
    for (const tag of tags) {
      const opt = tagSel.createEl("option", { value: tag, text: tag });
      if (this.filters.tag && tag.toLowerCase() === this.filters.tag.toLowerCase()) {
        opt.selected = true;
      }
    }

    const tracks = collectTracks(this.board);
    let trackSel: HTMLSelectElement | null = null;
    if (tracks.length > 0) {
      trackSel = pickers.createEl("select", { attr: { "aria-label": "Track" } });
      trackSel.createEl("option", { value: "", text: "Track" });
      for (const tr of tracks) {
        const opt = trackSel.createEl("option", { value: tr, text: `[${tr}]` });
        if (this.filters.track && tr.toLowerCase() === this.filters.track.toLowerCase()) {
          opt.selected = true;
        }
      }
    }

    const btns = foot.createDiv({ cls: "vb-qa-btns" });
    const cancelBtn = btns.createEl("button", {
      cls: "vb-btn vb-btn-ghost vb-btn-xs",
      type: "button",
      text: "Cancel",
    });
    const closeQuickAdd = () => {
      this.quickAddColId = null;
      this.quickAddDraft = "";
      this.pendingColumnsRender = false;
      this.renderColumnsOnly();
    };
    cancelBtn.addEventListener("click", closeQuickAdd);

    const addBtn = btns.createEl("button", {
      cls: "vb-btn vb-btn-primary vb-btn-xs",
      type: "button",
      text: "Add",
    });

    let submitting = false;
    const submit = async () => {
      if (submitting || !this.board || !this.file) return;
      const rawTitle = ta.value.replace(/[\r\n]+/g, " ").trim();
      if (!rawTitle) return;

      const targetCol =
        this.board.columns.find((c) => c.id === col.id) ??
        this.board.columns.find((c) => c.rawHeading === col.rawHeading);
      if (!targetCol) {
        new Notice("Column no longer exists on the board.");
        closeQuickAdd();
        return;
      }

      submitting = true;
      addBtn.disabled = true;
      ta.disabled = true;

      try {
        const assignedId = this.computeFreshTicketId();
        const { tags: inlineTags, text: cleanTitle } = extractTagsAndCleanText(rawTitle);
        const selectedTag = tagSel.value ? [tagSel.value] : [];
        const finalTags = mergeTagsUnique(selectedTag, inlineTags);
        const chosenTrack = trackSel?.value || null;
        const isDone = targetCol.category === "done";
        const stampDone = this.host.getSettings().stampDoneDate;

        const newCard: BoardCard = {
          uid: nextUid("card"),
          rawLine: "",
          dirty: true,
          trailingRawLines: [],
          done: isDone,
          isRuleOrNote: false,
          ticketId: assignedId,
          notePath: null,
          boldId: true,
          doneDate: isDone && stampDone ? formatLocalDate() : null,
          track: chosenTrack,
          title: cleanTitle,
          dueNote: null,
          tags: finalTags,
          inlineNote: null,
        };
        newCard.rawLine = formatCardLine(newCard);
        newCard.dirty = false;

        const boardRef = this.board;
        const boardPath = this.file.path;
        targetCol.cards.unshift(newCard);
        try {
          await this.commitBoardSave();
        } catch (saveErr) {
          if (this.board === boardRef) {
            const rollbackIdx = targetCol.cards.indexOf(newCard);
            if (rollbackIdx !== -1) targetCol.cards.splice(rollbackIdx, 1);
          }
          throw saveErr;
        }

        if (this.board !== boardRef || this.file?.path !== boardPath) {
          return;
        }

        this.lastUndo = null;
        if (
          boardRef.settings["move-dates"] &&
          (targetCol.category === "progress" || targetCol.category === "waiting")
        ) {
          this.host.recordMoveDate(boardPath, assignedId, targetCol.category);
        }

        this.quickAddColId = null;
        this.quickAddDraft = "";
        this.pendingColumnsRender = false;
        this.syncToolbar();
        this.renderColumnsOnly(newCard.uid);

        if (hasActiveFilters(this.filters) && !cardMatchesFilters(newCard, this.filters)) {
          new Notice(`Added ${assignedId} (hidden by active filters).`);
        }

        const ticketCount = targetCol.cards.filter((c) => !c.isRuleOrNote).length;
        if (targetCol.wipLimit !== null && ticketCount > targetCol.wipLimit) {
          new Notice(
            `${targetCol.title} is now at ${ticketCount}/${targetCol.wipLimit} (soft WIP limit).`,
          );
        }
      } catch (err) {
        new Notice(`Could not add card: ${err instanceof Error ? err.message : String(err)}`);
        submitting = false;
        addBtn.disabled = false;
        ta.disabled = false;
      }
    };

    addBtn.addEventListener("click", () => {
      void submit();
    });
    ta.addEventListener("keydown", (evt) => {
      if (evt.key === "Escape") {
        evt.preventDefault();
        closeQuickAdd();
      } else if (evt.key === "Enter" && !evt.shiftKey) {
        evt.preventDefault();
        void submit();
      }
    });
    ta.addEventListener("blur", () => {
      window.setTimeout(() => this.flushDeferredRender(), 120);
    });

    requestAnimationFrame(() => ta.focus());
  }

  private computeFreshTicketId(): string {
    if (!this.board || !this.file) return "TASK-01";
    const folder = this.getCardsFolderCached();
    const existingNames = listExistingCardNoteNames(this.app, folder);
    return nextTicketId(this.board, existingNames);
  }

  private renderCard(
    colEl: HTMLElement,
    listEl: HTMLElement,
    col: BoardColumn,
    card: BoardCard,
    showMoveAge: boolean,
    today: Date,
  ): void {
    const resolvedFile =
      this.file && card.notePath ? resolveCardNoteFile(this.app, card, this.file) : null;
    const summary = resolvedFile ? this.summaryCache.get(resolvedFile.path) : undefined;

    const classes = ["vb-card"];
    if (this.compact) classes.push("is-compact");
    if (card.done || col.category === "done") classes.push("is-done");
    if (card.isRuleOrNote) classes.push("is-rule");

    const cardEl = listEl.createDiv({
      cls: classes.join(" "),
      attr: { "data-card-uid": card.uid, tabindex: "0" },
    });

    const openModal = (evt?: Event) => {
      if (this.isDragging) return;
      if (evt) evt.stopPropagation();
      if (!this.board || !this.file) return;

      const returnFocusUid = card.uid;
      const boardPath = this.file.path;
      const initialLocator: CardLocator = {
        uid: card.uid,
        ticketId: card.ticketId,
        notePath: card.notePath,
        rawLine: card.rawLine,
      };

      new CardDetailModal({
        app: this.app,
        boardFile: this.file,
        initialLocator,
        getSettings: () => this.host.getSettings(),
        resolveCard: (loc) => this.resolveLiveCard(loc),
        mutateBoard: (loc, mutator, undoLabel) =>
          this.mutateBoardForCard(loc, mutator, undoLabel),
        onCardMovedColumn: (movedCard, targetCategory) => {
          if (this.board?.settings["move-dates"] && movedCard.ticketId) {
            this.host.recordMoveDate(boardPath, movedCard.ticketId, targetCategory);
          }
        },
        onSummaryUpdated: (updated) => {
          this.linkedNotePaths.add(updated.notePath);
          this.summaryCache.set(updated.notePath, updated);
          this.renderColumnsOrDefer();
        },
        onCardRemoved: async (loc) => {
          if (!this.board) return false;
          const boardRef = this.board;
          const activePath = this.file?.path ?? null;
          const hit = this.resolveLiveCard(loc);
          if (!hit) return false;
          const prevMarkdown = serializeBoardMarkdown(boardRef);
          const removedCard = hit.card;
          const removedIdx = hit.index;
          hit.column.cards.splice(removedIdx, 1);
          try {
            await this.commitBoardSave();
          } catch (saveErr) {
            if (this.board === boardRef) {
              hit.column.cards.splice(
                Math.min(removedIdx, hit.column.cards.length),
                0,
                removedCard,
              );
            }
            throw saveErr;
          }
          if (this.board !== boardRef || this.file?.path !== activePath) {
            return true;
          }
          const afterMarkdown = serializeBoardMarkdown(boardRef);
          const label = `Removed ${removedCard.ticketId ?? "card"}`;
          const snapshot = this.recordUndo(label, prevMarkdown, afterMarkdown);
          this.syncToolbar();
          this.renderColumnsOrDefer();
          this.showUndoNotice(`${label} from board (linked note kept).`, snapshot);
          return true;
        },
        onAfterClose: (lastUid) => {
          if (!this.shellBuilt || !this.boardEl) return;
          const focusUid = lastUid || returnFocusUid;
          const esc = focusUid.replace(/"/g, '\\"');
          const el = this.boardEl.querySelector<HTMLElement>(`.vb-card[data-card-uid="${esc}"]`);
          el?.focus();
        },
      }).open();
    };

    if (!Platform.isMobile) {
      cardEl.draggable = true;
      cardEl.addEventListener("dragstart", (evt) => {
        this.dragPayload = { cardUid: card.uid, fromColId: col.id };
        this.isDragging = true;
        cardEl.addClass("is-dragging");
        evt.dataTransfer?.setData("text/plain", card.uid);
        if (evt.dataTransfer) evt.dataTransfer.effectAllowed = "move";
      });
      cardEl.addEventListener("dragend", () => {
        cardEl.removeClass("is-dragging");
        this.resetDragState();
      });
      cardEl.addEventListener("dragover", (evt) => {
        if (!this.dragPayload || this.dragPayload.cardUid === card.uid) return;
        evt.preventDefault();
        evt.stopPropagation();
        if (evt.dataTransfer) evt.dataTransfer.dropEffect = "move";
        colEl.addClass("is-drag-over");
        this.clearCardDropLines(listEl);
        const rect = cardEl.getBoundingClientRect();
        const isTopHalf = evt.clientY < rect.top + rect.height / 2;
        cardEl.toggleClass("drop-before", isTopHalf);
        cardEl.toggleClass("drop-after", !isTopHalf);
      });
      cardEl.addEventListener("drop", (evt) => {
        if (!this.dragPayload) return;
        evt.preventDefault();
        evt.stopPropagation();
        const rect = cardEl.getBoundingClientRect();
        const insertBefore = evt.clientY < rect.top + rect.height / 2;
        const payload = this.dragPayload;
        this.resetDragState(false);
        void this.moveCardRelative(payload, col.id, card.uid, insertBefore);
      });
    }

    cardEl.addEventListener("click", () => openModal());

    // Row 1: bold ID pill + optional [track] | right side: Approved chip + inline #tags + note dot
    if (!card.isRuleOrNote && card.ticketId) {
      const head = cardEl.createDiv({ cls: "vb-card-head" });
      const idGroup = head.createDiv({ cls: "vb-id-group" });

      const idBtn = idGroup.createEl("button", {
        cls: "vb-id-pill",
        type: "button",
        text: card.ticketId,
      });
      idBtn.addEventListener("click", (e) => openModal(e));

      if (card.track && !this.compact) {
        idGroup.createSpan({ cls: "vb-track-mini", text: `[${card.track}]` });
      }

      if (!this.compact) {
        const rightBadges = head.createDiv({ cls: "vb-head-badges" });
        if (isApprovedReview(summary?.review)) {
          rightBadges.createSpan({
            cls: "vb-review-chip",
            text: "Approved",
            attr: { title: summary?.review ?? "Approved" },
          });
        }
        for (const tag of card.tags) {
          rightBadges.createSpan({
            cls: "vb-tag",
            text: tag,
            attr: { "data-c": resolveTagPaletteKey(tag) },
          });
        }
        if (card.notePath) {
          const dot = rightBadges.createSpan({
            cls: "vb-note-dot",
            attr: { title: "Has card note" },
          });
          setIcon(dot, "file-text");
        }
      }
    }

    // Row 2: title (clamped to 2 lines; 1 line in compact mode; plain monospace for inline code)
    const titleBtn = cardEl.createEl("button", {
      cls: "vb-card-title",
      type: "button",
    });
    const titleSpan = titleBtn.createSpan();
    if (card.title) {
      appendInlineCardText(titleSpan, card.title);
    } else {
      titleSpan.addClass("vb-untitled");
      titleSpan.textContent = "(Untitled card)";
    }
    titleBtn.addEventListener("click", (e) => openModal(e));

    // Compact mode keeps ID + title only
    if (this.compact) return;

    if (card.inlineNote) {
      const noteLine = cardEl.createEl("p", { cls: "vb-card-note-line" });
      appendInlineCardText(noteLine, card.inlineNote);
    }

    // Compute reliable card age (`Nd`) when `move-dates` is on for progress/waiting columns
    let ageDays: number | null = null;
    let ageSince: string | null = null;
    if (
      showMoveAge &&
      this.file &&
      card.ticketId &&
      (col.category === "progress" || col.category === "waiting")
    ) {
      const recorded =
        this.host.getMoveDate(this.file.path, card.ticketId) ?? summary?.moved ?? null;
      const days = computeDaysSince(recorded, today);
      if (days !== null && recorded) {
        ageDays = days;
        ageSince = recorded;
      }
    }

    const ruleTags = card.isRuleOrNote && card.tags.length > 0;
    const hasMeta =
      Boolean(summary?.version) ||
      ageDays !== null ||
      Boolean(card.dueNote) ||
      (summary !== undefined && summary.checklistTotal > 0) ||
      (summary !== undefined && summary.commentCount > 0) ||
      Boolean(card.doneDate && col.category === "done");

    // Optional Row 3: rendered ONLY when meta counters (or rule-row tags) exist
    if (ruleTags || hasMeta) {
      const foot = cardEl.createDiv({ cls: "vb-card-foot" });
      if (ruleTags) {
        const tagsEl = foot.createDiv({ cls: "vb-tags" });
        for (const tag of card.tags) {
          tagsEl.createSpan({
            cls: "vb-tag",
            text: tag,
            attr: { "data-c": resolveTagPaletteKey(tag) },
          });
        }
      }

      if (hasMeta) {
        const meta = foot.createDiv({ cls: "vb-meta-counts" });
        if (summary?.version) {
          meta.createSpan({
            cls: "vb-ver-pill",
            text: summary.version.startsWith("v") ? summary.version : `v${summary.version}`,
          });
        }
        if (ageDays !== null && ageSince) {
          meta.createSpan({
            cls: "vb-age-pill",
            text: `${ageDays}d`,
            attr: { title: `In column since ${ageSince}` },
          });
        }
        if (card.dueNote) {
          const urgency =
            card.done || col.category === "done"
              ? "neutral"
              : (classifyDueUrgency(card.dueNote, today) ?? "neutral");
          meta.createSpan({
            cls: `vb-due-pill is-${urgency}`,
            text: `due ${card.dueNote}`,
          });
        } else if (card.doneDate && col.category === "done") {
          meta.createSpan({
            cls: "vb-done-date",
            text: card.doneDate,
          });
        }
        if (summary && summary.checklistTotal > 0) {
          const chk = meta.createSpan({
            attr: {
              title: `${summary.checklistDone} of ${summary.checklistTotal} checklist items done`,
            },
          });
          const icon = chk.createSpan({ cls: "vb-meta-icon" });
          setIcon(icon, "check-square");
          chk.appendText(`${summary.checklistDone}/${summary.checklistTotal}`);
        }
        if (summary && summary.commentCount > 0) {
          const cmt = meta.createSpan({
            attr: { title: `${summary.commentCount} comments` },
          });
          const icon = cmt.createSpan({ cls: "vb-meta-icon" });
          setIcon(icon, "message-square");
          cmt.appendText(String(summary.commentCount));
        }
      }
    }
  }

  private wireColumnDropZone(colEl: HTMLElement, listEl: HTMLElement, col: BoardColumn): void {
    colEl.addEventListener("dragover", (evt) => {
      if (!this.dragPayload) return;
      evt.preventDefault();
      if (evt.dataTransfer) evt.dataTransfer.dropEffect = "move";
      colEl.addClass("is-drag-over");
    });
    colEl.addEventListener("dragleave", (evt) => {
      const related = evt.relatedTarget as Node | null;
      if (related && colEl.contains(related)) return;
      colEl.removeClass("is-drag-over");
      this.clearCardDropLines(listEl);
    });
    colEl.addEventListener("drop", (evt) => {
      if (!this.dragPayload) return;
      evt.preventDefault();
      const payload = this.dragPayload;
      this.resetDragState(false);
      void this.moveCardRelative(payload, col.id, null, false);
    });
  }

  private clearCardDropLines(listEl: HTMLElement): void {
    listEl.querySelectorAll(".drop-before, .drop-after").forEach((el) => {
      el.removeClass("drop-before");
      el.removeClass("drop-after");
    });
  }

  private clearDropIndicators(): void {
    if (!this.boardEl) return;
    this.boardEl.querySelectorAll(".is-drag-over, .drop-before, .drop-after").forEach((el) => {
      el.removeClass("is-drag-over");
      el.removeClass("drop-before");
      el.removeClass("drop-after");
    });
  }

  private isColumnCollapsed(colIndex: number): boolean {
    const list = this.board?.settings["list-collapse"];
    return Array.isArray(list) ? Boolean(list[colIndex]) : false;
  }

  private async toggleColumnCollapse(colIndex: number): Promise<boolean> {
    if (!this.board || colIndex < 0 || colIndex >= this.board.columns.length) return false;
    const boardRef = this.board;
    const prevList = Array.isArray(boardRef.settings["list-collapse"])
      ? [...boardRef.settings["list-collapse"]]
      : undefined;
    const prevDirty = boardRef.settingsDirty;

    const nextList = boardRef.columns.map((_, i) => Boolean(prevList?.[i]));
    nextList[colIndex] = !nextList[colIndex];
    boardRef.settings["list-collapse"] = nextList;
    boardRef.settingsDirty = true;

    if (nextList[colIndex] && this.quickAddColId === boardRef.columns[colIndex].id) {
      this.quickAddColId = null;
      this.quickAddDraft = "";
    }

    this.renderColumnsOnly();
    try {
      await this.commitBoardSave();
      if (this.board === boardRef) {
        this.lastUndo = null;
      }
      return true;
    } catch (err) {
      if (this.board === boardRef) {
        if (prevList === undefined) {
          delete boardRef.settings["list-collapse"];
        } else {
          boardRef.settings["list-collapse"] = prevList;
        }
        boardRef.settingsDirty = prevDirty;
        this.renderColumnsOnly();
      }
      new Notice(
        `Could not save column collapse state: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  private async moveCardRelative(
    payload: DragPayload,
    toColId: string,
    anchorUid: string | null,
    insertBefore: boolean,
    restoreFocus = false,
  ): Promise<void> {
    if (!this.board) return;
    const boardRef = this.board;
    const boardPath = this.file?.path ?? null;
    const prevMarkdown = serializeBoardMarkdown(boardRef);
    const sourceCol = boardRef.columns.find((c) => c.id === payload.fromColId);
    const originalIdx = sourceCol
      ? sourceCol.cards.findIndex((c) => c.uid === payload.cardUid)
      : -1;
    const originalCard = originalIdx !== -1 && sourceCol ? sourceCol.cards[originalIdx] : null;
    const prevMoveDate =
      boardPath && originalCard?.ticketId
        ? this.host.getMoveDate(boardPath, originalCard.ticketId)
        : null;
    const snapshot = originalCard
      ? {
          rawLine: originalCard.rawLine,
          done: originalCard.done,
          doneDate: originalCard.doneDate,
          dirty: originalCard.dirty,
        }
      : null;

    const movedResult = relocateCardInBoard(
      boardRef,
      payload.fromColId,
      payload.cardUid,
      toColId,
      anchorUid,
      insertBefore,
    );
    if (!movedResult) {
      this.flushDeferredRender();
      return;
    }

    const { moved, fromCol, toCol, crossColumn } = movedResult;
    applyColumnMoveToCard(moved, toCol.category, this.host.getSettings().stampDoneDate);

    try {
      await this.commitBoardSave();
    } catch (err) {
      if (this.board === boardRef) {
        const insertedIdx = toCol.cards.indexOf(moved);
        if (insertedIdx !== -1) toCol.cards.splice(insertedIdx, 1);
        if (snapshot) {
          moved.rawLine = snapshot.rawLine;
          moved.done = snapshot.done;
          moved.doneDate = snapshot.doneDate;
          moved.dirty = snapshot.dirty;
        }
        const restoreIdx =
          originalIdx >= 0 ? Math.min(originalIdx, fromCol.cards.length) : fromCol.cards.length;
        fromCol.cards.splice(restoreIdx, 0, moved);
        this.renderColumnsOrDefer();
      }
      new Notice(`Could not save card move: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    if (this.board !== boardRef || this.file?.path !== boardPath) {
      return;
    }

    const afterMarkdown = serializeBoardMarkdown(boardRef);
    const label = crossColumn
      ? `Moved ${moved.ticketId ?? "card"} to ${toCol.title}`
      : `Reordered ${moved.ticketId ?? "card"}`;
    const afterUndo = crossColumn
      ? () => {
          if (boardRef.settings["move-dates"] && boardPath && moved.ticketId) {
            this.host.setMoveDate(boardPath, moved.ticketId, prevMoveDate);
          }
          if (moved.notePath && this.file) {
            void this.syncLinkedNoteStatus(moved, fromCol.title);
          }
        }
      : undefined;
    const undoSnap = this.recordUndo(label, prevMarkdown, afterMarkdown, afterUndo);
    this.showUndoNotice(label, undoSnap);

    if (crossColumn) {
      if (boardRef.settings["move-dates"] && boardPath && moved.ticketId) {
        this.host.recordMoveDate(boardPath, moved.ticketId, toCol.category);
      }
      const activeCount = toCol.cards.filter((c) => !c.isRuleOrNote).length;
      if (toCol.wipLimit !== null && activeCount > toCol.wipLimit) {
        new Notice(`${toCol.title} is now at ${activeCount}/${toCol.wipLimit} (soft WIP limit).`);
      }
      if (moved.notePath && this.file) {
        void this.syncLinkedNoteStatus(moved, toCol.title);
      }
    }

    this.renderColumnsOrDefer(restoreFocus ? moved.uid : null);
  }

  /** Atomic status sync via `vault.process()` so concurrent edits to the card note are preserved. */
  private async syncLinkedNoteStatus(card: BoardCard, columnTitle: string): Promise<void> {
    if (!this.file) return;
    const noteFile = resolveCardNoteFile(this.app, card, this.file);
    if (!noteFile) return;
    const nextStatus = slugifyColumnStatus(columnTitle);
    try {
      await this.app.vault.process(noteFile, (latest) => {
        const parsed = parseCardNote(latest);
        if (parsed.meta.status === nextStatus) return latest;
        setFrontmatterField(parsed, "status", nextStatus);
        setFrontmatterField(parsed, "updated", formatLocalDate());
        return serializeCardNote(parsed);
      });
    } catch {
      // Non-fatal: board markdown is already saved cleanly.
    }
  }

  private getCardsFolderCached(): string {
    if (!this.board || !this.file) return "";
    const configured =
      typeof this.board.settings["new-note-folder"] === "string"
        ? this.board.settings["new-note-folder"]
        : "";
    const defaultFolder = this.host.getSettings().defaultCardsFolder;
    const key = `${this.file.path}\0${configured}\0${defaultFolder}`;
    if (key !== this.cachedFolderKey) {
      this.cachedCardsFolder = resolveCardsFolder(this.board, this.file, defaultFolder);
      this.cachedFolderKey = key;
    }
    return this.cachedCardsFolder;
  }

  /** Serializes board saves so overlapping mutations never confuse `lastSavedText` echo checks. */
  private commitBoardSave(): Promise<void> {
    const task = async () => {
      if (!this.board) return;
      const serialized = serializeBoardMarkdown(this.board);
      this.data = serialized;
      this.rawFallback = serialized;
      this.lastSavedText = serialized;
      await this.save(false);
    };
    const run = this.saveQueue.then(task, task);
    this.saveQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async loadAllCardSummaries(): Promise<void> {
    if (!this.board || !this.file) return;
    const boardSnapshotPath = this.file.path;
    let changed = false;

    const tasks: Array<Promise<void>> = [];
    const seenPaths = new Set<string>();
    const trackedPaths = new Set<string>();
    for (const col of this.board.columns) {
      for (const card of col.cards) {
        if (!card.notePath) continue;
        if (isSafeVaultPath(card.notePath) && card.notePath.includes("/")) {
          trackedPaths.add(ensureMdExtension(card.notePath));
        }
        const noteFile = resolveCardNoteFile(this.app, card, this.file);
        if (!noteFile) continue;
        trackedPaths.add(noteFile.path);
        if (seenPaths.has(noteFile.path)) continue;
        seenPaths.add(noteFile.path);

        const mtimeBefore = noteFile.stat.mtime;
        const cached = this.summaryCache.get(noteFile.path);
        if (cached && cached.mtime === mtimeBefore) continue;

        tasks.push(
          this.app.vault.cachedRead(noteFile).then((md) => {
            if (!this.shellBuilt || this.file?.path !== boardSnapshotPath) return;
            this.summaryCache.set(
              noteFile.path,
              summarizeCardNote(noteFile.path, md, mtimeBefore),
            );
            changed = true;
          }),
        );
      }
    }

    this.linkedNotePaths = trackedPaths;
    this.getCardsFolderCached();

    if (tasks.length === 0) return;
    await Promise.allSettled(tasks);
    if (changed && this.shellBuilt && this.file?.path === boardSnapshotPath) {
      this.renderColumnsOrDefer();
    }
  }

  private scheduleSummaryRefresh(file: TFile): void {
    this.pendingSummaryFiles.add(file);
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      const batch = Array.from(this.pendingSummaryFiles);
      this.pendingSummaryFiles.clear();
      void this.refreshSummaryBatch(batch);
    }, 150);
  }

  private async refreshSummaryBatch(files: TFile[]): Promise<void> {
    if (!this.board || !this.file || !this.shellBuilt || files.length === 0) return;
    const boardSnapshotPath = this.file.path;
    let updatedAny = false;

    await Promise.allSettled(
      files.map(async (file) => {
        const mtimeBefore = file.stat.mtime;
        const md = await this.app.vault.cachedRead(file);
        if (!this.shellBuilt || this.file?.path !== boardSnapshotPath) return;
        this.summaryCache.set(file.path, summarizeCardNote(file.path, md, mtimeBefore));
        updatedAny = true;
      }),
    );

    if (updatedAny && this.shellBuilt && this.file?.path === boardSnapshotPath) {
      this.renderColumnsOrDefer();
    }
  }
}

class ConfirmArchiveModal extends Modal {
  private readonly cfg: {
    days: number;
    candidates: BoardCard[];
    onConfirm: () => Promise<void>;
  };

  constructor(
    app: VaultBoardView["app"],
    cfg: { days: number; candidates: BoardCard[]; onConfirm: () => Promise<void> },
  ) {
    super(app);
    this.cfg = cfg;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    const count = this.cfg.candidates.length;
    new Setting(contentEl).setName("Archive old Done cards").setHeading();
    contentEl.createEl("p", {
      text: `Move ${count} ${count === 1 ? "card" : "cards"} completed more than ${this.cfg.days} days ago into ## Archive? You can undo right after.`,
    });

    const list = contentEl.createEl("ul", { cls: "vb-archive-preview" });
    const sample = this.cfg.candidates.slice(0, 6);
    for (const card of sample) {
      const prefix = card.ticketId ? `${card.ticketId} · ` : "";
      const date = card.doneDate ? ` (${card.doneDate})` : "";
      list.createEl("li", { text: `${prefix}${card.title}${date}` });
    }
    if (count > sample.length) {
      list.createEl("li", { text: `…and ${count - sample.length} more` });
    }

    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("Cancel").onClick(() => this.close()),
      )
      .addButton((btn) =>
        btn
          .setButtonText(`Archive ${count} ${count === 1 ? "card" : "cards"}`)
          .setCta()
          .onClick(() => {
            btn.setDisabled(true);
            void this.cfg.onConfirm().finally(() => this.close());
          }),
      );
  }
}
