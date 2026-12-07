import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const DEFAULT_VAULT = "/Users/meinardga/Library/Mobile Documents/iCloud~md~obsidian/Documents/Meinard";
const vaultDir = process.env.OBSIDIAN_VAULT_DIR || DEFAULT_VAULT;
const target = join(vaultDir, ".obsidian", "plugins", "vaultboard");

if (!existsSync(join(vaultDir, ".obsidian"))) {
  console.error(`Vault not found at ${vaultDir} (missing .obsidian folder). Set OBSIDIAN_VAULT_DIR to override.`);
  process.exit(1);
}

mkdirSync(target, { recursive: true });
for (const file of ["main.js", "manifest.json", "styles.css"]) {
  copyFileSync(join("dist", file), join(target, file));
}
console.log(`Installed VaultBoard to ${target}`);
