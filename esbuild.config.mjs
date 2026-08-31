import esbuild from "esbuild";
import process from "process";
import fs from "fs";
import path from "path";
import { builtinModules } from "module";

const prod = process.argv[2] === "production";

// 构建产物直接输出到测试 vault 的插件目录，Obsidian 里启用后即可调试
const outdir = "C:/Users/heather.wang/Documents/Obsidian Vault/.obsidian/plugins/alldian";
fs.mkdirSync(outdir, { recursive: true });

// 每次构建结束后，把 manifest.json / styles.css 一并复制到输出目录
const copyStatic = {
  name: "copy-static",
  setup(build) {
    build.onEnd(() => {
      for (const f of ["manifest.json", "styles.css"]) {
        fs.copyFileSync(f, path.join(outdir, f));
      }
    });
  },
};

const context = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: [
    "obsidian",
    "electron",
    "@codemirror/autocomplete",
    "@codemirror/collab",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/search",
    "@codemirror/state",
    "@codemirror/view",
    "@lezer/common",
    "@lezer/highlight",
    "@lezer/lr",
    ...builtinModules,
  ],
  format: "cjs",
  target: "es2018",
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  minify: prod,
  outfile: path.join(outdir, "main.js"),
  plugins: [copyStatic],
});

if (prod) {
  await context.rebuild();
  await context.dispose();
  process.exit(0);
} else {
  await context.watch();
}
