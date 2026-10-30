import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createReplyWindow, REPLY_WINDOW_S } from "./whatsapp-window.js";

/**
 * Meta takes a free-form message outside the 24h window with a 200 and fails it later (131047, in
 * a status webhook), so whoever sends an operator's message must know the window BEFORE sending.
 * This is that clock: the time of each number's last inbound, as Meta stamped it.
 */

const NUMBER = "5491100000000";
const NOW_S = 1_800_000_000;
const nowMs = NOW_S * 1000;

let ws: string;
beforeEach(() => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), "rei-wa-window-"));
});
afterEach(() => fs.rmSync(ws, { recursive: true, force: true }));

describe("createReplyWindow", () => {
  it("is open within 24h of the number's last inbound, and closed after", () => {
    const window = createReplyWindow(ws);
    window.record(NUMBER, String(NOW_S - REPLY_WINDOW_S + 60));

    expect(window.isOpen(NUMBER, nowMs)).toBe(true);
    expect(window.isOpen(NUMBER, nowMs + 120_000)).toBe(false);
  });

  it("is closed for a number it never heard from: sending blind would fail later, silently", () => {
    expect(createReplyWindow(ws).isOpen(NUMBER, nowMs)).toBe(false);
  });

  it("keeps the latest inbound: a late, older message does not close the window", () => {
    // Meta can deliver out of order, and a stale message is still recorded by the channel.
    const window = createReplyWindow(ws);
    window.record(NUMBER, String(NOW_S - 60));
    window.record(NUMBER, String(NOW_S - REPLY_WINDOW_S - 60));

    expect(window.isOpen(NUMBER, nowMs)).toBe(true);
  });

  it("survives a restart: the record is on disk, not in memory", () => {
    // Render restarts on every deploy; an operator's message right after one must still go out.
    createReplyWindow(ws).record(NUMBER, String(NOW_S - 60));

    expect(createReplyWindow(ws).isOpen(NUMBER, nowMs)).toBe(true);
  });

  it("ignores a timestamp that is not one", () => {
    const window = createReplyWindow(ws);
    window.record(NUMBER, "not-a-time");

    expect(window.isOpen(NUMBER, nowMs)).toBe(false);
  });

  it("drops numbers whose window has closed, so the file does not grow with every customer ever", () => {
    const realNow = Math.floor(Date.now() / 1000);
    const window = createReplyWindow(ws);
    window.record("5491100000001", String(realNow - REPLY_WINDOW_S - 3600));
    window.record(NUMBER, String(realNow));

    const stored = JSON.parse(fs.readFileSync(path.join(ws, ".rei", "whatsapp-window.json"), "utf8"));
    expect(Object.keys(stored)).toEqual([NUMBER]);
  });
});
