import { build } from "esbuild";
import fs from "node:fs";

const only = process.argv[2]; // "widgets" | "server" | undefined

fs.mkdirSync("dist/widgets", { recursive: true });

if (!only || only === "widgets") {
  await build({
    entryPoints: { dashboard: "src/widgets/dashboard.ts", review: "src/widgets/review.ts" },
    outdir: "dist/widgets",
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    minify: true,
    legalComments: "none",
  });
  fs.copyFileSync("src/widgets/widgets.css", "dist/widgets/widgets.css");
  console.log("widgets built");
}

if (!only || only === "server") {
  await build({
    entryPoints: ["src/index.ts"],
    outfile: "dist/server.js",
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    packages: "external",
    sourcemap: true,
  });
  console.log("server built");
}
