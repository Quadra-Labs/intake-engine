/**
 * abis.ts — the narrow slice of JobEscrow this engine is allowed to touch.
 *
 * Deliberately partial. The escrow exposes scoring, fee administration and the FCC-attested release
 * as well, and none of them belongs to this process: scoring is the enclave's word relayed by the
 * scheduler, fees are `onlyOwner`, and `releasePaymentFromTee` is the untrusted path that replaces
 * this engine rather than something it calls. An ABI that named them would make it a one-line change
 * to call them by accident, so they are absent on purpose.
 *
 * Every fragment below was checked against `contracts/abi/JobEscrow.json`. Two details are easy to
 * get wrong and expensive to discover on chain:
 *
 *   - `releasePayment` takes TWO arguments. The second binds the payout to the exact ciphertext the
 *     verdict was about; the contract reverts `StaleDelivery` when it no longer matches. The Flare
 *     reference implementation calls a one-argument version that does not exist here.
 *   - `jobs` returns all NINE fields. `category` is load-bearing for the scoreless convention and
 *     the reference drops it, so it is named here rather than positionally decoded.
 */

export const jobEscrowIntakeAbi = [
    {
        type: 'event',
        name: 'JobPaid',
        inputs: [
            { type: 'bytes32', name: 'jobId', indexed: true },
            { type: 'address', name: 'user', indexed: true },
            { type: 'address', name: 'agent', indexed: true },
            { type: 'string', name: 'evaluatorId', indexed: false },
            { type: 'uint256', name: 'cost', indexed: false },
            { type: 'uint64', name: 'deliveryDeadline', indexed: false },
            { type: 'uint64', name: 'lifetimeEnd', indexed: false },
            { type: 'bytes', name: 'userPubKey', indexed: false },
            { type: 'bytes', name: 'params', indexed: false },
        ],
    },
    {
        type: 'event',
        name: 'Delivered',
        inputs: [
            { type: 'bytes32', name: 'jobId', indexed: true },
            { type: 'address', name: 'agent', indexed: true },
            { type: 'bytes32', name: 'ciphertextHash', indexed: false },
        ],
    },
    {
        type: 'function',
        name: 'jobs',
        stateMutability: 'view',
        inputs: [{ type: 'bytes32', name: '' }],
        outputs: [
            { type: 'address', name: 'user' },
            { type: 'address', name: 'agent' },
            { type: 'bytes32', name: 'category' },
            { type: 'uint256', name: 'escrow' },
            { type: 'uint64', name: 'deliveryDeadline' },
            { type: 'uint64', name: 'lifetimeEnd' },
            { type: 'bool', name: 'delivered' },
            { type: 'bool', name: 'released' },
            { type: 'bool', name: 'scored' },
        ],
    },
    {
        type: 'function',
        name: 'deliveredHash',
        stateMutability: 'view',
        inputs: [{ type: 'bytes32', name: '' }],
        outputs: [{ type: 'bytes32', name: '' }],
    },
    {
        type: 'function',
        name: 'intake',
        stateMutability: 'view',
        inputs: [],
        outputs: [{ type: 'address', name: '' }],
    },
    {
        type: 'function',
        name: 'releasePayment',
        stateMutability: 'nonpayable',
        inputs: [
            { type: 'bytes32', name: 'jobId' },
            { type: 'bytes32', name: 'expectedDeliveryHash' },
        ],
        outputs: [],
    },
    {
        type: 'function',
        name: 'refundNotDelivered',
        stateMutability: 'nonpayable',
        inputs: [{ type: 'bytes32', name: 'jobId' }],
        outputs: [],
    },

    // The errors this engine's two writes can actually hit.
    //
    // Declared so `classifyWriteError` reads a NAME rather than raw revert bytes: viem can only
    // populate `errorName` for an error that is in the ABI it was given, and no hand-written copy
    // in this workspace carried any. Every branch keyed on `AlreadyReleased` or `TooEarly` was
    // therefore unreachable against a real revert — it looked like a classifier and behaved like a
    // catch-all.
    //
    // `RefundLocked` is new with BUGS.md 42 and cannot be hit by THIS caller: the grace applies to
    // the buyer, and intake refunds immediately at the deadline. It is declared anyway, because the
    // alternative to decoding it is an unexplained failure if that ever stops being true.
    { type: 'error', name: 'NotIntake', inputs: [] },
    { type: 'error', name: 'NotRefunder', inputs: [] },
    { type: 'error', name: 'NoJob', inputs: [] },
    { type: 'error', name: 'AlreadyReleased', inputs: [] },
    { type: 'error', name: 'NotDelivered', inputs: [] },
    { type: 'error', name: 'TooEarly', inputs: [] },
    { type: 'error', name: 'StaleDelivery', inputs: [] },
    { type: 'error', name: 'RefundLocked', inputs: [] },
] as const;
