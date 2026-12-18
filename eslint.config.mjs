import js from "@eslint/js";
import globals from "globals";

export default [
  {
    ignores: ["**/node_modules/**", "uploads/**"],
  },
  js.configs.recommended,
  {
    // Express server and unit tests (CommonJS, Node)
    files: ["index.js", "*.test.js"],
    languageOptions: {
      sourceType: "commonjs",
      globals: globals.node,
    },
  },
  {
    // Front-end scripts served to the browser
    files: ["public/**/*.js"],
    languageOptions: {
      sourceType: "script",
      globals: globals.browser,
    },
  },
];
