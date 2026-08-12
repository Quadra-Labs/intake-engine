/**
 * engine.ts — the settlement loop: decide, for each paid job, whether the escrow pays out or goes
 * back.
 *
 * The Sui engine owned a lot of state, because on Sui it had to: it minted the job id, held the
 * proposed session in Redis for fifteen minutes, authenticated the agent's delivery claim over
 * HTTP, and kept a sorted set of deadlines because nothing else knew them. On Flare every one of
 * those facts lives in `JobEscrow.jobs[jobId]`, written by the buyer's own transaction, so this
 * process keeps no durable state at all. What is left in memory — which jobs to look at, and when —
 * is a CACHE, rebuilt from `JobPaid` logs at boot. Losing it loses nothing.
 *
 * THE ORDER OF THE DECISIONS IN `processJob` IS THE PRODUCT, and it is the part the reference gets
 * wrong. Two rules:
 *
 *   1. An unreachable validator is not a rejection. It is checked BEFORE the deadline branch and
 *      holds the job, because refunding a buyer whose agent delivered correct work — on the
 *      strength of our own outage — is the worst thing this service can do.
 *   2. A rejected delivery before the deadline is not a refund either. The contract lets an agent
 *      re-deliver until `deliveryDeadline`, overwriting `deliveredHash`, so a rejection is feedback
 *      and the refund only comes when the clock actually runs out.
 */

import { keccak256, toHex, type Hex } from 'viem';
import { ZERO_ADDRESS, ZERO_HASH, type IntakeChain, type TxOutcome } from './chain.js';
import type { Validator } from './validator.js';

/**
 * The reserved evaluator id for work that is paid on delivery and never graded.
 *
 * The Sui marketplace priced non-forecast jobs this way with a `scoreless` flag on the template.
 * `JobEscrow` has no such flag and adding one is a redeploy, but it does store
 * `category = keccak256(bytes(evaluatorId))` — so the convention rides on the id itself. The buyer
 * pays with `evaluatorId = "scoreless"`, this engine sees the category and releases on delivery
 * without asking the enclave (there is no template to check against and no forecast to open), and
 * the evaluation engine refuses to score the job so it can never be recorded as a zero.
 *
 * The cost of the convention, stated plainly: a scoreless delivery is paid for existing. Nothing
 * inspects it. That is the same bargain the Sui version struck — its scoreless path only checked
 * that a result had been stored — but here the check is `deliveredHash != 0`, which the contract
 * enforces itself.
 */
export const SCORELESS_EVALUATOR_ID = 'scoreless';
export const SCORELESS_CATEGORY: Hex = keccak256(toHex(SCORELESS_EVALUATOR_ID));

/** Node clamps a longer `setTimeout` to 1ms and fires it immediately. Re-armed instead. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** A job with nothing to do until its deadline is not worth an RPC read every poll. */
const IDLE_RECHECK_MS = 30_000;

/** How long a permanently failing job is kept before it is given up on and logged as abandoned. */
const ABANDON_GRACE_MS = 60 * 60 * 1000;

/** How often an at-risk job restates itself. Time-based, not count-based — see `recordAtRisk`. */
const AT_RISK_LOG_INTERVAL_MS = 60_000;

/**
 * How long before a delivered job's deadline an unsettleable job starts shouting.
 *
 * This exists because a warning that fires at the deadline is a warning that fires too late.
 *
 * The buyer's option on a DELIVERED job now opens at `deliveryDeadline + REFUND_GRACE_SECS` rather
 * than at the deadline itself (BUGS.md 42), which adds half an hour to the window an operator has —
 * but the lead time is kept, and kept measured from the DEADLINE, for two reasons: the grace is the
 * contract's constant and not this engine's to assume, and the deadline is still the instant after
 * which this engine can no longer release at all. Five minutes is enough to notice a page and
 * restart a service, and short enough that a healthy job waiting out a long delivery window never
 * trips it.
 */
const DEFAULT_AT_RISK_LEAD_SECS = 300;

export interface EngineSettings {
    readonly pollMs: number;
    readonly refundBufferMs: number;
    readonly reconcileLookbackBlocks: bigint;
    /** Seconds before the deadline at which an unsettleable delivered job becomes at-risk. */
    readonly atRiskLeadSecs?: number;
}

export interface EngineDeps {
    readonly chain: IntakeChain;
    readonly validator: Validator;
    readonly config: EngineSettings;
    readonly log?: (line: string) => void;
    /** Injectable clock, so the deadline paths are testable without waiting for real time. */
    readonly now?: () => number;
}

export type ProcessResult =
    /** Money moved. */
    | { readonly action: 'settled'; readonly how: 'released' | 'refunded'; readonly hash: Hex }
    /** Nothing left to do — finished, or finished by somebody else. Stop watching it. */
    | { readonly action: 'done'; readonly reason: string }
    /** Not yet. Expected, and not a failure: keep watching. */
    | {
          readonly action: 'hold';
          readonly reason: string;
          /**
           * A delivered job we cannot settle, whose deadline is imminent or already passed.
           *
           * Not an ordinary wait, and it must not be logged like one. `refundNotDelivered` does not
           * require `!delivered`, so the escrow is still a race this engine can lose — losing it
           * costs the agent the payment. Two things soften it since BUGS.md 42: the buyer's option
           * on a delivered job only opens at `deliveryDeadline + REFUND_GRACE_SECS`, and a refund
           * of a delivered job no longer writes the permanent Passport zero, so the real score can
           * still land at `lifetimeEnd`. The payment is still gone, which is why this stays a
           * warning rather than becoming a note.
           *
           * The flag deliberately turns on BEFORE the deadline (`atRiskLeadSecs`). Warning at the
           * deadline would be warning after the buyer's option has already opened; the only window
           * in which an operator restarting the enclave can still change the outcome is the one
           * before it.
           */
          readonly atRisk?: boolean;
      }
    /** Tried and could not. Kept, and logged with escalating suppression. */
    | {
          readonly action: 'failed';
          readonly how: 'released' | 'refunded';
          readonly reason: string;
          readonly retryable: boolean;
      };

/**
 * Turn a write outcome into a decision.
 *
 * Every branch below exists because the escrow's custom errors mean genuinely different things, and
 * treating them as one "it failed" is how a settled job is retried every three seconds forever.
 */
function interpret(outcome: TxOutcome, how: 'released' | 'refunded'): ProcessResult {
    if (outcome.ok) return { action: 'settled', how, hash: outcome.hash };

    switch (outcome.errorName) {
        case 'AlreadyReleased':
            // Someone else settled it. On Flare that is a legitimate path, not a bug: the buyer can
            // call `refundNotDelivered` themselves once the deadline passes (plus
            // `REFUND_GRACE_SECS` if we delivered), so a user who got tired of waiting is
            // indistinguishable from a duplicate of our own send.
            return { action: 'done', reason: 'already settled by someone else' };
        case 'TooEarly':
            // Our clock ran ahead of the chain's. The refund buffer exists to make this rare.
            return { action: 'hold', reason: 'the chain says the deadline has not passed yet' };
        case 'StaleDelivery':
            // The agent re-delivered between the verdict and the send. The verdict is about bytes
            // that are no longer the committed delivery, so it must be thrown away and re-asked.
            return {
                action: 'hold',
                reason: 'the delivery changed under the verdict, re-validating',
            };
        case 'NotDelivered':
            return { action: 'hold', reason: 'the escrow has no delivery recorded yet' };
        default:
            break;
    }

    if (outcome.kind === 'nonce_error') {
        // The write lock serializes this process, so a nonce clash means another signer is using
        // the intake key — a second instance. Re-reading the job next pass is the safe response.
        return { action: 'hold', reason: `nonce conflict: ${outcome.message}` };
    }
    if (outcome.kind === 'unconfirmed') {
        // Broadcast with no receipt. It may still land, so it must not be re-sent blindly; the next
        // pass re-reads `released` and finds out.
        return { action: 'hold', reason: outcome.message };
    }
    return { action: 'failed', how, reason: outcome.message, retryable: outcome.retryable };
}

/** `released` / `refunded` for a success, `release FAILED` / `refund FAILED` for the other case. */
const failedVerb = (how: 'released' | 'refunded'): string =>
    how === 'released' ? 'release FAILED' : 'refund FAILED';

/**
 * Decide and act on one job. Reads the chain fresh every time — no cached verdicts, no cached
 * state, so a re-delivery or a self-refund between passes is always seen.
 */
export async function processJob(deps: EngineDeps, jobId: Hex): Promise<ProcessResult> {
    const now = deps.now ?? Date.now;
    const job = await deps.chain.getJob(jobId);

    if (job.user === ZERO_ADDRESS) return { action: 'done', reason: 'no such job' };
    if (job.released) return { action: 'done', reason: 'already settled' };

    const refundBufferSecs = Math.ceil(deps.config.refundBufferMs / 1000);
    const nowSecs = Math.floor(now() / 1000);
    const pastDeadline = nowSecs >= Number(job.deliveryDeadline) + refundBufferSecs;

    // Delivered, unsettleable, and close to (or past) the moment the buyer can take the escrow
    // back. Every hold below is stamped with it so the engine can say so out loud in time for
    // somebody to act, instead of filing it with the ordinary waits and reporting it afterwards.
    const leadSecs = deps.config.atRiskLeadSecs ?? DEFAULT_AT_RISK_LEAD_SECS;
    const secsToDeadline = Number(job.deliveryDeadline) - nowSecs;
    const atRisk = job.delivered && (pastDeadline || secsToDeadline <= leadSecs);
    const hold = (reason: string): ProcessResult => ({ action: 'hold', reason, atRisk });
    const settled = (outcome: TxOutcome, how: 'released' | 'refunded'): ProcessResult => {
        const result = interpret(outcome, how);
        return result.action === 'hold' ? { ...result, atRisk } : result;
    };

    if (job.delivered) {
        if (job.category === SCORELESS_CATEGORY) {
            // Read the hash fresh rather than trusting the `Delivered` event that woke us: between
            // the event and here the agent may have re-delivered, and the contract will reject a
            // release naming the wrong bytes.
            const hash = await deps.chain.deliveredHash(jobId);
            if (hash === ZERO_HASH) return hold('delivered, but no delivery hash is recorded yet');
            return settled(await deps.chain.releasePayment(jobId, hash), 'released');
        }

        const outcome = await deps.validator.validate(jobId);
        // Before the deadline branch, deliberately. See the header.
        if (outcome.kind === 'unreachable') return hold(outcome.detail);

        const verdict = outcome.verdict;
        if (verdict.valid) {
            // The verdict's own hash is the binding. If the delivery has since been replaced the
            // contract reverts `StaleDelivery` and we re-validate, which is exactly right.
            return settled(
                await deps.chain.releasePayment(jobId, verdict.deliveryHash),
                'released',
            );
        }
        if (!pastDeadline) {
            // Deliberately NOT at-risk, even inside the lead window: the enclave answered, and the
            // answer was no. Nothing an operator does to this service changes that, so paging on it
            // would train them to ignore the signal that does need them.
            return {
                action: 'hold',
                reason: `rejected (${verdict.reason}) — the agent may re-deliver before the deadline`,
            };
        }
        // Rejected, and out of time. Falls through to the refund. Not `atRisk`: the enclave gave a
        // real answer and it was no, so the refund is the correct settlement rather than a loss.
        return interpret(await deps.chain.refundNotDelivered(jobId), 'refunded');
    }

    if (!pastDeadline) return hold('awaiting delivery');
    return interpret(await deps.chain.refundNotDelivered(jobId), 'refunded');
}

interface PendingEntry {
    /** Unix SECONDS, from the escrow. */
    deliveryDeadline: number;
    /** Do not spend an RPC read on this job before then. */
    nextCheckAtMs: number;
    failures: number;
    /** Delivered, past the deadline, still unsettled — an agent's payment is on the line. */
    atRisk: boolean;
    /** Last time the at-risk line was printed, so it stays steady without flooding. */
    riskLoggedAtMs: number;
}

/** Whether the enclave is answering, tracked once for the process rather than per job. */
export interface ValidatorHealth {
    readonly reachable: boolean;
    readonly lastOkAtMs: number | undefined;
    readonly consecutiveFailures: number;
}

/** A job whose payment is on the line, with the time left to save it. */
export interface AtRiskJob {
    readonly jobId: Hex;
    /** Negative once the buyer's refund option has opened. */
    readonly secondsToDeadline: number;
}

export interface IntakeEngineStats {
    readonly pending: number;
    readonly inFlight: number;
    readonly failing: number;
    /**
     * Delivered jobs this engine cannot settle whose deadline is imminent or passed.
     *
     * The one number worth paging on: above zero means an agent is on course to be paid nothing for
     * work it actually did. Non-empty `atRiskJobs` while `validator.reachable` is false is the
     * signature of an enclave outage, and restarting the enclave before the deadlines in that list
     * is what saves those payments.
     */
    readonly atRisk: number;
    readonly atRiskJobs: readonly AtRiskJob[];
    readonly validator: ValidatorHealth;
    readonly lastBlock: bigint | undefined;
}

export interface RunningIntakeEngine {
    readonly stop: () => void;
    readonly stats: () => IntakeEngineStats;
    /** Resolves once boot reconciliation has finished. Exposed for tests and for the health probe. */
    readonly reconciled: Promise<void>;
}

export function runIntakeEngine(deps: EngineDeps): RunningIntakeEngine {
    const now = deps.now ?? Date.now;
    const log = deps.log ?? ((line: string) => console.log(line));

    const pending = new Map<Hex, PendingEntry>();
    const timers = new Map<Hex, ReturnType<typeof setTimeout>>();
    const inFlight = new Set<Hex>();
    let lastBlock: bigint | undefined;
    let stopped = false;

    /**
     * Validator liveness, observed once for the whole process.
     *
     * Every held job otherwise rediscovers the same outage on its own, and an operator reading the
     * log has to infer the single common cause from a scatter of per-job lines. Tracking it here
     * lets `/health` answer "is the enclave up?" directly, which is the question behind almost
     * every hold this engine will ever report.
     */
    const validatorHealth = { lastOkAtMs: undefined as number | undefined, consecutiveFailures: 0 };
    const tracked: EngineDeps = {
        ...deps,
        validator: {
            async validate(jobId) {
                const outcome = await deps.validator.validate(jobId);
                if (outcome.kind === 'verdict') {
                    validatorHealth.lastOkAtMs = now();
                    validatorHealth.consecutiveFailures = 0;
                } else {
                    validatorHealth.consecutiveFailures += 1;
                }
                return outcome;
            },
        },
    };

    const dueAtMs = (deadlineSecs: number): number =>
        deadlineSecs * 1000 + deps.config.refundBufferMs + 1_000;

    function clearTimer(jobId: Hex): void {
        const timer = timers.get(jobId);
        if (timer !== undefined) {
            clearTimeout(timer);
            timers.delete(jobId);
        }
    }

    function forget(jobId: Hex): void {
        pending.delete(jobId);
        clearTimer(jobId);
    }

    /**
     * Arm exactly one timer per job, and always replace the previous one.
     *
     * The reference pushes every timer onto an array that is only ever cleared at shutdown, so a
     * long-running engine holds a timer for every job it has ever seen. Keying by job id means a
     * settled job's timer goes away with it.
     */
    function armTimer(jobId: Hex, deadlineSecs: number): void {
        if (stopped) return;
        clearTimer(jobId);
        const remaining = dueAtMs(deadlineSecs) - now();
        const delay = Math.max(0, Math.min(remaining, MAX_TIMEOUT_MS));
        const timer = setTimeout(() => {
            timers.delete(jobId);
            if (stopped || !pending.has(jobId)) return;
            // Node clamps anything past ~24.8 days, so a far-future deadline re-arms rather than
            // firing immediately and burning a read on a job that cannot be settled for weeks.
            if (now() < dueAtMs(deadlineSecs)) {
                armTimer(jobId, deadlineSecs);
                return;
            }
            void handle(jobId);
        }, delay);
        timers.set(jobId, timer);
    }

    function track(jobId: Hex, deadlineSecs: number): PendingEntry {
        const existing = pending.get(jobId);
        if (existing !== undefined) {
            existing.deliveryDeadline = deadlineSecs;
            return existing;
        }
        const entry: PendingEntry = {
            deliveryDeadline: deadlineSecs,
            nextCheckAtMs: 0,
            failures: 0,
            atRisk: false,
            riskLoggedAtMs: 0,
        };
        pending.set(jobId, entry);
        armTimer(jobId, deadlineSecs);
        return entry;
    }

    /**
     * Log the 1st failure, then the 2nd, 4th, 8th and so on.
     *
     * Ported from the Sui watcher's transient-streak suppression, which the reference does not
     * have: it logs unconditionally from a three-second sweep, so one permanently failing job
     * produces a line every three seconds forever and buries everything else. Logs are the only
     * observability this service has.
     */
    function shouldLog(failures: number): boolean {
        return failures > 0 && (failures & (failures - 1)) === 0;
    }

    function recordFailure(jobId: Hex, reason: string, retryable: boolean): void {
        const entry = pending.get(jobId);
        if (entry === undefined) return;
        entry.failures += 1;
        entry.nextCheckAtMs = now() + deps.config.pollMs;
        if (shouldLog(entry.failures)) {
            const suffix = entry.failures === 1 ? '' : ` (${entry.failures} consecutive)`;
            log(`[intake] ${jobId} ${reason}${suffix}`);
        }
        // Give up only on something that will not fix itself, and only well after the deadline —
        // by then the buyer can refund themselves, which is the contract-level backstop.
        const expired = now() > dueAtMs(entry.deliveryDeadline) + ABANDON_GRACE_MS;
        if (!retryable && expired) {
            log(`[intake] ${jobId} abandoned after ${entry.failures} attempts: ${reason}`);
            forget(jobId);
        }
    }

    function recovered(jobId: Hex): void {
        const entry = pending.get(jobId);
        if (entry !== undefined && entry.failures > 0) {
            log(`[intake] ${jobId} recovered after ${entry.failures} failure(s)`);
        }
    }

    async function handle(jobId: Hex): Promise<void> {
        if (stopped || inFlight.has(jobId)) return;
        inFlight.add(jobId);
        try {
            const result = await processJob(tracked, jobId);
            switch (result.action) {
                case 'settled':
                    recovered(jobId);
                    log(`[intake] ${jobId} ${result.how} ${result.hash}`);
                    forget(jobId);
                    break;
                case 'done': {
                    // A job we were tracking as at-risk that settled without us did not "recover":
                    // somebody else finished it, and past the deadline the only other party who
                    // can is the buyer taking their escrow back. That is the exact loss this
                    // engine exists to prevent, so it is stated plainly rather than exiting through
                    // a `recovered` line or, when nothing had failed yet, in silence.
                    const entry = pending.get(jobId);
                    if (entry?.atRisk === true) {
                        log(
                            `[intake] LOST ${jobId} settled by someone else while we could not ` +
                                `(${result.reason}) — if that was the buyer's refund, the agent was ` +
                                `not paid and carries a Passport zero for it`,
                        );
                    } else {
                        recovered(jobId);
                    }
                    forget(jobId);
                    break;
                }
                case 'hold': {
                    const entry = pending.get(jobId);
                    if (entry !== undefined) {
                        // Nothing can change until the agent delivers or the clock runs out, and
                        // both of those wake this job by another route: the `Delivered` watcher and
                        // the armed timer. Re-reading it every poll only spends RPC budget.
                        const idle = result.reason === 'awaiting delivery';
                        // An at-risk job never idles: it is retried at the full poll rate, because
                        // the only thing that saves the agent's payment is settling before the
                        // buyer decides to refund.
                        entry.nextCheckAtMs =
                            now() +
                            (idle && result.atRisk !== true ? IDLE_RECHECK_MS : deps.config.pollMs);
                        if (result.atRisk === true) recordAtRisk(jobId, result.reason);
                        else if (!idle) recordHold(jobId, result.reason);
                    }
                    break;
                }
                case 'failed':
                    // Branching on the outcome, not printing one word for both. The Sui-era log
                    // line said "released" whether or not it had been, so `grep released` counted
                    // failures as payments.
                    recordFailure(
                        jobId,
                        `${failedVerb(result.how)}: ${result.reason}`,
                        result.retryable,
                    );
                    break;
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            recordFailure(jobId, `could not be read: ${message}`, true);
        } finally {
            inFlight.delete(jobId);
        }
    }

    /** A hold is not a failure, but a repeated one still deserves the same suppression. */
    function recordHold(jobId: Hex, reason: string): void {
        const entry = pending.get(jobId);
        if (entry === undefined) return;
        entry.atRisk = false;
        entry.failures += 1;
        if (shouldLog(entry.failures)) {
            const suffix = entry.failures === 1 ? '' : ` (${entry.failures} consecutive)`;
            log(`[intake] ${jobId} ${reason}${suffix}`);
        }
    }

    /**
     * A delivered job we cannot settle, past its deadline. Deliberately NOT streak-suppressed.
     *
     * Doubling suppression is right for a condition that is merely noisy; it is wrong for one that
     * is getting worse. Past the deadline the escrow is a race between this engine and the buyer's
     * `refundNotDelivered`, which takes back the payment AND writes a permanent zero to the agent's
     * Passport even though a delivery exists — so the longer this lasts, the more likely an honest
     * agent is to lose work it already did. An operator has to be able to see it in progress and
     * act, which a line every 1st/2nd/4th/8th pass does not give them.
     *
     * Rate-limited by TIME rather than by count, so it stays steady and legible however long the
     * outage runs, and always names the elapsed time so the urgency is visible at a glance.
     */
    function recordAtRisk(jobId: Hex, reason: string): void {
        const entry = pending.get(jobId);
        if (entry === undefined) return;
        entry.atRisk = true;
        entry.failures += 1;
        const at = now();
        if (at - entry.riskLoggedAtMs < AT_RISK_LOG_INTERVAL_MS) return;
        entry.riskLoggedAtMs = at;
        const secondsToDeadline = Math.round(entry.deliveryDeadline - at / 1000);
        // The countdown is the actionable part: it says how long is left to fix the cause. It is
        // measured to the DEADLINE, which is when THIS engine loses the ability to release — the
        // buyer's own option on a delivered job opens later, at `+ REFUND_GRACE_SECS`, and that
        // grace is the contract's to state rather than a number to mirror here.
        const when =
            secondsToDeadline > 0
                ? `${secondsToDeadline}s before its deadline`
                : `${-secondsToDeadline}s past its deadline`;
        log(
            `[intake] AT RISK ${jobId} delivered but unsettled, ${when} — the agent loses the ` +
                `payment if the escrow is refunded: ${reason}`,
        );
    }

    const unwatchPaid = deps.chain.onJobPaid((job) => {
        lastBlock = job.blockNumber > (lastBlock ?? 0n) ? job.blockNumber : lastBlock;
        track(job.jobId, Number(job.deliveryDeadline));
        log(`[intake] ${job.jobId} paid, deadline ${job.deliveryDeadline}`);
    });

    const unwatchDelivered = deps.chain.onDelivered((job) => {
        lastBlock = job.blockNumber > (lastBlock ?? 0n) ? job.blockNumber : lastBlock;
        const entry = pending.get(job.jobId);
        if (entry !== undefined) entry.nextCheckAtMs = 0;
        log(`[intake] ${job.jobId} delivered`);
        void handle(job.jobId);
    });

    /**
     * Rebuild the watch list from the log.
     *
     * A watcher only sees what happens after it starts, so without this every job paid while the
     * process was down is invisible until someone complains. Two things the reference gets wrong
     * are fixed here: the lookback is configurable rather than a hardcoded 5000 blocks, and a
     * per-job read failure is LOGGED and the job still enters the pending set — the reference
     * swallows it with `catch(() => undefined)` and drops the job silently.
     */
    async function reconcile(): Promise<void> {
        try {
            const jobs = await deps.chain.recentPaidJobs(deps.config.reconcileLookbackBlocks);
            let armed = 0;
            for (const job of jobs) {
                try {
                    const state = await deps.chain.getJob(job.jobId);
                    if (state.released || state.user === ZERO_ADDRESS) continue;
                    track(job.jobId, Number(state.deliveryDeadline));
                    armed += 1;
                } catch (err) {
                    const message = err instanceof Error ? err.message : String(err);
                    log(`[intake] ${job.jobId} could not be read during reconcile: ${message}`);
                    track(job.jobId, Number(job.deliveryDeadline));
                    armed += 1;
                }
            }
            log(
                `[intake] reconciled ${armed} unsettled job(s) from the last ` +
                    `${deps.config.reconcileLookbackBlocks} blocks`,
            );
            for (const jobId of pending.keys()) void handle(jobId);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            // Not fatal, and not retried in a tight loop: the sweep keeps running and the watchers
            // are already live, so the engine works for everything from now on. What is lost is
            // only the history, and saying so plainly is better than a silent partial start.
            log(`[intake] reconcile failed, continuing without history: ${message}`);
        }
    }

    const reconciled = reconcile();

    const sweep = setInterval(() => {
        if (stopped) return;
        void (async () => {
            const at = now();
            const due = [...pending.entries()]
                .filter(([, entry]) => entry.nextCheckAtMs <= at)
                .sort((a, b) => a[1].deliveryDeadline - b[1].deliveryDeadline);
            for (const [jobId] of due) void handle(jobId);

            try {
                lastBlock = await deps.chain.blockNumber();
            } catch {
                // A head read is a liveness signal, not a settlement step. `/health` reporting a
                // stale block is the intended way to notice this.
            }
            const failing = [...pending.values()].filter((e) => e.failures > 0).length;
            const atRisk = [...pending.values()].filter((e) => e.atRisk).length;
            const validator = validatorHealth.consecutiveFailures === 0 ? 'ok' : 'DOWN';
            log(
                `[intake] sweep: pending=${pending.size} inFlight=${inFlight.size} ` +
                    `failing=${failing} atRisk=${atRisk} validator=${validator} ` +
                    `lastBlock=${lastBlock ?? 'unknown'}`,
            );
        })();
    }, deps.config.pollMs);

    return {
        stop() {
            stopped = true;
            clearInterval(sweep);
            unwatchPaid();
            unwatchDelivered();
            for (const timer of timers.values()) clearTimeout(timer);
            timers.clear();
        },
        stats: () => {
            const at = now();
            const atRiskJobs = [...pending.entries()]
                .filter(([, entry]) => entry.atRisk)
                .map(([jobId, entry]) => ({
                    jobId,
                    secondsToDeadline: Math.round(entry.deliveryDeadline - at / 1000),
                }))
                // Least time left first: the list is a work queue for whoever is paged, not a dump.
                .sort((a, b) => a.secondsToDeadline - b.secondsToDeadline);
            return {
                pending: pending.size,
                inFlight: inFlight.size,
                failing: [...pending.values()].filter((e) => e.failures > 0).length,
                atRisk: atRiskJobs.length,
                atRiskJobs,
                validator: {
                    reachable: validatorHealth.consecutiveFailures === 0,
                    lastOkAtMs: validatorHealth.lastOkAtMs,
                    consecutiveFailures: validatorHealth.consecutiveFailures,
                },
                lastBlock,
            };
        },
        reconciled,
    };
}
