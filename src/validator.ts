/**
 * validator.ts — asking the enclave whether a delivery is worth paying for.
 *
 * The single most important property of this file is that A FAILURE TO REACH THE VALIDATOR IS NOT A
 * VERDICT. The Sui engine conflated the two: `#askValidator` threw on a transport error, the caller
 * caught it, the job stayed unsettled, and the deadline scanner eventually REFUNDED a user whose
 * agent had delivered correct work — silently converting an outage of ours into a loss for someone
 * else. The outcome type here makes that mistake unrepresentable: `unreachable` is a distinct case
 * the engine must handle by waiting, and only a real `verdict` moves money in either direction.
 *
 * For the same reason a 200 whose body does not parse is `unreachable`, not "invalid". A garbled or
 * half-written response is our problem to retry, not evidence against the agent.
 *
 * The wire contract is the migrated evaluation-engine's `POST /validate` (see
 * `evaluation-engine/src/server.ts` and `validate.ts`): body `{ jobId }`, response
 * `{ jobId, evaluatorId, delivered, valid, reason, deliveryHash }`. `deliveryHash` is the load-bearing
 * field — it names the exact ciphertext the enclave opened, and passing it back to
 * `releasePayment` is what makes a validate-then-re-deliver race revert `StaleDelivery` instead of
 * paying out on bytes nobody judged.
 *
 * NOTHING HERE LOGS. The retry loop is an implementation detail, and the engine already reports the
 * outcome under its own streak suppression. A live run against a stopped enclave with a line per
 * retry produced six lines per pass and a pass every ~26 seconds for a single held job, which is
 * exactly the flood the suppression exists to prevent.
 */

import type { Hex } from 'viem';

export interface ValidatorVerdict {
    readonly jobId: Hex;
    readonly evaluatorId: string;
    readonly delivered: boolean;
    readonly valid: boolean;
    readonly reason: string;
    /** `keccak256(ciphertext)` of the bytes actually judged. */
    readonly deliveryHash: Hex;
}

/**
 * A discriminated union rather than a sentinel string in `reason`.
 *
 * The reference marks an outage by prefixing the reason text and testing it with `startsWith`,
 * which is one careless edit away from paying out on an outage.
 */
export type ValidatorOutcome =
    | { readonly kind: 'verdict'; readonly verdict: ValidatorVerdict }
    | { readonly kind: 'unreachable'; readonly detail: string };

/** The log text for an outage. Exported so the engine and the tests agree on one phrase. */
export const VALIDATOR_UNREACHABLE = 'validator unreachable';

export interface Validator {
    readonly validate: (jobId: Hex) => Promise<ValidatorOutcome>;
}

export interface HttpValidatorConfig {
    /** No trailing slash. `config.ts` strips it. */
    readonly baseUrl: string;
    readonly internalToken?: string | undefined;
    readonly timeoutMs?: number;
    /** Total attempts including the first. */
    readonly attempts?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_ATTEMPTS = 6;
/** 1s, 2s, 4s, 8s, 8s — a brief blip resolves inside one pass rather than waiting for a sweep. */
const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 8_000] as const;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const isHash32 = (v: unknown): v is Hex => typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v);

/**
 * Accept a response only if every field the engine acts on is present and the right type.
 *
 * `valid` decides whether money moves and `deliveryHash` decides which delivery it moves for, so a
 * body missing either is not a verdict at all. The reference casts the JSON to `Partial<Verdict>`
 * and reads `valid` off it, which turns any 200 — an HTML error page from a proxy, for instance —
 * into a silent rejection.
 */
function parseVerdict(body: unknown, jobId: Hex): ValidatorVerdict | undefined {
    if (typeof body !== 'object' || body === null) return undefined;
    const raw = body as Record<string, unknown>;
    if (typeof raw['valid'] !== 'boolean') return undefined;
    if (!isHash32(raw['deliveryHash'])) return undefined;
    return {
        jobId: isHash32(raw['jobId']) ? raw['jobId'] : jobId,
        evaluatorId: typeof raw['evaluatorId'] === 'string' ? raw['evaluatorId'] : '',
        delivered: raw['delivered'] === true,
        valid: raw['valid'],
        reason: typeof raw['reason'] === 'string' ? raw['reason'] : '',
        deliveryHash: raw['deliveryHash'],
    };
}

export function makeHttpValidator(config: HttpValidatorConfig): Validator {
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const attempts = config.attempts ?? DEFAULT_ATTEMPTS;
    const url = `${config.baseUrl}/validate`;

    async function once(jobId: Hex): Promise<ValidatorOutcome> {
        // A per-attempt controller, so a hung enclave cannot hold this pass open indefinitely and
        // block the job's own deadline from being noticed.
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const headers: Record<string, string> = { 'content-type': 'application/json' };
            if (config.internalToken !== undefined)
                headers['x-intake-token'] = config.internalToken;

            const res = await fetch(url, {
                method: 'POST',
                headers,
                body: JSON.stringify({ jobId }),
                signal: controller.signal,
            });

            if (!res.ok) {
                // Every non-2xx, including 401 and 500. A rejected delivery is reported as a 200
                // carrying `valid: false`; anything else is the service failing to answer, and an
                // operator's misconfigured token must never cost an agent its payment.
                return {
                    kind: 'unreachable',
                    detail: `${VALIDATOR_UNREACHABLE}: status ${res.status}`,
                };
            }

            const verdict = parseVerdict(await res.json(), jobId);
            if (verdict === undefined) {
                return {
                    kind: 'unreachable',
                    detail: `${VALIDATOR_UNREACHABLE}: the response was not a verdict`,
                };
            }
            return { kind: 'verdict', verdict };
        } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            return { kind: 'unreachable', detail: `${VALIDATOR_UNREACHABLE}: ${detail}` };
        } finally {
            clearTimeout(timer);
        }
    }

    return {
        async validate(jobId) {
            let last: ValidatorOutcome = {
                kind: 'unreachable',
                detail: `${VALIDATOR_UNREACHABLE}: no attempt was made`,
            };
            for (let i = 0; i < attempts; i += 1) {
                last = await once(jobId);
                // Only an outage retries. A verdict — including a rejection — is final for this
                // pass, and re-asking would just spend enclave time to hear the same answer.
                if (last.kind === 'verdict') return last;
                if (i < attempts - 1) {
                    await sleep(BACKOFF_MS[Math.min(i, BACKOFF_MS.length - 1)] ?? 8_000);
                }
            }
            return last;
        },
    };
}
