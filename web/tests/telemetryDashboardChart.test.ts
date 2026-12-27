import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

function loadRenderTrendSVG() {
  const htmlPath = path.resolve(import.meta.dirname, "../../internal/relay/telemetry_dashboard.html");
  const html = fs.readFileSync(htmlPath, "utf8");
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, "expected inline <script> in telemetry_dashboard.html");
  const sandbox: Record<string, unknown> = {
    localStorage: { getItem: () => "light", setItem: () => {} },
    document: { documentElement: { dataset: {} }, getElementById: () => ({ innerHTML: "", querySelectorAll: () => [] }) },
    location: { host: "relay.test" },
    fetch: () => new Promise(() => {}),
    URLSearchParams,
  };
  vm.runInNewContext(match[1], sandbox);
  return sandbox.renderTrendSVG as (dailyAsc: Record<string, unknown>[], metric: string) => string;
}

const sampleDays = [
  { day: "2026-12-23", activeInstalls: 12, newInstalls: 5, activatedInstalls: 3, activeTopics24h: 48, agentTurns24h: 320, tokens24h: 12_000_000, cacheReadTokens24h: 8_000_000 },
  { day: "2026-12-24", activeInstalls: 20, newInstalls: 25, activatedInstalls: 8, activeTopics24h: 95, agentTurns24h: 1450, tokens24h: 45_000_000, cacheReadTokens24h: 31_000_000 },
  { day: "2026-12-25", activeInstalls: 24, newInstalls: 9, activatedInstalls: 8, activeTopics24h: 112, agentTurns24h: 1890, tokens24h: 58_000_000, cacheReadTokens24h: 40_000_000 },
  { day: "2026-12-26", activeInstalls: 45, newInstalls: 18, activatedInstalls: 18, activeTopics24h: 245, agentTurns24h: 5200, tokens24h: 180_000_000, cacheReadTokens24h: 130_000_000 },
  { day: "2026-12-27", activeInstalls: 10, newInstalls: 0, activatedInstalls: 1, activeTopics24h: 5, agentTurns24h: 42, tokens24h: 900_000, cacheReadTokens24h: 1_200_000 },
];

test("telemetry trend SVG keeps every bar and point inside plot bounds across all metrics", () => {
  const renderTrendSVG = loadRenderTrendSVG();
  const cases = [sampleDays, [sampleDays[0]], [{ day: "2026-12-27", activeInstalls: 0, newInstalls: 0, activatedInstalls: 0, activeTopics24h: 0, agentTurns24h: 0, tokens24h: 0, cacheReadTokens24h: 0 }]];
  for (const rows of cases) {
    for (const metric of ["active", "activated", "retention", "turns", "tokens"]) {
      const svg = renderTrendSVG(rows, metric);
      for (const m of svg.matchAll(/<rect\b([^>]+)\/>/g)) {
        const attrs = Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(a => [a[1], a[2]]));
        if (attrs.class === "chart-hit") continue;
        const y = Number(attrs.y), h = Number(attrs.height);
        assert.ok(Number.isFinite(y) && Number.isFinite(h), `${metric}: finite rect coords`);
        assert.ok(y >= 21.9 && y + h <= 204.1, `${metric}: bar rect out of plot bounds (y=${y}, h=${h})`);
      }
      for (const m of svg.matchAll(/<circle\b[^>]*cy="([^"]+)"/g)) {
        const cy = Number(m[1]);
        assert.ok(cy >= 21.9 && cy <= 204.1, `${metric}: point cy out of plot bounds (cy=${cy})`);
      }
      if (metric === "activated" || metric === "turns") {
        assert.match(svg, /text-anchor="start"/, `${metric}: expected right Y-axis ticks`);
      }
    }
  }
});
