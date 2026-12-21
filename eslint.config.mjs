import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next (excluding build/**, which holds active Vite/Worker sources):
    ".next/**",
    "out/**",
    "!build/",
    "!build/**",
    "next-env.d.ts",
    "dist/**",
    "release-artifacts/**",
    ".sites-runtime/**",
    ".wrangler/**",
  ]),
]);

export default eslintConfig;
