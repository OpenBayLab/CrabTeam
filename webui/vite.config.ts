import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const root = dirname(fileURLToPath(import.meta.url));

function publishWebui() {
  return {
    name: "publish-webui",
    apply: "build" as const,
    closeBundle() {
      const html = resolve(root, "dist/index.html");
      const dest = resolve(root, "../client/webui.html");
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(html, dest);
      execFileSync(process.execPath, [resolve(root, "../hub/scripts/sync-client.mjs")], { stdio: "inherit" });
    },
  };
}

export default defineConfig({
  plugins: [react(), viteSingleFile(), publishWebui()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    cssCodeSplit: false,
    assetsInlineLimit: 100000000,
  },
});
