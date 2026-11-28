import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    env: {
      NODE_ENV: "test",
    },
    include: ["test/**/*.test.js"],
    setupFiles: ["./test/setup.js"],
    // mongodb-memory-server can take a while to download/start on a cold
    // cache (first run in CI or on a fresh machine).
    hookTimeout: 60000,
    testTimeout: 15000,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "lcov"],
      // The API layer: every route, controller, middleware, model and
      // utility the HTTP + Socket.IO API is built from.
      include: [
        "app.js",
        "realtime.js",
        "controllers/**",
        "middlewares/**",
        "routes/**",
        "model/**",
        "schemas/**",
        "utils/**",
      ],
      // Deliberately NOT included (process bootstrap, not API logic):
      //   index.js     - connects to MONGO_URL and calls listen()
      //   api/index.js - one-line re-export for Vercel
      // CI fails if API-layer coverage drops below these floors.
      thresholds: {
        lines: 95,
        statements: 95,
        functions: 95,
        branches: 90,
      },
    },
  },
});
