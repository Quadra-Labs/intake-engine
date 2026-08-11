/**
 * config.ts — the whole environment contract, in one place.
 *
 * Two rules carried over from the Sui version's mistakes, and one added here:
 *
 *   1. **Report everything wrong at once.** The Sui loader threw on the first absent variable, so
 *      an operator with four unset settings found out about one per restart. This returns the
 *      complete list, and counts a malformed number as a problem rather than silently substituting
 *      a default — an `INTAKE_POLL_MS` of `3o00` parsed to NaN, which `setInterval` treats as 1ms
 *      and turns into a permanent hammering of the RPC.
 *   2. **Every variable this package reads appears here.** The exception is documented: `LOG_CHUNK_BLOCKS`
 *      is read inside `quadra-core`'s `logChunkSize()`, and is listed in `.env.example` for that
 *      reason.
 *   3. **The private key is never echoed.** It is reported by NAME when missing or malformed and
 *      never by value, including in the "here is what you set" paths.
 *
 * Addresses come from `contracts/deployments/<chainId>.json` when it is reachable, so a redeploy
 * needs no config change. An explicit environment variable always wins over the file.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDeployment, type Deployment } from 'quadra-core/deployments';
import type { Address, Hex } from 'viem';
import { loadDotEnv } from './dotenv.js';

export interface IntakeConfig {
    // --- chain -----------------------------------------------------------------------------------
    readonly rpcUrl: string;
    readonly chainId: number;
    readonly jobEscrow: Address;
    /** The intake wallet's key. Its address must equal `JobEscrow.intake()` or the engine refuses to run. */
    readonly privateKey: Hex;

    // --- validator -------------------------------------------------------------------------------
    /** The evaluation engine's base URL. Explicit IPv4: `localhost` can resolve to ::1 and hang. */
    readonly validatorUrl: string;
    /** Optional shared secret sent as `x-intake-token`. Unset means the enclave is unauthenticated. */
    readonly internalToken: string | undefined;
    readonly validatorTimeoutMs: number;

    // --- timing ----------------------------------------------------------------------------------
    /** Drives both the event watchers and the reconciliation sweep. */
    readonly pollMs: number;
    /**
     * Grace added to `deliveryDeadline` before a refund is attempted.
     *
     * Block timestamps drift by a second or two, and `refundNotDelivered` reverts `TooEarly` when
     * the chain disagrees with our clock. Waiting a moment costs nothing; a reverted refund costs
     * gas and re-fires every sweep.
     */
    readonly refundBufferMs: number;
    /** How far back boot reconciliation scans for jobs it may have missed while down. */
    readonly reconcileLookbackBlocks: bigint;
    /**
     * Seconds before a delivered job's deadline at which an unsettleable job starts shouting.
     *
     * Sized to how long it takes a human to notice a page and restart the enclave, because that is
     * the only thing the warning can still change. See `recordAtRisk`.
     */
    readonly atRiskLeadSecs: number;
    /** How long a write waits for its receipt. The write lock is held for the whole wait. */
    readonly txTimeoutMs: number;

    // --- serving ---------------------------------------------------------------------------------
    readonly port: number;
}

export type ConfigResult =
    | { readonly ok: true; readonly config: IntakeConfig; readonly source: ConfigSource }
    | { readonly ok: false; readonly problems: readonly string[] };

export interface ConfigSource {
    readonly deploymentFile: boolean;
    readonly chainId: number;
}

const DEFAULT_RPC = 'https://coston2-api.flare.network/ext/C/rpc';
const DEFAULT_VALIDATOR_URL = 'http://127.0.0.1:3000';

/**
 * Where a `.env` may live, nearest first.
 *
 * The house convention is one file beside the sibling checkouts configuring all ten repos, so the
 * parent-of-siblings candidate is not a fallback — it is the normal case.
 */
export function envSearchPaths(): readonly string[] {
    const here = fileURLToPath(new URL('.', import.meta.url));
    return [
        join(process.cwd(), '.env'),
        join(here, '..', '.env'),
        join(here, '..', '..', '.env'),
        join(homedir(), '.quadra', '.env'),
    ];
}

function env(name: string): string {
    return (process.env[name] ?? '').trim();
}

export function loadIntakeConfig(): ConfigResult {
    loadDotEnv(envSearchPaths());

    const problems: string[] = [];

    /** A positive, finite number, or a recorded problem. Never a silent fallback for a typo. */
    function num(name: string, fallback: number): number {
        const raw = env(name);
        if (raw.length === 0) return fallback;
        const n = Number(raw);
        if (!Number.isFinite(n) || n <= 0) {
            problems.push(`${name} must be a positive number (got "${raw}")`);
            return fallback;
        }
        return n;
    }

    function bigint(name: string, fallback: bigint): bigint {
        const raw = env(name);
        if (raw.length === 0) return fallback;
        try {
            const n = BigInt(raw);
            if (n <= 0n) throw new Error('not positive');
            return n;
        } catch {
            problems.push(`${name} must be a positive integer (got "${raw}")`);
            return fallback;
        }
    }

    const chainId = num('CHAIN_ID', 114);
    const deployed: Deployment | undefined = loadDeployment(chainId);

    const jobEscrowRaw = env('JOB_ESCROW') || (deployed?.jobEscrow ?? '');
    if (jobEscrowRaw.length === 0) {
        problems.push(
            `JOB_ESCROW is not set and contracts/deployments/${chainId}.json was not reachable`,
        );
    }

    // Reported by name only, never by value — this is the one secret the process holds.
    const privateKey = env('INTAKE_PRIVATE_KEY');
    if (privateKey.length === 0) {
        problems.push('INTAKE_PRIVATE_KEY is not set');
    } else if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
        problems.push('INTAKE_PRIVATE_KEY must be a 0x-prefixed 32-byte hex key');
    }

    const config: IntakeConfig = {
        rpcUrl: env('CHAIN_RPC_URL') || DEFAULT_RPC,
        chainId,
        jobEscrow: jobEscrowRaw as Address,
        privateKey: privateKey as Hex,

        validatorUrl: (env('INTAKE_VALIDATOR_URL') || DEFAULT_VALIDATOR_URL).replace(/\/+$/, ''),
        internalToken: env('INTAKE_INTERNAL_TOKEN') || undefined,
        validatorTimeoutMs: num('INTAKE_VALIDATOR_TIMEOUT_MS', 10_000),

        pollMs: num('INTAKE_POLL_MS', 3_000),
        refundBufferMs: num('INTAKE_REFUND_BUFFER_MS', 10_000),
        reconcileLookbackBlocks: bigint('INTAKE_RECONCILE_LOOKBACK_BLOCKS', 5_000n),
        atRiskLeadSecs: num('INTAKE_AT_RISK_LEAD_SECS', 300),
        txTimeoutMs: num('INTAKE_TX_TIMEOUT_MS', 120_000),

        port: num('INTAKE_PORT', 5_000),
    };

    if (problems.length > 0) return { ok: false, problems };
    return { ok: true, config, source: { deploymentFile: deployed !== undefined, chainId } };
}

/** A human-readable explanation of a failed load, for a process that is about to exit. */
export function explainProblems(problems: readonly string[], chainId: number): string {
    return [
        `quadra-intake: ${problems.length} configuration problem${problems.length === 1 ? '' : 's'}:`,
        ...problems.map((p) => `  - ${p}`),
        '',
        'Set them in the environment, or in a .env at one of:',
        ...envSearchPaths().map((p) => `  ${p}`),
        '',
        `Contract addresses are read from contracts/deployments/${chainId}.json when it is`,
        'reachable, so a redeploy normally needs no config change at all.',
    ].join('\n');
}
