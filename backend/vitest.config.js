import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.js"],
    exclude: ["node_modules/**", "prisma/**", "test-*.js", "testServer.js"],
    clearMocks: true,
    restoreMocks: true,
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "lcov"],
      reportsDirectory: "./coverage",
      include: [
        "app.js",
        "aiRoutes.js",
        "aiService.js",
        "emailService.js",
        "monitoringEngine.js",
        "rateLimiter.js",
        "securityUtils.js",
        "ssrfProtection.js",
      ],
      exclude: ["tests/**", "test-*.js", "testServer.js", "server.js", "prisma.js"],
    },
  },
});
