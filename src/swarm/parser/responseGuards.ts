/**
 * Response guards for the swarm parser.
 *
 * The implementation lives in ./normalizationGuards.ts (odds, scorecard and sentence
 * normalisation), ./analystGuards.ts (Analyst response guard) and ./managerGuards.ts
 * (Manager response, Critic verdict and log redaction guards). This file is kept as the
 * stable entry point so existing imports keep working.
 */

export * from './normalizationGuards.ts';
export * from './analystGuards.ts';
export * from './managerGuards.ts';
