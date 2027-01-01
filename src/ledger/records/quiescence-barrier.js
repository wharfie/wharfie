/**
 * @typedef {Readonly<{
 *   schemaVersion: 1,
 *   appId: string,
 *   state: 'OPEN' | 'CLOSED',
 *   version: number,
 *   authority: import('../coordinator-authority.js').CoordinatorAuthorityToken,
 *   lastAction: 'close' | 'adopt' | 'reopen',
 *   lastRequestId: string,
 *   updatedAt: number,
 * }>} CoordinatorQuiescenceBarrierSnapshot
 */
