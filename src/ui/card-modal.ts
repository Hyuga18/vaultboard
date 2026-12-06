import { Component, Modal, Notice, TFile, setIcon, type App } from "obsidian";
import {
  applyColumnMoveToCard,
  extractTagsAndCleanText,
  formatLocalDate,
  linkCardToNote,
  mergeTagsUnique,
  normalizeTagList,
} from "../parser/board-md";
import {
  addChecklistItem,
  appendComment,
  deleteChecklistItem,
  deleteComment,
  findMatchingChecklistItem,
  findMatchingComment,
  findSection,
  findSectionByHeading,
  findSections,
  getChecklistItems,
  getComments,
  getFrontmatterValue,
  getSectionBodyText,
  isMultiLineFrontmatterField,
  parseCardNote,
  serializeCardNote,
  setCustomFrontmatterField,
  setFrontmatterField,
  setFrontmatterTags,
  setSectionBody,
  setSectionBodyByHeading,
  summarizeCardNote,
  toggleChecklistItem,
  updateChecklistItem,
  updateComment,
  updateNoteHeadingTitle,
} from "../parser/card-note";
import {
  collectTags,
  resolveDevFields,
  resolvePrUrl,
  resolveTagPaletteKey,
  slugifyColumnStatus,
  type CardLocator,
  type DevFieldSpec,
} from "../state/numbering";
import type {
  BoardCard,
  BoardColumn,
  CardComment,
  CardSummary,
  ChecklistItem,
  ColumnCategory,
  ParsedBoard,
  ParsedCardNote,
  VaultBoardPluginSettings,
} from "../types";
import {
  appendInlineCardText,
  attachImagePasteHandler,
  getOrCreateCardNote,
  plannedNotePathForCard,
  renderMarkdownInto,
  resolveCardNoteFile,
} from "./note-io";

type ModalTab = "all" | "overview" | "result" | "comments";
type EditableSectionKind = "description" | "result" | "checks";

type SectionTarget =
  | {
      mode: "kind";
      key: string;
      kind: EditableSectionKind;
      heading: string;
      defaultHeading: string;
    }
  | {
      mode: "heading";
      key: string;
      heading: string;
      occurrence: number;
    };

export interface LiveCardContext {
  board: ParsedBoard;
  column: BoardColumn;
  card: BoardCard;
  index: number;
}

export interface CardModalOptions {
  app: App;
  boardFile: TFile;
  initialLocator: CardLocator;
  getSettings: () => VaultBoardPluginSettings;
  resolveCard: (locator: CardLocator) => LiveCardContext | null;
  mutateBoard: (
    locator: CardLocator,
    mutator: (ctx: LiveCardContext) => boolean | void,
    undoLabel?: string,
  ) => Promise<LiveCardContext | null>;
  onCardMovedColumn?: (card: BoardCard, targetCategory: ColumnCategory) => void;
  onSummaryUpdated: (summary: CardSummary) => void;
  onCardRemoved: (locator: CardLocator) => Promise<boolean>;
  onAfterClose?: (lastUid?: string) => void;
}

interface CommentIdentity {
  timestamp: string;
  author: string;
  body: string;
  startLine: number;
}

interface ChecklistIdentity {
  sectionHeading: string;
  lineIndex: number;
  text: string;
  checked: boolean;
}

let modalSeq = 0;

function sameCommentId(
  a: CommentIdentity,
  b: Pick<CardComment, "timestamp" | "author" | "body" | "startLine">,
): boolean {
  return (
    a.timestamp === b.timestamp &&
    a.author === b.author &&
    a.body === b.body &&
    a.startLine === b.startLine
  );
}

function sameChecklistId(
  a: ChecklistIdentity,
  b: Pick<ChecklistItem, "sectionHeading" | "lineIndex" | "text">,
): boolean {
  return (
    a.sectionHeading === b.sectionHeading &&
    a.lineIndex === b.lineIndex &&
    a.text === b.text
  );
}

function locatorFromCard(card: BoardCard): CardLocator {
  return {
    uid: card.uid,
    ticketId: card.ticketId,
    notePath: card.notePath,
    rawLine: card.rawLine,
  };
}

export class CardDetailModal extends Modal {
  private readonly opts: CardModalOptions;
  private readonly idPrefix: string;
  private locator: CardLocator;

  private noteFile: TFile | null = null;
  private note: ParsedCardNote | null = null;
  private activeTab: ModalTab = "all";

  private editingTitle = false;
  private titleExpanded = false;
  private titleDraft = "";

  private editingSection: SectionTarget | null = null;
  private editingDraft = "";
  private editingOriginal = "";
  private confirmOverwriteSection = false;

  private editingChecklist: ChecklistIdentity | null = null;
  private editingChecklistDraft = "";
  private pendingDeleteChecklist: ChecklistIdentity | null = null;

  private editingComment: CommentIdentity | null = null;
  private editingCommentDraft = "";
  private pendingDeleteComment: CommentIdentity | null = null;
  private confirmRemoveCard = false;

  /** Tracks user's explicit expand/collapse state for the Development rail group. */
  private devGroupOpen: boolean | null = null;

  private closed = false;
  private forceClosing = false;
  private writeQueue: Promise<void> = Promise.resolve();
  private ensureNotePromise: Promise<TFile> | null = null;
  private postingComment = false;
  private copyTimers: number[] = [];

  private lifecycleComponent = new Component();
  private bodyRenderComponent: Component | null = null;

  private discardBarEl: HTMLElement | null = null;
  private crumbEl: HTMLElement | null = null;
  private idPillEl: HTMLElement | null = null;
  private copyIdBtn: HTMLButtonElement | null = null;
  private titleHostEl: HTMLElement | null = null;
  private titleTa: HTMLTextAreaElement | null = null;
  private tabsEl: HTMLElement | null = null;
  private scrollEl: HTMLElement | null = null;
  private composerTa: HTMLTextAreaElement | null = null;
  private composerBtn: HTMLButtonElement | null = null;
  private railEl: HTMLElement | null = null;
  private tagDraftInput: HTMLInputElement | null = null;
  private railInputs = new Map<
    string,
    { el: HTMLInputElement; committed: string; saving: boolean }
  >();

  constructor(opts: CardModalOptions) {
    super(opts.app);
    modalSeq += 1;
    this.idPrefix = `vb-m${modalSeq}`;
    this.opts = opts;
    this.locator = { ...opts.initialLocator };
  }

  private liveContext(): LiveCardContext | null {
    const ctx = this.opts.resolveCard(this.locator);
    if (ctx) {
      this.locator = locatorFromCard(ctx.card);
    }
    return ctx;
  }

  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async onOpen(): Promise<void> {
    this.closed = false;
    this.lifecycleComponent = new Component();
    this.lifecycleComponent.load();
    this.containerEl.addClass("vb-modal-container");
    this.modalEl.addClass("vb-modal");
    // The header has its own close button; drop Obsidian's built-in one so only one X shows.
    // Obsidian 1.15+ renders it as .modal-header-button; older versions use .modal-close-button.
    this.modalEl
      .querySelectorAll(".modal-header-button, .modal-close-button")
      .forEach((el) => el.remove());
    this.contentEl.empty();
    this.contentEl.addClass("vb-dialog");

    const ctx = this.liveContext();
    if (!ctx) {
      new Notice("This card is no longer on the board.");
      this.forceClosing = true;
      this.close();
      return;
    }

    this.noteFile = resolveCardNoteFile(this.app, ctx.card, this.opts.boardFile);
    if (this.noteFile) {
      try {
        const md = await this.app.vault.read(this.noteFile);
        if (this.closed) return;
        this.note = parseCardNote(md);
      } catch (err) {
        if (this.closed) return;
        new Notice(
          `Could not read linked note: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (this.closed) return;

    this.buildShell(ctx.card);
    this.renderHeaderMeta();
    this.renderTitleArea();
    this.renderTabs();
    this.renderScrollBody();
    this.renderRail();

    this.lifecycleComponent.registerDomEvent(this.contentEl.win, "resize", () => {
      if (this.editingTitle) {
        this.autoGrowTitle();
      } else {
        this.updateTitleClampButton();
      }
    });
  }

  close(): void {
    if (!this.forceClosing && this.hasUnsavedDraft()) {
      this.showDiscardBar();
      return;
    }
    super.close();
  }

  onClose(): void {
    this.closed = true;
    for (const t of this.copyTimers) window.clearTimeout(t);
    this.copyTimers = [];
    this.bodyRenderComponent?.unload();
    this.bodyRenderComponent = null;
    this.lifecycleComponent.unload();
    this.railInputs.clear();
    this.tagDraftInput = null;
    this.contentEl.empty();
    this.opts.onAfterClose?.(this.locator.uid);
  }

  private hasUnsavedDraft(): boolean {
    if (this.editingTitle) {
      const ctx = this.liveContext();
      const normalized = this.titleDraft.replace(/[\r\n]+/g, " ").trim();
      if (ctx && normalized !== ctx.card.title) return true;
    }
    if (this.editingSection !== null && this.editingDraft !== this.editingOriginal) {
      return true;
    }
    if (
      this.editingChecklist !== null &&
      this.editingChecklistDraft.trim() !== this.editingChecklist.text.trim()
    ) {
      return true;
    }
    if (
      this.editingComment !== null &&
      this.editingCommentDraft !== this.editingComment.body
    ) {
      return true;
    }
    if (this.composerTa && this.composerTa.value.trim().length > 0) {
      return true;
    }
    if (this.tagDraftInput && this.tagDraftInput.value.trim().length > 0) {
      return true;
    }
    for (const entry of this.railInputs.values()) {
      if (!entry.saving && entry.el.value.trim() !== entry.committed.trim()) return true;
    }
    return false;
  }

  private showDiscardBar(): void {
    if (!this.discardBarEl) return;
    this.discardBarEl.hidden = false;
    const keepBtn = this.discardBarEl.querySelector<HTMLButtonElement>(".vb-keep-btn");
    keepBtn?.focus();
  }

  private hideDiscardBar(): void {
    if (this.discardBarEl) this.discardBarEl.hidden = true;
  }

  private buildShell(initialCard: BoardCard): void {
    const head = this.contentEl.createDiv({ cls: "vb-d-head" });
    const headLeft = head.createDiv({ cls: "vb-d-head-left" });
    this.idPillEl = headLeft.createSpan({
      cls: `vb-id-pill${initialCard.done ? " is-done" : ""}`,
      text: initialCard.ticketId ?? "Note",
    });

    if (initialCard.ticketId) {
      this.copyIdBtn = headLeft.createEl("button", {
        cls: "vb-icon-tiny vb-copy-id-btn",
        type: "button",
        attr: {
          "aria-label": `Copy ticket ID ${initialCard.ticketId}`,
          title: `Copy ${initialCard.ticketId}`,
        },
      });
      setIcon(this.copyIdBtn, "copy");
      this.copyIdBtn.addEventListener("click", () => {
        const id = this.liveContext()?.card.ticketId ?? this.locator.ticketId;
        if (id && this.copyIdBtn) void this.copyWithFeedback(id, this.copyIdBtn, `Copied ${id}`);
      });
    }

    this.crumbEl = headLeft.createSpan({ cls: "vb-d-crumb" });

    const headRight = head.createDiv({ cls: "vb-d-head-right" });
    const closeBtn = headRight.createEl("button", {
      cls: "vb-btn vb-btn-ghost vb-icon-btn",
      type: "button",
      attr: { "aria-label": "Close card details" },
    });
    setIcon(closeBtn, "x");
    closeBtn.addEventListener("click", () => this.close());

    // Inline unsaved-changes guard bar (safe across desktop + iOS/Android)
    this.discardBarEl = this.contentEl.createDiv({
      cls: "vb-discard-bar",
      attr: { role: "alert" },
    });
    this.discardBarEl.hidden = true;
    this.discardBarEl.createSpan({
      text: "You have unsaved edits or a comment draft.",
    });
    const discardActions = this.discardBarEl.createDiv({ cls: "vb-discard-actions" });
    const keepBtn = discardActions.createEl("button", {
      cls: "vb-btn vb-keep-btn",
      type: "button",
      text: "Keep editing",
    });
    keepBtn.addEventListener("click", () => this.hideDiscardBar());
    const discardBtn = discardActions.createEl("button", {
      cls: "vb-btn vb-btn-danger",
      type: "button",
      text: "Discard & close",
    });
    discardBtn.addEventListener("click", () => {
      this.forceClosing = true;
      this.close();
    });

    const body = this.contentEl.createDiv({ cls: "vb-d-body" });
    const left = body.createDiv({ cls: "vb-d-left" });

    const leftTop = left.createDiv({ cls: "vb-d-left-top" });
    this.titleHostEl = leftTop.createDiv({ cls: "vb-d-title-wrap" });

    this.tabsEl = leftTop.createDiv({
      cls: "vb-tabs",
      attr: { role: "tablist", "aria-label": "Card detail sections" },
    });

    this.scrollEl = left.createDiv({
      cls: "vb-d-scroll",
      attr: { id: `${this.idPrefix}-panel`, role: "tabpanel" },
    });

    if (initialCard.ticketId) {
      const composer = left.createDiv({ cls: "vb-composer" });
      this.composerTa = composer.createEl("textarea", {
        attr: {
          rows: "2",
          "aria-label": "Add feedback or comment",
          placeholder: "Add comment or paste a screenshot (Ctrl/⌘+Enter to post)",
        },
      });
      this.composerTa.addEventListener("input", () => {
        if (this.discardBarEl && !this.discardBarEl.hidden && !this.hasUnsavedDraft()) {
          this.hideDiscardBar();
        }
      });
      this.composerTa.addEventListener("keydown", (evt) => {
        if ((evt.metaKey || evt.ctrlKey) && evt.key === "Enter") {
          evt.preventDefault();
          void this.handlePostComment();
        }
      });
      attachImagePasteHandler(
        this.app,
        this.composerTa,
        () => this.attachmentSourcePath(),
        () => {
          if (this.discardBarEl && !this.discardBarEl.hidden && !this.hasUnsavedDraft()) {
            this.hideDiscardBar();
          }
        },
      );

      this.composerBtn = composer.createEl("button", {
        cls: "vb-btn vb-btn-primary",
        type: "button",
      });
      const sendIcon = this.composerBtn.createSpan({ cls: "vb-icon" });
      setIcon(sendIcon, "send");
      this.composerBtn.createSpan({ text: "Comment" });
      this.composerBtn.addEventListener("click", () => {
        void this.handlePostComment();
      });
    }

    this.railEl = body.createDiv({ cls: "vb-d-rail" });
  }

  private async copyWithFeedback(
    value: string,
    buttonEl: HTMLButtonElement,
    noticeText: string,
  ): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      if (this.closed) return;
      new Notice(noticeText);
      if (!buttonEl.isConnected) return;
      buttonEl.empty();
      setIcon(buttonEl, "check");
      buttonEl.addClass("is-copied");
      const timer = window.setTimeout(() => {
        this.copyTimers = this.copyTimers.filter((id) => id !== timer);
        if (this.closed || !buttonEl.isConnected) return;
        buttonEl.empty();
        setIcon(buttonEl, "copy");
        buttonEl.removeClass("is-copied");
      }, 1400);
      this.copyTimers.push(timer);
    } catch {
      new Notice("Could not copy to clipboard.");
    }
  }

  /** Renders the 16px title: formatted inline code + 2-line clamp at rest, raw textarea when editing. */
  private renderTitleArea(): void {
    const host = this.titleHostEl;
    if (!host || this.closed) return;
    host.empty();
    this.titleTa = null;

    const card = this.liveContext()?.card;
    const titleText = card?.title ?? "";

    if (!this.editingTitle) {
      const btn = host.createEl("button", {
        cls: `vb-d-title-view${this.titleExpanded ? " is-expanded" : ""}`,
        type: "button",
        attr: { "aria-label": "Edit card title", title: "Click to edit title" },
      });
      const span = btn.createSpan({ cls: "vb-d-title-text" });
      if (titleText) {
        appendInlineCardText(span, titleText);
      } else {
        span.addClass("vb-untitled");
        span.textContent = "Untitled card — click to add title";
      }
      btn.addEventListener("click", () => {
        this.editingTitle = true;
        this.titleDraft = titleText;
        this.renderTitleArea();
      });

      const toggleBtn = host.createEl("button", {
        cls: "vb-title-toggle",
        type: "button",
        text: this.titleExpanded ? "Show less" : "Show more",
      });
      toggleBtn.hidden = !this.titleExpanded;
      toggleBtn.addEventListener("click", () => {
        this.titleExpanded = !this.titleExpanded;
        this.renderTitleArea();
      });

      requestAnimationFrame(() => this.updateTitleClampButton());
      return;
    }

    this.titleTa = host.createEl("textarea", {
      cls: "vb-d-title",
      attr: {
        rows: "1",
        "aria-label": "Card title",
        placeholder: "Card title...",
      },
    });
    this.titleTa.value = this.titleDraft;
    this.titleTa.addEventListener("input", () => {
      this.titleDraft = this.titleTa?.value ?? "";
      this.autoGrowTitle();
    });
    this.titleTa.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter" && !evt.shiftKey) {
        evt.preventDefault();
        this.titleTa?.blur();
      } else if (evt.key === "Escape") {
        evt.preventDefault();
        evt.stopPropagation();
        this.editingTitle = false;
        this.titleDraft = "";
        this.hideDiscardBar();
        this.renderTitleArea();
      }
    });
    this.titleTa.addEventListener("blur", () => {
      void this.commitTitleChange();
    });
    requestAnimationFrame(() => {
      if (!this.titleTa || this.closed) return;
      this.autoGrowTitle();
      this.titleTa.focus();
      const end = this.titleTa.value.length;
      this.titleTa.setSelectionRange(end, end);
    });
  }

  private updateTitleClampButton(): void {
    const host = this.titleHostEl;
    if (!host || this.editingTitle || this.closed) return;
    const textEl = host.querySelector<HTMLElement>(".vb-d-title-text");
    const toggleBtn = host.querySelector<HTMLButtonElement>(".vb-title-toggle");
    if (!textEl || !toggleBtn) return;
    if (this.titleExpanded) {
      toggleBtn.hidden = false;
      return;
    }
    toggleBtn.hidden = textEl.scrollHeight <= textEl.clientHeight + 1;
  }

  private autoGrowTitle(): void {
    const ta = this.titleTa;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.max(32, ta.scrollHeight)}px`;
  }

  private renderHeaderMeta(): void {
    const ctx = this.liveContext();
    const card = ctx?.card;
    const ticketId = card?.ticketId ?? this.locator.ticketId;
    if (this.idPillEl) {
      this.idPillEl.textContent = ticketId ?? "Note";
      this.idPillEl.toggleClass("is-done", Boolean(card?.done));
    }
    if (this.copyIdBtn && ticketId) {
      this.copyIdBtn.setAttribute("aria-label", `Copy ticket ID ${ticketId}`);
      this.copyIdBtn.setAttribute("title", `Copy ${ticketId}`);
    }
    if (this.crumbEl) {
      this.crumbEl.textContent = this.opts.boardFile.basename;
    }
  }

  private renderTabs(): void {
    const tabsEl = this.tabsEl;
    if (!tabsEl) return;
    tabsEl.empty();

    if (!this.locator.ticketId) {
      tabsEl.hidden = true;
      return;
    }
    tabsEl.hidden = false;

    const commentCount = this.note ? getComments(this.note).length : 0;
    const defs: Array<{ id: ModalTab; label: string }> = [
      { id: "all", label: "All" },
      { id: "overview", label: "Overview" },
      { id: "result", label: "Result & checks" },
      { id: "comments", label: commentCount > 0 ? `Comments (${commentCount})` : "Comments" },
    ];

    for (let idx = 0; idx < defs.length; idx += 1) {
      const def = defs[idx];
      const selected = this.activeTab === def.id;
      const tabId = `${this.idPrefix}-tab-${def.id}`;
      const btn = tabsEl.createEl("button", {
        cls: `vb-tab${selected ? " is-active" : ""}`,
        type: "button",
        text: def.label,
        attr: {
          id: tabId,
          role: "tab",
          tabindex: selected ? "0" : "-1",
          "aria-selected": String(selected),
          "aria-controls": `${this.idPrefix}-panel`,
        },
      });
      if (selected && this.scrollEl) {
        this.scrollEl.setAttribute("aria-labelledby", tabId);
      }
      btn.addEventListener("click", () => {
        this.activeTab = def.id;
        this.renderTabs();
        this.renderScrollBody();
      });
      btn.addEventListener("keydown", (evt) => {
        if (evt.key !== "ArrowRight" && evt.key !== "ArrowLeft") return;
        evt.preventDefault();
        const nextIdx =
          evt.key === "ArrowRight"
            ? (idx + 1) % defs.length
            : (idx - 1 + defs.length) % defs.length;
        this.activeTab = defs[nextIdx].id;
        this.renderTabs();
        this.renderScrollBody();
        const nextBtn = this.tabsEl?.querySelector<HTMLButtonElement>(
          `#${this.idPrefix}-tab-${defs[nextIdx].id}`,
        );
        nextBtn?.focus();
      });
    }
  }

  private sourcePath(): string {
    return this.noteFile?.path ?? this.opts.boardFile.path;
  }

  /** Uses planned card note path for pasted attachments even before lazy note creation. */
  private attachmentSourcePath(): string {
    if (this.noteFile) return this.noteFile.path;
    const ctx = this.liveContext();
    if (!ctx) return this.opts.boardFile.path;
    const planned = plannedNotePathForCard(
      ctx.board,
      this.opts.boardFile,
      ctx.card,
      this.opts.getSettings().defaultCardsFolder,
    );
    return planned ? `${planned}.md` : this.opts.boardFile.path;
  }

  private resetBodyRenderComponent(): Component {
    this.bodyRenderComponent?.unload();
    const next = new Component();
    next.load();
    this.bodyRenderComponent = next;
    return next;
  }

  private computeSectionOccurrences(): Map<ParsedCardNote["sections"][number], number> {
    const map = new Map<ParsedCardNote["sections"][number], number>();
    if (!this.note) return map;
    const seen = new Map<string, number>();
    for (const sec of this.note.sections) {
      const count = seen.get(sec.heading) ?? 0;
      map.set(sec, count);
      seen.set(sec.heading, count + 1);
    }
    return map;
  }

  private renderScrollBody(focusOpts?: {
    commentDelete?: CommentIdentity;
    checklistDelete?: ChecklistIdentity;
  }): void {
    const container = this.scrollEl;
    if (!container || this.closed) return;
    const prevScroll = container.scrollTop;
    const bodyComp = this.resetBodyRenderComponent();
    container.empty();

    const ctx = this.liveContext();

    if (!this.locator.ticketId) {
      const block = container.createDiv({ cls: "vb-block" });
      block.createEl("p", {
        cls: "vb-md-empty",
        text: "Plain board row without a ticket ID. Edit the title, column, tags, or inline note directly.",
      });
      if (ctx?.card.title) {
        const preview = block.createDiv({ cls: "vb-md-render" });
        void renderMarkdownInto(
          this.app,
          preview,
          ctx.card.title,
          this.sourcePath(),
          bodyComp,
        );
      }
      return;
    }

    const occurrences = this.computeSectionOccurrences();
    const showOverview = this.activeTab === "all" || this.activeTab === "overview";
    const showResult = this.activeTab === "all" || this.activeTab === "result";
    const showComments = this.activeTab === "all" || this.activeTab === "comments";

    const descSections = this.note ? findSections(this.note, "description") : [];
    const descTarget: SectionTarget = {
      mode: "kind",
      key: "kind:description",
      kind: "description",
      heading: descSections[0]?.heading ?? "Description",
      defaultHeading: "Description",
    };
    const descText = getSectionBodyText(descSections[0]);
    const descActive = Boolean(descText) || this.editingSection?.key === descTarget.key;

    const resultSections = this.note ? findSections(this.note, "result") : [];
    const resultTarget: SectionTarget = {
      mode: "kind",
      key: "kind:result",
      kind: "result",
      heading: resultSections[0]?.heading ?? "Result",
      defaultHeading: "Result",
    };
    const resultText = getSectionBodyText(resultSections[0]);
    const resultActive = Boolean(resultText) || this.editingSection?.key === resultTarget.key;

    const checkSections = this.note ? findSections(this.note, "checks") : [];
    const checksTarget: SectionTarget = {
      mode: "kind",
      key: "kind:checks",
      kind: "checks",
      heading: checkSections[0]?.heading ?? "Checks",
      defaultHeading: "Checks",
    };
    const checksText = getSectionBodyText(checkSections[0]);
    const checksActive = Boolean(checksText) || this.editingSection?.key === checksTarget.key;
    const mergedResultChecksActive = resultActive || checksActive;

    // Compact row of + add pills for empty sections so Feedback & comments stays above the fold
    const quickAddDefs: Array<{ label: string; target: SectionTarget }> = [];
    if (showOverview && !descActive) {
      quickAddDefs.push({ label: "Description", target: descTarget });
    }
    if (showOverview && this.note) {
      for (const sec of this.note.sections) {
        if (sec.kind !== "other") continue;
        const occ = occurrences.get(sec) ?? 0;
        const key = `heading:${sec.heading}#${occ}`;
        if (!getSectionBodyText(sec) && this.editingSection?.key !== key) {
          quickAddDefs.push({
            label: sec.heading,
            target: { mode: "heading", key, heading: sec.heading, occurrence: occ },
          });
        }
      }
    }
    if (showResult && !mergedResultChecksActive) {
      quickAddDefs.push({ label: "Result", target: resultTarget });
      quickAddDefs.push({ label: "Checks", target: checksTarget });
    }
    if (quickAddDefs.length > 0) {
      const pillRow = container.createDiv({ cls: "vb-empty-pills" });
      for (const item of quickAddDefs) {
        const pill = pillRow.createEl("button", {
          cls: "vb-btn vb-empty-pill",
          type: "button",
        });
        const plus = pill.createSpan({ cls: "vb-icon" });
        setIcon(plus, "plus");
        pill.createSpan({ text: item.label });
        pill.addEventListener("click", () => {
          this.startEditingSection(item.target, "");
        });
      }
    }

    if (showOverview) {
      if (descActive) {
        this.renderEditableSectionBlock(
          container,
          bodyComp,
          descTarget,
          descText,
          "Add context, scope, or paste screenshots...",
        );
      }
      this.renderAdditionalEditableSections(
        container,
        bodyComp,
        descSections.slice(1),
        occurrences,
      );

      if (this.note) {
        const customSections = this.note.sections.filter((s) => s.kind === "other");
        this.renderAdditionalEditableSections(
          container,
          bodyComp,
          customSections,
          occurrences,
          "Custom section",
        );
      }

      this.renderChecklistBlock(container, bodyComp, focusOpts?.checklistDelete);
    }

    if (showResult) {
      if (mergedResultChecksActive) {
        this.renderMergedResultChecksBlock(container, bodyComp, {
          resultTarget,
          resultText,
          resultActive,
          checksTarget,
          checksText,
          checksActive,
        });
      }
      this.renderAdditionalEditableSections(
        container,
        bodyComp,
        resultSections.slice(1),
        occurrences,
        "Additional section",
      );
      this.renderAdditionalEditableSections(
        container,
        bodyComp,
        checkSections.slice(1),
        occurrences,
        "Additional section",
      );
    }

    if (showComments) {
      this.renderCommentsBlock(container, bodyComp, focusOpts?.commentDelete);
    }

    container.scrollTop = prevScroll;
  }

  /** Groups `## Result` and `## Checks` visually into one box while keeping separate H2s in Markdown. */
  private renderMergedResultChecksBlock(
    parent: HTMLElement,
    bodyComp: Component,
    cfg: {
      resultTarget: SectionTarget;
      resultText: string;
      resultActive: boolean;
      checksTarget: SectionTarget;
      checksText: string;
      checksActive: boolean;
    },
  ): void {
    const block = parent.createDiv({ cls: "vb-block vb-merged-block" });
    const head = block.createDiv({ cls: "vb-block-head" });
    head.createEl("h3", { cls: "vb-block-title", text: "Result & checks" });

    // Inline quick-add button in header when only one half is populated
    if (!cfg.resultActive || !cfg.checksActive) {
      const addTarget = !cfg.resultActive ? cfg.resultTarget : cfg.checksTarget;
      const addLabel = !cfg.resultActive ? "Add result" : "Add checks";
      const addHalfBtn = head.createEl("button", {
        cls: "vb-btn vb-btn-ghost vb-btn-xs",
        type: "button",
      });
      const icon = addHalfBtn.createSpan({ cls: "vb-icon" });
      setIcon(icon, "plus");
      addHalfBtn.createSpan({ text: addLabel });
      addHalfBtn.addEventListener("click", () => {
        this.startEditingSection(addTarget, "");
      });
    }

    if (cfg.resultActive) {
      this.renderSubSection(
        block,
        bodyComp,
        cfg.resultTarget,
        cfg.resultText,
        "Record what shipped, files changed, or paste screenshots...",
      );
    }

    if (cfg.checksActive) {
      const sub = this.renderSubSection(
        block,
        bodyComp,
        cfg.checksTarget,
        cfg.checksText,
        "Record tests, build output, browser checks, or review status...",
      );
      if (cfg.resultActive) sub.addClass("has-divider");
    }
  }

  private renderSubSection(
    parent: HTMLElement,
    bodyComp: Component,
    target: SectionTarget,
    currentText: string,
    emptyPlaceholder: string,
  ): HTMLElement {
    const sub = parent.createDiv({ cls: "vb-sub-block" });
    const head = sub.createDiv({ cls: "vb-sub-head" });
    head.createEl("h4", { cls: "vb-sub-title", text: target.heading });
    this.renderSectionEditorOrPreview(sub, head, bodyComp, target, currentText, emptyPlaceholder);
    return sub;
  }

  private renderAdditionalEditableSections(
    parent: HTMLElement,
    bodyComp: Component,
    sections: ParsedCardNote["sections"],
    occurrences: Map<ParsedCardNote["sections"][number], number>,
    badgeLabel = "Additional section",
  ): void {
    for (const sec of sections) {
      const body = getSectionBodyText(sec);
      const occ = occurrences.get(sec) ?? 0;
      const key = `heading:${sec.heading}#${occ}`;
      const isEditingThis = this.editingSection?.key === key;
      if (!body && !isEditingThis) continue;

      this.renderEditableSectionBlock(
        parent,
        bodyComp,
        { mode: "heading", key, heading: sec.heading, occurrence: occ },
        body,
        `Edit ${sec.heading}...`,
        badgeLabel,
      );
    }
  }

  private renderEditableSectionBlock(
    parent: HTMLElement,
    bodyComp: Component,
    target: SectionTarget,
    currentText: string,
    emptyPlaceholder: string,
    badgeLabel?: string,
  ): void {
    const block = parent.createDiv({ cls: "vb-block" });
    const head = block.createDiv({ cls: "vb-block-head" });
    const titleWrap = head.createDiv({ cls: "vb-block-title-wrap" });
    titleWrap.createEl("h3", { cls: "vb-block-title", text: target.heading });
    if (badgeLabel) {
      titleWrap.createSpan({ cls: "vb-block-hint", text: badgeLabel });
    }
    this.renderSectionEditorOrPreview(block, head, bodyComp, target, currentText, emptyPlaceholder);
  }

  private renderSectionEditorOrPreview(
    container: HTMLElement,
    head: HTMLElement,
    bodyComp: Component,
    target: SectionTarget,
    currentText: string,
    emptyPlaceholder: string,
  ): void {
    const isEditing = this.editingSection?.key === target.key;

    if (!isEditing) {
      const editBtn = head.createEl("button", {
        cls: "vb-btn vb-btn-ghost vb-btn-xs",
        type: "button",
      });
      const icon = editBtn.createSpan({ cls: "vb-icon" });
      setIcon(icon, "pencil");
      editBtn.createSpan({ text: currentText ? "Edit" : "Add" });
      editBtn.addEventListener("click", () => {
        this.startEditingSection(target, currentText);
      });

      if (currentText) {
        const mdEl = container.createDiv({ cls: "vb-md-render" });
        void renderMarkdownInto(this.app, mdEl, currentText, this.sourcePath(), bodyComp);
      }
      return;
    }

    const actions = head.createDiv({ cls: "vb-inline-actions" });
    const cancelBtn = actions.createEl("button", {
      cls: "vb-btn vb-btn-ghost vb-btn-xs",
      type: "button",
      text: "Cancel",
    });
    cancelBtn.addEventListener("click", () => {
      this.editingSection = null;
      this.editingDraft = "";
      this.editingOriginal = "";
      this.confirmOverwriteSection = false;
      this.hideDiscardBar();
      this.renderScrollBody();
    });

    const saveBtn = actions.createEl("button", {
      cls: this.confirmOverwriteSection
        ? "vb-btn vb-btn-danger vb-btn-xs"
        : "vb-btn vb-btn-primary vb-btn-xs",
      type: "button",
      text: this.confirmOverwriteSection ? "Overwrite anyway" : "Save",
    });
    saveBtn.addEventListener("click", () => {
      saveBtn.disabled = true;
      void this.saveEditingSection(target).finally(() => {
        saveBtn.disabled = false;
      });
    });

    const ta = container.createEl("textarea", {
      cls: "vb-edit-ta",
      attr: {
        rows: "5",
        "aria-label": `${target.heading} Markdown`,
        placeholder: emptyPlaceholder,
      },
    });
    ta.value = this.editingDraft;
    ta.addEventListener("input", () => {
      this.editingDraft = ta.value;
    });
    ta.addEventListener("keydown", (evt) => {
      if ((evt.metaKey || evt.ctrlKey) && evt.key === "Enter") {
        evt.preventDefault();
        if (!saveBtn.disabled) {
          saveBtn.disabled = true;
          void this.saveEditingSection(target).finally(() => {
            saveBtn.disabled = false;
          });
        }
      }
    });
    attachImagePasteHandler(this.app, ta, () => this.attachmentSourcePath(), (val) => {
      this.editingDraft = val;
    });
    requestAnimationFrame(() => ta.focus());
  }

  private startEditingSection(target: SectionTarget, currentText: string): void {
    if (this.editingSection !== null && this.editingDraft !== this.editingOriginal) {
      new Notice("Save or cancel your current section edit first.");
      return;
    }
    this.editingSection = target;
    this.editingOriginal = currentText;
    this.editingDraft = currentText;
    this.confirmOverwriteSection = false;
    this.renderScrollBody();
  }

  private async saveEditingSection(target: SectionTarget): Promise<void> {
    const draft = this.editingDraft;
    const expectedOriginal = this.editingOriginal;
    const force = this.confirmOverwriteSection;
    let conflicted = false;
    let missing = false;

    try {
      const saved = await this.runNoteMutation((latestNote) => {
        conflicted = false;
        missing = false;

        if (target.mode === "kind") {
          const latestBody = getSectionBodyText(findSection(latestNote, target.kind));
          if (!force && latestBody !== expectedOriginal) {
            conflicted = true;
            return false;
          }
          setSectionBody(latestNote, target.kind, target.heading || target.defaultHeading, draft);
          return true;
        }

        const hit = findSectionByHeading(latestNote, target.heading, target.occurrence);
        if (!hit) {
          missing = true;
          return false;
        }
        const latestBody = getSectionBodyText(hit.section);
        if (!force && latestBody !== expectedOriginal) {
          conflicted = true;
          return false;
        }
        return setSectionBodyByHeading(latestNote, target.heading, target.occurrence, draft);
      });

      if (missing) {
        new Notice(
          `Section "${target.heading}" was removed or renamed externally. Your draft is still open — copy it before clicking Cancel.`,
        );
        return;
      }

      if (conflicted) {
        this.confirmOverwriteSection = true;
        new Notice(
          "This section was modified externally. Click 'Overwrite anyway' to replace it, or Cancel to reload.",
        );
        if (!this.closed) this.renderScrollBody();
        return;
      }
      if (!saved || this.closed) return;

      this.editingSection = null;
      this.editingDraft = "";
      this.editingOriginal = "";
      this.confirmOverwriteSection = false;
      this.hideDiscardBar();
      this.renderHeaderMeta();
      this.renderScrollBody();
      this.renderRail();
    } catch (err) {
      new Notice(`Could not save section: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private renderChecklistBlock(
    parent: HTMLElement,
    bodyComp: Component,
    focusDeleteFor?: ChecklistIdentity,
  ): void {
    if (this.note && this.editingChecklist) {
      const resynced = findMatchingChecklistItem(this.note, this.editingChecklist);
      if (resynced) {
        this.editingChecklist = {
          sectionHeading: resynced.sectionHeading,
          lineIndex: resynced.lineIndex,
          text: resynced.text,
          checked: resynced.checked,
        };
      } else {
        this.editingChecklist = null;
        this.editingChecklistDraft = "";
        new Notice("The checklist item you were editing was changed or removed externally.");
      }
    }
    if (this.note && this.pendingDeleteChecklist) {
      const resynced = findMatchingChecklistItem(this.note, this.pendingDeleteChecklist);
      this.pendingDeleteChecklist = resynced
        ? {
            sectionHeading: resynced.sectionHeading,
            lineIndex: resynced.lineIndex,
            text: resynced.text,
            checked: resynced.checked,
          }
        : null;
    }

    const items = this.note ? getChecklistItems(this.note) : [];
    const doneCount = items.filter((i) => i.checked).length;

    const block = parent.createDiv({
      cls: `vb-block${items.length === 0 ? " vb-checklist-compact" : ""}`,
    });

    if (items.length > 0) {
      const head = block.createDiv({ cls: "vb-block-head" });
      head.createEl("h3", { cls: "vb-block-title", text: "Checklist & follow-ups" });
      head.createSpan({
        cls: "vb-block-count",
        text: `${doneCount}/${items.length}`,
      });

      const pct = Math.round((doneCount / items.length) * 100);
      const bar = block.createDiv({
        cls: "vb-bar",
        attr: {
          role: "progressbar",
          "aria-label": "Checklist progress",
          "aria-valuenow": String(pct),
          "aria-valuemin": "0",
          "aria-valuemax": "100",
        },
      });
      const fill = bar.createDiv();
      fill.style.width = `${pct}%`;

      const list = block.createEl("ul", { cls: "vb-checks" });
      for (const item of items) {
        const identity: ChecklistIdentity = {
          sectionHeading: item.sectionHeading,
          lineIndex: item.lineIndex,
          text: item.text,
          checked: item.checked,
        };
        const li = list.createEl("li", { cls: item.checked ? "is-done" : "" });
        const row = li.createDiv({ cls: "vb-check-row" });
        const cb = row.createEl("input", {
          type: "checkbox",
          attr: { "aria-label": item.text },
        });
        cb.checked = item.checked;
        cb.addEventListener("change", () => {
          cb.disabled = true;
          void this.handleToggleChecklist(identity).finally(() => {
            cb.disabled = false;
          });
        });

        const isEditing =
          this.editingChecklist !== null && sameChecklistId(this.editingChecklist, item);

        if (!isEditing) {
          const labelEl = row.createDiv({ cls: "vb-check-text vb-md-inline" });
          void renderMarkdownInto(this.app, labelEl, item.text, this.sourcePath(), bodyComp);

          const actions = row.createDiv({ cls: "vb-check-actions" });
          const editBtn = actions.createEl("button", {
            cls: "vb-icon-tiny",
            type: "button",
            attr: { "aria-label": "Edit checklist item", title: "Edit item" },
          });
          setIcon(editBtn, "pencil");
          editBtn.addEventListener("click", () => {
            if (
              this.editingChecklist !== null &&
              this.editingChecklistDraft.trim() !== this.editingChecklist.text.trim()
            ) {
              new Notice("Save or cancel your current checklist edit first.");
              return;
            }
            this.editingChecklist = identity;
            this.editingChecklistDraft = item.text;
            this.pendingDeleteChecklist = null;
            this.renderScrollBody();
          });

          const isConfirmDel =
            this.pendingDeleteChecklist !== null &&
            sameChecklistId(this.pendingDeleteChecklist, item);
          const delBtn = actions.createEl("button", {
            cls: isConfirmDel ? "vb-btn vb-btn-danger vb-btn-xs" : "vb-icon-tiny",
            type: "button",
            text: isConfirmDel ? "Delete?" : undefined,
            attr: {
              "aria-label": isConfirmDel
                ? "Confirm delete checklist item"
                : "Delete checklist item",
              title: item.subLines.length > 0 ? "Delete item and sub-bullets" : "Delete item",
            },
          });
          if (!isConfirmDel) setIcon(delBtn, "trash-2");
          delBtn.addEventListener("click", () => {
            if (this.editingChecklist !== null) {
              new Notice("Save or cancel your current checklist edit before deleting an item.");
              return;
            }
            if (!isConfirmDel) {
              this.pendingDeleteChecklist = identity;
              this.renderScrollBody({ checklistDelete: identity });
              return;
            }
            delBtn.disabled = true;
            void this.handleDeleteChecklistItem(identity).finally(() => {
              delBtn.disabled = false;
            });
          });
          if (isConfirmDel && focusDeleteFor && sameChecklistId(focusDeleteFor, item)) {
            requestAnimationFrame(() => delBtn.focus());
          }
        } else {
          const editWrap = row.createDiv({ cls: "vb-check-edit" });
          const editInput = editWrap.createEl("input", {
            type: "text",
            cls: "vb-check-edit-input",
            attr: { "aria-label": "Edit checklist item text" },
          });
          editInput.value = this.editingChecklistDraft;
          editInput.addEventListener("input", () => {
            this.editingChecklistDraft = editInput.value;
          });

          const saveBtn = editWrap.createEl("button", {
            cls: "vb-btn vb-btn-primary vb-btn-xs",
            type: "button",
            text: "Save",
          });
          const cancelBtn = editWrap.createEl("button", {
            cls: "vb-btn vb-btn-ghost vb-btn-xs",
            type: "button",
            text: "Cancel",
          });

          const cancel = () => {
            this.editingChecklist = null;
            this.editingChecklistDraft = "";
            this.hideDiscardBar();
            this.renderScrollBody();
          };
          const save = () => {
            if (saveBtn.disabled) return;
            saveBtn.disabled = true;
            void this.handleSaveEditedChecklistItem(identity).finally(() => {
              saveBtn.disabled = false;
            });
          };

          cancelBtn.addEventListener("click", cancel);
          saveBtn.addEventListener("click", save);
          editInput.addEventListener("keydown", (evt) => {
            if (evt.key === "Enter") {
              evt.preventDefault();
              save();
            } else if (evt.key === "Escape") {
              evt.preventDefault();
              evt.stopPropagation();
              cancel();
            }
          });
          requestAnimationFrame(() => {
            editInput.focus();
            editInput.select();
          });
        }

        if (item.subLines.length > 0) {
          const subEl = li.createDiv({ cls: "vb-check-sub vb-md-render" });
          void renderMarkdownInto(
            this.app,
            subEl,
            item.subLines.join("\n"),
            this.sourcePath(),
            bodyComp,
          ).then(() => {
            subEl.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((box) => {
              box.disabled = true;
              box.setAttribute("tabindex", "-1");
            });
          });
        }
      }
    }

    const form = block.createEl("form", {
      cls: `vb-add-check${items.length === 0 ? " is-flush" : ""}`,
    });
    const input = form.createEl("input", {
      type: "text",
      attr: {
        placeholder:
          items.length === 0
            ? "Add checklist or follow-up item..."
            : "Add follow-up or acceptance item...",
        "aria-label": "New checklist item",
      },
    });
    const addBtn = form.createEl("button", {
      cls: "vb-btn",
      type: "submit",
      text: "Add",
    });
    form.addEventListener("submit", (evt) => {
      evt.preventDefault();
      if (addBtn.disabled) return;
      const val = input.value.trim();
      if (!val) return;
      addBtn.disabled = true;
      input.disabled = true;
      void this.handleAddChecklistItem(val)
        .then((ok) => {
          if (ok) input.value = "";
        })
        .finally(() => {
          addBtn.disabled = false;
          input.disabled = false;
        });
    });
  }

  private async handleToggleChecklist(target: ChecklistIdentity): Promise<void> {
    try {
      let found = true;
      await this.runNoteMutation((latestNote) => {
        found = true;
        const match = findMatchingChecklistItem(latestNote, target);
        if (!match) {
          found = false;
          return false;
        }
        return toggleChecklistItem(latestNote, match.sectionIndex, match.lineIndex);
      });
      if (!found) {
        new Notice("Checklist item changed externally; reloaded latest note.");
      }
      if (!this.closed) {
        this.renderScrollBody();
        this.renderRail();
      }
    } catch (err) {
      new Notice(
        `Could not update checklist item: ${err instanceof Error ? err.message : String(err)}`,
      );
      if (!this.closed) this.renderScrollBody();
    }
  }

  private async handleSaveEditedChecklistItem(target: ChecklistIdentity): Promise<void> {
    const nextText = this.editingChecklistDraft.replace(/[\r\n]+/g, " ").trim();
    if (!nextText) {
      new Notice("Checklist item cannot be empty.");
      return;
    }
    try {
      let found = true;
      await this.runNoteMutation((latestNote) => {
        found = true;
        const match = findMatchingChecklistItem(latestNote, target);
        if (!match) {
          found = false;
          return false;
        }
        if (match.text === nextText) return false;
        return updateChecklistItem(latestNote, match.sectionIndex, match.lineIndex, nextText);
      });
      if (!found) {
        new Notice("Checklist item changed externally; reloaded latest note.");
      }
      this.editingChecklist = null;
      this.editingChecklistDraft = "";
      this.hideDiscardBar();
      if (!this.closed) {
        this.renderScrollBody();
        this.renderRail();
      }
    } catch (err) {
      new Notice(
        `Could not save checklist item: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async handleDeleteChecklistItem(target: ChecklistIdentity): Promise<void> {
    try {
      let found = true;
      await this.runNoteMutation((latestNote) => {
        found = true;
        const match = findMatchingChecklistItem(latestNote, target);
        if (!match) {
          found = false;
          return false;
        }
        return deleteChecklistItem(latestNote, match.sectionIndex, match.lineIndex);
      });
      if (!found) {
        new Notice("Checklist item was already changed or removed externally.");
      }
      this.pendingDeleteChecklist = null;
      if (!this.closed) {
        this.renderScrollBody();
        this.renderRail();
      }
    } catch (err) {
      new Notice(
        `Could not delete checklist item: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async handleAddChecklistItem(text: string): Promise<boolean> {
    try {
      const ok = await this.runNoteMutation((latestNote) => addChecklistItem(latestNote, text));
      if (ok && !this.closed) {
        this.renderHeaderMeta();
        this.renderScrollBody();
        this.renderRail();
      }
      return ok;
    } catch (err) {
      new Notice(
        `Could not add checklist item: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  private renderCommentsBlock(
    parent: HTMLElement,
    bodyComp: Component,
    focusConfirmDeleteFor?: CommentIdentity,
  ): void {
    if (this.note && this.editingComment) {
      const resynced = findMatchingComment(this.note, this.editingComment);
      if (resynced) {
        this.editingComment = {
          timestamp: resynced.timestamp,
          author: resynced.author,
          body: resynced.body,
          startLine: resynced.startLine,
        };
      } else {
        this.editingComment = null;
        this.editingCommentDraft = "";
        new Notice("The comment you were editing was modified or removed externally.");
      }
    }
    if (this.note && this.pendingDeleteComment) {
      const resynced = findMatchingComment(this.note, this.pendingDeleteComment);
      this.pendingDeleteComment = resynced
        ? {
            timestamp: resynced.timestamp,
            author: resynced.author,
            body: resynced.body,
            startLine: resynced.startLine,
          }
        : null;
    }

    const comments = this.note ? getComments(this.note) : [];
    const wrap = parent.createDiv({ cls: "vb-comments-section" });
    const head = wrap.createDiv({ cls: "vb-block-head" });
    head.createEl("h3", {
      cls: "vb-block-title",
      text: comments.length > 0 ? `Feedback & comments (${comments.length})` : "Feedback & comments",
    });

    if (comments.length === 0) {
      wrap.createEl("p", {
        cls: "vb-md-empty vb-comments-empty",
        text: "No comments yet.",
      });
      return;
    }

    const list = wrap.createDiv({ cls: "vb-c-list" });
    for (const comment of comments) {
      this.renderCommentCard(list, bodyComp, comment, focusConfirmDeleteFor);
    }
  }

  private renderCommentCard(
    list: HTMLElement,
    bodyComp: Component,
    comment: CardComment,
    focusConfirmDeleteFor?: CommentIdentity,
  ): void {
    const identity: CommentIdentity = {
      timestamp: comment.timestamp,
      author: comment.author,
      body: comment.body,
      startLine: comment.startLine,
    };

    const card = list.createDiv({ cls: "vb-c-card" });
    const top = card.createDiv({ cls: "vb-c-top" });
    const who = top.createDiv({ cls: "vb-c-who" });
    who.createEl("strong", { text: comment.author });
    who.createSpan({ cls: "vb-c-time", text: comment.timestamp });

    const actions = top.createDiv({ cls: "vb-c-actions" });
    const isEditing = this.editingComment !== null && sameCommentId(this.editingComment, comment);

    if (!isEditing) {
      const editBtn = actions.createEl("button", {
        cls: "vb-icon-tiny",
        type: "button",
        attr: { "aria-label": "Edit comment", title: "Edit comment" },
      });
      setIcon(editBtn, "pencil");
      editBtn.addEventListener("click", () => {
        if (
          this.editingComment !== null &&
          this.editingCommentDraft !== this.editingComment.body
        ) {
          new Notice("Save or cancel your current comment edit first.");
          return;
        }
        this.editingComment = identity;
        this.editingCommentDraft = comment.body;
        this.pendingDeleteComment = null;
        this.renderScrollBody();
      });

      const isConfirmDel =
        this.pendingDeleteComment !== null && sameCommentId(this.pendingDeleteComment, comment);
      const delBtn = actions.createEl("button", {
        cls: isConfirmDel ? "vb-btn vb-btn-danger vb-btn-xs" : "vb-icon-tiny",
        type: "button",
        text: isConfirmDel ? "Delete?" : undefined,
        attr: {
          "aria-label": isConfirmDel ? "Confirm delete comment" : "Delete comment",
          title: "Delete comment",
        },
      });
      if (!isConfirmDel) setIcon(delBtn, "trash-2");
      delBtn.addEventListener("click", () => {
        if (this.editingComment !== null) {
          new Notice("Save or cancel your current comment edit before deleting a comment.");
          return;
        }
        if (!isConfirmDel) {
          this.pendingDeleteComment = identity;
          this.renderScrollBody({ commentDelete: identity });
          return;
        }
        delBtn.disabled = true;
        void this.handleDeleteComment(identity).finally(() => {
          delBtn.disabled = false;
        });
      });
      if (isConfirmDel && focusConfirmDeleteFor && sameCommentId(focusConfirmDeleteFor, comment)) {
        requestAnimationFrame(() => delBtn.focus());
      }

      const bodyEl = card.createDiv({ cls: "vb-c-body vb-md-render" });
      void renderMarkdownInto(this.app, bodyEl, comment.body, this.sourcePath(), bodyComp);
      return;
    }

    const cancelBtn = actions.createEl("button", {
      cls: "vb-btn vb-btn-ghost vb-btn-xs",
      type: "button",
      text: "Cancel",
    });
    cancelBtn.addEventListener("click", () => {
      this.editingComment = null;
      this.editingCommentDraft = "";
      this.hideDiscardBar();
      this.renderScrollBody();
    });

    const saveBtn = actions.createEl("button", {
      cls: "vb-btn vb-btn-primary vb-btn-xs",
      type: "button",
      text: "Save",
    });
    saveBtn.addEventListener("click", () => {
      saveBtn.disabled = true;
      void this.handleSaveEditedComment(identity).finally(() => {
        saveBtn.disabled = false;
      });
    });

    const ta = card.createEl("textarea", {
      cls: "vb-edit-ta",
      attr: { rows: "3", "aria-label": "Edit comment Markdown" },
    });
    ta.value = this.editingCommentDraft;
    ta.addEventListener("input", () => {
      this.editingCommentDraft = ta.value;
    });
    ta.addEventListener("keydown", (evt) => {
      if ((evt.metaKey || evt.ctrlKey) && evt.key === "Enter") {
        evt.preventDefault();
        if (!saveBtn.disabled) {
          saveBtn.disabled = true;
          void this.handleSaveEditedComment(identity).finally(() => {
            saveBtn.disabled = false;
          });
        }
      }
    });
    attachImagePasteHandler(this.app, ta, () => this.attachmentSourcePath(), (val) => {
      this.editingCommentDraft = val;
    });
    requestAnimationFrame(() => ta.focus());
  }

  private async handlePostComment(): Promise<void> {
    if (!this.composerTa || this.postingComment) return;
    const text = this.composerTa.value.trim();
    if (!text) return;

    this.postingComment = true;
    this.composerTa.disabled = true;
    if (this.composerBtn) this.composerBtn.disabled = true;

    try {
      const author = this.opts.getSettings().authorName.trim() || "Meinard";
      const ok = await this.runNoteMutation((latestNote) =>
        appendComment(latestNote, author, text),
      );
      if (!ok || this.closed) return;

      this.composerTa.value = "";
      this.hideDiscardBar();

      if (this.activeTab === "overview" || this.activeTab === "result") {
        this.activeTab = "comments";
      }
      this.renderHeaderMeta();
      this.renderTabs();
      this.renderScrollBody();
      this.renderRail();
      if (this.scrollEl) {
        this.scrollEl.scrollTop = this.scrollEl.scrollHeight;
      }
    } catch (err) {
      new Notice(`Could not post comment: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.postingComment = false;
      if (this.composerTa) this.composerTa.disabled = false;
      if (this.composerBtn) this.composerBtn.disabled = false;
      if (!this.closed) this.composerTa?.focus();
    }
  }

  private async handleSaveEditedComment(target: CommentIdentity): Promise<void> {
    const draft = this.editingCommentDraft.trim();
    if (!draft) {
      new Notice("Comment cannot be empty.");
      return;
    }
    try {
      let found = true;
      await this.runNoteMutation((latestNote) => {
        found = true;
        const match = findMatchingComment(latestNote, target);
        if (!match) {
          found = false;
          return false;
        }
        return updateComment(latestNote, match, draft);
      });
      if (!found) {
        new Notice("Comment was edited or removed externally; reloaded latest note.");
      }
      this.editingComment = null;
      this.editingCommentDraft = "";
      this.hideDiscardBar();
      if (!this.closed) {
        this.renderTabs();
        this.renderScrollBody();
        this.renderRail();
      }
    } catch (err) {
      new Notice(`Could not update comment: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async handleDeleteComment(target: CommentIdentity): Promise<void> {
    try {
      let found = true;
      await this.runNoteMutation((latestNote) => {
        found = true;
        const match = findMatchingComment(latestNote, target);
        if (!match) {
          found = false;
          return false;
        }
        return deleteComment(latestNote, match);
      });
      if (!found) {
        new Notice("Comment was already modified or removed externally.");
      }
      this.pendingDeleteComment = null;
      if (!this.closed) {
        this.renderTabs();
        this.renderScrollBody();
        this.renderRail();
      }
    } catch (err) {
      new Notice(`Could not delete comment: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private renderRail(focusOpts?: { removeBtn?: boolean; tagInput?: boolean }): void {
    const rail = this.railEl;
    if (!rail || this.closed) return;
    rail.empty();
    this.railInputs.clear();
    this.tagDraftInput = null;

    const ctx = this.liveContext();
    if (!ctx) {
      rail.createEl("p", {
        cls: "vb-md-empty",
        text: "This card was removed from the board externally.",
      });
      return;
    }

    const { board, column, card } = ctx;

    // 1. Column / Status with visible chevron & rawHeading fallback
    const statusField = rail.createDiv({ cls: "vb-field" });
    const statusId = `${this.idPrefix}-status`;
    statusField.createEl("label", { text: "Column / Status", attr: { for: statusId } });
    const selectWrap = statusField.createDiv({ cls: "vb-select-wrap" });
    const select = selectWrap.createEl("select", { attr: { id: statusId } });
    for (const col of board.columns) {
      const opt = select.createEl("option", {
        value: col.id,
        text: col.title,
        attr: { "data-raw-heading": col.rawHeading },
      });
      if (col.id === column.id) opt.selected = true;
    }
    const chev = selectWrap.createSpan({ cls: "vb-select-chevron", attr: { "aria-hidden": "true" } });
    setIcon(chev, "chevron-down");
    select.addEventListener("change", () => {
      const selectedOpt = select.options[select.selectedIndex];
      const rawHeading = selectedOpt?.getAttribute("data-raw-heading") ?? "";
      void this.handleColumnChange(select.value, rawHeading);
    });

    // 2. Tags as chips + board-tag autocomplete
    this.renderTagChipEditor(rail, board, card, Boolean(focusOpts?.tagInput));

    // 3. Track
    if (card.ticketId) {
      this.addTextField(rail, {
        key: "track",
        label: "Track",
        value: card.track ?? "",
        placeholder: "e.g. v1, v2, paper",
        mono: true,
        onCommit: async (val, inputEl) => {
          const stripped = val.replace(/[[\]\s]+/g, "").trim();
          const next = stripped && /^[A-Za-z0-9._-]+$/.test(stripped) ? stripped : null;
          if (stripped && !next) {
            new Notice("Track must contain only letters, digits, dots, underscores, or hyphens.");
          }
          inputEl.value = next ?? "";

          const updated = await this.opts.mutateBoard(this.locator, ({ card: liveCard }) => {
            if (next === liveCard.track) return false;
            liveCard.track = next;
            liveCard.dirty = true;
          });
          if (!updated) {
            new Notice("Card no longer exists on the board.");
            return;
          }
          this.locator = locatorFromCard(updated.card);
          this.markRailCommitted("track", next ?? "");
        },
      });
    }

    // 4. Due note
    this.addTextField(rail, {
      key: "due",
      label: "Due note",
      value: card.dueNote ?? "",
      placeholder: "e.g. 2026-12-20 or Jan–Feb 2027",
      onCommit: async (val, inputEl) => {
        const next = val.trim() || null;
        inputEl.value = next ?? "";
        const updated = await this.opts.mutateBoard(this.locator, ({ card: liveCard }) => {
          if (next === liveCard.dueNote) return false;
          liveCard.dueNote = next;
          liveCard.dirty = true;
        });
        if (!updated) {
          new Notice("Card no longer exists on the board.");
          return;
        }
        this.locator = locatorFromCard(updated.card);
        this.markRailCommitted("due", next ?? "");
      },
    });

    // 5. Inline board note
    this.addTextField(rail, {
      key: "inline",
      label: "Inline board note",
      value: card.inlineNote ?? "",
      placeholder: "e.g. Pending: ...",
      onCommit: async (val, inputEl) => {
        const next = val.trim() || null;
        inputEl.value = next ?? "";
        const updated = await this.opts.mutateBoard(this.locator, ({ card: liveCard }) => {
          if (next === liveCard.inlineNote) return false;
          liveCard.inlineNote = next;
          liveCard.dirty = true;
        });
        if (!updated) {
          new Notice("Card no longer exists on the board.");
          return;
        }
        this.locator = locatorFromCard(updated.card);
        this.markRailCommitted("inline", next ?? "");
      },
    });

    // 6. Collapsible Development group (driven by board `metadata-keys` when present)
    if (card.ticketId) {
      const devSpecs = resolveDevFields(board);
      const populatedCount = devSpecs.filter((spec) =>
        Boolean(this.note ? getFrontmatterValue(this.note, spec.key) : ""),
      ).length;
      const shouldOpen = this.devGroupOpen ?? populatedCount > 0;

      const details = rail.createEl("details", { cls: "vb-dev-group" });
      details.open = shouldOpen;
      const summary = details.createEl("summary", { cls: "vb-dev-summary" });
      const sumLeft = summary.createSpan({ cls: "vb-dev-summary-left" });
      const sumChev = sumLeft.createSpan({ cls: "vb-dev-chev", attr: { "aria-hidden": "true" } });
      setIcon(sumChev, "chevron-right");
      sumLeft.createSpan({ text: "Development" });
      const devCount = summary.createSpan({
        cls: "vb-dev-count",
        text: `${populatedCount}/${devSpecs.length}`,
      });
      devCount.hidden = populatedCount === 0;
      details.addEventListener("toggle", () => {
        this.devGroupOpen = details.open;
      });

      const body = details.createDiv({ cls: "vb-dev-body" });
      const repoUrl = this.resolveRepoUrl(board);
      for (const spec of devSpecs) {
        const currentVal = this.note ? getFrontmatterValue(this.note, spec.key) : "";
        this.addMetaField(body, spec, currentVal, repoUrl);
      }

      // 7. Created / Updated dates at bottom
      const meta = this.note?.meta;
      const dates = rail.createDiv({ cls: "vb-rail-dates" });
      const createdBox = dates.createDiv();
      createdBox.createDiv({ cls: "vb-date-label", text: "Created" });
      createdBox.createDiv({
        cls: "vb-date-val",
        text: meta?.created || "—",
        attr: { "data-vb-date": "created" },
      });
      const updatedBox = dates.createDiv();
      updatedBox.createDiv({ cls: "vb-date-label", text: "Updated" });
      updatedBox.createDiv({
        cls: "vb-date-val",
        text: meta?.updated || "—",
        attr: { "data-vb-date": "updated" },
      });

      if (!this.noteFile) {
        rail.createEl("p", { cls: "vb-no-note-hint", text: "No note yet" });
      }
    }

    const footer = rail.createDiv({ cls: "vb-rail-foot" });
    const removeBtn = footer.createEl("button", {
      cls: this.confirmRemoveCard
        ? "vb-btn vb-btn-danger vb-full-btn"
        : "vb-btn vb-btn-ghost vb-full-btn vb-muted-danger",
      type: "button",
      text: this.confirmRemoveCard
        ? "Click again to remove from board"
        : "Remove card from board",
    });
    removeBtn.addEventListener("click", () => {
      if (!this.confirmRemoveCard) {
        this.confirmRemoveCard = true;
        this.renderRail({ removeBtn: true });
        return;
      }
      removeBtn.disabled = true;
      void this.opts
        .onCardRemoved(this.locator)
        .then((removed) => {
          if (removed) {
            this.forceClosing = true;
            this.close();
          } else {
            this.confirmRemoveCard = false;
            removeBtn.disabled = false;
            new Notice("Card was already removed from the board.");
          }
        })
        .catch((err) => {
          removeBtn.disabled = false;
          new Notice(
            `Could not remove card: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    });
    if (focusOpts?.removeBtn) {
      requestAnimationFrame(() => removeBtn.focus());
    }
  }

  private resolveRepoUrl(board: ParsedBoard): string | null {
    const boardRepo = board.settings["repo-url"];
    if (typeof boardRepo === "string" && boardRepo.trim()) return boardRepo.trim();
    if (this.note) {
      const noteRepo = getFrontmatterValue(this.note, "repo");
      if (noteRepo) return noteRepo;
    }
    return null;
  }

  private renderTagChipEditor(
    rail: HTMLElement,
    board: ParsedBoard,
    card: BoardCard,
    refocusInput: boolean,
  ): void {
    const field = rail.createDiv({ cls: "vb-field" });
    const inputId = `${this.idPrefix}-tags`;
    field.createEl("label", { text: "Tags", attr: { for: inputId } });

    const editor = field.createDiv({ cls: "vb-tag-editor" });
    for (const tag of card.tags) {
      const chip = editor.createSpan({
        cls: "vb-tag vb-tag-chip",
        attr: { "data-c": resolveTagPaletteKey(tag) },
      });
      chip.createSpan({ text: tag });
      const rm = chip.createEl("button", {
        cls: "vb-tag-rm",
        type: "button",
        attr: { "aria-label": `Remove ${tag}`, title: `Remove ${tag}` },
      });
      setIcon(rm, "x");
      // Prevent tag input blur from firing a racing re-render before click completes
      rm.addEventListener("mousedown", (evt) => evt.preventDefault());
      rm.addEventListener("click", () => {
        if (rm.disabled) return;
        rm.disabled = true;
        const lowerTag = tag.toLowerCase();
        void this.commitTagsTransform(
          (liveTags) => liveTags.filter((t) => t.toLowerCase() !== lowerTag),
          false,
        ).finally(() => {
          rm.disabled = false;
        });
      });
    }

    const input = editor.createEl("input", {
      type: "text",
      cls: "vb-tag-input",
      attr: {
        id: inputId,
        placeholder: card.tags.length > 0 ? "Add..." : "e.g. #code",
        autocomplete: "off",
      },
    });
    this.tagDraftInput = input;

    const suggestionsEl = field.createDiv({ cls: "vb-tag-suggestions" });
    suggestionsEl.hidden = true;

    const allBoardTags = collectTags(board);

    const refreshSuggestions = () => {
      const liveTags = this.liveContext()?.card.tags ?? card.tags;
      const activeSet = new Set(liveTags.map((t) => t.toLowerCase()));
      const query = input.value.replace(/^#+/, "").trim().toLowerCase();
      const matches = allBoardTags
        .filter((t) => !activeSet.has(t.toLowerCase()))
        .filter((t) => !query || t.toLowerCase().includes(query))
        .slice(0, 8);
      suggestionsEl.empty();
      if (matches.length === 0) {
        suggestionsEl.hidden = true;
        return;
      }
      suggestionsEl.hidden = false;
      for (const candidate of matches) {
        const btn = suggestionsEl.createEl("button", {
          cls: "vb-tag vb-tag-suggest",
          type: "button",
          text: candidate,
          attr: { "data-c": resolveTagPaletteKey(candidate) },
        });
        // mousedown preventDefault preserves focus on mouse click; click supports keyboard Enter/Space
        btn.addEventListener("mousedown", (evt) => evt.preventDefault());
        btn.addEventListener("click", () => {
          input.value = "";
          void this.commitTagsTransform(
            (currentTags) => mergeTagsUnique(currentTags, [candidate]),
            true,
          );
        });
      }
    };

    const commitInput = (keepFocus: boolean) => {
      const raw = input.value.trim();
      if (!raw) return;
      const parsed = normalizeTagList(raw);
      if (parsed.length === 0) {
        new Notice("Tags must start with a letter (e.g. #code, #security).");
        input.value = "";
        return;
      }
      input.value = "";
      void this.commitTagsTransform(
        (currentTags) => mergeTagsUnique(currentTags, parsed),
        keepFocus,
      );
    };

    input.addEventListener("focus", refreshSuggestions);
    input.addEventListener("input", refreshSuggestions);
    input.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter" || evt.key === ",") {
        evt.preventDefault();
        commitInput(true);
      } else if (evt.key === "Escape") {
        if (input.value) {
          evt.preventDefault();
          evt.stopPropagation();
          input.value = "";
          refreshSuggestions();
        }
        suggestionsEl.hidden = true;
      }
    });
    const fieldDoc = field.ownerDocument;
    const fieldWin = fieldDoc.defaultView ?? window;
    field.addEventListener("focusout", () => {
      fieldWin.setTimeout(() => {
        if (
          this.closed ||
          !field.isConnected ||
          field.contains(fieldDoc.activeElement) ||
          (this.discardBarEl && !this.discardBarEl.hidden)
        ) {
          return;
        }
        if (input.value.trim()) {
          commitInput(false);
        }
        suggestionsEl.hidden = true;
      }, 120);
    });

    if (refocusInput) {
      requestAnimationFrame(() => input.focus());
    }
  }

  /** Applies tag updates against live `card.tags` inside `mutateBoard` to avoid wiping concurrent tags. */
  private async commitTagsTransform(
    transform: (liveTags: string[]) => string[],
    refocusTagInput: boolean,
  ): Promise<void> {
    try {
      let added: string[] = [];
      let removedLower = new Set<string>();
      let changed = false;

      const updated = await this.opts.mutateBoard(this.locator, ({ card: liveCard }) => {
        const prev = [...liveCard.tags];
        const next = transform(prev);
        if (next.join(" ") === prev.join(" ")) return false;
        const prevSet = new Set(prev.map((t) => t.replace(/^#/, "").toLowerCase()));
        const nextSet = new Set(next.map((t) => t.replace(/^#/, "").toLowerCase()));
        removedLower = new Set(Array.from(prevSet).filter((t) => !nextSet.has(t)));
        added = next
          .map((t) => t.replace(/^#/, ""))
          .filter((t) => !prevSet.has(t.toLowerCase()));
        liveCard.tags = next;
        liveCard.dirty = true;
        changed = true;
      });
      if (!updated) {
        new Notice("Card no longer exists on the board.");
        return;
      }
      this.locator = locatorFromCard(updated.card);

      if (changed && this.noteFile) {
        await this.runNoteMutation((latestNote) => {
          const kept = latestNote.meta.tags.filter(
            (t) => t.toLowerCase() === "kanban-card" || !removedLower.has(t.toLowerCase()),
          );
          setFrontmatterTags(latestNote, [...kept, ...added]);
          setFrontmatterField(latestNote, "updated", formatLocalDate());
          return true;
        });
      }

      if (!this.closed) {
        this.renderRail({ tagInput: refocusTagInput });
      }
    } catch (err) {
      new Notice(`Could not update tags: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private markRailCommitted(key: string, value: string): void {
    const entry = this.railInputs.get(key);
    if (entry) entry.committed = value;
  }

  private addTextField(
    parent: HTMLElement,
    cfg: {
      key: string;
      label: string;
      value: string;
      placeholder: string;
      mono?: boolean;
      onCommit: (value: string, inputEl: HTMLInputElement) => Promise<void>;
    },
  ): { field: HTMLElement; input: HTMLInputElement } {
    const field = parent.createDiv({ cls: "vb-field" });
    const id = `${this.idPrefix}-${cfg.key}`;
    field.createEl("label", { text: cfg.label, attr: { for: id } });
    const input = field.createEl("input", {
      type: "text",
      cls: cfg.mono ? "vb-mono" : undefined,
      attr: { id, placeholder: cfg.placeholder },
    });
    input.value = cfg.value;
    const entry = { el: input, committed: cfg.value, saving: false };
    this.railInputs.set(cfg.key, entry);
    input.addEventListener("change", () => {
      entry.saving = true;
      void cfg
        .onCommit(input.value, input)
        .catch((err) => {
          new Notice(
            `Could not update ${cfg.label}: ${err instanceof Error ? err.message : String(err)}`,
          );
        })
        .finally(() => {
          entry.saving = false;
        });
    });
    return { field, input };
  }

  private addMetaField(
    parent: HTMLElement,
    spec: DevFieldSpec,
    value: string,
    repoUrl: string | null,
  ): void {
    const field = parent.createDiv({ cls: "vb-field" });
    const mapKey = `meta-${spec.key}`;
    const id = `${this.idPrefix}-${mapKey}`;
    field.createEl("label", { text: spec.label, attr: { for: id } });

    const isBranch = spec.key.toLowerCase() === "branch";
    const isPr = spec.key.toLowerCase() === "pr";
    const row = isBranch || isPr ? field.createDiv({ cls: "vb-input-action-row" }) : field;

    const isMultiLine = Boolean(this.note && isMultiLineFrontmatterField(this.note, spec.key));
    const input = row.createEl("input", {
      type: "text",
      cls: spec.mono ? "vb-mono" : undefined,
      attr: {
        id,
        placeholder: isMultiLine ? "Multi-line YAML (edit in note)" : spec.placeholder,
      },
    });
    input.value = value;
    if (isMultiLine) {
      input.disabled = true;
      return;
    }

    if (isBranch) {
      const copyBtn = row.createEl("button", {
        cls: "vb-btn vb-btn-ghost vb-field-action",
        type: "button",
        attr: { "aria-label": "Copy branch name", title: "Copy branch" },
      });
      setIcon(copyBtn, "copy");
      copyBtn.hidden = value.trim() === "";
      input.addEventListener("input", () => {
        copyBtn.hidden = input.value.trim() === "";
      });
      copyBtn.addEventListener("click", () => {
        const br = input.value.trim();
        if (br) void this.copyWithFeedback(br, copyBtn, `Copied branch ${br}`);
      });
    }

    if (isPr) {
      const prLink = row.createEl("a", {
        cls: "vb-btn vb-btn-ghost vb-field-action vb-pr-link",
        attr: {
          target: "_blank",
          rel: "noopener noreferrer",
          "aria-label": "Open pull request",
          title: "Open PR link",
        },
      });
      setIcon(prLink, "external-link");
      const syncPrLink = (raw: string) => {
        const href = resolvePrUrl(raw, repoUrl);
        if (href) {
          prLink.setAttribute("href", href);
          prLink.hidden = false;
        } else {
          prLink.removeAttribute("href");
          prLink.hidden = true;
        }
      };
      syncPrLink(value);
      input.addEventListener("input", () => syncPrLink(input.value));
    }

    const entry = { el: input, committed: value, saving: false };
    this.railInputs.set(mapKey, entry);
    input.addEventListener("change", () => {
      const clean = input.value.trim();
      input.value = clean;
      const prev = this.note ? getFrontmatterValue(this.note, spec.key) : "";
      if (clean === prev) {
        this.markRailCommitted(mapKey, clean);
        return;
      }
      entry.saving = true;
      void this.runNoteMutation((latestNote) => {
        if (getFrontmatterValue(latestNote, spec.key) === clean) return false;
        if (!setCustomFrontmatterField(latestNote, spec.key, clean)) return false;
        setFrontmatterField(latestNote, "updated", formatLocalDate());
        return true;
      })
        .then(() => {
          this.markRailCommitted(mapKey, clean);
          if (this.closed) return;
          this.renderHeaderMeta();
          const active = this.contentEl.ownerDocument.activeElement;
          const editingOtherRailField = Boolean(
            active &&
              active !== input &&
              this.railEl?.contains(active) &&
              (active.tagName === "INPUT" ||
                active.tagName === "TEXTAREA" ||
                active.tagName === "SELECT"),
          );
          if (editingOtherRailField) {
            this.syncRailMetaIndicators();
          } else {
            this.renderRail();
          }
        })
        .catch((err) => {
          new Notice(
            `Could not update ${spec.label}: ${err instanceof Error ? err.message : String(err)}`,
          );
        })
        .finally(() => {
          entry.saving = false;
        });
    });
  }

  /** Refreshes count/date badges in place so tabbing rapidly across Development inputs never drops keystrokes. */
  private syncRailMetaIndicators(): void {
    const rail = this.railEl;
    const ctx = this.liveContext();
    if (!rail || !ctx) return;
    const devSpecs = resolveDevFields(ctx.board);
    const populatedCount = devSpecs.filter((spec) =>
      Boolean(this.note ? getFrontmatterValue(this.note, spec.key) : ""),
    ).length;
    const countEl = rail.querySelector<HTMLElement>(".vb-dev-count");
    if (countEl) {
      countEl.textContent = `${populatedCount}/${devSpecs.length}`;
      countEl.hidden = populatedCount === 0;
    }
    const createdEl = rail.querySelector<HTMLElement>('[data-vb-date="created"]');
    if (createdEl) createdEl.textContent = this.note?.meta.created || "—";
    const updatedEl = rail.querySelector<HTMLElement>('[data-vb-date="updated"]');
    if (updatedEl) updatedEl.textContent = this.note?.meta.updated || "—";
    if (this.noteFile) {
      rail.querySelector(".vb-no-note-hint")?.remove();
    }
  }

  private async commitTitleChange(): Promise<void> {
    if (!this.titleTa || !this.editingTitle) return;
    const raw = this.titleTa.value.replace(/[\r\n]+/g, " ").trim();
    const current = this.liveContext();
    this.editingTitle = false;
    this.titleDraft = "";

    if (!current) {
      this.renderTitleArea();
      return;
    }

    if (!raw && !current.card.ticketId) {
      this.renderTitleArea();
      return;
    }

    const { tags: extractedTags, text: cleanedTitle } = extractTagsAndCleanText(raw);
    const nextTitle = !current.card.ticketId && !cleanedTitle ? raw : cleanedTitle;
    const tagsToAdd = !current.card.ticketId && !cleanedTitle ? [] : extractedTags;
    const mergedTags =
      tagsToAdd.length > 0 ? mergeTagsUnique(current.card.tags, tagsToAdd) : current.card.tags;

    if (
      nextTitle === current.card.title &&
      mergedTags.join(" ") === current.card.tags.join(" ")
    ) {
      this.renderTitleArea();
      return;
    }

    try {
      const updated = await this.opts.mutateBoard(this.locator, ({ card }) => {
        card.title = nextTitle;
        if (tagsToAdd.length > 0) {
          card.tags = mergeTagsUnique(card.tags, tagsToAdd);
        }
        card.dirty = true;
      });
      if (!updated) {
        new Notice("Card no longer exists on the board.");
        this.renderTitleArea();
        return;
      }
      this.locator = locatorFromCard(updated.card);
      this.renderTitleArea();

      if (this.noteFile) {
        await this.runNoteMutation((latestNote) => {
          updateNoteHeadingTitle(latestNote, updated.card.ticketId, updated.card.title);
          if (tagsToAdd.length > 0) {
            setFrontmatterTags(latestNote, [
              ...latestNote.meta.tags,
              ...tagsToAdd.map((t) => t.replace(/^#/, "")),
            ]);
          }
          setFrontmatterField(latestNote, "updated", formatLocalDate());
          return true;
        });
      }
      if (!this.closed) this.renderRail();
    } catch (err) {
      new Notice(`Could not save title: ${err instanceof Error ? err.message : String(err)}`);
      if (!this.closed) this.renderTitleArea();
    }
  }

  private async handleColumnChange(targetColId: string, targetRawHeading: string): Promise<void> {
    try {
      let targetTitle = "";
      let targetCategory: ColumnCategory | null = null;
      let wipWarning: string | null = null;
      let missingColumn = false;
      const settings = this.opts.getSettings();
      const cardLabel = this.locator.ticketId ?? "card";

      const updated = await this.opts.mutateBoard(
        this.locator,
        ({ board, column, card, index }) => {
          const targetCol =
            board.columns.find((c) => c.id === targetColId) ??
            (targetRawHeading
              ? board.columns.find((c) => c.rawHeading === targetRawHeading)
              : undefined);
          if (!targetCol) {
            missingColumn = true;
            return false;
          }
          if (column.id === targetCol.id) return false;
          if (index < 0 || index >= column.cards.length) return false;

          column.cards.splice(index, 1);
          applyColumnMoveToCard(card, targetCol.category, settings.stampDoneDate);
          targetCol.cards.unshift(card);
          targetTitle = targetCol.title;
          targetCategory = targetCol.category;

          const activeCount = targetCol.cards.filter((c) => !c.isRuleOrNote).length;
          if (targetCol.wipLimit !== null && activeCount > targetCol.wipLimit) {
            wipWarning = `${targetCol.title} is now at ${activeCount}/${targetCol.wipLimit} (soft WIP limit).`;
          }
        },
        `Moved ${cardLabel}`,
      );

      if (!updated) {
        new Notice("Could not move card: it was removed or changed externally.");
        if (!this.closed) this.renderRail();
        return;
      }
      if (missingColumn) {
        new Notice("Target column no longer exists on the board.");
        if (!this.closed) this.renderRail();
        return;
      }
      this.locator = locatorFromCard(updated.card);

      if (targetCategory !== null) {
        this.opts.onCardMovedColumn?.(updated.card, targetCategory);
      }
      if (wipWarning) new Notice(wipWarning);

      if (targetTitle && this.noteFile) {
        const nextSlug = slugifyColumnStatus(targetTitle);
        await this.runNoteMutation((latestNote) => {
          if (latestNote.meta.status === nextSlug) return false;
          setFrontmatterField(latestNote, "status", nextSlug);
          setFrontmatterField(latestNote, "updated", formatLocalDate());
          return true;
        });
      }

      if (!this.closed) {
        this.renderHeaderMeta();
        this.renderRail();
      }
    } catch (err) {
      new Notice(`Could not move card: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Deduplicates concurrent lazy note creations for this modal instance. */
  private ensureNoteFile(): Promise<TFile> {
    if (this.noteFile) {
      const stillThere = this.app.vault.getAbstractFileByPath(this.noteFile.path);
      if (stillThere instanceof TFile) return Promise.resolve(stillThere);
      this.noteFile = null;
    }

    if (this.ensureNotePromise) return this.ensureNotePromise;

    const task = (async () => {
      const ctx = this.liveContext();
      if (!ctx) throw new Error("Card is no longer on the board.");
      const { file, created } = await getOrCreateCardNote({
        app: this.app,
        board: ctx.board,
        boardFile: this.opts.boardFile,
        column: ctx.column,
        card: ctx.card,
        defaultCardsFolder: this.opts.getSettings().defaultCardsFolder,
        linkOnBoard: async (notePathWithoutExt) => {
          const updated = await this.opts.mutateBoard(this.locator, ({ card }) => {
            linkCardToNote(card, notePathWithoutExt);
          });
          if (!updated) {
            throw new Error("Created note, but card disappeared from the board before linking.");
          }
          this.locator = locatorFromCard(updated.card);
        },
      });
      this.noteFile = file;
      if (created) {
        new Notice(`Created card note ${file.basename}.md`);
      }
      return file;
    })();

    this.ensureNotePromise = task.finally(() => {
      this.ensureNotePromise = null;
    });
    return this.ensureNotePromise;
  }

  /**
   * Serializes every card-note write and applies it atomically via `vault.process()`,
   * re-parsing latest on-disk content so concurrent external edits are never silently wiped.
   */
  private runNoteMutation(mutator: (latestNote: ParsedCardNote) => boolean): Promise<boolean> {
    return this.enqueueWrite(async () => {
      const file = await this.ensureNoteFile();
      let applied = false;
      let latestParsed: ParsedCardNote | null = null;
      let finalContent = "";

      await this.app.vault.process(file, (latestMd) => {
        applied = false;
        const parsed = parseCardNote(latestMd);
        const shouldWrite = mutator(parsed);
        latestParsed = parsed;
        if (!shouldWrite) {
          finalContent = latestMd;
          return latestMd;
        }
        applied = true;
        finalContent = serializeCardNote(parsed);
        return finalContent;
      });

      if (latestParsed) {
        this.note = latestParsed;
      }
      if (finalContent) {
        this.opts.onSummaryUpdated(
          summarizeCardNote(file.path, finalContent, file.stat.mtime),
        );
      }
      return applied;
    });
  }
}
