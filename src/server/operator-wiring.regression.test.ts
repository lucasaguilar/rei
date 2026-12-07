import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The operator route is called by the conversation store, a server with no Origin, no bearer token
 * of REI's and a public Host — so the route table must mark it guard- and auth-exempt (its
 * signature is the gate), and must build it once over the SAME channels that serve customers:
 * their queues order the operator's message with the agent's replies, and the web channel's
 * registry holds the pages it must reach.
 *
 * The wiring is in routes.ts (the table) and server.ts (which builds it and iterates it).
 */
const serverSource = fs.readFileSync(path.resolve(__dirname, "../server.ts"), "utf8");
const routesSource = fs.readFileSync(path.resolve(__dirname, "routes.ts"), "utf8");

describe("server wires the operator route", () => {
  it("builds the route table once, before the request handler", () => {
    expect(serverSource.match(/buildRoutes\(/g) ?? []).toHaveLength(1);
    expect(serverSource.indexOf("buildRoutes(")).toBeLessThan(serverSource.indexOf("http.createServer("));
  });

  it("builds the operator webhook once in the table", () => {
    expect(routesSource.match(/createOperatorWebhook\(/g) ?? []).toHaveLength(1);
    expect(routesSource).toMatch(/createOperatorWebhook\(\{[\s\S]*?whatsapp:[\s\S]*?web:[\s\S]*?\}\)/);
  });

  it("marks the operator route guard- and auth-exempt", () => {
    const entry = routesSource.slice(routesSource.indexOf("isOperatorRequest("));
    expect(entry).toContain("guardExempt: true");
    expect(entry).toContain("authExempt: true");
  });

  it("routes the table before the bearer-token check", () => {
    const table = serverSource.indexOf("routes.find(");
    expect(table).toBeGreaterThan(-1);
    expect(table).toBeLessThan(serverSource.indexOf("if (AUTH_TOKEN) {"));
  });
});
