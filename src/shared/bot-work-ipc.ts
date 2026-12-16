/**
 * Retired Bot/Work IPC surface.
 *
 * The standalone Bot mode, its history navigation and the Work control API have
 * been removed. Keeping the empty contract makes a reintroduced write surface a
 * compile-time and runtime failure in test:retired-bot-contract.
 */
export const BotWorkIpc = {} as const;

export interface BotWorkApi {}
