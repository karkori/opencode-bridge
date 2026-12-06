import js from "@eslint/js";
import prettierConfig from "eslint-config-prettier";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**", "coverage/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    files: ["src/**/*.ts", "tests/unit/**/*.ts", "tests/e2e/**/*.ts"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-floating-promises": "error",
      "no-console": ["error", { allow: ["error", "warn"] }],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@modelcontextprotocol/sdk", "@modelcontextprotocol/sdk/*"],
              message:
                "AGENTS.md invariant #8: @modelcontextprotocol/sdk (v1) is forbidden. Use @modelcontextprotocol/server (v2).",
            },
            {
              group: ["@opencode-ai/sdk", "@opencode-ai/sdk/*"],
              message:
                "AGENTS.md invariant #8: @opencode-ai/sdk (v1) is forbidden. Use @opencode/client (2.x).",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["ui/**/*.ts", "tests/ui/**/*.ts"],
    languageOptions: {
      parserOptions: {
        project: "./tsconfig.ui.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-floating-promises": "error",
      "no-console": ["error", { allow: ["error", "warn"] }],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@modelcontextprotocol/sdk", "@modelcontextprotocol/sdk/*"],
              message:
                "AGENTS.md invariant #8: @modelcontextprotocol/sdk (v1) is forbidden. Use @modelcontextprotocol/ext-apps.",
            },
            {
              group: ["@opencode-ai/sdk", "@opencode-ai/sdk/*"],
              message: "AGENTS.md invariant #8: @opencode-ai/sdk (v1) is forbidden.",
            },
          ],
        },
      ],
      "no-restricted-properties": [
        "error",
        {
          property: "innerHTML",
          message:
            "AGENTS.md invariant #7: never assign innerHTML with untrusted content. Build DOM safely via textContent or the ui/dom.ts helpers.",
        },
        {
          property: "outerHTML",
          message:
            "AGENTS.md invariant #7: avoid outerHTML string assignment. Use textContent and ui/dom.ts helpers instead.",
        },
        {
          property: "insertAdjacentHTML",
          message:
            "AGENTS.md invariant #7: avoid HTML string insertion. Build DOM nodes and insert them with replaceChildren/append.",
        },
        {
          object: "document",
          property: "write",
          message: "AGENTS.md invariant #7: document.write is forbidden in the MCP App panel.",
        },
      ],
    },
  },
  {
    files: ["scripts/**/*.mjs"],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: {
        console: "readonly",
        process: "readonly",
        URL: "readonly",
      },
    },
  },
  prettierConfig,
);
