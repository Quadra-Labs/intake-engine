/**
 * index.ts — the library surface, and the process.
 *
 * Both, in one file, guarded by the entrypoint check at the bottom: importing this module gives you
 * the pieces, running it starts the engine. The Sui version kept a separate `server.ts` because the
 * process was an Express app with a lifecycle of its own; there is no such thing left to separate.
 *
 * THE BOOT SELF-CHECK IS NOT OPTIONAL. `JobEscrow.releasePayment` compares `msg.sender` against the
 * single `intake` address, so a process holding the wrong key is not degraded — it is inert, and
 * every settlement it attempts reverts `NotIntake`. Discovering that from a reverting sweep hours
 * later, with a buyer waiting, is strictly worse than refusing to start.
 */

import { pathToFileURL } from 'node:url';
import { privateKeyToAccount } from 'viem/accounts';

export { jobEscrowIntakeAbi } from './abis.js';
export {
    coston2,
    makeIntakeChain,
    classifyTxError,
    ZERO_ADDRESS,
    ZERO_HASH,
    type IntakeChain,
    type IntakeChainConfig,
    type IntakeJobState,
    type PaidJob,
    type DeliveredJob,
    type TxOutcome,
    type TxErrorKind,
} from './chain.js';
export {
    loadIntakeConfig,
    explainProblems,
    envSearchPaths,
    type IntakeConfig,
    type ConfigResult,
} from './config.js';
export { loadDotEnv } from './dotenv.js';
export {
    processJob,
    runIntakeEngine,
    SCORELESS_CATEGORY,
    SCORELESS_EVALUATOR_ID,
    type EngineDeps,
    type EngineSettings,
    type ProcessResult,
    type RunningIntakeEngine,
    type IntakeEngineStats,
    type ValidatorHealth,
    type AtRiskJob,
} from './engine.js';
export {
    makeHttpValidator,
    VALIDATOR_UNREACHABLE,
    type Validator,
    type ValidatorOutcome,
    type ValidatorVerdict,
} from './validator.js';
export { makeHealthServer, type HealthDeps } from './health.js';

import { makeIntakeChain } from './chain.js';
import { explainProblems, loadIntakeConfig } from './config.js';
import { runIntakeEngine } from './engine.js';
import { makeHealthServer } from './health.js';
import { makeHttpValidator } from './validator.js';

async function main(): Promise<void> {
    const loaded = loadIntakeConfig();
    if (!loaded.ok) {
        // Every problem at once. An operator should need one restart, not four.
        console.error(explainProblems(loaded.problems, Number(process.env['CHAIN_ID'] ?? 114)));
        process.exit(1);
    }
    const config = loaded.config;

    const chain = makeIntakeChain({
        rpcUrl: config.rpcUrl,
        chainId: config.chainId,
        privateKey: config.privateKey,
        jobEscrow: config.jobEscrow,
        pollMs: config.pollMs,
        txTimeoutMs: config.txTimeoutMs,
        onError: (where, err) =>
            console.error(`[intake] ${where}: ${err instanceof Error ? err.message : String(err)}`),
    });

    const expected = privateKeyToAccount(config.privateKey).address;
    const configured = await chain.configuredIntake();
    if (configured.toLowerCase() !== expected.toLowerCase()) {
        console.error(
            [
                "[intake] this wallet is not the escrow's intake address, so every release would revert NotIntake.",
                `  JobEscrow ${config.jobEscrow} on chain ${config.chainId}`,
                `  expects   ${configured}`,
                `  this key  ${expected}`,
                '',
                'Either point INTAKE_PRIVATE_KEY at the configured wallet, or have the escrow owner call',
                `  setIntake(${expected})`,
            ].join('\n'),
        );
        process.exit(1);
    }

    if (config.internalToken === undefined) {
        console.warn(
            '[intake] INTAKE_INTERNAL_TOKEN is unset: /validate is called unauthenticated. Dev only.',
        );
    }

    const validator = makeHttpValidator({
        baseUrl: config.validatorUrl,
        internalToken: config.internalToken,
        timeoutMs: config.validatorTimeoutMs,
    });

    const engine = runIntakeEngine({
        chain,
        validator,
        config: {
            pollMs: config.pollMs,
            refundBufferMs: config.refundBufferMs,
            reconcileLookbackBlocks: config.reconcileLookbackBlocks,
            atRiskLeadSecs: config.atRiskLeadSecs,
        },
        log: (line) => console.log(line),
    });

    const health = makeHealthServer({
        port: config.port,
        chainId: config.chainId,
        account: chain.account,
        stats: engine.stats,
        log: (line) => console.log(line),
    });

    console.log(
        `[intake] watching JobEscrow ${config.jobEscrow} on chain ${config.chainId} as ${chain.account}`,
    );
    console.log(`[intake] validator ${config.validatorUrl}/validate`);

    // Without this a Ctrl-C or a pm2 restart leaves the watchers polling and the port bound for as
    // long as the runtime takes to tear itself down. Neither side had it before.
    let closing = false;
    const shutdown = (signal: string): void => {
        if (closing) return;
        closing = true;
        console.log(`[intake] ${signal} received, stopping`);
        engine.stop();
        health.close(() => process.exit(0));
        // A client holding the health socket open must not keep the process alive forever.
        setTimeout(() => process.exit(0), 5_000).unref();
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
    main().catch((err: unknown) => {
        console.error(
            `[intake] failed to start: ${err instanceof Error ? err.message : String(err)}`,
        );
        process.exit(1);
    });
}
