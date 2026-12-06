/**
 * Grounding, veto and claim-auditing helpers.
 *
 * The implementation is split across ./claimGrounding/ modules; this index re-exports
 * the whole public surface so callers see no change.
 */

export * from './groundingRules.ts';
export * from './evidenceNumeric.ts';
export * from './groundedRecords.ts';
export * from './formClaims.ts';
export * from './teamDescriptors.ts';
export * from './vetoTargets.ts';
export * from './vetoRewrites.ts';
export * from './claimGroundingAudit.ts';
export * from './steamParsing.ts';
export * from './injuryBalance.ts';
export * from './modelSignals.ts';
export * from './criticPremiseContradictions.ts';
export * from './ungroundedClaims.ts';
export * from './streakClaims.ts';
export * from './vetoText.ts';
export * from './duplicateLegs.ts';
export * from './steamPriceGuards.ts';
