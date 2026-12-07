Feature: Operator messages via conversation store

  As a team member (operator) using the conversation store's dashboard,
  I want to send a message to a customer through REI,
  so the customer receives it on their channel and the agent knows it was said.

  Background:
    Given REI is running with `REI_OPERATOR_WEBHOOK_SECRET` set
    And the store shares the same secret as its `WEBHOOK_SECRET`

  # ─── Authentication ────────────────────────────────────────────────────────

  Scenario: Request without a signature is refused
    Given the store sends POST /channels/operator
    When the request has no `X-REI-Signature` header
    Then REI responds 401 with "Invalid signature."

  Scenario: Request with a wrong secret is refused
    Given the store signs the body with a different secret
    When it sends POST /channels/operator
    Then REI responds 401 with "Invalid signature."

  Scenario: Route does not exist without the secret
    Given REI is running without `REI_OPERATOR_WEBHOOK_SECRET`
    When any request hits /channels/operator
    Then REI does not route it (falls through to the browser guard)

  # ─── Replay protection ─────────────────────────────────────────────────────

  Scenario: Stale timestamp is refused
    Given the store signs a body with a timestamp 10 minutes in the past
    When it sends POST /channels/operator
    Then REI responds 401 with "Stale or missing timestamp."

  Scenario: Missing timestamp is refused
    Given the store signs a body with no `timestamp` field
    When it sends POST /channels/operator
    Then REI responds 401 with "Stale or missing timestamp."

  # ─── Event filtering ───────────────────────────────────────────────────────

  Scenario: Non-operator events are acknowledged and ignored
    Given the store sends a validly signed `message.customer` event
    When it sends POST /channels/operator
    Then REI responds 200 with `{"ignored": true}`

  # ─── Validation ────────────────────────────────────────────────────────────

  Scenario: Missing message_id is rejected
    Given a validly signed body with no `message_id`
    When the store sends POST /channels/operator
    Then REI responds 400 with "message_id is required."

  Scenario: Empty content is rejected
    Given a validly signed body with `content` set to an empty string
    When the store sends POST /channels/operator
    Then REI responds 400 with "content is required."

  Scenario: Unknown channel is rejected
    Given a validly signed body with `channel` set to "email"
    When the store sends POST /channels/operator
    Then REI responds 400 with "channel must be whatsapp or web."

  Scenario: Invalid WhatsApp number is rejected
    Given a validly signed body with channel "whatsapp" and `wa_id` set to "abc"
    When the store sends POST /channels/operator
    Then REI responds 400 with "wa_id must be the customer's WhatsApp number."

  # ─── Delivery: WhatsApp ────────────────────────────────────────────────────

  Scenario: Operator message delivered to a customer within the 24h window
    Given the customer last wrote 2 hours ago
    And the 24h reply window is open for their number
    When the store sends a signed operator message with channel "whatsapp"
    Then REI sends the text via the WhatsApp Graph API
    And records it as an assistant turn in the customer's session
    And responds 200 with `{"delivered": true}`

  Scenario: Operator message refused when the 24h window is closed
    Given the customer last wrote 30 hours ago
    And the 24h reply window is closed for their number
    When the store sends a signed operator message with channel "whatsapp"
    Then REI does not send anything to Meta
    And does not record it in the session
    And responds 409 with `{"reason": "whatsapp_window_closed"}`

  Scenario: Operator message fails when Graph API refuses it
    Given the 24h reply window is open for the customer's number
    When the store sends a signed operator message with channel "whatsapp"
    And the Graph API returns an error
    Then REI does not record it in the session
    And responds 502 with `{"reason": "send_failed"}`

  # ─── Delivery: Web ─────────────────────────────────────────────────────────

  Scenario: Operator message delivered to an open widget page
    Given the visitor has an open page listening on their session stream
    When the store sends a signed operator message with channel "web" and `wa_id` set to "web_<session_id>"
    Then REI publishes the event to the visitor's page
    And records it as an assistant turn in the session
    And responds 200 with `{"delivered": true}`

  Scenario: Operator message when no page is open
    Given the visitor has no page open (no stream listening)
    When the store sends a signed operator message with channel "web" and `wa_id` set to "web_<session_id>"
    Then REI does not publish to any page
    But records it as an assistant turn in the session
    And responds 200 with `{"delivered": false, "reason": "visitor_offline"}`

  # ─── Idempotency ───────────────────────────────────────────────────────────

  Scenario: A retried message is delivered only once
    Given the store sends a signed operator message with `message_id` "m1"
    And the first delivery succeeds
    When the store retries with the same `message_id` "m1"
    Then REI does not deliver it again
    And responds with the same answer as the first attempt

  Scenario: A failed delivery can be retried
    Given the store sends a signed operator message with `message_id` "m1"
    And the first delivery fails (Graph API error)
    When the store retries with the same `message_id` "m1" after the TTL expires
    Then REI delivers it again
    And responds with the new outcome

  # ─── Ordering ──────────────────────────────────────────────────────────────

  Scenario: Operator message lands after the agent's in-flight reply
    Given the agent is currently writing a reply to the customer
    When an operator message arrives for the same customer
    Then the operator message is enqueued after the agent's reply
    And the session records: agent reply first, then operator message
