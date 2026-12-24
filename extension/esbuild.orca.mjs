import { copyFile } from "node:fs/promises";
import esbuild from "esbuild";

await esbuild.build({
  entryPoints: ["src/core-entry.ts"],
  bundle: true,
  outfile: "../orca-plugin/src/core.mjs",
  format: "esm",
  platform: "node",
  target: "node20",
  sourcemap: false,
  minify: false,
  legalComments: "none",
});

await copyFile("../orca-plugin/src/core.mjs", "../cli/core.mjs");
console.log("[patchtrail] built shared Orca and CLI core");
