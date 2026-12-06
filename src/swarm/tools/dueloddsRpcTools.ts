/**
 * Deterministic DuelOdds Database RPC & Historical Lessons Swarm Tools.
 * Conforms to SwarmTool contract with strict input validation,
 * deterministic execution, dome short-circuiting, and token-dense formatting (<= 250 tokens).
 *
 * The implementation now lives in ./duelodds/ (one module per tool group). This
 * file is kept as the stable entry point so existing imports keep working.
 */

export * from './duelodds/index.ts';
