/**
 * @fileoverview Meta's 24h reply window, per number, for messages REI sends without being asked —
 * an operator's. Meta takes a free-form message outside the window with a 200 and fails it later
 * (131047, in a status webhook), so the window has to be known BEFORE sending.
 *
 * The clock is the time of the number's last inbound as Meta stamped it, kept on disk under `.rei/`
 * (next to the sessions): Render restarts on every deploy, and an operator's message right after
 * one must not be refused for a window that is still open.
 *
 * @module rei/server/whatsapp-window
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** 24 hours in seconds — Meta's reply window. */
export const REPLY_WINDOW_S = 24 * 3600;

export interface ReplyWindow {
  /** Notes an inbound from `waId` at Meta's `timestamp` (unix seconds, as a string). */
  record(waId: string, timestamp: string): void;
  /** Whether a free-form message to `waId` is inside the window. Unknown number → closed. */
  isOpen(waId: string, nowMs?: number): boolean;
}

/** waId → unix seconds of its last inbound. */
type Clock = Record<string, number>;

/**
 * Reads the file on every call instead of caching it: the channel records and the operator route
 * asks, and two instances over one file can never disagree.
 */
export function createReplyWindow(workspacePath: string): ReplyWindow {
  const file = path.join(workspacePath, ".rei", "whatsapp-window.json");

  const load = (): Clock => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8")) as Clock;
    } catch {
      return {};
    }
  };

  const open = (lastInbound: number | undefined, nowS: number) =>
    lastInbound !== undefined && nowS - lastInbound <= REPLY_WINDOW_S;

  return {
    record(waId, timestamp) {
      const ts = Number(timestamp);
      if (!Number.isFinite(ts) || ts <= 0) return;
      const clock = load();
      // Meta can deliver out of order: an older message must not move the window back.
      if ((clock[waId] ?? 0) >= ts) return;
      clock[waId] = ts;
      const nowS = Date.now() / 1000;
      for (const [id, last] of Object.entries(clock)) if (!open(last, nowS)) delete clock[id];
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(clock), "utf8");
    },

    isOpen(waId, nowMs = Date.now()) {
      return open(load()[waId], nowMs / 1000);
    },
  };
}
