# Agent Purchase Recovery

Keep an AI purchase agent from buying the same thing twice when a seller times out.

The agent handles one approved purchase across competing sellers. It finds eligible offers, chooses an offer, and records its checkout attempt before contacting the seller. A lost response triggers a lookup of that attempt. The agent can switch sellers once it has evidence that the original attempt left neither an active booking nor an outstanding charge.

## Run the demo

Use Node.js 22.13 or newer. The default demo runs entirely with fixtures.

```sh
npm test
npm run demo
```

| What happened after Seller A timed out | What the agent does |
| --- | --- |
| The original booking and charge are confirmed | Completes the purchase through Seller A |
| The original booking and charge are both definitively absent | Tries Seller B under the same approval |

The demo prints the decision timeline and exact seller calls. Each run approves one refundable ticket for up to £80. The two offers cost £68 and £72 including fees.

### Optional model planner

Set `OPENAI_API_KEY` and `OPENAI_MODEL` in your shell. Choose a model that supports [Structured Outputs in the Responses API](https://developers.openai.com/api/docs/guides/structured-outputs/).

```sh
npm run demo -- --model
```

The planner receives the currency and eligible offer prices and refund terms. It returns an index into the approved list. The default planner ranks by price. The engine uses that ranking if the optional model returns unusable output or fails.

## Architecture

```mermaid
flowchart TD
    H["Host or approval UI"] --> A["Purchase agent"]
    A -->|"Rank eligible offers"| P["Optional model planner"]
    A -->|"Search, submit, verify"| M["Seller adapter"]
    A -->|"Save state and decisions"| S["SQLite journal"]
```

1. The trusted host approves a stable purchase ID, item key, currency, all-in cap, refund terms, seller scope, and expiry. The same approval is used across seller attempts.
2. The agent requests seller quotes and filters by the approval before calling the planner. It checks validity again after planning. Each quote is bound to a single item and quantity of one.
3. A database transaction reserves the next attempt and records the event. A revision check allows only one runner sharing the same database to reserve the checkout.
4. The adapter reports booking and charge evidence independently. Accepted evidence must refer to the exact attempt and quote. A transport error or inconclusive lookup keeps the original attempt active.
5. The decision journal records what the agent tried, what evidence it observed, and what it decided. Passing a database filename makes decisions and recovery state durable across agent restarts.

### Adapter contract

| Method | Responsibility |
| --- | --- |
| `search({ itemKey })` | Return quotes with `quoteId`, `itemKey`, `quantity`, `currency`, `amountMinor`, `refundable`, and `expiresAt`. Each adapter is registered under a trusted seller ID. |
| `submit({ purchaseId, attemptId, offer })` | Submit the given quote using the stable attempt ID. A real implementation must bind the submitted checkout to the quoted terms and persist the seller and provider references needed for lookup. |
| `lookup({ purchaseId, attemptId, offer })` | Find the original attempt. Return conclusive facts only when the underlying systems can guarantee them. Missing lookup results, delays and transport errors are unknown. |

`submit` and `lookup` return `{ attemptId, quoteId, evidenceRef, merchant, payment }`. The merchant field uses `unknown`, `confirmed`, or `no_booking_final`. The payment field uses `unknown`, `committed`, or `no_charge_final`. The fixture adapter supplies both. A future integration can compose separate merchant and payment sources behind this contract.

### First-version scope

- This is a single-purchase engine. Each `run` makes at most one checkout submission or original-attempt lookup. The host controls scheduling.
- A checkout marked uncertain stays on that attempt. If the process stops between reserving and submitting, the next runner looks for evidence under the reserved attempt ID. Production recovery needs provider-specific dispatch guarantees.
- Use a trusted host to supply approvals and isolate access to stored purchases. This library runs locally and includes no public server.
- Payment and booking outcomes are simulated. Provider selection, authorization, refunds, webhook handling, and disputes are future integration decisions.
