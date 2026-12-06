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
  deleteComment,
  findMatchingChecklistItem,
  findMatchingComment,
  findSection,
  findSections,
  getChecklistItems,
  getComments,
  getSectionBodyText,
  parseCardNote,
  serializeCardNote,
  setFrontmatterField,
  setFrontmatterTags,
  setSectionBody,
  summarizeCardNote,
  toggleChecklistItem,
  updateComment,
  updateNoteHeadingTitle,
} from "../parser/card-note";
import { slugifyColumnStatus, type CardLocator } from "../state/numbering";
import type {
  BoardCard,
  BoardColumn,
  CardComment,
  CardSummary,
  ChecklistItem,
  ParsedBoard,
  ParsedCardNote,
  VaultBoardPluginSettings,
} from "../types";
import {
  getOrCreateCardNote,
  plannedNotePathForCard,
  renderMarkdownInto,
  resolveCardNoteFile,
} from "./note-io";

type ModalTab = "all" | "overview" | "result" | "comments";
type EditableSection = "description" | "result" | "checks";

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
  ) => Promise<LiveCardContext | null>;
  onSummaryUpdated: (summary: CardSummary) => void;
  onCardRemoved: (locator: CardLocator) => Promise<boolean>;
}

interface CommentIdentity {
  timestamp: string;
  author: string;
  body: string;
  startLine: number;
}

let modalSeq = 0;

function sameCommentId(a: CommentIdentity, b: Pick<CardComment, "timestamp" | "author" | "body" | "startLine">): boolean {
  return (
    a.timestamp === b.timestamp &&
    a.author === b.author &&
    a.body === b.body &&
    a.startLine === b.startLine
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

  private editingSection: EditableSection | null = null;
  private editingDraft = "";
  private editingOriginal = "";
  private confirmOverwriteSection = false;

  private editingComment: CommentIdentity | null = null;
  private editingCommentDraft = "";
  private pendingDeleteComment: CommentIdentity | null = null;
  private confirmRemoveCard = false;

  private closed = false;
  private forceClosing = false;
  private writeQueue: Promise<void> = Promise.resolve();
  private ensureNotePromise: Promise<TFile> | null = null;
  private postingComment = false;

  private lifecycleComponent = new Component();
  private bodyRenderComponent: Component | null = null;

  private discardBarEl: HTMLElement | null = null;
  private crumbEl: HTMLElement | null = null;
  private idPillEl: HTMLElement | null = null;
  private titleTa: HTMLTextAreaElement | null = null;
  private tabsEl: HTMLElement | null = null;
  private scrollEl: HTMLElement | null = null;
  private composerTa: HTMLTextAreaElement | null = null;
  private composerBtn: HTMLButtonElement | null = null;
  private railEl: HTMLElement | null = null;
  private railInputs = new Map<string, { el: HTMLInputElement; committed: string; saving: boolean }>();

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
    this.renderTabs();
    this.renderScrollBody();
    this.renderRail();

    requestAnimationFrame(() => {
      if (!this.closed) this.autoGrowTitle();
    });
    this.lifecycleComponent.registerDomEvent(window, "resize", () => this.autoGrowTitle());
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
    this.bodyRenderComponent?.unload();
    this.bodyRenderComponent = null;
    this.lifecycleComponent.unload();
    this.railInputs.clear();
    this.contentEl.empty();
  }

  private hasUnsavedDraft(): boolean {
    if (this.editingSection !== null && this.editingDraft !== this.editingOriginal) {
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
    const ctx = this.liveContext();
    if (ctx && this.titleTa) {
      const normalized = this.titleTa.value.replace(/[\r\n]+/g, " ").trim();
      if (normalized !== ctx.card.title) return true;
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
    this.crumbEl = headLeft.createSpan({ cls: "vb-d-crumb" });

    const headRight = head.createDiv({ cls: "vb-d-head-right" });
    if (initialCard.ticketId) {
      const openBtn = headRight.createEl("button", {
        cls: "vb-btn",
        type: "button",
      });
      const openIcon = openBtn.createSpan({ cls: "vb-icon" });
      setIcon(openIcon, "external-link");
      openBtn.createSpan({ text: "Open full note" });
      openBtn.addEventListener("click", () => {
        void this.handleOpenFullNote();
      });
    }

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
    this.titleTa = leftTop.createEl("textarea", {
      cls: "vb-d-title",
      attr: {
        rows: "1",
        "aria-label": "Card title",
        placeholder: "Untitled card...",
      },
    });
    this.titleTa.value = initialCard.title;
    this.titleTa.addEventListener("input", () => this.autoGrowTitle());
    this.titleTa.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter" && !evt.shiftKey) {
        evt.preventDefault();
        this.titleTa?.blur();
      }
    });
    this.titleTa.addEventListener("blur", () => {
      void this.commitTitleChange();
    });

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
          placeholder: "Add comment or feedback (supports ![[image.png]] · Ctrl/⌘+Enter to post)",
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

  private autoGrowTitle(): void {
    const ta = this.titleTa;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.max(36, ta.scrollHeight)}px`;
  }

  private renderHeaderMeta(): void {
    const ctx = this.liveContext();
    const card = ctx?.card;
    if (this.idPillEl) {
      this.idPillEl.textContent = card?.ticketId ?? this.locator.ticketId ?? "Note";
      this.idPillEl.toggleClass("is-done", Boolean(card?.done));
    }
    if (this.crumbEl) {
      const statusLabel = !(card?.ticketId ?? this.locator.ticketId)
        ? "Board rule / note"
        : this.noteFile
          ? "Linked note active"
          : "Note created on first edit";
      this.crumbEl.textContent = `${this.opts.boardFile.basename} / ${statusLabel}`;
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

  private resetBodyRenderComponent(): Component {
    this.bodyRenderComponent?.unload();
    const next = new Component();
    next.load();
    this.bodyRenderComponent = next;
    return next;
  }

  private renderScrollBody(focusConfirmDeleteFor?: CommentIdentity): void {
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
        text: "This is a plain board row without a ticket ID. Edit the title, column, tags, or inline summary directly.",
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

    const showOverview = this.activeTab === "all" || this.activeTab === "overview";
    const showResult = this.activeTab === "all" || this.activeTab === "result";
    const showComments = this.activeTab === "all" || this.activeTab === "comments";

    if (showOverview) {
      const descSections = this.note ? findSections(this.note, "description") : [];
      this.renderEditableBlock(
        container,
        bodyComp,
        "description",
        descSections[0]?.heading ?? "Description",
        "No description yet. Click to add context, scope, or links...",
      );
      this.renderExtraReadOnlySections(container, bodyComp, descSections.slice(1));

      if (this.note) {
        const customSections = this.note.sections.filter((s) => s.kind === "other");
        this.renderExtraReadOnlySections(container, bodyComp, customSections, "Custom section");
      }

      this.renderChecklistBlock(container, bodyComp);
    }

    if (showResult) {
      const resultSections = this.note ? findSections(this.note, "result") : [];
      this.renderEditableBlock(
        container,
        bodyComp,
        "result",
        resultSections[0]?.heading ?? "Result",
        "Record what shipped, chosen seam, files changed, or key numbers...",
      );
      this.renderExtraReadOnlySections(
        container,
        bodyComp,
        resultSections.slice(1),
        "Additional section",
      );

      const checkSections = this.note ? findSections(this.note, "checks") : [];
      this.renderEditableBlock(
        container,
        bodyComp,
        "checks",
        checkSections[0]?.heading ?? "Checks",
        "Record tests, build output, browser checks, or review status...",
      );
      this.renderExtraReadOnlySections(
        container,
        bodyComp,
        checkSections.slice(1),
        "Additional section",
      );
    }

    if (showComments) {
      this.renderCommentsBlock(container, bodyComp, focusConfirmDeleteFor);
    }

    container.scrollTop = prevScroll;
  }

  private renderExtraReadOnlySections(
    parent: HTMLElement,
    bodyComp: Component,
    sections: ParsedCardNote["sections"],
    hintLabel = "Additional section",
  ): void {
    for (const sec of sections) {
      const body = getSectionBodyText(sec);
      if (!body) continue;
      const block = parent.createDiv({ cls: "vb-block" });
      const head = block.createDiv({ cls: "vb-block-head" });
      head.createEl("h3", { cls: "vb-block-title", text: sec.heading });
      head.createSpan({ cls: "vb-block-hint", text: `${hintLabel} · edit in full note` });
      const mdEl = block.createDiv({ cls: "vb-md-render" });
      void renderMarkdownInto(this.app, mdEl, body, this.sourcePath(), bodyComp);
    }
  }

  private renderEditableBlock(
    parent: HTMLElement,
    bodyComp: Component,
    kind: EditableSection,
    headingLabel: string,
    emptyPlaceholder: string,
  ): void {
    const block = parent.createDiv({ cls: "vb-block" });
    const head = block.createDiv({ cls: "vb-block-head" });
    head.createEl("h3", { cls: "vb-block-title", text: headingLabel });

    const currentText = this.note ? getSectionBodyText(findSection(this.note, kind)) : "";
    const isEditing = this.editingSection === kind;

    if (!isEditing) {
      const editBtn = head.createEl("button", {
        cls: "vb-btn vb-btn-ghost vb-btn-xs",
        type: "button",
      });
      const icon = editBtn.createSpan({ cls: "vb-icon" });
      setIcon(icon, "pencil");
      editBtn.createSpan({ text: currentText ? "Edit" : "Add" });
      editBtn.addEventListener("click", () => {
        this.startEditingSection(kind, currentText);
      });

      if (currentText) {
        const mdEl = block.createDiv({ cls: "vb-md-render" });
        void renderMarkdownInto(this.app, mdEl, currentText, this.sourcePath(), bodyComp);
      } else {
        const emptyBtn = block.createEl("button", {
          cls: "vb-md-empty-btn",
          type: "button",
          text: emptyPlaceholder,
        });
        emptyBtn.addEventListener("click", () => {
          this.startEditingSection(kind, "");
        });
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
      void this.saveEditingSection(kind, headingLabel).finally(() => {
        saveBtn.disabled = false;
      });
    });

    const ta = block.createEl("textarea", {
      cls: "vb-edit-ta",
      attr: {
        rows: "5",
        "aria-label": `${headingLabel} Markdown`,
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
          void this.saveEditingSection(kind, headingLabel).finally(() => {
            saveBtn.disabled = false;
          });
        }
      }
    });
    requestAnimationFrame(() => ta.focus());
  }

  private startEditingSection(kind: EditableSection, currentText: string): void {
    if (this.editingSection !== null && this.editingDraft !== this.editingOriginal) {
      new Notice("Save or cancel your current section edit first.");
      return;
    }
    this.editingSection = kind;
    this.editingOriginal = currentText;
    this.editingDraft = currentText;
    this.confirmOverwriteSection = false;
    this.renderScrollBody();
  }

  private async saveEditingSection(
    kind: EditableSection,
    defaultHeading: string,
  ): Promise<void> {
    const draft = this.editingDraft;
    const expectedOriginal = this.editingOriginal;
    const force = this.confirmOverwriteSection;
    let conflicted = false;

    try {
      const saved = await this.runNoteMutation((latestNote) => {
        const latestBody = getSectionBodyText(findSection(latestNote, kind));
        if (!force && latestBody !== expectedOriginal) {
          conflicted = true;
          return false;
        }
        const canonical =
          kind === "description" ? "Description" : kind === "result" ? "Result" : "Checks";
        setSectionBody(latestNote, kind, defaultHeading || canonical, draft);
        return true;
      });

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

  private renderChecklistBlock(parent: HTMLElement, bodyComp: Component): void {
    const items = this.note ? getChecklistItems(this.note) : [];
    const doneCount = items.filter((i) => i.checked).length;

    const block = parent.createDiv({ cls: "vb-block" });
    const head = block.createDiv({ cls: "vb-block-head" });
    head.createEl("h3", { cls: "vb-block-title", text: "Checklist & follow-ups" });
    if (items.length > 0) {
      head.createSpan({
        cls: "vb-block-count",
        text: `${doneCount}/${items.length}`,
      });
    }

    if (items.length > 0) {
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
        const li = list.createEl("li", { cls: item.checked ? "is-done" : "" });
        const row = li.createDiv({ cls: "vb-check-row" });
        const cb = row.createEl("input", {
          type: "checkbox",
          attr: { "aria-label": item.text },
        });
        cb.checked = item.checked;
        cb.addEventListener("change", () => {
          cb.disabled = true;
          void this.handleToggleChecklist(item).finally(() => {
            cb.disabled = false;
          });
        });
        const labelEl = row.createDiv({ cls: "vb-check-text vb-md-inline" });
        void renderMarkdownInto(this.app, labelEl, item.text, this.sourcePath(), bodyComp);

        if (item.subLines.length > 0) {
          const subEl = li.createDiv({ cls: "vb-check-sub vb-md-render" });
          void renderMarkdownInto(
            this.app,
            subEl,
            item.subLines.join("\n"),
            this.sourcePath(),
            bodyComp,
          ).then(() => {
            // Nested sub-checkboxes inside rendered Markdown are read-only previews
            subEl.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((box) => {
              box.disabled = true;
              box.setAttribute("tabindex", "-1");
            });
          });
        }
      }
    }

    const form = block.createEl("form", { cls: "vb-add-check" });
    const input = form.createEl("input", {
      type: "text",
      attr: {
        placeholder: "Add follow-up or acceptance item...",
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

  private async handleToggleChecklist(target: ChecklistItem): Promise<void> {
    try {
      let found = true;
      await this.runNoteMutation((latestNote) => {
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
    const comments = this.note ? getComments(this.note) : [];
    const wrap = parent.createDiv({ cls: "vb-comments-section" });
    const head = wrap.createDiv({ cls: "vb-block-head" });
    head.createEl("h3", {
      cls: "vb-block-title",
      text: comments.length > 0 ? `Feedback & comments (${comments.length})` : "Feedback & comments",
    });

    if (comments.length === 0) {
      wrap.createDiv({
        cls: "vb-block vb-md-empty",
        text: "No comments yet. Use the box below to leave feedback, review notes, or ![[screenshot.png]] embeds.",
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
          this.renderScrollBody(identity);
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

  private renderRail(focusRemoveBtn = false): void {
    const rail = this.railEl;
    if (!rail || this.closed) return;
    rail.empty();
    this.railInputs.clear();

    const ctx = this.liveContext();
    if (!ctx) {
      rail.createEl("p", {
        cls: "vb-md-empty",
        text: "This card was removed from the board externally.",
      });
      return;
    }

    const { board, column, card } = ctx;
    const settings = this.opts.getSettings();

    // Column / Status select
    const statusField = rail.createDiv({ cls: "vb-field" });
    const statusId = `${this.idPrefix}-status`;
    statusField.createEl("label", { text: "Column / Status", attr: { for: statusId } });
    const select = statusField.createEl("select", { attr: { id: statusId } });
    for (const col of board.columns) {
      const opt = select.createEl("option", {
        value: col.id,
        text: col.title,
      });
      if (col.id === column.id) opt.selected = true;
    }
    select.addEventListener("change", () => {
      void this.handleColumnChange(select.value);
    });

    // Tags (diff strictly against this card's own previous tags)
    this.addTextField(rail, {
      key: "tags",
      label: "Tags",
      value: card.tags.join(" "),
      placeholder: "#code #security",
      onCommit: async (val, inputEl) => {
        const nextTags = normalizeTagList(val);
        const normalizedStr = nextTags.join(" ");
        inputEl.value = normalizedStr;

        let prevCardTags: string[] = [];
        let changed = false;
        const updated = await this.opts.mutateBoard(this.locator, ({ card: liveCard }) => {
          prevCardTags = [...liveCard.tags];
          if (normalizedStr === liveCard.tags.join(" ")) return false;
          liveCard.tags = nextTags;
          liveCard.dirty = true;
          changed = true;
        });
        if (!updated) {
          new Notice("Card no longer exists on the board.");
          return;
        }
        this.locator = locatorFromCard(updated.card);
        this.markRailCommitted("tags", normalizedStr);
        if (!changed) return;

        if (this.noteFile) {
          const prevLower = new Set(prevCardTags.map((t) => t.replace(/^#/, "").toLowerCase()));
          await this.runNoteMutation((latestNote) => {
            const kept = latestNote.meta.tags.filter(
              (t) => t.toLowerCase() === "kanban-card" || !prevLower.has(t.toLowerCase()),
            );
            setFrontmatterTags(latestNote, [
              ...kept,
              ...nextTags.map((t) => t.replace(/^#/, "")),
            ]);
            setFrontmatterField(latestNote, "updated", formatLocalDate());
            return true;
          });
          if (!this.closed) this.renderRail();
        }
      },
    });

    if (card.ticketId) {
      this.addTextField(rail, {
        key: "track",
        label: "Track",
        value: card.track ?? "",
        placeholder: "v1, v2, paper, app",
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

    this.addTextField(rail, {
      key: "due",
      label: "Due note",
      value: card.dueNote ?? "",
      placeholder: "Jan–Feb 2027",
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

    this.addTextField(rail, {
      key: "inline",
      label: "Inline board note",
      value: card.inlineNote ?? "",
      placeholder: "Pending: ...",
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

    if (card.ticketId) {
      rail.createDiv({ cls: "vb-rail-sep" });

      const meta = this.note?.meta;
      this.addMetaField(rail, "version", "Version", meta?.version ?? "", "0.42.0", true);
      this.addMetaField(rail, "review", "Review", meta?.review ?? "", "Approved (Round 2)", false);
      this.addMetaField(rail, "branch", "Branch", meta?.branch ?? "", "feat/...", true);
      this.addMetaField(rail, "pr", "PR", meta?.pr ?? "", "#129", true);

      const dates = rail.createDiv({ cls: "vb-rail-dates" });
      const createdBox = dates.createDiv();
      createdBox.createDiv({ cls: "vb-date-label", text: "Created" });
      createdBox.createDiv({ cls: "vb-date-val", text: meta?.created || "—" });
      const updatedBox = dates.createDiv();
      updatedBox.createDiv({ cls: "vb-date-label", text: "Updated" });
      updatedBox.createDiv({ cls: "vb-date-val", text: meta?.updated || "—" });

      const planned = plannedNotePathForCard(
        board,
        this.opts.boardFile,
        card,
        settings.defaultCardsFolder,
      );
      if (planned) {
        const wikiBox = rail.createDiv({ cls: "vb-wiki-box" });
        wikiBox.textContent = this.noteFile ? `[[${planned}]]` : `Lazy note: [[${planned}]]`;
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
        this.renderRail(true);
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
    if (focusRemoveBtn) {
      requestAnimationFrame(() => removeBtn.focus());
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
  ): void {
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
  }

  private addMetaField(
    parent: HTMLElement,
    key: "version" | "review" | "branch" | "pr",
    label: string,
    value: string,
    placeholder: string,
    mono: boolean,
  ): void {
    this.addTextField(parent, {
      key: `meta-${key}`,
      label,
      value,
      placeholder,
      mono,
      onCommit: async (nextVal, inputEl) => {
        const clean = nextVal.trim();
        inputEl.value = clean;
        const prev = this.note?.meta[key] ?? "";
        if (clean === prev) {
          this.markRailCommitted(`meta-${key}`, clean);
          return;
        }
        await this.runNoteMutation((latestNote) => {
          if (latestNote.meta[key] === clean) return false;
          setFrontmatterField(latestNote, key, clean);
          setFrontmatterField(latestNote, "updated", formatLocalDate());
          return true;
        });
        this.markRailCommitted(`meta-${key}`, clean);
        if (!this.closed) {
          this.renderHeaderMeta();
          this.renderRail();
        }
      },
    });
  }

  private async commitTitleChange(): Promise<void> {
    if (!this.titleTa) return;
    const raw = this.titleTa.value.replace(/[\r\n]+/g, " ").trim();
    const current = this.liveContext();
    if (!current) return;

    if (!raw && !current.card.ticketId) {
      this.titleTa.value = current.card.title;
      this.autoGrowTitle();
      return;
    }

    // Extract any inline #tag tokens typed directly into the title
    const { tags: extractedTags, text: cleanedTitle } = extractTagsAndCleanText(raw);
    const nextTitle = cleanedTitle;
    const mergedTags =
      extractedTags.length > 0
        ? mergeTagsUnique(current.card.tags, extractedTags)
        : current.card.tags;

    if (
      nextTitle === current.card.title &&
      mergedTags.join(" ") === current.card.tags.join(" ")
    ) {
      this.titleTa.value = nextTitle;
      this.autoGrowTitle();
      return;
    }

    try {
      const updated = await this.opts.mutateBoard(this.locator, ({ card }) => {
        card.title = nextTitle;
        if (extractedTags.length > 0) {
          card.tags = mergeTagsUnique(card.tags, extractedTags);
        }
        card.dirty = true;
      });
      if (!updated) {
        new Notice("Card no longer exists on the board.");
        return;
      }
      this.locator = locatorFromCard(updated.card);
      this.titleTa.value = updated.card.title;
      this.autoGrowTitle();

      if (this.noteFile) {
        await this.runNoteMutation((latestNote) => {
          updateNoteHeadingTitle(latestNote, updated.card.ticketId, updated.card.title);
          if (extractedTags.length > 0) {
            setFrontmatterTags(latestNote, [
              ...latestNote.meta.tags,
              ...extractedTags.map((t) => t.replace(/^#/, "")),
            ]);
          }
          setFrontmatterField(latestNote, "updated", formatLocalDate());
          return true;
        });
      }
      if (!this.closed) this.renderRail();
    } catch (err) {
      new Notice(`Could not save title: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async handleColumnChange(targetColId: string): Promise<void> {
    try {
      let targetTitle = "";
      let wipWarning: string | null = null;
      const settings = this.opts.getSettings();

      const updated = await this.opts.mutateBoard(this.locator, ({ board, column, card, index }) => {
        if (column.id === targetColId) return false;
        const targetCol = board.columns.find((c) => c.id === targetColId);
        if (!targetCol || index < 0 || index >= column.cards.length) return false;

        column.cards.splice(index, 1);
        applyColumnMoveToCard(card, targetCol.category, settings.stampDoneDate);
        targetCol.cards.unshift(card);
        targetTitle = targetCol.title;

        const activeCount = targetCol.cards.filter((c) => !c.isRuleOrNote).length;
        if (targetCol.wipLimit !== null && activeCount > targetCol.wipLimit) {
          wipWarning = `${targetCol.title} is now at ${activeCount}/${targetCol.wipLimit} (soft WIP limit).`;
        }
      });

      if (!updated) {
        new Notice("Could not move card: it was removed or changed externally.");
        if (!this.closed) this.renderRail();
        return;
      }
      this.locator = locatorFromCard(updated.card);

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

  private async handleOpenFullNote(): Promise<void> {
    if (this.hasUnsavedDraft()) {
      this.showDiscardBar();
      return;
    }
    try {
      const file = await this.enqueueWrite(() => this.ensureNoteFile());
      const targetPath = file.path;
      this.forceClosing = true;
      this.close();
      await this.app.workspace.openLinkText(targetPath, this.opts.boardFile.path, false);
    } catch (err) {
      new Notice(`Could not open note: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
