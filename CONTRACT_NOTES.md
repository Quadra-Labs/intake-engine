# Intake engine — on-chain contract notes

Notes for the **off-chain** intake engine. The contract lives in
[`contracts/src/JobEscrow.sol`](../contracts/src/JobEscrow.sol). No code goes in this folder — just
how this engine talks to that contract, and the places where the contract's rules are stricter than
the engine's.

## Flow

```
User  ──payForJob(jobId, agent, evaluatorId, params, userPubKey, deadlines, cost)──▶  JobEscrow
      (an ERC-20 pull of QUADRA; the buyer mints jobId themselves and signs the call)
      Contract stores the Job and emits JobPaid.

Agent ──deliver(jobId, ciphertext)──▶  JobEscrow
      Contract stores keccak256(ciphertext) and emits Delivered.

Intake ──POST /validate {jobId}──▶  evaluation engine (TEE)
       ◀── { valid, reason, deliveryHash }

  valid            ──releasePayment(jobId, deliveryHash)──▶  agent gets cost − fee, treasury the fee
  nothing valid by
  deliveryDeadline ──refundNotDelivered(jobId)──────────▶  buyer refunded, agent scored 0 in Passport
```

There is no session, no pre-payment handshake and no off-chain job registry. Everything the engine
needs is either in `jobs[jobId]` or arrives as an event.

## Authority: an address, not a capability

On Sui the right to move escrow was an `IntakeCap` OBJECT held in a wallet. On Flare it is a plain
address in storage:

```solidity
address public intake;                  // JobEscrow
function setIntake(address) external;   // onlyOwner, emits IntakeChanged
```

`releasePayment` reverts `NotIntake` for anyone else. Consequences worth knowing:

- **The engine checks this at boot** and refuses to start when `intake()` does not equal its own
  address, because a mismatched key is not degraded — it is inert, and every settlement reverts.
- **There is exactly one intake address.** Two engine instances share one key and one nonce; run
  one. See the single-instance note in the README.
- **Rotation is a transaction, not a transfer.** See the runbook at the bottom.

## What the contract stores

`jobs(bytes32)` returns nine fields:

| Field              | Type      | Notes                                                    |
| ------------------ | --------- | -------------------------------------------------------- |
| `user`             | `address` | the payer; refunded if nothing valid is delivered        |
| `agent`            | `address` | payee; the only address `deliver` accepts                |
| `category`         | `bytes32` | `keccak256(bytes(evaluatorId))` — the Passport dimension |
| `escrow`           | `uint256` | QUADRA held                                              |
| `deliveryDeadline` | `uint64`  | unix **seconds**; miss it and the escrow refunds         |
| `lifetimeEnd`      | `uint64`  | unix **seconds**; when the job is scored                 |
| `delivered`        | `bool`    | something was delivered                                  |
| `released`         | `bool`    | finished — **true for a payout AND for a refund**        |
| `scored`           | `bool`    | the Passport word has been written                       |

`evaluatorId`, `params` and `userPubKey` are **emitted, never stored**. Recovering them needs a
`JobPaid` log scan, which the enclave does (`getJobIntake`). This engine needs none of them: the
only job metadata it reads is `category`, for the scoreless convention.

Units are **seconds**. The Sui contract's `REFUND_WAIT_MS = 1_800_000` was milliseconds; carrying
that literal across turns a 30-minute wait into 500 hours.

## Events to watch

- **`JobPaid(jobId, user, agent, evaluatorId, cost, deliveryDeadline, lifetimeEnd, userPubKey, params)`**
  — all three indexed slots are used, so filtering by `agent` is free. This engine does not filter:
  it settles for every agent.
- **`Delivered(jobId, agent, ciphertextHash)`** — the trigger to validate.
- **`PaymentReleased(jobId, agent, agentAmount, fee)`** / **`JobNotDelivered(jobId, agent, user, refundAmount)`**
  — the two terminal states.
- **`PassportRecordFailed(jobId, agent)`** — the reputation write failed but the money still moved.
  A refund does not revert because the Passport is unreachable, which is deliberate: escrow must
  never be trapped by a reputation contract.

## Functions this engine calls

- `releasePayment(bytes32 jobId, bytes32 expectedDeliveryHash)` — **two arguments.** The second is
  the hash the verdict was about. The contract reverts `StaleDelivery` when it no longer matches
  `deliveredHash[jobId]`, which is what stops an agent re-delivering underneath a verdict and being
  paid on bytes nobody judged. Always pass the hash the enclave returned, never a cached one.
- `refundNotDelivered(bytes32 jobId)` — callable by the intake address **or by `j.user`**. A buyer
  can always recover their own escrow after the deadline, so a wedged intake engine can never trap
  funds. It also writes `passport.record(agent, category, 0)` and sets `scored`, so the zero-score
  bookkeeping the Sui scheduler did is now the contract's job.
- `jobs`, `deliveredHash`, `intake` — reads.

Preconditions that used to be the engine's problem and are now the contract's:

- `deliver` requires `msg.sender == j.agent` and rejects anything after `deliveryDeadline`, so a
  delivery claim can no longer be forged or late.
- `releasePayment` reverts `NotDelivered` unless an on-chain `deliver()` happened. On Sui,
  `release_payment` inspected no delivery at all — the off-chain HTTP claim was the only evidence.
- Underpayment is impossible: `payForJob` pulls exactly `cost`.

Reverts the engine classifies by name: `AlreadyReleased` (finished — by us, by a retry, or by the
buyer's own refund), `StaleDelivery` (re-validate), `TooEarly` (our clock ran ahead), `NotDelivered`
(wait), `NotIntake` (wrong key — a boot-time fault).

## The fee

`feeBps` on the escrow, basis points, default **1000 = 10%**, paid to `treasury` on release:

```
fee         = escrow * feeBps / 10000
agentAmount = escrow - fee
```

`setFee(uint16, address)` is **`onlyOwner`**. The intake engine no longer has fee authority — the
Sui version could change it with the same capability that released payments.

## Key rotation runbook

1. Generate a new key locally. Never print it, never commit it.
2. Fund the new address with C2FLR for gas ([faucet](https://faucet.flare.network/coston2)). It
   never needs QUADRA.
3. As the escrow owner: `setIntake(<new address>)`. This emits `IntakeChanged` and takes effect
   immediately — the old key stops being able to release on the next block.
4. Restart the engine with the new `INTAKE_PRIVATE_KEY`. The boot self-check confirms the pairing.

Note that `contracts/deployments/<chainId>.json` carries an `intake` field that goes stale after a
rotation. Nothing reads it for authority — the boot check reads `intake()` from the chain — but it
is worth updating so the file does not mislead.
