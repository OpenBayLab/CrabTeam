import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

function entry(name) {
  return {
    group: [`../${name}/*`, `!../${name}/index.js`, `./${name}/*`, `!./${name}/index.js`],
    message: `跨模块只 import ${name}/index.js`,
  };
}

const entryOnly = ["link", "registry", "wakes", "scheduler", "llm", "context", "loop", "tools"].map(entry);

export default tseslint.config(
  { ignores: ["node_modules/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{js,ts}"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: { ...globals.node },
    },
  },
  {
    files: ["src/**/*.ts"],
    ignores: ["**/*.test.ts", "src/main.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: entryOnly }],
    },
  },
);
