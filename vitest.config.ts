import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@learning-sdk\/ag-ui$/, replacement: at("packages/ag-ui/src/index.ts") },
      { find: /^@learning-sdk\/core\/internal$/, replacement: at("packages/core/src/internal.ts") },
      { find: /^@learning-sdk\/core$/, replacement: at("packages/core/src/index.ts") },
      { find: /^@learning-sdk\/server$/, replacement: at("packages/server/src/index.ts") },
      { find: /^@learning-sdk\/browser\/auto$/, replacement: at("packages/browser/src/auto.ts") },
      { find: /^@learning-sdk\/react$/, replacement: at("packages/react/src/index.ts") },
      { find: /^@learning-sdk\/vue$/, replacement: at("packages/vue/src/index.ts") },
      { find: /^@learning-sdk\/browser$/, replacement: at("packages/browser/src/index.ts") },
      { find: /^@learning-sdk\/atif$/, replacement: at("packages/atif/src/index.ts") },
      { find: /^learning-sdk\/browser$/, replacement: at("packages/learning-sdk/src/browser.ts") },
      { find: /^learning-sdk$/, replacement: at("packages/learning-sdk/src/index.ts") },
    ],
  },
  test: { include: ["tests/**/*.test.ts"] },
});
