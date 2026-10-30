import { describe, it, expect, vi, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { createWebEvents, type EventSink } from "./web-events.js";

/**
 * Who is listening on each widget session, so a message REI did not write as a reply — an
 * operator's — can reach the visitor's open page. The HTTP side is in web-http.test.ts.
 */

const SESSION = "3f2b9c1e-0000-4000-8000-000000000001";
const IP = "203.0.113.7";

/** A response-like sink: records what was written, and closes like a socket does. */
function sink() {
  const emitter = new EventEmitter();
  const written: string[] = [];
  const s: EventSink & { written: string[]; close: () => void } = {
    written,
    write: (chunk: string) => {
      written.push(chunk);
      return true;
    },
    on: (event, fn) => void emitter.on(event, fn),
    close: () => emitter.emit("close"),
  };
  return s;
}

afterEach(() => vi.useRealTimers());

describe("createWebEvents", () => {
  it("delivers an operator's message to the visitor's open page", () => {
    const events = createWebEvents();
    const page = sink();
    events.open(SESSION, IP, page);

    const delivered = events.publish(SESSION, { type: "operator", content: "Hola, soy Martín", operator_name: "Martín" });

    expect(delivered).toBe(true);
    expect(page.written).toContain(
      `data: ${JSON.stringify({ type: "operator", content: "Hola, soy Martín", operator_name: "Martín" })}\n\n`,
    );
  });

  it("says nobody was listening when the visitor left — the operator must know it did not arrive", () => {
    const events = createWebEvents();
    const other = sink();
    events.open("another-session", IP, other);

    expect(events.publish(SESSION, { type: "operator", content: "¿Seguís ahí?" })).toBe(false);
    expect(other.written.join("")).not.toContain("Seguís");
  });

  it("reaches every tab the visitor has open", () => {
    const events = createWebEvents();
    const [a, b] = [sink(), sink()];
    events.open(SESSION, IP, a);
    events.open(SESSION, IP, b);

    events.publish(SESSION, { type: "operator", content: "hola" });

    expect(a.written.join("")).toContain("hola");
    expect(b.written.join("")).toContain("hola");
  });

  it("forgets a page once its connection closes", () => {
    const events = createWebEvents();
    const page = sink();
    events.open(SESSION, IP, page);
    page.close();

    expect(events.publish(SESSION, { type: "operator", content: "hola" })).toBe(false);
    expect(events.connections()).toBe(0);
  });

  it("caps open streams per session and per address: each one holds a socket", () => {
    const events = createWebEvents({ perSession: 2, perIp: 3 });

    expect(events.open(SESSION, IP, sink())).toBe(true);
    expect(events.open(SESSION, IP, sink())).toBe(true);
    expect(events.open(SESSION, "198.51.100.1", sink())).toBe(false);
    expect(events.open("s2", IP, sink())).toBe(true);
    expect(events.open("s3", IP, sink())).toBe(false);
  });

  it("frees the address's slot when a stream closes", () => {
    const events = createWebEvents({ perSession: 5, perIp: 1 });
    const page = sink();
    events.open(SESSION, IP, page);
    page.close();

    expect(events.open(SESSION, IP, sink())).toBe(true);
  });

  it("pings every open stream, so an idle one is not cut by a proxy, and stops when none is left", () => {
    vi.useFakeTimers();
    const events = createWebEvents({ heartbeatMs: 25_000 });
    const page = sink();
    events.open(SESSION, IP, page);

    vi.advanceTimersByTime(25_000);
    expect(page.written).toContain(": ping\n\n");

    page.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});
