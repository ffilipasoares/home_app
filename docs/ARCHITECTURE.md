# Architecture Design — Home Finance Agent

Status: **Phases 1 and 2 built and deployed** — Revolut (EUR and GBP
joint accounts) syncs through Enable Banking twice a day, plus up to two
manual syncs a day; every transaction is categorized by the agent as it
lands; salaries, fixed expenses, the savings goal and categories are set
in Settings (not per month on the Dashboard); the CSV import was removed.
Everything server-side is 2nd-gen Cloud Functions for Firebase (Python,
`functions/`): Firestore triggers, callables and a `@scheduler_fn`
schedule — no Cloud Run Job. PWA (`app/`) is TypeScript. Phase 3 (§11)
is not started. Last updated 2026-10-30.

## 1. Goal & scope

Build a personal system that, once a day:

1. Pulls new bank transactions automatically (open banking, no manual export).
2. Categorizes each transaction, learning from corrections over time instead
   of re-guessing every merchant.
3. Maintains a monthly dashboard: spend by category, savings-goal progress,
   and money left (income − expenses − fixed items − savings goal).
4. Is reachable from an iPhone as an installable app.

This is a joint-account budget, not a single-salary one: only one partner's
salary typically lands in the tracked account, and some recurring costs
(e.g. rent) are paid from a different account entirely and never appear as
a transaction here at all. §6–§8 cover how the data model accounts for
that — a general "fixed monthly items" mechanism (Settings-configured, not
detected) rather than assuming every relevant amount shows up in this
account's statement.

Single user, low transaction volume (tens–low hundreds/month), no real-time
requirement. That last point matters: it rules out several "always-on"
patterns and makes the cheapest, most boring option the right one almost
everywhere.

## 2. High-level architecture

```mermaid
flowchart TB
    subgraph Bank["Your Bank"]
        B[Bank account]
    end

    subgraph OB["Open Banking Aggregator (PSD2)"]
        OBA[GoCardless Bank Account Data /\nEnable Banking]
    end

    subgraph GCP["Firebase project (Google Cloud)"]
        SCHED["daily_bank_sync\n@scheduler_fn, 13:00 and 23:00 Lisbon"] -->|sync every account| OBA
        CALL["Callables\nbank_connect_start / finish,\nbank_sync_now (2 a day)"] -->|consent, sync| OBA
        SCHED -->|new transactions,\nknown merchants pre-categorized| FS[(Firestore\ntransactions, rules,\ndashboards, settings)]
        CALL --> FS
        SM[Secret Manager\nEnable Banking key] -.-> SCHED
        SM -.-> CALL

        TRIG["on_transaction_write\non_user_settings_write\n(Firestore triggers)"] -->|ADK agent| GEMINI[Gemini\nVertex AI]
        FS -->|transaction / settings change| TRIG
        TRIG -->|category, learned rule,\nrecomputed dashboards| FS

        FS <-->|read dashboards, edit\ncategory, note, settings| WEBSDK[Firestore Web SDK]
        HOST[Firebase Hosting\nPWA static assets] --> WEBSDK
        AUTH[Firebase Auth\nGoogle sign-in, 1 user] --> WEBSDK
    end

    OBA -->|read-only, consented| B
    IPHONE[iPhone — installed PWA] -->|HTTPS| HOST
    IPHONE -->|HTTPS| WEBSDK
    IPHONE -->|sign in| AUTH
```

Two independent halves, joined only by Firestore:

- **Backend** (server-side, event-driven): the twice-daily sync stores new
  transactions; each write fires a trigger that categorizes it (the agent)
  and recomputes its month. Nothing here is latency-sensitive.
- **Dashboard app** (client-side, on-demand): a PWA that reads/writes
  Firestore directly through the Firebase Web SDK — no custom API server
  needed for the parts that are just CRUD, which removes an entire service
  to run, patch, and pay for.

## 3. Why these building blocks

### 3.1 Agent framework: Google ADK — as a library, not deployed to Agent Engine

Google's stack offers two layers here and it's worth separating them:

- **ADK (Agent Development Kit)** — an open-source (Apache-2.0) Python/Go/
  Java/TS framework for structuring an agent as a model + a set of typed
  tools + orchestration/tracing. This is a **code structure**, not a hosting
  choice — the same agent can run locally, in a container, or managed.
- **Vertex AI Agent Engine** — a managed *runtime* for agents (ADK,
  LangGraph, CrewAI, …) with autoscaling, sessions, and a "Memory Bank"
  for long-lived conversational memory.

Agent Engine earns its cost for **interactive, multi-turn, long-lived
conversational agents** — it bills stored session events/memories
($0.25 per 1,000, since Feb 2026) on top of vCPU/GB-hour runtime, which
is money spent on a capability (durable multi-turn memory across a chat UI)
this pipeline doesn't need: it's one deterministic batch run a day with no
back-and-forth conversation.

**What was built:** the categorizer is an ADK agent (§5) used as a
library inside ordinary 2nd-gen Cloud Functions for Firebase, not deployed
onto Agent Engine. (The first design ran one batch pipeline as a Cloud
Run Job; it became functions instead, because categorizing each
transaction from its own Firestore trigger needs no separate job,
scheduler setup or IAM wiring.) The sync is `daily_bank_sync`
(`@scheduler_fn.on_schedule`), the agent runs from `on_transaction_write`,
and dashboards are recomputed by the same triggers. A few minutes of
compute a day sits inside the free tier; Agent Engine's session/memory
billing buys nothing here.

Keep Agent Engine in your back pocket for a genuine future use case:
a **"ask your finances"** chat feature in the dashboard ("how much did I
spend on dining out in June vs May?") is exactly the interactive,
session-carrying agent Agent Engine is built for. That's a clean phase-3
add-on (§8), not part of the MVP.

### 3.2 Model choice: cheapest tier that clears the bar, with escalation for the hard cases

The task per transaction is bounded classification (pick 1 of ~14 known
categories + a boolean), plus, for statement parsing, structured extraction
from tabular/PDF input — neither needs frontier reasoning.

Current Gemini lineup and pricing (per 1M tokens, input/output; Sep 2026):

| Model | Input | Output | Fit |
|---|---|---|---|
| Gemini 3.1 Pro | $2.00 | $12.00 | Overkill — reserve for nothing in this project |
| Gemini 3.x Flash (3.5–3.8) | $0.75–$1.50 | $3.75–$7.50 | Good, but pricier than needed for pure classification |
| **Gemini 3.5 Flash-Lite (GA)** | **$0.30** | **$2.50** | **Default for this project** |
| Gemini 2.5 Flash-Lite | $0.10 | $0.40 | Retired by Vertex AI on 20 October 2026; not an option any more |

**Recommendation:** **Gemini 3.5 Flash-Lite** for both statement parsing and
categorization, called through Vertex AI (keeps everything in one GCP
project/billing/IAM boundary, no separate API key to manage). Add one
cheap reliability trick instead of reaching for a bigger model:

- **Confidence is recorded, not used as a gate** — the categorization
  tool reports a `confidence`. The answer is applied automatically either
  way (the user wants every transaction categorized without a confirm
  step, and edits the odd wrong one); below 0.7 the app marks it "AI not
  sure" and it doesn't teach the merchant cache. Implemented in
  `categorize.py` (model `gemini-3.5-flash-lite` on Vertex AI's global
  endpoint, retries on rate limits) and `main.py` → `_auto_categorize`;
  a failure is saved as `aiError` on the transaction (shown in the app)
  and retried by the nightly `daily_bank_sync` right after it imports,
  one transaction at a time (no separate scheduler). Categorization is
  part of the normal flow, with no manual step; for a one-off backlog,
  `scripts/categorize_backlog.py` runs the same code locally until
  nothing is left.
- **Merchant-rule cache** (§5) means most transactions never hit the model
  at all after the first month, once recurring merchants (your supermarket,
  utility company, phone plan) are learned.

This is the "best available that's *enough*" reading of the brief: default
to the cheapest tier that structurally fits the task, and spend more only
adaptively, on the transactions that actually need it.

### 3.3 Ingestion: open banking aggregator (PSD2)

You chose automatic sync over manual upload. In the EU this means going
through a licensed PSD2 aggregator rather than talking to your bank
directly (banks don't hand out stable personal API keys). Current options:

| Provider | Status (Sep 2026) | Notes |
|---|---|---|
| GoCardless Bank Account Data (ex-Nordigen) | **Closed to new signups** — being wound down | Only usable if you already hold credentials from before the freeze |
| **Enable Banking** | Self-serve, closest free/cheap replacement | Recommended default — confirm your specific bank is covered |
| Tink (Visa) / TrueLayer | Enterprise-priced, built for fintechs | Overkill/cost-prohibitive for a single-user personal project |

**Recommendation:** start with **Enable Banking** (or GoCardless if you
already have a grandfathered account) — confirm your bank's coverage
during setup, since exact bank support varies by provider. Whichever is
picked, the integration is the same shape:

- One-time (then periodic, per PSD2 SCA rules — typically ~90 days) consent
  flow: you authenticate with your bank once via the aggregator's hosted
  redirect; the resulting token is stored in **Secret Manager**, never in
  Firestore or code.
- The twice-daily `daily_bank_sync` function calls the aggregator's
  read-only transactions endpoint from the last booked date (stored per
  account in Firestore), so it only pulls what's new.
- The consent-expiry date is data: the Dashboard shows a "Revolut access
  ends on …" banner when it's under 7 days away, and "Revolut needs
  reconnecting" once a sync found it expired, both linking to Settings.
- The CSV import that was the fallback was removed once the sync covered
  everything (decided by the user); a transaction paid from elsewhere is
  added by hand on the Transactions page.

### 3.4 Data store: Firestore

A single-user, low-volume, document-shaped dataset (transactions, learned
rules, monthly rollups, settings) is a textbook Firestore fit: generous
always-free tier, native Firebase Auth + security-rules integration so the
PWA can read/write it directly with no custom API server, and no schema
migrations to run for a personal project. See §6 for the collection
layout.

### 3.5 Frontend: installable PWA on Firebase Hosting

For "an app I can access on my iPhone" without building/signing/
distributing a native app:

- A PWA (manifest.json + service worker) hosted on **Firebase Hosting**,
  added to the iPhone home screen via Safari's "Add to Home Screen" —
  opens full-screen, no browser chrome, behaves like an installed app.
- **Firebase Authentication** (Google sign-in) gates access; Firestore
  **security rules** hard-restrict every read/write to your own `uid`
  (belt-and-suspenders alongside only your account ever being granted
  access).
- The dashboard, transaction list, category edits, and savings-goal/salary
  settings all read/write Firestore directly via the client SDK — no
  backend API needed for these. A **Cloud Function** Firestore trigger
  (`onUpdate` on a transaction's category) does two things server-side:
  writes/updates the merchant → category learned rule, and recomputes that
  month's dashboard rollup — so a manual correction immediately improves
  future auto-categorization and is reflected on the dashboard.
- UI: a dark, phone-first design (from a Magic Patterns mock-up) built with
  Tailwind CSS (`app/tailwind.config.js` holds the colour tokens), lucide
  icons and framer-motion for the bottom sheets. Edits happen in bottom
  sheets; the Dashboard is a "money left" hero, an income-allocation bar,
  goal vs saved, and per-category bars — plain divs, no chart library.
  Categories are free text, so their icon and colour are picked from words
  in the name (`app/src/lib/categoryLook.ts`).
- Analysis tab (replaced Import; the CSV import was removed once the
  Revolut sync covered everything, decided by the user): for the
  selected month, a donut of spending by category (at most six slices,
  the rest folded into "Other"), the estimated month as a 100% bar of
  income (the Dashboard's projection), spending pace day by day against
  last month, saved per month against the goal, and the biggest expenses.
  Charts follow the dataviz skill: its validated dark categorical palette
  in fixed slot order, assigned by each category's position in Settings
  (`app/src/lib/chartColors.ts`); the lime accent only for emphasis
  (savings, this month); every chart has a legend/list that doubles as its
  table view, and tap/hover readouts. Spending is counted as on the
  Dashboard (`app/src/lib/spending.ts`).

## 4. Data flow (daily run)

```mermaid
sequenceDiagram
    participant Sync as daily_bank_sync (@scheduler_fn, 2×/day)
    participant OB as Enable Banking
    participant FS as Firestore
    participant Trig as on_transaction_write
    participant Gemini as Gemini (ADK agent)

    Sync->>FS: read accounts, last booked date
    Sync->>OB: fetch transactions since then
    OB-->>Sync: transactions (booked and pending)
    Sync->>FS: read categoryRules for the new merchants
    Note over Sync: exact learned match: category set before the write
    Sync->>FS: write new transactions, patch settled pending ones
    Sync->>FS: update account (last synced, consent status)
    loop each written transaction
        FS-->>Trig: document written
        alt still uncategorized
            Trig->>Gemini: categorize(merchant, amount, your categories)
            Gemini-->>Trig: category, confidence
            Trig->>FS: set category (+ learned rule if confident)
            Note over Trig: stop here: that write fires the trigger again
        else categorized
            Trig->>FS: recompute the month's dashboard
        end
    end
    Sync->>FS: recompute every month (picks up formula changes)
```

Idempotency: every transaction is keyed by the aggregator's stable
external transaction id, so a retried or overlapping run never
double-counts — a write is always an upsert, never an append.

Trigger load: when the agent sets a category, the handler returns straight
away; the category write fires the trigger again, and that run does the
recompute, so each categorized transaction costs one recompute, not two.
Merchants already learned exactly are categorized inside the sync
(`_apply_learned_categories` in `functions/bank_sync.py`), so they fire
one trigger and never call the agent.

## 5. Categorization agent

Built with **`google-adk`** (`pip install google-adk`) — Python, not
TypeScript. The backend (`functions/`) was rewritten from Node/TypeScript
to Python for this reason specifically: Python is where ADK actually
originates and is the most mature, best-documented implementation — the
JS/TS port used in the first version of this agent is a newer port of it.
That switch was an explicit requirement, not a judgment call this project
made on its own; see the note in §3.1 on the general principle this keeps
running into (an explicit requirement isn't a tradeoff to make
unilaterally, even a well-reasoned one — it's surfaced and asked about).

A real `LlmAgent`/tool/`Runner` agent, not a bare `generate_content` call
with a JSON schema (`functions/categorize.py`):

- **`transaction_categorizer`** (`LlmAgent`) — given the merchant, amount,
  and the user's own category list, decides for itself how to reach an
  answer rather than following one hardcoded path.
- **`list_recently_categorized_merchants`** tool — a plain Python function
  passed directly in `tools=[...]` (ADK auto-wraps it; no explicit
  `FunctionTool()` needed for a simple case like this). The agent may call
  this if the merchant doesn't obviously match a category on its own, to
  see how similar merchants were categorized before (e.g. "UBER EATS" has
  no exact-match rule yet, but "UBER" → Transport does — a similarity
  judgment a rigid lookup can't make, and the reason this is a genuine
  improvement over the original design, not just a reframing of it).
- **`record_categorization`** tool — the agent commits its final
  `{category, confidence}` through a tool call, rather than free text or a
  response schema. Validates the category id itself and returns an error
  message back to the agent if it's invalid, so a hallucinated id gets a
  chance to be corrected within the same run rather than silently failing
  the whole categorization.
- Run via `InMemoryRunner` with a fresh session per call (each
  categorization is one independent, stateless decision; nothing here
  needs a durable session) — driven with `asyncio.run()` from the
  synchronous Firestore trigger handler in `main.py`, since Cloud
  Functions' Python Functions Framework dispatches triggers synchronously
  and doesn't await `async def` handlers itself.

An **exact-match cache hit** (`categoryRules/{merchantNormalized}`) is
still checked *before* the agent is ever invoked, in plain deterministic
code (`main.py` → `_auto_categorize`) — that isn't a shortcut around
"real agent work," it's recognizing that an exact string match has
nothing to reason about. What reaches the agent is specifically the part
that requires judgment: a merchant with no exact match.

The rule key is the merchant normalized the same way in Python
(`functions/merchant.py`) and the app (`app/src/lib/merchant.ts`):
upper-cased, accents stripped, runs of four or more digits (card numbers,
references) dropped, but short numbers kept, so "TRADING 212" and
"7-ELEVEN" stay distinct brands. A name that normalizes to nothing
("12345", "***") or to a generic word that says nothing about the
merchant (MBWAY, TRANSFER, PAYPAL, REVOLUT, … — `GENERIC_NAMES` in
`functions/category_rules.py`) is never learned or matched, so one
categorized MB WAY payment can't decide every other one.

| Step | Where |
|---|---|
| Exact-match cache lookup — avoids invoking the agent at all for a known merchant | `bank_sync.py` → `_apply_learned_categories` (during the sync), `main.py` → `_auto_categorize`, `category_rules.py` → `find_exact_category_rule` |
| Agent run: optionally consult recent rules, then commit `{category, confidence}` | `categorize.py` → `categorize_transaction` |
| Cache write — only on a confident fresh guess, so an unsure answer never becomes "ground truth" | `main.py` → `_auto_categorize` |
| Retry anything still uncategorized, sequentially (nightly, or on demand) | `main.py` → `daily_bank_sync` / `_categorize_pending`, `scripts/categorize_backlog.py` |
| Dashboard recompute — unchanged from Phase 0, just called again after a category lands | `dashboard.py` → `recompute_month` |

This is also where ADK's structure was worth having in practice, not just
in principle: `list_recently_categorized_merchants` is a tool the agent
*decides* whether to call, and the resulting design (reasoning over
similar merchants, not just exact match) is better than what the earlier
direct-call version did — it just wasn't reachable without giving the
model an actual tool-use loop to work with.

This isn't a verdict on ADK — it's a verdict on *this* task's shape. A
future step with real multi-step tool use and a model that has to decide
what to do next (bank-sync ingestion doing fetch → parse → categorize →
write as one flow, or the Phase 3 conversational agent) is exactly where
ADK's structure, tracing, and testability earn their keep again — revisit
there, not here.

Structured output (JSON schema / controlled generation, via
`responseSchema` on the Gemini call) is used rather than free-text
parsing, so a malformed or hallucinated response degrades to "leave this
transaction for manual review," never a silent bad write.

## 6. Firestore data model

```
users/{uid}
  savingsGoal: { type: "fixed"|"percent", value },
  fixedExpenses: [ { id, label, amount, currency?, category?, categorySource?: "auto"|"user" }, ... ]
                                                  -- e.g. rent, paid from another account;
                                                     assumed stable month to month (global, not per-month).
                                                     A category left empty is picked by the agent
                                                     (main.py, _categorize_fixed_expenses) when Settings
                                                     are saved, retried by the twice-daily sync

users/{uid}/settings/categories        (single doc)
  categories: [ { id, label, special?: "income"|"savings" }, ... ]   -- editable, seeded from §7

users/{uid}/monthlyIncome/{YYYY-MM}   -- older per-month entries; no longer edited
  filipaSalary: number | null,   -- ignored now: Filipa's salary is users/{uid}.filipaSalaryAmount or detected
  joaoSalary: number | null      -- used only for a month when users/{uid}.joaoSalary isn't set

users/{uid}/accounts/{accountId}
  provider, displayName, currency, consentExpiresAt, status
  ("active"|"reconnect-needed"|"disconnected"), lastError, connectedAt,
  lastSyncedAt, lastBookedDate, lastImportedCount
  -- one doc per account the bank shares under a consent (the Revolut EUR
  -- and GBP joint accounts are two docs from one consent). accountId is
  -- derived from Enable Banking's identification_hash, stable across
  -- reconnects. Written only by functions/bank_sync.py.

bankSecrets/{uid}/accounts/{accountId}      (server-only: no security rule)
  sessionId, accountUid   -- what the sync needs to read transactions

bankAuthStates/{state}                       (server-only: no security rule)
  uid, createdAt          -- one-time state for an in-flight consent, 30 min

users/{uid}/transactions/{externalTxId}
  date, amount, currency, amountIn: {EUR, GBP} (amountHome? legacy), merchantRaw, merchantNormalized,
  category, needsReview: bool, source: "auto"|"manual-edit"|"manual-import"|"bank-sync",
  confidence, month: "YYYY-MM" (the budget month — independently editable
  from date, either by hand or automatically, see §8), accountId,
  externalId (the bank's entry_reference), internalTransfer (a move between
  your own accounts: never categorized, never counted)

users/{uid}/categoryRules/{merchantNormalized}
  category, timesConfirmed, lastUpdated

users/{uid}/dashboards/{YYYY-MM}
  filipaSalary, autoDetectedFilipaSalary, filipaSalarySource: "manual"|"auto"|"none",
  joaoSalary, totalsByCategory: { [categoryId]: amount }, totalExpenses,
  fixedExpensesTotal, savingsGoalTarget,
  moneyLeft, needsReviewCount, updatedAt
```

Why `monthlyIncome` is its own per-month collection rather than a field on
`users/{uid}` (global Settings): salary is exactly the kind of number you
need to review historically and trust hasn't moved — a global "default
salary" would let a value you update today silently rewrite what every
past month's dashboard shows the next time it happens to recompute. Rent
(`fixedExpenses`) stays global for now since it's assumed stable; revisit
the same way if that stops being true.

Named per-person rather than a generic "salary + other income" (the
original design): the joint account only ever receives Filipa's salary as
a real transaction, so it's the one field with auto-detection; João's is
always a manual number, since there's nothing to detect. Displaying them
side by side on the Dashboard (not "salary" plus a generic list) matches
that reality directly instead of modeling it as a list with one item.

**`amountIn`** lets the Dashboard show everything in **EUR or GBP**
(the **app currency**, `displayCurrency`, chosen in Settings; the Dashboard and Transactions show every amount in it).
Every transaction stores its amount in each display currency
(`fx.DISPLAY_CURRENCIES`), converted at the ECB rate for its own date via
`functions/fx.py` (the free, keyless [Frankfurter API](https://frankfurter.dev/)),
**unrounded**; its own currency is kept as-is, so a GBP purchase is exact
in the GBP view and a EUR purchase exact in the EUR view. The app shows
every amount with cents. `functions/dashboard.py` computes the whole
dashboard once per currency into `views`. Salaries, fixed expenses and the
savings goal are each entered in their own currency (Filipa's salary in
`salaryCurrency`; João's salary as `joaoSalary: {amount, currency}`, both
set in Settings; `currency` on savingsGoal and each
fixed expense, chosen next to each in Settings; EUR if unset), stored
exactly as typed, and converted into the other view at one rate per month
(its last day, or today for the current month), which the Dashboard
states. A transaction not yet converted into a currency is left
out of that currency's totals and counted as `unconvertedCount`, never
defaulted to zero; `main.py` fills the amount in on the next write and the
nightly job retries. The older `amountHome` (EUR only) is still read as the
EUR amount.

Firestore security rules: every path above scoped to
`request.auth.uid == uid` **and** the one allow-listed account email —
deny-by-default for everyone/everything else.

## 7. Default category taxonomy

A starting set, fully editable in Settings (rename, add, remove, or reset
to this list) — nothing is hardcoded in the agent, it reads the taxonomy
from `users/{uid}/settings/categories`. No needed/discretionary split —
that distinction wasn't pulling its weight in practice, so it was dropped
after Phase 0 testing:

| Category | Special role |
|---|---|
| Salary | *Excluded from spend* — feeds the salary figure (`special: "income"`) |
| Food | — |
| Transport | — |
| Needs | — |
| Invest | *Excluded from spend* — tracked against the savings goal (`special: "savings"`) |
| Entertainment | — |
| Others | Default fallback for anything uncategorized |

## 8. Dashboard contents & the "money left" formula

- Expenses by category (this month, from categorized transactions only),
  as a bar chart.
- Savings goal progress: the goal is set aside first, so it's subtracted
  from money left (decided by the user); the meter shows saved so far
  (income − spending − fixed expenses, i.e. money left + the goal)
  against the goal.
  Investments are an exception (decided by the user): transactions in a
  `special: "savings"` category (e.g. a Trading 212 transfer) appear only
  in their own **Investments** block (net amount invested that month and
  each transfer), never in Expenses by category, never subtracted from
  money left, never part of the savings meter.
- Income card on the Dashboard, read-only, for the month being viewed:
  **Filipa's Salary** and **João's Salary**, side by side. Both are set
  in Settings (decided by the user, to keep the Dashboard clear):
  Filipa's is detected each month from "Salary"-category transactions
  unless an amount is typed in Settings (`filipaSalaryAmount`, then used
  every month; Settings shows what was detected for the selected month);
  João's is always the Settings amount (it never lands in this account,
  so there's nothing to detect).
- A transaction categorized as income and dated in the **last week of its
  month** is treated as *next* month's salary automatically
  (`functions/budget_month.py`) — paid a few days early is a common
  payroll pattern, and without this it would sit in the wrong month until
  someone moved it by hand every time. Applied once, at the moment a
  transaction's category is first set to "income" (whether by the agent
  or a manual edit) — a later manual month override isn't fought by this
  rule re-asserting itself, since it only runs on that category
  transition, not on every write.
- **Refunds** (decided in review): money coming back in a spending
  category (a refund, a friend paying their half) reduces that category,
  so a €40 dinner with €20 paid back counts as €20. A category never goes
  below zero: one with more back than out simply drops out. Incoming money
  that isn't a refund belongs in an income category instead.
- **Paybacks** (decided by the user): money back from a friend for a
  shared expense can be linked to that expense ("Pays back…" on the
  transaction, `paysBack: <expense id>`). It then takes the expense's
  category and month, so it reduces the right category in the right month,
  and teaches no learned rule from the friend's name. If the expense's
  category or month changes later, its paybacks follow
  (`main._sync_paybacks`); if it's deleted, they're unlinked and keep their
  category. The expense's sheet shows how much was paid back and what it
  really cost.
- **Closed months keep their settings** (decided in review): each
  dashboard stores the fixed expenses, savings goal and salaries it was
  computed with (`basis`). Once a month is over, recomputing it (a late
  edit, the daily recompute) uses that stored basis, so changing the rent
  in November doesn't rewrite October. The current month always follows
  Settings. A past month without a basis yet (computed before this
  existed) takes today's settings once and keeps them from then on.
- **Estimated month** (Dashboard card and Analysis): the spreadsheet's
  method — for days 1–29 each category is scaled by 29 ÷ days so far —
  but only the variable part is scaled; a category's fixed expenses
  (`fixedByCategory`, e.g. rent in Needs) count once, as they are.
  Estimated savings = income − Σ estimates.
- Fixed monthly expenses (rent etc. — configured in Settings, global,
  never detected from a transaction) shown as their own list so the
  money-left number is traceable to something other than "trust me".
  Each also counts in its category in "Expenses by category" (one with
  no category yet under `uncategorized_fixed`); one in an investments
  category goes to the Investments block instead, like an investment
  transaction, and isn't subtracted from money left.
- **Money left** = `(filipaSalary + joaoSalary) − Σ(expenses) − Σfixed
  expenses − savings goal` — income minus real spend, where fixed expenses are costs paid
  from another account (e.g. rent) that leave the household's money just
  the same, and `filipaSalary` is the amount typed in Settings if there
  is one, else the auto-detected "income"-category transaction total,
  else 0 (shown on the Dashboard as "Not detected yet" rather than
  silently treated as zero). The savings goal is set aside first, so money
  left is what's still free to spend. Changing fixed
  expenses, the savings goal or a salary setting recalculates every month
  (`on_user_settings_write`), and the twice-daily sync recalculates every
  month too, so a change to this formula reaches old months on its own.
- A transaction can carry an optional **note** of your own (up to 200
  characters, set when adding or editing it); it shows under the name and
  the Transactions search matches it. The sync never overwrites it.
- **Don't count this** (decided by the user): a switch on any transaction
  (`ignored: true`) leaves it out of spending, income, refunds and every
  total, exactly like a move between your own accounts — for money that
  only passes through (a friend's money to pass on, a deposit paid and
  returned). It stays in the list, marked "not counted"; the AI doesn't
  categorize it; switching it off counts it again. It works the other way
  too: the switch starts on for a move between your own accounts, and
  turning it off (`ignored: false`, with a category you pick) counts that
  one after all. Your choice always wins over the sync's
  (`dashboard.not_counted`, `isNotCounted` in the app).
- A transaction can be **deleted** outright (Transactions screen) — the
  Cloud Function trigger fires on delete too and recomputes the month it
  was counted in, so it drops out of every total, not just the visible
  list.
- Trend view across the last N months (same rollup collection, just a
  range query) — not built yet, still a Phase 0 gap.

## 9. Security & privacy notes

- The Enable Banking private key lives only in **Secret Manager**, read
  only by the Cloud Functions' runtime service account; session ids sit
  in `bankSecrets/{uid}`, which security rules make unreachable from the
  app.
- Firestore is reachable only via the client SDK from an authenticated,
  allow-listed Firebase Auth user (you), enforced in security rules — the
  Cloud Functions' service account (Admin SDK) is the only other
  principal with write access, and only to this project's Firestore.
- No third party ever receives your data except the two you've explicitly
  chosen to: the open banking aggregator (read-only, consented, revocable)
  and the Gemini API (transaction text/PDF, for parsing/categorization —
  no bank credentials ever go there).
- Everything is encrypted in transit (TLS) and at rest (default GCP/
  Firebase encryption) with no extra setup.
- A stale/expired bank consent should fail loudly (dashboard banner + a
  Cloud Monitoring alert if the daily job errors), not silently stop
  syncing.

## 10. Cost estimate

At this volume, nearly everything sits inside Google Cloud's always-free
tiers:

| Component | Expected cost |
|---|---|
| Cloud Functions (few minutes/day) | $0 (well under the always-free tier) |
| Cloud Scheduler (1 job) | $0 (3 jobs free) |
| Firestore (reads/writes/storage for one user) | $0 (far under the daily free quota) |
| Firebase Hosting + Auth | $0 (free tier covers a personal PWA) |
| Gemini 3.5 Flash-Lite (tens–hundreds of tx/month, mostly cache hits after month 1) | Cents/month |
| Open banking aggregator | $0 — Enable Banking's free "Restricted Production on your own accounts" tier covers a single personal user connecting their own account; paid tiers only apply once an app serves other people |
| Secret Manager | $0 (a handful of secrets, free tier) |

Realistic total: **under $1–2/month**, likely $0 most months.

## 11. Phased build plan

1. **Phase 0 — data model + dashboard, manual CSV import.** Stand up
   Firestore, security rules, the PWA (auth, dashboard, settings, manual
   transaction categorization UI), seeded with a CSV export you upload by
   hand. Proves the data model and UI end-to-end with zero bank-integration
   risk.
2. **Phase 1 — an ADK categorization agent, still on manual CSV input.**
   `google-adk` (Python) `LlmAgent` + tools (§5), triggered from the
   existing `on_transaction_write` Cloud Function. Validates
   categorization quality and the learned-rule cache before any bank
   credentials are in play. The backend (`functions/`) is Python; the
   PWA (`app/`) stays TypeScript, since that's what actually runs in
   Safari — see §5's note on the language switch.
3. **Phase 2 — open banking sync.** Bank confirmed: **Revolut**, one
   login holding both a EUR joint account and a GBP personal account as
   separate currency pockets — plus an individual account that stays
   excluded (PSD2 consent lets the account holder pick exactly which
   accounts to share, on Revolut's own consent screen, not something this
   app or the aggregator controls). Provider: **Enable Banking**
   (self-serve signup; Revolut is a supported institution there), free at
   this volume — see §10. Broken into steps, only the first of which is
   built:
   1. **Data model + currency merge — done.** `amountHome`/`HOME_CURRENCY`
      (§6), `functions/fx.py` (Frankfurter conversion), `dashboard.py`
      summing `amountHome`. No external dependency — buildable and
      testable before any bank credentials exist, so the riskiest,
      least-verifiable part (a real aggregator connection) isn't on the
      critical path to a working currency merge.
   2. **You sign up with Enable Banking — done.** Sandbox application
      created (Account Information + Payment Initiation), redirect URLs
      registered (`/bank-callback` on both the Hosting URL and
      `localhost:5173`). The API shape below is confirmed against Enable
      Banking's own "Quick Start" doc, not just search-inferred:
      `POST /auth` (body: `access.valid_until`, `aspsp.{name,country}`,
      `state`, `redirect_url`, `psu_type`) returns a `url` to send the user
      to; the redirect back carries `?code=...&state=...`; `POST
      /sessions` with `{code}` returns the session, whose `accounts[]`
      carry a `uid` used for `GET /accounts/{uid}/balances` and `GET
      /accounts/{uid}/transactions`. JWT auth: header `kid` = application
      ID, body `iss`/`aud` fixed strings + `iat`/`exp`, RS256-signed with
      the app's private key (`scripts/test_enable_banking.py` mirrors this
      exactly).

      **Confirmed against the real Revolut account** (production
      application in restricted mode, Account Information only; ASPSP
      "Revolut", country PT; output shared redacted):
      - One consent returns both the EUR and the GBP joint account (the
        GBP one has UK account details but is reachable through the PT
        entry). The individual account stays out when unticked.
      - Session accounts carry `currency`, `uid` (new on every session)
        and `identification_hash` (expected to be stable across sessions,
        so accounts are keyed on it; to re-check on the first reconnect).
      - Transactions: positive string `amount`, direction in
        `credit_debit_indicator` (`DBIT`/`CRDT`); merchant in
        `creditor.name` on debits, while `debtor.name` on debits is the
        account holders and is never stored; `entry_reference` is a
        36-char id (uniqueness still being checked); `status` `BOOK` or
        `PDNG`; `bank_transaction_code.code` uses Revolut's own values
        (`CARD_PAYMENT`, …); `merchant_category_code` is always null.
      - 50 transactions per page, more via `continuation_key`.
      - Balances are `ITAV` only (not stored by the app).

      Still open: whether `date_from` narrows the transaction list, how
      far back history goes, the full list of Revolut transaction codes
      (in particular how EUR -> GBP moves show up), and whether a pending
      transaction keeps its `entry_reference` once booked
      (`scripts/test_enable_banking.py summary` covers the first three).

      **Sync decisions (made by the user):**
      - Moves between the two joint accounts (e.g. EUR exchanged into the
        GBP account) are detected and left out of spending and income
        totals automatically, still visible in the Transactions list.
      - Pending (`PDNG`) card payments are imported straight away
        (`pending: true`) and count in the totals; the Dashboard says how
        many are pending. A later sync updates one in place when it
        settles (amount, date; category kept) and deletes one the bank no
        longer lists (cancelled, or settled under a new reference). This
        replaced the original "settled only" rule at the user's request.
      - The sync runs twice a day, 13:00 and 23:00 Europe/Lisbon (open
        banking allows up to 4 unattended reads a day), plus Sync now,
        capped at 2 a day per Lisbon day (decided by the user) so the four
        aren't exceeded: counted in bankSecrets/{uid} (server-only) by
        main.py's _use_manual_sync, with a copy in users/{uid} for the app.
      - Nothing booked before 1 September 2026 is imported (changed from
        "as much history as Revolut allows" to keep the first import
        small; `HISTORY_START` in `functions/bank_sync.py`).
   3. **Connect flow + daily sync — built, not yet deployed.** A
      "Bank connection" card in Settings (Connect/Reconnect Revolut, the
      linked accounts with last sync and consent expiry, Sync now). The
      button calls `bank_connect_start`, which records a one-time state
      and returns Revolut's consent URL; Revolut returns to
      `/bank-callback`, which the app turns into its `#/bank-callback`
      page (the app routes on the hash) and which calls
      `bank_connect_finish`. That checks the state, creates the session,
      stores the accounts and imports everything since 1 September 2026
      straight away. `daily_bank_sync`
      (`@scheduler_fn.on_schedule`, 13:00 and 23:00 Europe/Lisbon) then
      re-reads the last few days for every account, reaching back to the
      oldest stored pending payment. Everything lands in the existing
      `transactions` collection, so the categorization agent and
      dashboard recompute handle it unchanged. Code:
      `functions/enable_banking.py`, `functions/bank_sync.py`,
      `functions/main.py`; offline test: `scripts/test_bank_sync.py`.
      Known cost of the first import: every transaction since 1 September
      arrives at once, so that many categorization runs start in
      parallel; a few may hit Vertex AI rate limits and stay "needs
      review" for a manual tap.
   4. **Consent-expiry handling — built.** A Dashboard banner when the
      consent is under 7 days from lapsing, or once a sync finds it
      expired, linking to Reconnect in Settings.
4. **Investments tab — built** (asked for by the user). Every investment
   account in one place, kept apart from spending and money left
   (`functions/investments.py`, `app/src/pages/Investments.tsx`):
   - Trading 212 Stocks ISA through Trading 212's public API (HTTP Basic,
     a read-only key and secret per account, stored in `bankSecrets/{uid}`;
     the API covers Invest and Stocks ISA accounts only).
   - Trading 212 Cash ISA as a balance you type in (not in the API).
   - Degiro and Google stock at Schwab as holdings you keep up to date (a
     symbol and a quantity; only vested Google shares, decided by the
     user). Degiro has no official API and broker passwords are never
     stored, so no unofficial login-based access either.
   - Prices from Yahoo Finance's public chart endpoint (no key), pence
     quotes turned into pounds; the last known price is kept, marked
     stale, if a lookup fails. Totals in EUR and GBP at today's ECB rate.
   - Refreshed by the twice-daily sync, by a trigger on
     `users/{uid}/settings/investments`, and by a Refresh button (at most
     once a minute; Trading 212 rate-limits its API). Each refresh writes
     `investments/current` and that day's `investmentHistory/{date}`,
     which feeds the value-over-time chart (history starts the day it's
     turned on).
   - The tab: total value and gain (where the amount invested is known),
     a 100% bar of where it is by account, total value over time, and each
     account with its holdings.
   - Each holding opens a price chart (1D, 1M, 6M, 1Y, 5Y) from Yahoo's
     chart endpoint (`investments_price_history`); a Trading 212 ticker
     (AAPL_US_EQ, VUSAl_EQ) is read as a Yahoo symbol, or looked up by
     ISIN, then name.
   - **Hide amounts** (asked for by the user, for showing the app to
     someone): the eye next to Money left and Total value, or the switch
     in Settings, shows every amount as €••• (formatted in one place,
     `app/src/lib/format.ts`), share quantities as •••, chart axes masked
     and amount boxes as dots; percentages stay. Remembered on the device
     only (`app/src/lib/privacy.ts`, localStorage).
   - A € | £ switch in the header of every main page sets the app
     currency (the same setting as in Settings); every amount is already
     stored in both, so switching recalculates nothing.
5. **Phase 3 (stretch) — conversational "ask your finances".** A chat
   affordance in the dashboard ("how much on dining out in June vs May?"),
   read-only, grounded in the same Firestore data. A prior attempt at this
   was built, then reverted at the user's request to keep Phase 2 next in
   sequence — the design (a second ADK agent, no Vertex AI Agent Engine
   needed since a stateless-per-call agent with client-held history covers
   it) is sound and worth revisiting the same way if picked back up.

## 12. Open questions

Settled:
- ~~Which bank(s) and which aggregator~~ — **Revolut, via Enable Banking**
  (§11 Phase 2). Confirmed Revolut is a supported institution there;
  which of Enable Banking's institution-picker entries actually covers
  both currency pockets under one consent is the first thing to check
  once signed up (§11 step 2), not assumed here.
- ~~Is one "Salary" category still enough~~ — moot: the joint account
  only ever receives Filipa's salary as a real transaction; João's is
  tracked via `monthlyIncome.joaoSalary` (§6), not a second income-category
  transaction.
- `needs_review` transactions are excluded from `totalsByCategory` /
  `totalExpenses` until categorized (settled by the Phase 0
  implementation) — revisit only if that undercounts spend in a way
  that's actually confusing in practice.

Still open, for Phase 2 steps 2-4:
- Enable Banking's exact consent/session API shape (endpoint names, how
  a session's resulting account list is retrieved) — deliberately not
  guessed at in this doc; read once there's a real sandbox account to
  build against.
- Whether the individual account ever needs to be visible to this app at
  all in the future, even read-only — current design assumes never (it's
  excluded at Revolut's own consent screen, on purpose).

---

Sources consulted: [Google ADK overview](https://developers.googleblog.com/en/agent-development-kit-easy-to-build-multi-agent-applications/) ·
[Vertex AI Agent Builder 2026 guide](https://uibakery.io/blog/vertex-ai-agent-builder) ·
[Gemini API pricing, Sep 2026](https://www.cloudzero.com/blog/gemini-pricing/) ·
[Vertex AI pricing](https://cloud.google.com/vertex-ai/pricing) ·
[GoCardless Bank Account Data status](https://www.openbankingtracker.com/guides/free-open-banking-apis) ·
[Firebase Hosting + PWA](https://firebase.google.com/docs/hosting).
