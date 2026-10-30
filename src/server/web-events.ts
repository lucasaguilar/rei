/**
 * @fileoverview Who is listening on each widget session. A reply travels back on the request that
 * asked for it; a message nobody asked for — an operator's, sent from the team's dashboard — needs
 * a stream the page keeps open (`GET /channels/web/events`, routed in web-http.ts). This module
 * holds those streams, pushes events into them, and says whether anyone was there to receive one:
 * that is how the dashboard learns the visitor had already left.
 *
 * In memory, so one instance only: a second one would hold other streams (multi-tenant.md runs a
 * whole stack per client, so that does not happen today).
 *
 * @module rei/server/web-events
 */

/** The part of a ServerResponse this module uses. */
export interface EventSink {
  write(chunk: string): boolean;
  on(event: "close", listener: () => void): void;
}

export interface OperatorEvent {
  type: "operator";
  content: string;
  operator_name?: string;
}

export interface WebEvents {
  /** Starts sending `sessionId`'s events to `sink`. False past a limit: the caller answers 429. */
  open(sessionId: string, ip: string, sink: EventSink): boolean;
  /** Sends to every open stream of the session. True when at least one was there. */
  publish(sessionId: string, event: OperatorEvent): boolean;
  connections(): number;
}

export interface WebEventsOptions {
  /** A visitor with several tabs open has one stream per tab. */
  perSession?: number;
  /** Each stream holds a socket, and a script can mint session ids: the address bounds them. */
  perIp?: number;
  /** Render's proxy closes a connection that sends nothing for a while; a comment line keeps it. */
  heartbeatMs?: number;
}

export function createWebEvents({
  perSession = 3,
  perIp = 10,
  heartbeatMs = 25_000,
}: WebEventsOptions = {}): WebEvents {
  const bySession = new Map<string, Set<EventSink>>();
  const byIp = new Map<string, number>();
  let heartbeat: NodeJS.Timeout | undefined;
  let open = 0;

  const ping = () => {
    for (const sinks of bySession.values()) for (const s of sinks) s.write(": ping\n\n");
  };

  return {
    open(sessionId, ip, sink) {
      const sinks = bySession.get(sessionId) ?? new Set<EventSink>();
      if (sinks.size >= perSession || (byIp.get(ip) ?? 0) >= perIp) return false;
      sinks.add(sink);
      bySession.set(sessionId, sinks);
      byIp.set(ip, (byIp.get(ip) ?? 0) + 1);
      open++;
      if (!heartbeat) {
        heartbeat = setInterval(ping, heartbeatMs);
        heartbeat.unref(); // an open widget must not keep the process alive on shutdown
      }

      sink.on("close", () => {
        if (!sinks.delete(sink)) return;
        if (sinks.size === 0) bySession.delete(sessionId);
        const left = (byIp.get(ip) ?? 1) - 1;
        if (left > 0) byIp.set(ip, left);
        else byIp.delete(ip);
        if (--open === 0) {
          clearInterval(heartbeat);
          heartbeat = undefined;
        }
      });
      return true;
    },

    publish(sessionId, event) {
      const sinks = bySession.get(sessionId);
      if (!sinks || sinks.size === 0) return false;
      const line = `data: ${JSON.stringify(event)}\n\n`;
      for (const s of sinks) s.write(line);
      return true;
    },

    connections: () => open,
  };
}
