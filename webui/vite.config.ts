import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const root = dirname(fileURLToPath(import.meta.url));
const hubPkg = JSON.parse(readFileSync(resolve(root, "../hub/package.json"), "utf8")) as { version: string };

function woff2OnlyFontFace() {
  return {
    name: "woff2-only-font-face",
    enforce: "pre" as const,
    transform(code: string, id: string) {
      const cleanId = id.split("?")[0].replaceAll("\\", "/");
      if (!cleanId.endsWith(".css")) return null;
      if (!cleanId.includes("/@fontsource/") && !cleanId.includes("/@phosphor-icons/")) return null;
      // 上游字体 CSS 同时声明了 .woff/.ttf/.svg 回退源，vite-plugin-singlefile 会将全部引用源一并 base64 内联导致单文件膨胀数 MB，此处仅保留现代浏览器均支持的 .woff2 源。
      return code.replace(/@font-face\s*\{[^}]*\}/g, (block) => block.replace(/src:\s*([^;]+);/, (full, srcList: string) => {
        const woff2 = srcList.match(/url\([^)]*\.woff2['"]?\)\s*format\(['"]woff2['"]\)/);
        if (!woff2) throw new Error(`Missing woff2 source in ${cleanId}: ${full}`);
        return `src: ${woff2[0]};`;
      }));
    },
  };
}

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
  define: {
    __APP_VERSION__: JSON.stringify(hubPkg.version),
  },
  plugins: [woff2OnlyFontFace(), react(), viteSingleFile(), publishWebui()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    cssCodeSplit: false,
    assetsInlineLimit: 100000000,
  },
});
