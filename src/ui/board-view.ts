import {
  Notice,
  Platform,
  TAbstractFile,
  TFile,
  TextFileView,
  setIcon,
  type WorkspaceLeaf,
} from "obsidian";
import {
  applyColumnMoveToCard,
  extractTagsAndCleanText,
  formatCardLine,
  formatLocalDate,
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
  cardMatchesFilters,
  collectTags,
  collectTracks,
  hasActiveFilters,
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
}

interface DragPayload {
  cardUid: string;
  fromColId: string;
}

export class VaultBoardView extends TextFileView {
  private readonly host: BoardViewHost;
  private board: ParsedBoard | null = null;
  private rawFallback = "";
  private lastSavedText: string | null = null;
  private saveQueue: Promise<void> = Promise.resolve();
  private loadedFilePath: string | null = null;

  private filters: BoardFilterState = { query: "", tag: "", track: "" };
  private compact: boolean;
  private hideDone = false;
  private quickAddColId: string | null = null;
  private quickAddDraft = "";

  private dragPayload: DragPayload | null = null;
  private isDragging = false;
  private pendingColumnsRender = false;

  /** Keyed strictly by resolved vault `noteFile.path` (handles both full & short wikilinks). */
  private summaryCache = new Map<string, CardSummary>();
  private pendingSummaryFiles = new Set<TFile>();
  private refreshTimer: number | null = null;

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

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("vb-root");
    this.buildShell();

    // Global dragend safeguard so detaching a dragged card never leaves isDragging wedged
    this.registerDomEvent(window, "dragend", () => {
      if (this.isDragging || this.dragPayload !== null) {
        this.resetDragState();
      }
    });

    const isRelevantNote = (file: TFile): boolean => {
      if (!this.board || !this.file || file.extension.toLowerCase() !== "md") return false;
      const folder = resolveCardsFolder(
        this.board,
        this.file,
        this.host.getSettings().defaultCardsFolder,
      );
      if (file.path.startsWith(`${folder}/`)) return true;
      if (this.summaryCache.has(file.path)) return true;
      for (const col of this.board.columns) {
        for (const card of col.cards) {
          if (!card.notePath) continue;
          if (resolveCardNoteFile(this.app, card, this.file)?.path === file.path) {
            return true;
          }
        }
      }
      return false;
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
          this.loadedFilePath = this.file.path;
          this.syncToolbar();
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
    this.pendingSummaryFiles.clear();
    this.summaryCache.clear();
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

    if (clear || fileChanged) {
      this.loadedFilePath = currentPath;
      this.filters = { query: "", tag: "", track: "" };
      this.quickAddColId = null;
      this.quickAddDraft = "";
      this.summaryCache.clear();
      this.resetDragState(false);
      if (this.searchInput) this.searchInput.value = "";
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
    this.summaryCache.clear();
    this.pendingSummaryFiles.clear();
    this.quickAddColId = null;
    this.quickAddDraft = "";
    this.resetDragState(false);
    if (this.boardEl) this.boardEl.empty();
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
    const active = document.activeElement;
    return Boolean(active && this.boardEl?.contains(active) && active.closest(".vb-qa-box"));
  }

  private renderColumnsOrDefer(): void {
    if (this.isDragging || this.hasActiveQuickAddDraft()) {
      this.pendingColumnsRender = true;
      return;
    }
    this.pendingColumnsRender = false;
    this.renderColumnsOnly();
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
  ): Promise<LiveCardContext | null> {
    const ctx = this.resolveLiveCard(locator);
    if (!ctx) return null;

    const result = mutator(ctx);
    if (result === false) return ctx;

    // Update rawLine immediately on dirty cards so locator matches cleanly
    if (ctx.card.dirty) {
      ctx.card.rawLine = formatCardLine(ctx.card);
      ctx.card.dirty = false;
    }

    await this.commitBoardSave();
    this.syncToolbar();
    this.renderColumnsOrDefer();
    return ctx;
  }

  private buildShell(): void {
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
        placeholder: "Search ID, title, tag, note...",
        "aria-label": "Search cards",
      },
    });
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
    });
    this.searchClearBtn.addEventListener("click", () => {
      this.filters.query = "";
      if (this.searchInput) {
        this.searchInput.value = "";
        this.searchInput.focus();
      }
      this.updateFilterIndicators();
      this.renderColumnsOnly();
    });

    this.tagSelect = row2.createEl("select", {
      cls: "vb-filter-select",
      attr: { "aria-label": "Filter by tag" },
    });
    this.tagSelect.addEventListener("change", () => {
      this.filters.tag = this.tagSelect?.value ?? "";
      this.updateFilterIndicators();
      this.renderColumnsOnly();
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
    });

    this.counterEl = row2.createSpan({ cls: "vb-counter" });

    this.boardEl = this.contentEl.createDiv({ cls: "vb-board" });
    this.shellBuilt = true;
  }

  private syncToolbar(): void {
    if (this.titleEl) {
      this.titleEl.textContent = this.file ? this.file.basename : "VaultBoard";
    }
    if (this.pathEl) {
      this.pathEl.textContent = this.file ? this.file.path : "";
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

  private renderColumnsOnly(): void {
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
      return;
    }

    let totalVisiblePool = 0;
    let shownCount = 0;
    let hiddenDoneCount = 0;
    const filtering = hasActiveFilters(this.filters);

    for (const col of this.board.columns) {
      const ticketCardsCount = col.cards.filter((c) => !c.isRuleOrNote).length;
      if (this.hideDone && col.category === "done") {
        hiddenDoneCount += ticketCardsCount;
        continue;
      }

      const matching = col.cards.filter((c) => cardMatchesFilters(c, this.filters));
      totalVisiblePool += ticketCardsCount;
      shownCount += matching.filter((c) => !c.isRuleOrNote).length;

      const colEl = boardEl.createDiv({
        cls: "vb-col",
        attr: { "data-cat": col.category, "data-col-id": col.id },
      });

      colEl.createDiv({ cls: "vb-col-accent" });

      const head = colEl.createDiv({ cls: "vb-col-head" });
      const headLeft = head.createDiv({ cls: "vb-col-head-left" });
      headLeft.createEl("h2", {
        cls: "vb-col-name",
        text: col.title,
        attr: col.subtitle ? { title: `${col.title} (${col.subtitle})` } : undefined,
      });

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
      headLeft.createSpan({
        cls: `vb-col-wip${wipState}`,
        text: wipLabel,
        attr:
          col.wipLimit !== null
            ? { title: `Soft WIP limit: ${col.wipLimit}` }
            : undefined,
      });

      const addBtn = head.createEl("button", {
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
          this.renderCard(colEl, listEl, col, card);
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
        // Recompute right at submission so concurrent external edits never produce duplicate IDs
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

        targetCol.cards.unshift(newCard);
        await this.commitBoardSave();

        this.quickAddColId = null;
        this.quickAddDraft = "";
        this.pendingColumnsRender = false;
        this.syncToolbar();
        this.renderColumnsOnly();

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
    const folder = resolveCardsFolder(
      this.board,
      this.file,
      this.host.getSettings().defaultCardsFolder,
    );
    const existingNames = listExistingCardNoteNames(this.app, folder);
    return nextTicketId(this.board, existingNames);
  }

  private renderCard(
    colEl: HTMLElement,
    listEl: HTMLElement,
    col: BoardColumn,
    card: BoardCard,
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
      attr: { "data-card-uid": card.uid },
    });

    const openModal = (evt?: Event) => {
      if (this.isDragging) return;
      if (evt) evt.stopPropagation();
      if (!this.board || !this.file) return;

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
        mutateBoard: (loc, mutator) => this.mutateBoardForCard(loc, mutator),
        onSummaryUpdated: (updated) => {
          this.summaryCache.set(updated.notePath, updated);
          this.renderColumnsOrDefer();
        },
        onCardRemoved: async (loc) => {
          const hit = this.resolveLiveCard(loc);
          if (!hit) return false;
          hit.column.cards.splice(hit.index, 1);
          await this.commitBoardSave();
          this.syncToolbar();
          this.renderColumnsOrDefer();
          new Notice("Removed card from board (linked note kept if present).");
          return true;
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
        // Clear drag state immediately because re-render may detach source card before dragend fires
        this.resetDragState(false);
        void this.moveCardRelative(payload, col.id, card.uid, insertBefore);
      });
    }

    cardEl.addEventListener("click", () => openModal());

    // Row 1: bold ID pill + optional [track] + Approved chip / linked note dot
    if (!card.isRuleOrNote && card.ticketId) {
      const head = cardEl.createDiv({ cls: "vb-card-head" });
      const idGroup = head.createDiv({ cls: "vb-id-group" });

      const idBtn = idGroup.createEl("button", {
        cls: "vb-id-pill",
        type: "button",
        text: card.ticketId,
      });
      idBtn.addEventListener("click", (e) => openModal(e));

      if (card.track) {
        idGroup.createSpan({ cls: "vb-track-mini", text: `[${card.track}]` });
      }

      const rightBadges = head.createDiv({ cls: "vb-head-badges" });
      if (summary?.review && /\bapproved?\b/i.test(summary.review)) {
        rightBadges.createSpan({
          cls: "vb-review-chip",
          text: "Approved",
          attr: { title: summary.review },
        });
      }
      if (card.notePath) {
        const dot = rightBadges.createSpan({
          cls: "vb-note-dot",
          attr: { title: `Linked note: ${card.notePath}` },
        });
        setIcon(dot, "file-text");
      }
    }

    // Row 2: title (clamped to 2 lines; 1 line in compact mode)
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

    if (card.inlineNote) {
      const noteLine = cardEl.createEl("p", { cls: "vb-card-note-line" });
      appendInlineCardText(noteLine, card.inlineNote);
    }

    // Row 3: tags + metadata counters
    const hasMeta =
      Boolean(summary?.version) ||
      Boolean(card.dueNote) ||
      (summary !== undefined && summary.checklistTotal > 0) ||
      (summary !== undefined && summary.commentCount > 0) ||
      Boolean(card.doneDate && col.category === "done");

    if (card.tags.length > 0 || hasMeta) {
      const foot = cardEl.createDiv({ cls: "vb-card-foot" });
      if (card.tags.length > 0) {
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
        if (card.dueNote) {
          meta.createSpan({
            cls: "vb-due-pill",
            text: `due ${card.dueNote}`,
          });
        } else if (card.doneDate && col.category === "done" && !this.compact) {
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

  private async moveCardRelative(
    payload: DragPayload,
    toColId: string,
    anchorUid: string | null,
    insertBefore: boolean,
  ): Promise<void> {
    if (!this.board) return;
    const movedResult = relocateCardInBoard(
      this.board,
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

    const { moved, toCol, crossColumn } = movedResult;
    applyColumnMoveToCard(moved, toCol.category, this.host.getSettings().stampDoneDate);

    try {
      await this.commitBoardSave();
      this.renderColumnsOrDefer();
    } catch (err) {
      new Notice(`Could not save card move: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    if (crossColumn) {
      const activeCount = toCol.cards.filter((c) => !c.isRuleOrNote).length;
      if (toCol.wipLimit !== null && activeCount > toCol.wipLimit) {
        new Notice(`${toCol.title} is now at ${activeCount}/${toCol.wipLimit} (soft WIP limit).`);
      }
      if (moved.notePath && this.file) {
        void this.syncLinkedNoteStatus(moved, toCol.title);
      }
    }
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

  /** Serializes board saves so overlapping mutations never confuse `lastSavedText` echo checks. */
  private commitBoardSave(): Promise<void> {
    const run = this.saveQueue.then(
      async () => {
        if (!this.board) return;
        const serialized = serializeBoardMarkdown(this.board);
        this.data = serialized;
        this.rawFallback = serialized;
        this.lastSavedText = serialized;
        await this.save(false);
      },
      async () => {
        if (!this.board) return;
        const serialized = serializeBoardMarkdown(this.board);
        this.data = serialized;
        this.rawFallback = serialized;
        this.lastSavedText = serialized;
        await this.save(false);
      },
    );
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
    for (const col of this.board.columns) {
      for (const card of col.cards) {
        if (!card.notePath) continue;
        const noteFile = resolveCardNoteFile(this.app, card, this.file);
        if (!noteFile || seenPaths.has(noteFile.path)) continue;
        seenPaths.add(noteFile.path);

        // Capture mtime before awaiting read so we never tag stale text with a newer mtime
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
