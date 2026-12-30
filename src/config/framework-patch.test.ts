import { test } from "node:test";
import assert from "node:assert/strict";
import { getFrameworkConfig } from "mcp-server-framework";

// mcp-server-framework 1.2.0 targets zod 3. With zod 4, `.default()` skips the transform, so its
// "15m" / "10mb" / "prometheus" defaults would reach the config unparsed. patches/ fixes that;
// this fails if the patch is missing or no longer applies after a framework upgrade.
test("framework defaults are parsed under zod 4", () => {
  for (const key of ["MCP_RATE_LIMIT_WINDOW_MS", "LOG_MAX_FILE_SIZE", "OTEL_METRICS_EXPORTER"]) {
    Reflect.deleteProperty(process.env, key);
  }
  const framework = getFrameworkConfig();
  assert.equal(framework.MCP_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000);
  assert.equal(framework.LOG_MAX_FILE_SIZE, 10 * 1024 * 1024);
  assert.deepEqual(framework.OTEL_METRICS_EXPORTER, ["prometheus"]);
});
