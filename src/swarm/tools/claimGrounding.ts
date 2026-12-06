/**
 * Claim grounding, veto and steam/price auditing for the swarm critic.
 *
 * The implementation now lives in ./claimGrounding/ (one module per concern). This
 * file is kept as the stable entry point so existing imports keep working.
 */

export * from './claimGrounding/index.ts';
