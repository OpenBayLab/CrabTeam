import jsxA11y from "eslint-plugin-jsx-a11y";
import tseslint from "typescript-eslint";

const phosphorHidden = {
  meta: {
    type: "problem",
    schema: [],
    messages: { miss: "ph 图标需要 aria-hidden" },
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type !== "JSXIdentifier" || node.name.name !== "i") return;
        const cls = node.attributes.find((attr) => (
          attr.type === "JSXAttribute" && attr.name.type === "JSXIdentifier" && attr.name.name === "className"
        ));
        if (!cls || !/ph[- ]/.test(context.sourceCode.getText(cls))) return;
        const hidden = node.attributes.some((attr) => (
          attr.type === "JSXAttribute" && attr.name.type === "JSXIdentifier" && attr.name.name === "aria-hidden"
        ));
        if (!hidden) context.report({ node, messageId: "miss" });
      },
    };
  },
};

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**"] },
  {
    files: ["src/**/*.{ts,tsx}"],
    extends: [jsxA11y.flatConfigs.strict],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    plugins: {
      ax: { rules: { "phosphor-hidden": phosphorHidden } },
    },
    rules: {
      "ax/phosphor-hidden": "error",
    },
  },
);
