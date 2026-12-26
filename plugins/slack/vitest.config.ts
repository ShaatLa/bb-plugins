import { defineConfig } from "vitest/config";
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: { globalSetup: ["@get-bb/plugin-sdk/testing/vitest-global-setup"], testTimeout: 15000 },
});
