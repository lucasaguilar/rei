/**
 * @fileoverview The server's route table: each entry knows how to recognize its request, which
 * gates it bypasses, and how to answer it. `server.ts` builds the table once (it needs the
 * channel instances) and iterates it in order — the first match wins.
 *
 * Two gates:
 *  - `guardExempt` — the browser-origin guard. Servers (Meta, the store) and the widget carry no
 *    REI token and arrive from other origins; their own signature/key is the real gate.
 *  - `authExempt` — the bearer-token check. Same callers: they never send REI's token.
 *
 * Routes that require the bearer token (IDE clients) are NOT in this table; `server.ts` handles
 * them after the auth check.
 *
 * @module rei/server/routes
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { HEALTH_BODY, isHealthProbe } from "./health.js";
import { isWebChannelRequest, handleWebChannelRequest } from "./web-http.js";
import { isWhatsAppWebhookRequest, handleWhatsAppWebhook, type WhatsAppWebhookDeps } from "./whatsapp-webhook.js";
import { isOperatorRequest, createOperatorWebhook } from "./operator-webhook.js";
import type { WebChannel } from "./web-channel.js";
import type { WebEvents } from "./web-events.js";
import type { OperatorDelivery } from "./operator-delivery.js";

export interface Route {
  match(url: string | undefined, method: string | undefined): boolean;
  guardExempt?: boolean;
  authExempt?: boolean;
  handle(req: IncomingMessage, res: ServerResponse): Promise<void> | void;
}

/**
 * Builds the table in routing order. The channels are the server's single instances — the same
 * ones that serve inbound customer traffic — so an operator's message and the agent's replies
 * share the per-customer queue.
 */
export function buildRoutes(opts: {
  webChannel: WebChannel & OperatorDelivery;
  webEvents: WebEvents;
  whatsappChannel: WhatsAppWebhookDeps & OperatorDelivery;
}): Route[] {
  const handleOperator = createOperatorWebhook({
    whatsapp: opts.whatsappChannel,
    web: opts.webChannel,
  });

  return [
    {
      match: (url) => isWebChannelRequest(url),
      guardExempt: true,
      authExempt: true,
      handle: (req, res) => handleWebChannelRequest(req, res, { channel: opts.webChannel, events: opts.webEvents }),
    },
    {
      match: (url, method) => isHealthProbe(url, method),
      guardExempt: true,
      authExempt: true,
      handle: (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(HEALTH_BODY);
      },
    },
    {
      match: (url, method) => isWhatsAppWebhookRequest(url, method),
      guardExempt: true,
      authExempt: true,
      handle: (req, res) => handleWhatsAppWebhook(req, res, opts.whatsappChannel),
    },
    {
      match: (url) => isOperatorRequest(url),
      guardExempt: true,
      authExempt: true,
      handle: (req, res) => handleOperator(req, res),
    },
  ];
}
