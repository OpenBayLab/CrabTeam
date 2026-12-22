import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

const fsBan = [
  { name: "node:fs", message: "只有 store 可以 import node:fs" },
  { name: "node:fs/promises", message: "只有 store 可以 import node:fs" },
  { name: "fs", message: "只有 store 可以 import node:fs" },
  { name: "fs/promises", message: "只有 store 可以 import node:fs" },
];

const httpBan = [
  { name: "node:http", message: "H1 不 import node:http" },
  { name: "node:https", message: "H1 不 import node:http" },
  { name: "http", message: "H1 不 import node:http" },
  { name: "https", message: "H1 不 import node:http" },
];

function entry(name) {
  return {
    group: [`../${name}/*`, `!../${name}/index.js`, `./${name}/*`, `!./${name}/index.js`],
    message: `跨模块只 import ${name}/index.js`,
  };
}

const entryOnly = ["store", "auth", "api", "team", "planning", "message", "project", "event", "files", "agentlink", "sandbox"].map(entry);

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**", "dev_data/**", ".tmp/**", "assets/download/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{js,mjs,ts}"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: { ...globals.node },
    },
  },
  {
    files: ["src/auth/**/*.ts", "src/shared/**/*.ts", "src/team/**/*.ts", "src/planning/**/*.ts", "src/message/**/*.ts", "src/project/**/*.ts", "src/event/**/*.ts", "src/files/**/*.ts", "src/agentlink/**/*.ts", "src/sandbox/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "no-restricted-imports": ["error", { paths: [...fsBan, ...httpBan], patterns: entryOnly }],
    },
  },
  {
    files: ["src/store/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "no-restricted-imports": ["error", { paths: httpBan, patterns: entryOnly }],
    },
  },
  {
    files: ["src/api/**/*.ts", "src/bootstrap.ts", "src/cli.ts"],
    rules: {
      "no-restricted-imports": ["error", { paths: fsBan, patterns: entryOnly }],
    },
  },
  {
    files: ["assets/**/*.js"],
    rules: {
      "@typescript-eslint/no-require-imports": "off",
    },
  },
);
