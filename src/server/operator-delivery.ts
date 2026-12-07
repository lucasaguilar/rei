/**
 * @fileoverview What a public channel offers for a message a team member (an operator) wrote from
 * the conversation store's dashboard: deliver it to the customer and keep it in the customer's
 * session, so the agent knows it was said when it answers again. The route that receives it from
 * the store is operator-webhook.ts.
 *
 * @module rei/server/operator-delivery
 */

export interface OperatorMessage {
  content: string;
  /** How the widget presents it; WhatsApp sends the text alone. */
  operatorName?: string;
}

/**
 *  - `delivered`: handed over — to Meta (which may still fail it later, in a status webhook), or to
 *    the visitor's open page.
 *  - `visitor_offline`: no page was listening; kept in the session, nothing else to do.
 *  - `window_closed`: more than 24h since the customer last wrote — Meta only takes templates.
 *  - `send_failed`: Meta refused it, or the channel cannot send at all. Worth retrying.
 */
export type OperatorOutcome = "delivered" | "visitor_offline" | "window_closed" | "send_failed";

export interface OperatorDelivery {
  /** `key` is the channel's own: the WhatsApp number, or the widget's session id. */
  deliverOperator(key: string, message: OperatorMessage): Promise<OperatorOutcome>;
}
