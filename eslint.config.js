import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**", "web/dist/**"] },

  // Baseline for every file (config scripts included): syntax + TS style, no type information.
  js.configs.recommended,
  ...tseslint.configs.recommended,

  // Server: adds type-aware rules where a tsconfig program is available.
  {
    files: ["src/**/*.ts"],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: ["./tsconfig.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },

  // Web: React correctness. Type checking is `npm run typecheck:web`'s job, so the linter stays
  // project-less here instead of spinning up a second TS program on every lint run.
  {
    files: ["web/src/**/*.{ts,tsx}", "web/test/**/*.{ts,tsx}"],
    plugins: { "react-hooks": reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,
      // Data fetching here is hand-rolled (no query library): effects kick off requests whose
      // callbacks set state. The rule cannot see through the async boundary and flags every one.
      "react-hooks/set-state-in-effect": "off",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },

  // Dev scripts: plain Node ESM, no TypeScript program behind them.
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: { sourceType: "module", globals: globals.node },
    rules: {
      "@typescript-eslint/no-require-imports": "off",
    },
  },

  // Favicon build: mostly Node, but its rendering callback is serialized into a page and runs in Chromium,
  // where `Image`, `document` and `btoa` are real. Declare both worlds for this file only.
  {
    files: ["scripts/build-favicon.mjs"],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },

  // Tests get the relaxed set: non-null assertions and loose fixtures are acceptable here.
  {
    files: ["test/**/*.ts", "web/test/**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/require-await": "off",
    },
  },
);
