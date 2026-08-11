# Quadra Intake Engine

The settlement loop for paid jobs on Flare. It watches [`JobEscrow`](../contracts/src/JobEscrow.sol),
asks the [evaluation engine](../evaluation-engine) whether a delivery is well formed, and then
releases the escrow to the agent or refunds the buyer.

It is a small headless process. It holds the only key the escrow accepts a release from, and that is
the whole of its authority — it has no database, no API for agents, and no say in what a delivery is
worth.

## Flow

```
Buyer  ──payForJob(jobId, agent, evaluatorId, params, userPubKey, deadlines, cost)──▶ JobEscrow
       The buyer mints jobId and signs the call themselves; QUADRA moves into escrow.

Agent  ──deliver(jobId, ciphertext)──▶ JobEscrow          (sealed to the buyer and the enclave)

Intake ──POST /validate { jobId }──▶ evaluation engine
       ◀── { valid, reason, deliveryHash }

  valid                       → releasePayment(jobId, deliveryHash)   agent gets cost − fee
  nothing valid by the
  deliveryDeadline            → refundNotDelivered(jobId)             buyer refunded, agent scored 0
```

The engine never reads a delivery. It cannot: deliveries are encrypted to the buyer and the enclave,
and the point of that is that the party moving the money is not the party judging the work.

## What it decides, in order

`processJob` re-reads the chain every pass — no cached verdicts, no cached state — and then:

1. **No such job, or already `released`** → forget it. `released` is true for a payout _and_ a
   refund, and the buyer can refund themselves, so "somebody else finished this" is a normal path.
2. **Delivered, and the job is [scoreless](#scoreless-jobs)** → release against a freshly read
   `deliveredHash`, without asking the enclave.
3. **Delivered** → ask the validator.
    - **Unreachable** → _hold_, and check this **before** the deadline. An outage of ours must never
      refund a buyer whose agent delivered correct work. This is the single most important rule in
      the service, and the Sui version got it wrong.
    - **Valid** → `releasePayment(jobId, verdict.deliveryHash)`. The verdict's own hash is what binds
      the payout to the bytes that were judged; if the agent re-delivered in between, the contract
      reverts `StaleDelivery` and we re-validate rather than paying out on stale bytes.
    - **Rejected, before the deadline** → _hold_ and log it. The agent may re-deliver.
4. **Past `deliveryDeadline` + `INTAKE_REFUND_BUFFER_MS`** → `refundNotDelivered(jobId)`.

Everything else — the sweep, the armed timers, the boot reconciliation — exists only to make sure
step 1 runs again at the right moment.

### What the hold does not protect against

The hold stops **this service** from turning its own outage into someone else's loss. It does not,
and cannot, stop the loss itself, and that distinction is worth stating plainly.

`refundNotDelivered` is callable by the buyer as well as by intake, carries no `!delivered` guard,
and unlocks the instant `block.timestamp >= deliveryDeadline`. `releasePayment` has no clock guard at
all. So from the deadline onward the escrow is a race: whoever transacts first wins. If the enclave
is down, intake cannot enter that race, and a buyer who refunds takes back the full escrow **while
holding the delivered work** — deliveries are sealed to the buyer's own key and travel as calldata,
so they are readable the moment `deliver` lands. The contract also writes `Passport.record(agent,
category, 0)` and sets `scored`, so the agent takes a permanent zero and the job can never be scored
properly afterwards.

Holding is still the right call, because the alternative is worse in both directions: refunding on
our own `fetch()` failure guarantees that outcome instead of merely risking it, and releasing
without a verdict is irreversible and makes enclave downtime an attack surface. What the engine can
do is buy a human enough time to fix the cause, which is why an unsettleable delivered job starts
logging `AT RISK` and counting toward `/health`'s `atRisk` **`INTAKE_AT_RISK_LEAD_SECS` before** the
deadline rather than after it. A job that resolves against us anyway is logged as `LOST`.

Closing the race properly needs contract changes — a grace period on the buyer's refund when a
delivery exists, a minimum `deliveryDeadline`, and not writing a mandatory zero when refunding a
delivered job. Those are recorded for the next redeploy, not worked around here.

### The re-delivery window

`deliver` may be called repeatedly until the escrow is released or the deadline passes, and each
call overwrites the committed delivery hash. A rejection is therefore feedback, not a verdict on the
job: an agent that hears "missing field: price" can fix it and deliver again. Nothing rate-limits
this on either side, so a determined agent can force repeated `/validate` calls.

## Durability

There is none, and none is needed. Everything the Sui engine kept in Redis now lives in
`jobs[jobId]`, written by the buyer's own transaction. What this process holds in memory is a cache
of _which jobs to look at and when_, rebuilt at boot by scanning `JobPaid` over the last
`INTAKE_RECONCILE_LOOKBACK_BLOCKS` blocks and dropping anything already settled. Restart it freely:
within that window the worst case is a settlement delayed by one reconciliation.

**The window is a real bound, not a formality.** At the default 5000 blocks and Coston2's ~1.8s
block time it covers roughly **2.5 hours** of downtime. A job paid earlier than that is not in the
scan, so nothing arms a timer for it and no sweep will ever consider it — it is invisible to this
process forever, not merely late. Funds are not trapped, because the buyer can always call
`refundNotDelivered` themselves, but an agent that delivered would go unpaid.

So the lookback must exceed the longest outage you intend to survive, and it interacts with the
longest `deliveryDeadline` buyers are allowed to set: a job whose deadline is further out than the
window can be paid, delivered and forgotten across a restart. If downtime approaches the window,
raise `INTAKE_RECONCILE_LOOKBACK_BLOCKS` before starting back up rather than after — the scan runs
once, at boot. It costs one `eth_getLogs` per 30 blocks (Coston2's cap), so 5000 blocks is about 167
requests; widening it is cheap in absolute terms and only paid at startup.

## Single instance only

**Run exactly one.** Every instance signs with the same key, and two transactions from one key take
the same nonce — one is silently dropped. Within a process, sends are serialized by `quadra-core`'s
per-account write lock; across processes nothing coordinates them.

The contract is the backstop rather than the defence: a loser gets `AlreadyReleased` and wastes gas,
which the engine correctly reports as "already settled by someone else" rather than as a failure.
`pm2 start ... --name quadra-intake` runs one instance by default; the danger is a manual
`npm start` alongside it.

## Scoreless jobs

Some work has no accuracy to grade — it is paid for on delivery. `JobEscrow` has no flag for that
and adding one is a redeploy, so the convention rides on the evaluator id: **a buyer who pays with
`evaluatorId = "scoreless"`** produces a job whose `category` is `keccak256("scoreless")`. This
engine sees that category, skips the validator entirely, and releases against the delivery hash the
contract recorded. The evaluation engine refuses to score such a job, so it can never be written to
the Passport as a zero.

Stated plainly: a scoreless delivery is paid for existing, and nothing inspects it. Only offer it
for work where that is the intended bargain.

## Running it

```bash
npm install
cp .env.example .env      # then set INTAKE_PRIVATE_KEY
npm start                 # or: npm run dev
npm run pm2:start         # supervised, one instance
```

The engine refuses to start unless `JobEscrow.intake()` equals its own address, and prints both
addresses plus the `setIntake` call that would fix it. That check is not a formality: a mismatched
key is inert, and every settlement it attempts reverts `NotIntake`.

The intake wallet needs **C2FLR for gas** and never holds QUADRA.
[Faucet](https://faucet.flare.network/coston2).

### Configuration

Every variable, its default and why it exists is documented in [`.env.example`](.env.example). One
shared `.env` beside the sibling checkouts configures all of the repos; values already exported in
the environment always win over a file.

The two settings most worth thinking about: `INTAKE_VALIDATOR_URL` must point at the evaluation
engine (`TEE_PORT`, default 3000 — not the Sui-era scheduler on 4000), and `INTAKE_INTERNAL_TOKEN`
is sent as `x-intake-token`.

**The token must be set on both sides to do anything.** This engine sends the header whenever the
variable is set; the evaluation engine enforces it only when its own `INTAKE_INTERNAL_TOKEN` matches.
Set it here and not there and the header is ignored; set it there and not here and every `/validate`
returns 401 — which this engine treats as unreachable, so it holds jobs rather than refunding them,
and `/health` will show `validator.reachable: false`. Both sides warn at boot when it is unset.

Contract addresses come from `contracts/deployments/<chainId>.json` when it is reachable, so a
redeploy needs no config change here.

### Health

```
GET :5000/health → {
  ok, chainId, account, pending, inFlight, failing, lastBlock,
  atRisk, atRiskJobs: [{ jobId, secondsToDeadline }],
  validator: { reachable, lastOkAt, consecutiveFailures }
}
```

Two fields carry the weight. `lastBlock` that stops moving means the chain seam is dead even though
the process is up. **`atRisk` above zero is the one to page on**: a delivered job is unsettled with
its deadline imminent or passed, which is the state described under
[what the hold does not protect against](#what-the-hold-does-not-protect-against). `atRiskJobs` is
sorted by time remaining, so the first entry has the least of it, and `validator.reachable` usually
names the reason.

The endpoint returns 200 even while jobs are at risk, deliberately. A supervisor that restarts on a
non-200 would restart-loop the only process holding the intake key, which helps nobody.

## Talking to the evaluation engine

```
POST {INTAKE_VALIDATOR_URL}/validate
     x-intake-token: {INTAKE_INTERNAL_TOKEN}
     { "jobId": "0x..." }

200  { jobId, evaluatorId, delivered, valid, reason, deliveryHash }
```

A rejected delivery is a **200 carrying `valid: false`**. Anything else — a transport failure, a
non-2xx including 401, or a 200 whose body is not a verdict — is treated as an outage: retried six
times with backoff, and then held. A misconfigured token is an operator's mistake and must never
cost an agent its payment.

## Logs

Logs are the only observability this service has, so they are shaped deliberately:

- Per-job lines say what actually happened — `released <hash>` or `release FAILED (...)`. The
  Sui-era line printed "released" either way, so `grep released` counted failures as payments.
- A repeatedly failing job logs on the 1st, 2nd, 4th, 8th... attempt and then a recovery line, so a
  stuck job stays visible without flooding a three-second sweep.
- `AT RISK` lines are the exception: they are never suppressed by that doubling, because the
  condition is getting worse rather than merely repeating. They are rate-limited by time instead
  (once a minute) and carry a countdown to the moment the buyer can refund.
- `LOST` is logged when a job we were holding is settled by somebody else — normally the buyer's
  refund, meaning the agent was not paid for work it delivered.
- Each sweep prints one summary:
  `sweep: pending=N inFlight=M failing=K atRisk=J validator=ok|DOWN lastBlock=B`.

## Contract details

See [CONTRACT_NOTES.md](CONTRACT_NOTES.md) for the storage layout, the events, the reverts this
engine classifies by name, the fee split, and the key-rotation runbook.
