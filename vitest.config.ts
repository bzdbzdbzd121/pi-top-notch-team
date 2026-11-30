import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    include: ["src/**/*.test.ts", "member.test.ts"],
    setupFiles: ["./src/test/setup-env.ts"],
  },
});
