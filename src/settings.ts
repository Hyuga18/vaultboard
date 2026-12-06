import { Notice, PluginSettingTab, Setting, type App } from "obsidian";
import type VaultBoardPlugin from "./main";
import { isSafeVaultPath } from "./parser/board-md";
import type { VaultBoardPluginSettings } from "./types";

export const DEFAULT_SETTINGS: VaultBoardPluginSettings = {
  authorName: "Meinard",
  autoOpenKanbanPluginBoards: false,
  defaultCardsFolder: "15 Kanban/Cards",
  stampDoneDate: true,
  compactByDefault: false,
};

export class VaultBoardSettingTab extends PluginSettingTab {
  private readonly plugin: VaultBoardPlugin;

  constructor(app: App, plugin: VaultBoardPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName("VaultBoard").setHeading();

    new Setting(containerEl)
      .setName("Comment author name")
      .setDesc("Stamped on new comments appended to card notes (YYYY-MM-DD HH:mm · Author).")
      .addText((text) =>
        text
          .setPlaceholder("Meinard")
          .setValue(this.plugin.settings.authorName)
          .onChange(async (value) => {
            this.plugin.settings.authorName = value.trim() || "Meinard";
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Auto-open kanban-plugin boards")
      .setDesc(
        "Automatically open notes with `kanban-plugin: board` in VaultBoard. Leave off while running the community Kanban plugin side by side (use right-click → Open with VaultBoard or add `vaultboard: true` to frontmatter).",
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoOpenKanbanPluginBoards)
          .onChange(async (value) => {
            this.plugin.settings.autoOpenKanbanPluginBoards = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Default card notes folder")
      .setDesc(
        "Vault-relative fallback folder when a board has no `new-note-folder` in its `%% kanban:settings` block.",
      )
      .addText((text) => {
        text
          .setPlaceholder("15 Kanban/Cards")
          .setValue(this.plugin.settings.defaultCardsFolder)
          .onChange(async (value) => {
            // Strip only trailing slashes so leading `/` is properly rejected as non-relative
            const clean = value.trim().replace(/\/+$/g, "");
            if (!clean || !isSafeVaultPath(clean)) return;
            this.plugin.settings.defaultCardsFolder = clean;
            await this.plugin.saveSettings();
          });
        text.inputEl.addEventListener("blur", () => {
          const clean = text.getValue().trim().replace(/\/+$/g, "");
          if (!clean || !isSafeVaultPath(clean)) {
            new Notice(
              "Invalid folder path. Use a vault-relative path without leading `/`, `..`, `.obsidian`, or `[]|#^`.",
            );
            text.setValue(this.plugin.settings.defaultCardsFolder);
          }
        });
      });

    new Setting(containerEl)
      .setName("Stamp date when moving to Done")
      .setDesc("Prefix newly completed ticket cards with `YYYY-MM-DD · ` if not already dated.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.stampDoneDate).onChange(async (value) => {
          this.plugin.settings.stampDoneDate = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Compact cards by default")
      .setDesc("Start newly opened boards with single-line card titles and tighter padding.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.compactByDefault).onChange(async (value) => {
          this.plugin.settings.compactByDefault = value;
          await this.plugin.saveSettings();
        }),
      );
  }
}
