// Bundles the human screen into dist/, which the Worker serves as static assets.
import { copyFile } from "node:fs/promises";
import { build } from "esbuild";

await build({
  entryPoints: ["web/main.ts", "web/style.css"],
  bundle: true,
  minify: true,
  format: "esm",
  target: "es2022",
  outdir: "dist",
});
await Promise.all(["index.html", "icon.svg", "_headers"].map((file) => copyFile(`web/${file}`, `dist/${file}`)));
