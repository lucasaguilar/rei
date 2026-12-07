import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The web channel's route is public and has its own gates (web-http.ts), so the route table must
 * mark it guard- and auth-exempt, and must build the channel once (or its per-session queue and
 * rate limits hold nothing — the bug whatsapp-wiring pins for WhatsApp).
 *
 * server.ts builds the channel and the table; routes.ts registers the route with its exemptions.
 */
const serverSource = fs.readFileSync(path.resolve(__dirname, "../server.ts"), "utf8");
const routesSource = fs.readFileSync(path.resolve(__dirname, "routes.ts"), "utf8");

describe("server wires the web channel", () => {
  it("builds the channel once, before the request handler", () => {
    expect(serverSource.match(/createWebChannelFor\(/g) ?? []).toHaveLength(1);
    expect(serverSource.indexOf("createWebChannelFor(")).toBeLessThan(serverSource.indexOf("http.createServer("));
  });

  it("builds the event registry once, and hands it to the channel", () => {
    expect(serverSource.match(/createWebEvents\(/g) ?? []).toHaveLength(1);
    expect(serverSource.indexOf("createWebEvents(")).toBeLessThan(serverSource.indexOf("http.createServer("));
    expect(serverSource).toMatch(/createWebChannelFor\(agent, WORKSPACE_PATH, webEvents\)/);
  });

  it("registers the web route in the table, guard- and auth-exempt", () => {
    const entry = routesSource.slice(routesSource.indexOf("isWebChannelRequest("));
    expect(entry).toContain("guardExempt: true");
    expect(entry).toContain("authExempt: true");
    expect(entry).toContain("handleWebChannelRequest");
  });

  it("routes the table before the bearer-token check", () => {
    const table = serverSource.indexOf("routes.find(");
    expect(table).toBeGreaterThan(-1);
    expect(table).toBeLessThan(serverSource.indexOf("if (AUTH_TOKEN) {"));
  });
});
