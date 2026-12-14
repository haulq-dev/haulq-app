# Quinn: how the pieces fit

Quinn is HaulQ's AI assistant. The plan is `QUINN_BUILD_PLAN.md` (outside this repo). This folder holds Phase 1 modules 1.1 to 1.3. Later modules (1.4 Stripe packs, 1.5 web UI, 1.6 nudges, 1.7 follow-ups and digest) build on the interfaces below.

Everything is behind `QUINN_ENABLED` (off by default). When it's off, the `/v1/quinn/*` routes don't exist and the hold sweeper doesn't run.

## Files

| File | What it does |
|---|---|
| `router.ts` | Maps an entry point to a model, effort, hold size and fallback setting. |
| `pricing.ts` | Prices for each model, the cost formula, and credits per question. |
| `client.ts` | The one `new Anthropic()`, built on first use, behind a `QuinnModelClient` interface that tests stub. |
| `prompt.ts` | The frozen system prompt and playbook, plus the per-question context line. |
| `loop.ts` | `askQuinn()`: hold, streaming tool loop, store, charge. |
| `events.ts` | The SSE event types and their wire format. |
| `hold-sweeper.ts` | Releases holds left active for 10 minutes. |
| `skills/` | The skill shape, the registry and the fourteen read skills. |
| `../routes/quinn.ts` | The HTTP routes. |
| `packages/db/src/repositories/credits.ts` | Grants, holds, charges, balance and the ledger audit. |
| `packages/db/src/repositories/quinn.ts` | Conversations and stored messages. |

## Entry point: `askQuinn(input, deps, emit)`

```ts
await askQuinn(
  { scope, role, plan, userId, userLabel, orgName, entryPoint: 'chat', question, conversationId },
  { client, dailyCap, signal, log },
  (event) => send(event),
);
```

- `entryPoint` picks the route: `chat` and `draft` use Sonnet 5.5, `lookup` and `summary` use Haiku 5.5, and `dispatch` and `month_end_review` use Opus 5.5. See the table at the top of `router.ts`.
- It throws only `ConversationNotFoundError`, and only before emitting anything. Every other outcome arrives as an event.
- 1.6 nudge taps and 1.7 follow-up chips should call the same route with an entry point. Add a new one to `router.ts` if a new kind of question needs a different model.

## SSE events (`POST /v1/quinn/messages`)

Request body: `{ question, entryPoint?: 'chat', conversationId?: uuid }`. Each event arrives as `event: <type>` followed by `data: <json>`.

| Event | When | Data |
|---|---|---|
| `conversation` | First | `conversationId, questionId, model, entryPoint` |
| `text` | Any number of times | `delta` |
| `tool_status` | Around each skill call | `toolUseId, tool, label` ("Checking invoices…"), `state`: running, done or error |
| `followups` | At most once, before `done` | `suggestions`: up to three next questions for chips. Absent when Quinn didn't offer any |
| `done` | Last, on success | `messageId, conversationId, stopReason, credits, creditsAvailable` |
| `error` | Last, instead of `done` | `code`: insufficient_credits, daily_limit or quinn_unavailable; `explanation`. Nothing was charged. |

`stopReason` can be `end_turn`, `refusal`, `max_tokens` or `tool_round_limit`. A refusal still charges for the tokens it used, and its polite text arrives as a `text` event. `parseSse()` in `events.ts` turns a response body back into events.

Other routes: `GET /v1/quinn/balance`, `GET /v1/quinn/conversations/:id`, and `POST /v1/quinn/messages/:id/feedback` with `{ feedback: 1 | -1 | null, note? }`. The balance also returns `planCredits` (the size of the last plan grant, or 500 Core / 2,000 Fleet before the first one) and `refreshesAt` (when that grant expires, or null).

The web panel (`apps/web/src/routes/Quinn.tsx`) also reads a `followups` event, `{ "suggestions": ["…"] }` (1.7), and shows up to three chips. Send it before or after `done`, but before the stream closes.

`GET /v1/admin/quinn/costs?days=30` (`routes/quinn-admin.ts`) is HaulQ's own cost report across all orgs, behind Basic Auth (`QUINN_ADMIN_USER`, `QUINN_ADMIN_PASSWORD`; 503 when unset).

## Clients

The web app (`apps/web`) and the iPhone app (`apps/mobile`) share the shapes, stream reading and hooks in `@haulq/client` (`quinn.ts`, `quinn-react.ts`).

The app's other requests go through native networking (`CapacitorHttp`), which can't stream or be aborted, so it opens this one stream with the WebView's `fetch`. That is why `server.ts` allows `capacitor://localhost` and `https://localhost` on `POST /v1/quinn/messages`. Deploy the API before shipping an app build with Quinn.

The app never offers to buy credits (Apple 3.1.1) and asks before the first question that data may go to Anthropic (5.1.2(i)).

## Skills

A skill is one file, `skills/<name>.ts`, that default-exports `defineSkill({ name, description, input, roles, plans, mode, status, run(scope, input) })`. Add it to `SKILLS` in `skills/registry.ts`.

- `input` is a zod object, and every field must be required. Use `.nullable()` for optional fields. `.optional()` and `.default()` throw.
- `scope` always comes from the request. No input field names an org.
- `run` returns plain data: dollars rather than cents, and ISO dates. Throw `SkillError` for things the model should read, such as "No load 99999".
- `mode: 'write'` skills are refused until the Phase 2.2 approval flow exists.
- `toolsFor(role, plan)` builds the strict tools, sorted by name. `runSkill()` re-checks role and plan and validates the input.
- Windowed skills take `period` (a plain string, not a nullable number: strict tools allow at most 16 nullable or union fields in total, and `registry.test.ts` enforces it). `resolvePeriod` in `skills/shape.ts` turns it into a window in the user's time zone; `iso()` shows times in that zone, set per call by `runSkill`.
- Follow-up chips are not a tool. Quinn ends each answer with a `⟦next⟧ a | b | c` line, which `followups.ts` (`FollowupsFilter`) keeps out of the streamed text and turns into the `followups` event. A tool call was tried first, but on Sonnet 5.5 and Opus 5.5 text written before a tool call comes back as an empty progress-update thinking block, so the answer disappeared.

## Credits (`@haulq/db`)

| Function | Used by |
|---|---|
| `grantCredits(s, { source: 'plan' \| 'pack' \| 'adjustment', credits, expiresAt?, stripeRef?, stripeEventId?, note? })` | 1.4 webhooks, the demo's comp lot |
| `creditBalance(s)` returns `{ spendable, held, available, usedToday, nextExpiresAt }` | 1.5 balance chip, low and empty states |
| `placeHold`, `settleHold`, `releaseHold` | `loop.ts` only |
| `sweepStaleHolds(db, minutes)` | `hold-sweeper.ts` |
| `auditCreditLots(s)` returns the lots whose remaining credits don't match their ledger rows (an empty list means the books balance) | tests, a future admin check |

`credit_ledger` is append-only (trigger in `sql/post/0900`). Refunds, expiries and chargebacks are new rows with signed amounts. `expireLot` and `revokeLot` append the negative row and empty the lot in one transaction. Stripe webhooks use them (`../billing/credit-webhooks.ts`).

## Nudges (1.6)

nudges.ts builds suggestions from rules, with no model call and no credit check. Its header lists the id format and the actions. Dismiss and snooze are stored per user in quinn_nudge_dismissals.

Routes: GET /v1/quinn/nudges, POST /v1/quinn/nudges/:id/dismiss and /snooze.

Web: components/QuinnNudges.tsx. A question action links to /quinn?q=...; the Quinn screen should prefill the input with q and not send it, because sending costs credits.
