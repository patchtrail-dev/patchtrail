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

console.log("[patchtrail] built ../orca-plugin/src/core.mjs");
