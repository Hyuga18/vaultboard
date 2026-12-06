import esbuild from "esbuild";
import { copyFileSync, mkdirSync } from "node:fs";
import process from "node:process";

const prod = process.argv[2] === "production";

mkdirSync("dist", { recursive: true });

const copyStatic = () => {
  copyFileSync("manifest.json", "dist/manifest.json");
  copyFileSync("src/styles.css", "dist/styles.css");
};

const ctx = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: ["obsidian", "electron", "@codemirror/*", "@lezer/*"],
  format: "cjs",
  target: "es2022",
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  minify: prod,
  outfile: "dist/main.js",
  plugins: [
    {
      name: "copy-static",
      setup(build) {
        build.onEnd((result) => {
          if (result.errors.length === 0) copyStatic();
        });
      },
    },
  ],
});

if (prod) {
  await ctx.rebuild();
  await ctx.dispose();
} else {
  await ctx.watch();
}
