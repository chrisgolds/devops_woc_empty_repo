import js from "@eslint/js";
import globals from "globals";

export default [
  {
    ignores: ["**/node_modules/**"],
  },
  js.configs.recommended,
  {
    // Express servers (CommonJS, Node)
    files: ["src/*/index.js", "*.test.js"],
    languageOptions: {
      sourceType: "commonjs",
      globals: globals.node,
    },
  },
  {
    // Front-end scripts served to the browser
    files: ["src/*/public/**/*.js"],
    languageOptions: {
      sourceType: "script",
      globals: globals.browser,
    },
  },
];
