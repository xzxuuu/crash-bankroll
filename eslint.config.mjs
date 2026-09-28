import tseslint from "typescript-eslint";
import js from "@eslint/js";
import globals from "globals";

export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/dist/**", "apps/**", "target/**"] },
  js.configs.recommended,
  {
    // The operator scripts are the one place a typo is not caught by the type checker,
    // and a mistyped identifier in one of them only shows up when it is run against a
    // live chain, which is a poor time to find out.
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: globals.node
    },
    rules: {
      "no-undef": "error",
      "no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "no-await-in-loop": "off"
    }
  }
);
