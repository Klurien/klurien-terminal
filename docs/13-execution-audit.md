# 13 — Second-stage adversarial execution audit

Date: 2026-12-19
Scope: Klurien Terminal non-custodial execution stack (wallet linking, order
intents, browser signing, venue reconciliation, API authorization, admin
controls, reliability tooling).
Method: source audit of the actual repository plus reproducible tests. Every
finding marked **fixed** has a test that asserts the adverse behavior; every
finding marked **open** is a documented architectural gap.

This is an engineering audit. It is **not** an independent security audit, a
legal opinion or a compliance certification. No real funds were used, no
mainnet authorization was granted and `MAINNET_EXECUTION_APPROVED`-style gates
were not bypassed. Mainnet execution remains a per-user owner authorization.

---

## 1. Verdict

The execution core is materially stronger than at the P1 review, but it is not
yet production-grade for unsupervised real-money operation. The order-intent
state machine now survives expiry, revocation and reconciliation races without
losing or downgrading a signed order. Remaining blockers are concentrated in
identity assurance (MFA, session management), operational paging, and the fact
that the final transaction authorization still happens in a browser whose
display is trusted by construction rather than independently verified.

Production-readiness: **conditional / pilot-grade**, not public-production-grade.

---

## 2. Findings and classification

Severity: **C** critical, **H** high, **M** medium, **L** low, **I** informational.

| ID | Sev | Finding | Status |
| --- | --- | --- | --- |
| E1 | H | A signed submission arriving after the intent TTL was rejected and **dropped**, leaving a possible venue order untracked | **Fixed** |
| E2 | H | A signed submission arriving after the wallet link was revoked was **dropped** for the same reason | **Fixed** |
| E3 | H | Reconciliation did not lock the intent row; a stale session could overwrite a terminal venue state (`filled` → `open`) and its evidence | **Fixed** |
| E4 | H | "Market" orders were priced entirely by the client; a stale or manipulated quote could widen slippage without bound | **Fixed** |
| E5 | M | A wallet-signed cancel could be stored as `reported_ok` even when the venue filled the order first | **Fixed** |
| E6 | M | No server-side per-user order-velocity limit (only a global per-IP middleware limit) | **Fixed** |
| E7 | M | `expire_if_stale` committed inside a locked submission flow, releasing the row lock mid-transaction | **Fixed** (expiry is now non-committing in that flow) |
| E8 | M | Reconciliation was manual only; unresolved orders could sit indefinitely | **Fixed** (service + scheduler endpoint) |
| E9 | M | No durable execution alert inbox for mismatches, unavailable reconciliations or stale unknowns | **Fixed** |
| E10 | M | Cancellation from the account panel is browser-signed but not recorded server-side | Open |
| E11 | M | Reconciliation checks only `orderStatus`; it does not cross-check `openOrders`/`clearinghouseState` for the same cloid | Open |
| S1 | H | A leaked **write-scoped API key** could mint a replacement key and revoke keys, persisting access after revocation | **Fixed** |
| S2 | H | No MFA for accounts that authorize real-money trading | Open (design below) |
| S3 | M | No session/device list or "revoke all sessions" | Open |
| S4 | M | Rate limiting was per-process on serverless | **Fixed** (Redis-backed when `REDIS_URL` is set) |
| S5 | M | Open registration is enabled in production | Open (deployment decision) |
| S6 | L | Wallet `chain_id` is stored but not constrained to a supported set | Open (address proof is chain-agnostic) |
| S7 | M | EIP-1271 smart-contract wallets are unsupported (disclosed) | Open |
| S8 | M | A single admin can grant mainnet authorization; no second approver | Open |
| R1 | H | No automated database backup/restore verification | **Fixed** (tooling; production schedule external) |
| R2 | H | No browser E2E in CI | **Fixed** (job added; see limitations) |
| R3 | M | No distributed request limiter | **Fixed** (same as S4) |
| R4 | M | No execution failure alerting | **Fixed** (durable inbox; no external pager) |
| R5 | L | No provider/venue retry policy beyond explicit user retry | Open |

---

## 3. Priority 1 — order execution integrity

### E1/E2/E7: signed results were discarded after expiry or revocation (fixed)

`record_submission` called `expire_if_stale` (which committed and released the
`FOR UPDATE` lock) and then returned `409 intent_expired`; a revoked wallet
returned `409 wallet_revoked`. In both cases the wallet may already have signed
and the venue may already hold the order. Discarding the report produced an
**untracked order** with no Klurien audit trail.

Remediation:
- Expiry in this flow no longer commits (`expire_if_stale(..., commit=False)`).
- An already-signed result is recorded for `awaiting_signature`, `expired` and
  `cancelled` intents, with explicit events `submission_after_expiry`,
  `submission_after_wallet_revocation` and `submission_after_cancel`.
- Duplicate submissions remain rejected (`409 intent_already_recorded`).
- High-severity execution alerts are written for the expiry/revocation cases.

Proof: `test_order_intent_submission_reconciliation_and_failure_paths`,
`test_submission_after_wallet_revocation_is_recorded_not_dropped`,
`test_duplicate_submission_is_idempotent`.

### E3: reconciliation race (fixed)

`reconcile_intent` computed the new state from a row read **before** the venue
HTTP call, then wrote without a lock. Two concurrent reconciles, or a reconcile
racing a cancel, could lose an update. A stale `open` response could downgrade a
confirmed `filled` intent and overwrite its reconciliation evidence.

Remediation:
- The intent is re-read with `SELECT … FOR UPDATE` and `populate_existing`
  after the venue call.
- Terminal states are monotonic: a conflicting terminal response is recorded as
  `reconcile_conflict_ignored` plus a high-severity alert, and never overwrites
  the confirmed state or its evidence.
- The row lock is never held across the venue HTTP call.

Proof: `test_reconcile_cannot_downgrade_terminal_state_from_a_stale_session`.

### E4: unbounded market-order slippage (fixed)

Hyperliquid has no native market order; Klurien signs an IOC limit. The ticket
computed the worst price from the browser mid (±0.5%), but the server accepted
any price for `order_type=market`.

Remediation: the server fetches the venue mid at intent creation and rejects
the intent (`market_slippage`) when the price is not marketable or deviates by
more than `EXECUTION_MAX_SLIPPAGE_BPS` (default 100). If the mid cannot be read,
the intent is rejected rather than allowed.

Proof: `test_market_order_rejects_excessive_slippage`,
`test_market_order_fails_closed_when_mid_is_unavailable`.

### E5: cancel/fill race (fixed)

If a cancel was accepted but the order filled first, the UI could show
`Venue cancel: reported_ok` next to `CONFIRMED FILLED`.

Remediation: after reconciliation, `confirmed_closed` → `confirmed_cancelled`;
`confirmed_filled` → `filled_before_cancel` with an event and a medium alert.

Proof: `test_venue_cancel_racing_a_fill_is_not_reported_as_cancelled`.

### E6: per-user velocity (fixed)

Added a per-user, per-minute intent cap (`EXECUTION_MAX_INTENTS_PER_MINUTE`,
default 20) enforced in the service, independent of the per-IP middleware.
Proof: `test_per_user_intent_velocity_limit`.

### Precision, lot size, minimums

Existing checks remain: size decimals ≤ `szDecimals`, price decimals ≤
`6 − szDecimals`, ≤5 significant figures for non-integer prices (integer prices
exempt), minimum $10 notional, leverage ≤ venue max. Covered by
`test_risk_helpers_follow_hyperliquid_tick_lot_rules`.

### Open

- **E10**: account-panel cancels are signed by the wallet but not recorded in the
  Klurien audit log (the venue account is the source of truth).
- **E11**: no cross-check between `orderStatus` and the account's open orders.

---

## 4. Priority 2 — security

### S1: API-key persistence via a leaked write key (fixed)

`POST/DELETE /api/v1/api-keys` accepted any `write`-scoped key, so a stolen key
could mint a new long-lived key that survived revocation of the original.
Key management now requires an interactive session (`get_session_user`), like
wallet and execution routes. Proof: `test_api_key_scopes_and_revocation`.

### Verified controls

- Every execution route requires a session; API keys get
  `403 session_required` (`get_session_user`). Admin routes additionally require
  the admin role and a session.
- CSRF: session-bound `X-CSRF-Token` plus trusted-Origin checks on unsafe
  methods; bearer keys are exempt. Covered by `test_auth_hardening.py`.
- Owner scoping: intents and wallet links return 404 for another user; the
  account read requires an active wallet link owned by the caller.
- Wallet ownership: single-use, expiring, row-locked EIP-191 challenge; ECDSA
  recovery; one active link per address; no signature stored.
- Network separation: one adapter per network; the execution guard is the only
  authority for mainnet; the adapter has no submit method.
  Proof: `test_server_has_no_signing_or_submission_path`,
  `test_adapter_is_wired_for_both_networks`.

### Open

- **S2 MFA (high).** Proposed: TOTP (RFC 6238) with an encrypted-at-rest secret
  (`MFA_ENCRYPTION_KEY`), one-time recovery codes stored as hashes, a short-lived
  `mfa_challenge` between password verification and session creation, and
  mandatory re-verification for mainnet authorization grants. Login must not
  create a session until the second factor succeeds.
- **S3** session/device listing and revoke-all.
- **S5** open registration in production.
- **S8** two-person approval for mainnet authorization.

---

## 5. Priority 3/4 — reliability and failure simulation

### Persistent reconciliation (implemented)

`app/services/execution/reconciler.py`:

- `reconcile_pending`: bounded batch of old, unresolved intents; per-intent
  error isolation; alerts for stale unknowns.
- `run_reconciliation_cycle`: Postgres advisory lock, safe across serverless
  instances.
- `reconciliation_loop`: opt-in in-process loop (`EXECUTION_RECONCILE_ENABLED`,
  default false).
- Scheduler endpoint: `POST/GET /api/v1/internal/execution/reconcile`, guarded by
  `CRON_SECRET` exactly like the alert evaluator.

### Execution alerts (implemented)

Durable `execution_alerts` inbox written in the same transaction as the state
change it describes, deduplicated per open `(intent, kind)`, triaged at
`GET /api/v1/admin/execution-alerts` and
`POST /api/v1/admin/execution-alerts/{id}/resolve` (admin, audited). There is no
external pager yet.

### Distributed rate limiting (implemented)

`RedisFixedWindowLimiter` uses `INCR`/`EXPIRE` on bucket-scoped keys when
`REDIS_URL` is reachable; otherwise the process-local limiter remains. Redis
failure falls back to local rather than removing the limit. Unit-tested with a
fake Redis; not exercised against a real Redis server in this environment.

### Backups and restoration (implemented tooling)

- `scripts/backup.sh`: custom-format `pg_dump`, dump readability check,
  retention.
- `scripts/restore_verify.sh`: refuses non-scratch or non-empty targets,
  restores, and prints migration/latest/table-count/constraint checks.
- Executed against the local test database: 1.2 MB dump restored into
  `klurien_restore_test`; `latest_migration=014_execution_reliability`,
  `migrations=14`, `users=2723`, `order_intents=642`,
  `network_constraint=CHECK (network IN ('testnet','mainnet'))`; scratch DB
  dropped afterwards.
- Production backup schedule/point-in-time recovery is a Neon plan setting and
  is **not** verified here.

### Browser E2E in CI (implemented)

`apps/web/e2e/trade-mainnet-gate.spec.ts` registers a throwaway account through
the API (shared cookie jar), opens the Trade workspace, asserts that mainnet
shows `MAINNET NOT AUTHORIZED` with the Admin Center path, switches to testnet,
asserts the verified-wallet gate, and requires zero console/page errors. The
`e2e` CI job starts Postgres, the API and the web app, installs Chromium and
runs Playwright. Passing locally (`1 passed`); the GitHub Actions job itself
has not been executed from this environment.

### Failure-simulation matrix

| # | Scenario | Expected state | Proof |
| --- | --- | --- | --- |
| 1 | Duplicate submission | Second request 409; one submission event; no second transition | `test_duplicate_submission_is_idempotent` |
| 2 | Expired signature window | Signed result recorded and reconciled; `submission_after_expiry`; high alert | `test_order_intent_submission_reconciliation_and_failure_paths` |
| 3 | Invalid wallet signature | 422; no link created; challenge not consumed by another address | `test_wallet_link_requires_session_and_proves_address_ownership` |
| 4 | Wrong-network request | Mainnet 403 without authorization; kill switch can only disable; adapter per network | `test_mainnet_guard_cannot_be_unlocked_by_config`, `test_mainnet_authorization_gate_and_kill_switch`, `test_adapter_is_wired_for_both_networks` |
| 5 | Insufficient margin | Intent `rejected` with `account_margin`; not signable | `test_mainnet_order_rejected_when_account_margin_is_insufficient` |
| 6 | Market-data disconnection | Mid 502; market intent rejected (fail closed) | `test_market_order_fails_closed_when_mid_is_unavailable`, `test_testnet_mid_reference_endpoint_reports_provenance` |
| 7 | Venue timeout after submission | `submission_unknown`; no success claim; reconcile by cloid | `test_order_intent_submission_reconciliation_and_failure_paths` |
| 8 | Partial fill then cancel | Venue state wins; `filled_before_cancel`; never `reported_ok` beside filled | `test_venue_cancel_racing_a_fill_is_not_reported_as_cancelled` |
| 9 | Authorization revoked mid-session | New mainnet submission 403; existing intent not mutated | `test_mainnet_submission_blocked_after_authorization_revoked` |
| 10 | Restart during unresolved order | DB state reconciled by a fresh session/worker; terminal state monotonic | `test_background_reconciler_converges_unresolved_intent`, `test_reconcile_cannot_downgrade_terminal_state_from_a_stale_session` |

---

## 6. Reproducible results

```
cd services/api
.venv/bin/ruff check app tests && .venv/bin/ruff format --check app tests
.venv/bin/python -m pytest -p no:warnings
# 190 passed

cd apps/web
npm run lint && npx tsc --noEmit && npm run build
PLAYWRIGHT_CHROMIUM_PATH=... npx playwright test
# 1 passed
```

New audit tests: `services/api/tests/test_execution_audit.py` (10 tests) and
`services/api/tests/test_ratelimit.py` (2 tests).

---

## 7. Remaining architectural weaknesses

1. **Display-to-signature binding is by construction.** The server freezes the
   intent and the browser builds the SDK request from it, but nothing proves
   the wallet prompt the user saw equals the typed data. An independent
   verifier or a hardware-wallet display review remains necessary (gate
   `transaction_authorization_review`).
2. **Single-admin authorization.** Mainnet authorization is one admin action.
3. **Identity assurance.** No MFA, session management or account recovery.
4. **Operational paging.** Alerts are durable but nobody is paged.
5. **Server-side account cross-checks.** `orderStatus` is authoritative for the
   cloid, but open-order/position consistency is not cross-validated.
6. **Browser trust.** Submission outcomes are browser-reported before venue
   reconciliation; provenance labels are honest but the audit depends on the
   client reporting.
7. **External gates remain.** Legal/regulatory classification, independent
   security audit, venue terms and operational readiness are outside this
   repository.

---

## 8. Remediation commits

| Commit | Contents |
| --- | --- |
| `fix(execution): record signed results after expiry or revocation` | E1, E2, E7 |
| `fix(execution): serialize reconciliation and keep terminal states monotonic` | E3 |
| `fix(execution): bound market slippage and per-user intent velocity` | E4, E6 |
| `fix(execution): honest cancel outcomes and durable execution alerts` | E5, E9 |
| `feat(execution): persistent reconciliation worker and scheduler endpoint` | E8 |
| `fix(auth): API-key management requires an interactive session` | S1 |
| `feat(infra): distributed rate limiter, backup/restore tooling and browser E2E CI` | S4/R1/R2/R3 |
| `docs(audit): second-stage execution audit report` | this document |

---

## 9. Updated production-readiness assessment

| Area | Rating | Note |
| --- | --- | --- |
| Intent integrity | **Good** | Locked transitions, monotonic terminal states, late results recorded |
| Duplicate prevention | **Good** | DB uniqueness + locked lifecycle |
| Signature/ownership | **Good (EOA)** | EIP-1271 open |
| Transaction authorization | **Fair** | Immutable intent, but display binding unverified |
| Risk controls | **Fair** | Per-order, cap, margin, velocity; no aggregate exposure/kill switch |
| Reconciliation | **Good** | Background worker, cloid-bound; account cross-check open |
| Alerting | **Fair** | Durable inbox; no pager |
| Identity | **Poor** | No MFA/session management |
| Rate limiting | **Good** | Redis-backed when configured; production `REDIS_URL` verification required |
| Backups | **Fair** | Tooling verified; production schedule external |
| Browser E2E | **Fair** | Implemented in repo/CI; CI run not yet observed |
| Compliance perimeter | **Not assessed** | Requires counsel; no claim of approval |

Recommendation: continue pilot-limited, owner-operated use only; do not open
public or unsupervised real-money trading until MFA/session management, an
independent authorization review and the external gates are complete.
