/**
 * health.ts — one route, so a wedged engine is visible.
 *
 * The reference exposes no port at all, which is defensible for a process nobody supervises and
 * wrong for one that holds the only key allowed to release escrow. Everything this service can fail
 * at is silent from the outside: an intake wallet out of C2FLR, an RPC that stopped answering, a
 * watcher that died. The first symptom would otherwise be a buyer asking why an agent was not paid.
 *
 * Two fields carry the weight. `lastBlock` that stops moving means the chain seam is dead even
 * though the process is up, which no liveness check on the process itself can tell you. `atRisk`
 * above zero means a delivered job is past its deadline and unsettled — the state in which an
 * honest agent can lose both its payment and its reputation to a buyer's self-refund.
 *
 * Node's own http, no framework: the Sui version pulled in Express for two routes.
 */

import { createServer, type Server } from 'node:http';
import type { Address } from 'viem';

export interface HealthDeps {
    readonly port: number;
    readonly chainId: number;
    readonly account: Address;
    readonly stats: () => {
        readonly pending: number;
        readonly inFlight: number;
        readonly failing: number;
        readonly atRisk: number;
        readonly atRiskJobs: readonly {
            readonly jobId: string;
            readonly secondsToDeadline: number;
        }[];
        readonly validator: {
            readonly reachable: boolean;
            readonly lastOkAtMs: number | undefined;
            readonly consecutiveFailures: number;
        };
        readonly lastBlock: bigint | undefined;
    };
    readonly log?: (line: string) => void;
}

export function makeHealthServer(deps: HealthDeps): Server {
    const server = createServer((req, res) => {
        const path = (req.url ?? '/').split('?')[0] ?? '/';
        if (req.method === 'GET' && path === '/health') {
            const s = deps.stats();
            const body = JSON.stringify({
                ok: true,
                chainId: deps.chainId,
                account: deps.account,
                pending: s.pending,
                inFlight: s.inFlight,
                failing: s.failing,
                // The field to alert on, ahead of everything else here: a non-zero value means a
                // delivered job is unsettled with its deadline imminent or passed, so an agent that
                // did the work is one buyer refund away from losing the payment and its Passport
                // score. `atRiskJobs` is sorted by time remaining, so the first entry is the one
                // with the least of it, and `validator` usually names the reason.
                atRisk: s.atRisk,
                atRiskJobs: s.atRiskJobs,
                validator: {
                    reachable: s.validator.reachable,
                    lastOkAt:
                        s.validator.lastOkAtMs === undefined
                            ? null
                            : new Date(s.validator.lastOkAtMs).toISOString(),
                    consecutiveFailures: s.validator.consecutiveFailures,
                },
                // Stringified: a bigint has no JSON representation and would throw here.
                lastBlock: s.lastBlock === undefined ? null : s.lastBlock.toString(),
            });
            res.writeHead(200, {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(body),
            });
            res.end(body);
            return;
        }
        const body = JSON.stringify({ error: 'not found' });
        res.writeHead(404, {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
        });
        res.end(body);
    });

    server.listen(deps.port, () => deps.log?.(`[intake] health on :${deps.port}/health`));
    return server;
}
