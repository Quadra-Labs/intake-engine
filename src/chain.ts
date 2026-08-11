/**
 * chain.ts — the intake engine's entire relationship with the chain.
 *
 * This is the only file that holds the intake key, and the only one that can move escrowed money.
 * Authority is no longer an object in a wallet: on Flare it is an ADDRESS stored in
 * `JobEscrow.intake`, checked by `msg.sender` on every release. The Sui version carried an
 * `IntakeCap` object id; losing it meant losing the role, and rotating it meant transferring an
 * object. Here rotation is `setIntake(newAddress)` and this process simply refuses to start unless
 * `configuredIntake()` matches the key it was given.
 *
 * Nothing here throws for an expected failure. Every write returns a typed `TxOutcome` carrying an
 * honest `retryable` and, on a revert, the contract's own `errorName` — because the engine's
 * decisions genuinely depend on WHICH revert it was. `AlreadyReleased` means somebody else settled
 * the job and the work is done; `StaleDelivery` means the agent re-delivered underneath a verdict
 * and the job must be re-validated; `TooEarly` means our clock ran ahead of the chain's. Collapsing
 * those into one "it failed" string is how a settled job gets retried every three seconds forever.
 */

import {
    BaseError,
    ContractFunctionRevertedError,
    TransactionNotFoundError,
    TransactionReceiptNotFoundError,
    WaitForTransactionReceiptTimeoutError,
    createPublicClient,
    createWalletClient,
    defineChain,
    http,
    type Account,
    type Address,
    type Hex,
    type PublicClient,
    type WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getLogsChunked, withWriteLock } from 'quadra-core';
import { jobEscrowIntakeAbi } from './abis.js';

/** Coston2. Gas is native C2FLR; escrowed job payments are ERC-20 QUADRA. */
export const coston2 = defineChain({
    id: 114,
    name: 'Flare Testnet Coston2',
    nativeCurrency: { name: 'Coston2 Flare', symbol: 'C2FLR', decimals: 18 },
    rpcUrls: { default: { http: ['https://coston2-api.flare.network/ext/C/rpc'] } },
    blockExplorers: {
        default: { name: 'Coston2 Explorer', url: 'https://coston2-explorer.flare.network' },
    },
    testnet: true,
});

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as const;
export const ZERO_HASH =
    '0x0000000000000000000000000000000000000000000000000000000000000000' as const;

export interface IntakeChainConfig {
    readonly rpcUrl: string;
    readonly chainId: number;
    readonly privateKey: Hex;
    readonly jobEscrow: Address;
    /** Watcher poll interval, and the receipt poll interval. */
    readonly pollMs?: number;
    /** How long a write waits for its receipt before reporting `unconfirmed`. */
    readonly txTimeoutMs?: number;
    readonly confirmations?: number;
    /** Where a watcher or a failed write reports itself. Without it, a dead watcher is silent. */
    readonly onError?: (where: string, err: unknown) => void;
}

/**
 * The settlement state of a job — all nine fields the contract stores.
 *
 * `category` is `keccak256(bytes(evaluatorId))` and is kept rather than dropped, because the
 * scoreless convention is expressed entirely through it. `evaluatorId` itself, along with `params`
 * and `userPubKey`, is EMITTED and never stored: recovering those needs a `JobPaid` log scan, which
 * is the enclave's job, not this engine's. This engine needs no job metadata at all.
 */
export interface IntakeJobState {
    readonly user: Address;
    readonly agent: Address;
    readonly category: Hex;
    readonly escrow: bigint;
    /** Unix SECONDS. The contract works in seconds; the Sui original worked in milliseconds. */
    readonly deliveryDeadline: bigint;
    readonly lifetimeEnd: bigint;
    readonly delivered: boolean;
    /** True in EITHER direction — paid out or refunded. The job is finished. */
    readonly released: boolean;
    readonly scored: boolean;
}

export interface PaidJob {
    readonly jobId: Hex;
    readonly agent: Address;
    readonly deliveryDeadline: bigint;
    readonly blockNumber: bigint;
}

export interface DeliveredJob {
    readonly jobId: Hex;
    readonly agent: Address;
    readonly ciphertextHash: Hex;
    readonly blockNumber: bigint;
}

export type TxErrorKind =
    | 'insufficient_funds'
    /** The contract said no, before any gas was spent. Deterministic: it will say no again. */
    | 'reverted'
    | 'nonce_error'
    | 'rpc_error'
    | 'timeout'
    /** Mined, and the EVM rejected it. The simulation passed, so state moved in between. */
    | 'reverted_onchain'
    /** Broadcast, but no receipt arrived. It may still land: do NOT retry, reconcile. */
    | 'unconfirmed';

export type TxOutcome =
    | { readonly ok: true; readonly hash: Hex; readonly blockNumber: bigint }
    | {
          readonly ok: false;
          readonly kind: TxErrorKind;
          readonly message: string;
          readonly retryable: boolean;
          /** The contract's custom error, when the node gave one. The engine branches on this. */
          readonly errorName?: string | undefined;
          /** Set once broadcast: the transaction to reconcile against the chain. */
          readonly hash?: Hex | undefined;
      };

/**
 * Classify a failed write.
 *
 * The distinction that matters: a revert is DETERMINISTIC — the contract said no, and it will say
 * no again — while a dropped socket or a rate limit is not. Retrying the first burns gas on a
 * transaction that cannot land; failing to retry the second strands a job a buyer has paid for.
 */
export function classifyTxError(err: unknown): {
    kind: TxErrorKind;
    message: string;
    retryable: boolean;
    errorName?: string | undefined;
} {
    const message = err instanceof Error ? err.message : String(err);
    const lower = message.toLowerCase();

    if (err instanceof BaseError) {
        const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError);
        if (reverted instanceof ContractFunctionRevertedError) {
            const errorName = reverted.data?.errorName;
            const reason = errorName ?? reverted.reason ?? 'the contract rejected the call';
            return {
                kind: 'reverted',
                message: `reverted: ${reason}`,
                retryable: false,
                errorName,
            };
        }
    }

    if (lower.includes('insufficient funds') || lower.includes('exceeds balance')) {
        // Not retryable on its own: gas does not appear by trying again. For this process it means
        // the intake wallet is out of C2FLR, which stops every settlement at once.
        return { kind: 'insufficient_funds', message, retryable: false };
    }
    if (lower.includes('nonce') || lower.includes('replacement transaction underpriced')) {
        // Retryable once the in-flight transaction settles, which the write lock serializes. Seeing
        // this at all means something else is signing with the intake key — a second instance.
        return { kind: 'nonce_error', message, retryable: true };
    }
    // A receipt that never arrived is NOT a plain timeout. The transaction is broadcast and may
    // still be mined, so re-sending it is how the same escrow is released twice.
    if (
        err instanceof WaitForTransactionReceiptTimeoutError ||
        err instanceof TransactionNotFoundError ||
        err instanceof TransactionReceiptNotFoundError
    ) {
        return { kind: 'unconfirmed', message, retryable: false };
    }
    if (lower.includes('timeout') || lower.includes('timed out')) {
        return { kind: 'timeout', message, retryable: true };
    }
    if (
        lower.includes('fetch failed') ||
        lower.includes('econnreset') ||
        lower.includes('etimedout') ||
        lower.includes('enotfound') ||
        lower.includes('eai_again') ||
        lower.includes('socket hang') ||
        lower.includes('429') ||
        lower.includes('rate limit')
    ) {
        return { kind: 'rpc_error', message, retryable: true };
    }
    // Unknown. Treated as NOT retryable, because retrying something we cannot classify is how a
    // loop burns the intake wallet's gas on a call that was never going to work.
    return { kind: 'rpc_error', message, retryable: false };
}

export interface IntakeChain {
    readonly account: Address;
    readonly onJobPaid: (handler: (job: PaidJob) => void) => () => void;
    readonly onDelivered: (handler: (job: DeliveredJob) => void) => () => void;
    /** Replay `JobPaid` from `lookbackBlocks` ago, for boot reconciliation. */
    readonly recentPaidJobs: (lookbackBlocks: bigint) => Promise<PaidJob[]>;
    readonly getJob: (jobId: Hex) => Promise<IntakeJobState>;
    readonly deliveredHash: (jobId: Hex) => Promise<Hex>;
    /** The address the escrow will accept a release from. Compared against `account` at boot. */
    readonly configuredIntake: () => Promise<Address>;
    readonly blockNumber: () => Promise<bigint>;
    readonly releasePayment: (jobId: Hex, expectedDeliveryHash: Hex) => Promise<TxOutcome>;
    readonly refundNotDelivered: (jobId: Hex) => Promise<TxOutcome>;
}

const DEFAULT_POLL_MS = 3_000;
const DEFAULT_TX_TIMEOUT_MS = 120_000;

/**
 * Parse a `JobPaid` log.
 *
 * A named function rather than an inline field check, so a decode failure is REPORTED. Filtering
 * malformed logs away inside `onLogs` — which the reference does — makes genuine ABI drift look
 * identical to a quiet stretch with no jobs.
 */
function parsePaidJob(
    args: Record<string, unknown>,
    blockNumber: bigint | null,
): PaidJob | undefined {
    const { jobId, agent, deliveryDeadline } = args as Partial<{
        jobId: Hex;
        agent: Address;
        deliveryDeadline: bigint;
    }>;
    if (jobId === undefined || agent === undefined || deliveryDeadline === undefined) {
        return undefined;
    }
    return { jobId, agent, deliveryDeadline, blockNumber: blockNumber ?? 0n };
}

function parseDelivered(
    args: Record<string, unknown>,
    blockNumber: bigint | null,
): DeliveredJob | undefined {
    const { jobId, agent, ciphertextHash } = args as Partial<{
        jobId: Hex;
        agent: Address;
        ciphertextHash: Hex;
    }>;
    if (jobId === undefined || agent === undefined) return undefined;
    // The hash is carried rather than discarded: it is what a delivery IS, and the reference throws
    // it away, which is why its release path cannot tell one delivery from a replacement.
    return {
        jobId,
        agent,
        ciphertextHash: ciphertextHash ?? ZERO_HASH,
        blockNumber: blockNumber ?? 0n,
    };
}

export function makeIntakeChain(config: IntakeChainConfig): IntakeChain {
    const chain = config.chainId === coston2.id ? coston2 : { ...coston2, id: config.chainId };
    const transport = http(config.rpcUrl);
    const account: Account = privateKeyToAccount(config.privateKey);

    const publicClient: PublicClient = createPublicClient({ chain, transport });
    const walletClient: WalletClient = createWalletClient({ chain, transport, account });
    const pollingInterval = config.pollMs ?? DEFAULT_POLL_MS;
    const report = (where: string, err: unknown): void => config.onError?.(where, err);

    /**
     * Send a write, and do not return until the chain has answered.
     *
     * Serialized per address through `quadra-core`'s write lock. This engine settles jobs
     * concurrently — a burst of deadlines expiring in one sweep is the normal case — and two
     * concurrent writes from one key take the same nonce, so one is silently dropped while the
     * engine believes both landed. That is precisely the failure boot reconciliation exists to
     * clean up, and it is cheaper not to cause it.
     *
     * The locked region is simulate -> broadcast -> RECEIPT, deliberately. Releasing at broadcast
     * hands the next send a state that does not include this transaction.
     */
    async function send(
        label: string,
        functionName: 'releasePayment' | 'refundNotDelivered',
        args: readonly unknown[],
    ): Promise<TxOutcome> {
        return withWriteLock(account.address, async () => {
            let hash: Hex | undefined;
            try {
                const { request } = await publicClient.simulateContract({
                    address: config.jobEscrow,
                    abi: jobEscrowIntakeAbi,
                    functionName,
                    args: args as never,
                    account,
                });
                hash = await walletClient.writeContract(request as never);
                const receipt = await publicClient.waitForTransactionReceipt({
                    hash,
                    confirmations: config.confirmations ?? 1,
                    timeout: config.txTimeoutMs ?? DEFAULT_TX_TIMEOUT_MS,
                    pollingInterval,
                });
                if (receipt.status !== 'success') {
                    const message = `reverted on chain (tx ${hash})`;
                    report(label, new Error(message));
                    return { ok: false, kind: 'reverted_onchain', message, retryable: false, hash };
                }
                return { ok: true, hash, blockNumber: receipt.blockNumber };
            } catch (err) {
                report(label, err);
                // Before broadcast nothing left this process, so the normal rules apply. After
                // broadcast the transaction exists and may yet be mined — retrying it is how one
                // escrow is released twice.
                if (hash === undefined) return { ok: false, ...classifyTxError(err) };
                const detail = err instanceof Error ? err.message : String(err);
                return {
                    ok: false,
                    kind: 'unconfirmed',
                    message: `broadcast but unconfirmed (tx ${hash}): ${detail}`,
                    retryable: false,
                    hash,
                };
            }
        });
    }

    return {
        account: account.address,

        onJobPaid(handler) {
            return publicClient.watchContractEvent({
                address: config.jobEscrow,
                abi: jobEscrowIntakeAbi,
                eventName: 'JobPaid',
                // Pinned rather than left to the transport: Coston2's public endpoint has
                // inconsistent filter support, and polling behaves identically everywhere.
                poll: true,
                pollingInterval,
                onError: (err) => report('watch:JobPaid', err),
                onLogs: (logs) => {
                    for (const log of logs) {
                        const parsed = parsePaidJob(
                            (log.args ?? {}) as Record<string, unknown>,
                            log.blockNumber,
                        );
                        if (parsed === undefined) {
                            report('decode:JobPaid', new Error(JSON.stringify(log.args)));
                            continue;
                        }
                        handler(parsed);
                    }
                },
            });
        },

        onDelivered(handler) {
            return publicClient.watchContractEvent({
                address: config.jobEscrow,
                abi: jobEscrowIntakeAbi,
                eventName: 'Delivered',
                poll: true,
                pollingInterval,
                onError: (err) => report('watch:Delivered', err),
                onLogs: (logs) => {
                    for (const log of logs) {
                        const parsed = parseDelivered(
                            (log.args ?? {}) as Record<string, unknown>,
                            log.blockNumber,
                        );
                        if (parsed === undefined) {
                            report('decode:Delivered', new Error(JSON.stringify(log.args)));
                            continue;
                        }
                        handler(parsed);
                    }
                },
            });
        },

        // Through the CHUNKED walker, never a raw range. Coston2's public RPC caps `eth_getLogs` at
        // 30 blocks and rejects anything wider outright — and this asks for thousands, so a direct
        // call fails every single time it matters.
        async recentPaidJobs(lookbackBlocks) {
            const head = await publicClient.getBlockNumber();
            const fromBlock = head > lookbackBlocks ? head - lookbackBlocks : 0n;
            const found = await getLogsChunked<PaidJob>({
                client: publicClient,
                fromBlock,
                toBlock: head,
                fetch: async (from, to) => {
                    const logs = await publicClient.getContractEvents({
                        address: config.jobEscrow,
                        abi: jobEscrowIntakeAbi,
                        eventName: 'JobPaid',
                        fromBlock: from,
                        toBlock: to,
                    });
                    return logs
                        .map((log) =>
                            parsePaidJob(
                                (log.args ?? {}) as Record<string, unknown>,
                                log.blockNumber,
                            ),
                        )
                        .filter((j): j is PaidJob => j !== undefined);
                },
            });
            // One entry per job. A re-org replay or an overlapping window can hand back the same
            // JobPaid twice, and the caller keys timers off this.
            const byId = new Map<Hex, PaidJob>();
            for (const job of found) byId.set(job.jobId, job);
            return [...byId.values()];
        },

        async getJob(jobId) {
            const row = (await publicClient.readContract({
                address: config.jobEscrow,
                abi: jobEscrowIntakeAbi,
                functionName: 'jobs',
                args: [jobId],
            })) as readonly [
                Address,
                Address,
                Hex,
                bigint,
                bigint,
                bigint,
                boolean,
                boolean,
                boolean,
            ];
            return {
                user: row[0],
                agent: row[1],
                category: row[2],
                escrow: row[3],
                deliveryDeadline: row[4],
                lifetimeEnd: row[5],
                delivered: row[6],
                released: row[7],
                scored: row[8],
            };
        },

        async deliveredHash(jobId) {
            return (await publicClient.readContract({
                address: config.jobEscrow,
                abi: jobEscrowIntakeAbi,
                functionName: 'deliveredHash',
                args: [jobId],
            })) as Hex;
        },

        async configuredIntake() {
            return (await publicClient.readContract({
                address: config.jobEscrow,
                abi: jobEscrowIntakeAbi,
                functionName: 'intake',
            })) as Address;
        },

        blockNumber: () => publicClient.getBlockNumber(),

        releasePayment: (jobId, expectedDeliveryHash) =>
            send('releasePayment', 'releasePayment', [jobId, expectedDeliveryHash]),

        refundNotDelivered: (jobId) => send('refundNotDelivered', 'refundNotDelivered', [jobId]),
    };
}
