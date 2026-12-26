import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Agent } from './agent.ts';
import { SwarmContext } from './context.ts';
import { classifyCallFailure } from './providers/callExecutor.ts';
import { ProviderRegistry } from './providers/registry.ts';
import { globalProviderLimiter } from './providers/limiter.ts';
import { NvidiaAdapter } from './providers/nvidia.ts';
import { GeminiAdapter } from './providers/gemini.ts';
import { GroqAdapter } from './providers/groq.ts';
import { CloudflareAdapter } from './providers/cloudflare.ts';
import { parseGameHeaders } from './context/gameHeaders.ts';
import { composePagedManagerBoardPrompt } from './promptFitPolicy.ts';
import { dispatchManagerPagesByProvider } from './engine/managerPageDispatch.ts';
import {
  ANALYST_JSON_BACKUP_CANDIDATES,
  DEFAULT_ANALYST_SAFETY_FALLBACKS,
  MANAGER_CHAIN,
  MORNING_GROQ_JUDGE_MODEL,
  MORNING_NVIDIA_MODEL,
  MORNING_POOL_PROVIDERS,
  PER_GAME_ANALYST_FALLBACKS,
  PER_GAME_ANALYST_MODEL,
  PER_GAME_ANALYST_PROVIDER,
  PER_GAME_CRITIC_FALLBACK_MODEL,
  PER_GAME_CRITIC_MODEL,
  PER_GAME_CRITIC_PROVIDER,
  ROLE_FALLBACK_PROVIDER_PRIORITY,
  SEAT_ATTEMPT_BUDGET_DEFAULT,
  SEAT_ATTEMPT_BUDGET_SINGLE,
  SEAT_CHAIN_FAILURE_BUDGET,
  VERIFIER_DEFERRED_FALLBACK_MODEL,
  VERIFIER_SEAT_CANDIDATES,
  buildManagerChain,
  classifySeatRole,
  clearSeatChainState,
  clearSeatTargetParks,
  createProviderFailureBudget,
  decideCallTransition,
  evaluateSeatFailureParking,
  findNextSeatTarget,
  getSeatChainState,
  getSeatTargetParkReason,
  isSeatTargetParked,
  orderFallbacksForRole,
  parkSeatTarget,
  recordSeatTargetFailure,
  resolveAgentTargets,
  resolveAnalystJsonRecoveryTargets,
  resolveSeatAttemptBudget,
  resolveSeatTargets,
  resolveVerifierSeatTargets,
  selectSeatFailoverTarget,
  shouldSkipSiblingTargets
} from './seatChainPolicy.ts';

const failureFor = (error: unknown, provider = 'gemini') => classifyCallFailure(error, { provider });

describe('seatChainPolicy data snapshots', () => {
  it('keeps manager, morning, per-game, verifier, JSON recovery, and attempt-budget data exact', () => {
    expect(MANAGER_CHAIN.map((entry) => `${entry.provider}:${entry.model}`)).toEqual([
      'gemini:gemini-3.5-flash-lite',
      'openrouter:nvidia/nemotron-3.5-super-vl:free',
      'cloudflare:@cf/openai/gpt-oss-120b',
      'cloudflare:@cf/qwen/qwen3.8-27b',
      'groq:openai/gpt-oss-120b',
      'groq:openai/gpt-oss-20b',
      'nvidia:nvidia/nemotron-3.5-lightning-30b-a3b',
      'groq:qwen/qwen3.8-27b'
    ]);
    expect(MORNING_POOL_PROVIDERS).toEqual(['cloudflare', 'nvidia', 'openrouter', 'cohere', 'gemini', 'groq']);
    expect(MORNING_GROQ_JUDGE_MODEL).toBe('openai/gpt-oss-120b');
    expect(MORNING_NVIDIA_MODEL).toBe('nvidia/nemotron-3.5-lightning-30b-a3b');
    expect(PER_GAME_ANALYST_PROVIDER).toBe('nvidia');
    expect(PER_GAME_ANALYST_MODEL).toBe('nvidia/nemotron-3.5-super-vl-120b-a12b');
    expect(PER_GAME_ANALYST_FALLBACKS.length).toBeGreaterThan(0);
    expect(PER_GAME_ANALYST_FALLBACKS.some((fb) => fb.provider !== 'nvidia')).toBe(true);
    expect(PER_GAME_CRITIC_PROVIDER).toBe('gemini');
    expect(PER_GAME_CRITIC_MODEL).toBe('gemini-3.5-flash-lite');
    expect(PER_GAME_CRITIC_FALLBACK_MODEL).toBe('nvidia/nemotron-3.5-lightning-30b-a3b');
    expect(VERIFIER_SEAT_CANDIDATES.map((entry) => `${entry.provider}:${entry.model}`)).toEqual([
      'gemini:gemini-3.5-flash-lite',
      'cloudflare:@cf/openai/gpt-oss-120b',
      'groq:openai/gpt-oss-20b',
      'groq:llama-3.3-70b-versatile'
    ]);
    expect(VERIFIER_DEFERRED_FALLBACK_MODEL).toBe('gemini-3.1-flash-lite');
    expect(ANALYST_JSON_BACKUP_CANDIDATES.map((entry) => `${entry.provider}:${entry.modelName}`)).toEqual([
      'gemini:gemini-4-hydrogen',
      'nvidia:nvidia/nemotron-3.5-lightning-30b-a3b',
      'cloudflare:@cf/qwen/qwen3.8-27b',
      'groq:qwen/qwen3.8-27b',
      'groq:openai/gpt-oss-20b',
      'gemini:gemini-3.5-flash-lite'
    ]);
    expect(SEAT_CHAIN_FAILURE_BUDGET).toBe(2);
    expect(resolveSeatAttemptBudget({ provider: 'gemini', role: 'Quant Proposer' })).toBe(SEAT_ATTEMPT_BUDGET_DEFAULT);
    expect(resolveSeatAttemptBudget({ noRetry: true, provider: 'gemini' })).toBe(SEAT_ATTEMPT_BUDGET_SINGLE);
    expect(resolveSeatAttemptBudget({ isQuantRole: true, provider: 'nvidia' })).toBe(SEAT_ATTEMPT_BUDGET_SINGLE);
    expect(resolveSeatAttemptBudget({ isQuantRole: true, provider: 'groq' })).toBe(SEAT_ATTEMPT_BUDGET_DEFAULT);
    expect(classifySeatRole('Quant Proposer', 'a1')).toBe('analyst');
    expect(classifySeatRole('Risk Critic', 'critic')).toBe('critic');
    expect(classifySeatRole('Manager Node', 'manager')).toBe('manager');
  });

  it('pins the analyst fallback priority with NVIDIA ahead of Cloudflare and leaves manager/critic alone', () => {
    expect(ROLE_FALLBACK_PROVIDER_PRIORITY.analyst).toEqual([
      'nvidia',
      'cloudflare',
      'gemini',
      'openrouter',
      'cohere',
      'groq'
    ]);
    expect(ROLE_FALLBACK_PROVIDER_PRIORITY.manager).toEqual([
      'nvidia',
      'gemini',
      'cloudflare',
      'openrouter',
      'cohere',
      'groq'
    ]);
    expect(ROLE_FALLBACK_PROVIDER_PRIORITY.critic).toEqual([
      'cloudflare',
      'nvidia',
      'gemini',
      'openrouter',
      'cohere',
      'groq'
    ]);

    const safetyNvidiaIdx = DEFAULT_ANALYST_SAFETY_FALLBACKS.findIndex((f) => f.provider === 'nvidia');
    const safetyCloudflareIdx = DEFAULT_ANALYST_SAFETY_FALLBACKS.findIndex((f) => f.provider === 'cloudflare');
    expect(safetyNvidiaIdx).toBeGreaterThanOrEqual(0);
    expect(safetyCloudflareIdx).toBeGreaterThan(safetyNvidiaIdx);

    const jsonNvidiaIdx = ANALYST_JSON_BACKUP_CANDIDATES.findIndex((f) => f.provider === 'nvidia');
    const jsonCloudflareIdx = ANALYST_JSON_BACKUP_CANDIDATES.findIndex((f) => f.provider === 'cloudflare');
    expect(jsonNvidiaIdx).toBeGreaterThanOrEqual(0);
    expect(jsonCloudflareIdx).toBeGreaterThan(jsonNvidiaIdx);

    const ordered = orderFallbacksForRole('analyst', [
      { provider: 'cloudflare', modelName: 'cf-model', apiKey: 'k' },
      { provider: 'nvidia', modelName: 'nv-model', apiKey: 'k' },
      { provider: 'gemini', modelName: 'gem-model', apiKey: 'k' }
    ] as any).map((f) => f.provider);
    expect(ordered).toEqual(['nvidia', 'cloudflare', 'gemini']);
  });

  it('does not expose the removed provider in manager chains', () => {
    const previous = process.env.GROQ_API_KEY;
    process.env.GROQ_API_KEY = 'gsk_parity';
    globalProviderLimiter.reset();
    try {
      const chain = buildManagerChain();
      expect(chain.length).toBeGreaterThan(0);
      expect(chain.every((entry) => entry.provider === 'groq')).toBe(true);
      expect(chain.some((entry) => entry.provider === 'github' || entry.provider === 'mistral')).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = previous;
      globalProviderLimiter.reset();
    }
  });
});

describe('decideCallTransition', () => {
  it('retries same-target validation failures only and respects noRetry', () => {
    const schemaFailure = failureFor(new Error('SCHEMA_VALIDATION_FAILED: missing field'));
    const schemaGate = {
      finishReason: 'stop',
      remainingWindowMs: 400_000,
      ttftMs: 5_000,
      neededMs: 100_000,
      answerMs: 20_000
    };
    expect(decideCallTransition({
      failure: schemaFailure,
      attempt: 1,
      maxAttempts: 2,
      hasNextProvider: true,
      validationRetryKind: 'schema',
      ...schemaGate
    })).toMatchObject({ action: 'retry', reason: 'validation_retry', retryDelayMs: 0 });

    expect(decideCallTransition({
      failure: schemaFailure,
      attempt: 1,
      maxAttempts: 2,
      hasNextProvider: true,
      validationRetryKind: 'schema',
      noRetry: true,
      ...schemaGate
    })).toMatchObject({ action: 'failover', reason: 'failover' });

    expect(decideCallTransition({
      failure: schemaFailure,
      attempt: 2,
      maxAttempts: 2,
      hasNextProvider: true,
      validationRetryKind: 'truncated_json'
    })).toMatchObject({ action: 'failover' });
  });

  it('fails over, parks models, skips Gemini siblings, and stops correctly', () => {
    const timeoutFailure = failureFor(new Error('[TIMEOUT] timed out'), 'gemini');
    expect(decideCallTransition({
      failure: timeoutFailure,
      attempt: 1,
      hasNextProvider: true,
      hasNonGeminiFallback: true,
      provider: 'gemini',
      maxAttempts: 2
    })).toMatchObject({
      action: 'failover',
      reason: 'skip_gemini_siblings',
      skipGeminiSiblings: true,
      cooldownEligible: false,
      failoverEvent: true
    });

    expect(decideCallTransition({
      failure: timeoutFailure,
      attempt: 1,
      hasNextProvider: true,
      hasNonGeminiFallback: false,
      provider: 'gemini'
    })).toMatchObject({ action: 'failover', skipGeminiSiblings: false, cooldownEligible: false });

    expect(decideCallTransition({
      failure: timeoutFailure,
      attempt: 1,
      hasNextProvider: false,
      provider: 'gemini'
    })).toMatchObject({ action: 'stop', reason: 'no_backup', cooldownEligible: false });

    for (const error of [
      new Error('[EMPTY_COMPLETION] blank'),
      new Error('[EMPTY_REASONING] nvidia/model finish_reason=length'),
      new Error('[PARSE_FAILED:max_tokens] truncated')
    ]) {
      const failure = failureFor(error, 'nvidia');
      expect(decideCallTransition({
        failure,
        attempt: 1,
        hasNextProvider: true,
        provider: 'nvidia'
      })).toMatchObject({ action: 'failover', reason: 'park_model', parkModel: true, cooldownEligible: false });
      expect(decideCallTransition({
        failure,
        attempt: 1,
        hasNextProvider: false,
        provider: 'nvidia'
      })).toMatchObject({ action: 'stop', reason: 'park_model', parkModel: true });
    }

    const fitFailure = failureFor(new Error('seat_content_unfit_for_model'), 'groq');
    expect(decideCallTransition({ failure: fitFailure, attempt: 1, hasNextProvider: true, provider: 'groq' })).toMatchObject({
      action: 'failover', reason: 'fit', cooldownEligible: false
    });
    expect(decideCallTransition({ failure: fitFailure, attempt: 1, hasNextProvider: false, provider: 'groq' })).toMatchObject({
      action: 'stop', reason: 'fit'
    });

    const limiterFailure = failureFor(new Error('[LIMITER_SKIP] cooldown'), 'gemini');
    expect(decideCallTransition({ failure: limiterFailure, attempt: 1, hasNextProvider: true, provider: 'gemini' })).toMatchObject({
      action: 'failover', reason: 'limiter_skip', cooldownEligible: false
    });
    expect(decideCallTransition({ failure: limiterFailure, attempt: 1, hasNextProvider: false, provider: 'gemini' })).toMatchObject({
      action: 'stop', reason: 'limiter_skip'
    });
  });

  it('applies disableFallback, transient bypass, fatal, cooldown, and abort decisions', () => {
    const fatal = failureFor(new Error('model not found'), 'groq');
    expect(decideCallTransition({
      failure: fatal,
      attempt: 1,
      hasNextProvider: true,
      disableFallback: true,
      provider: 'groq'
    })).toMatchObject({ action: 'stop', reason: 'disable_fallback', cooldownEligible: true });
    expect(decideCallTransition({
      failure: fatal,
      attempt: 1,
      hasNextProvider: true,
      disableFallback: false,
      provider: 'groq'
    })).toMatchObject({ action: 'failover', reason: 'failover' });

    const rate = failureFor({ status: 429, message: '[RATE_LIMIT_429] slow down' }, 'groq');
    expect(decideCallTransition({
      failure: rate,
      attempt: 1,
      hasNextProvider: true,
      disableFallback: true,
      transientRateLimitOrSkip: true,
      provider: 'groq'
    })).toMatchObject({ action: 'failover', cooldownEligible: true });

    const transient = failureFor({ status: 503, message: '[SERVER_ERROR_503] unavailable' }, 'groq');
    expect(decideCallTransition({
      failure: transient,
      attempt: 1,
      hasNextProvider: true,
      provider: 'groq'
    })).toMatchObject({ action: 'failover', cooldownEligible: true });

    const abort = failureFor(Object.assign(new Error('Run aborted'), { name: 'AbortError' }), 'gemini');
    expect(decideCallTransition({
      failure: abort,
      attempt: 1,
      hasNextProvider: true,
      provider: 'gemini'
    })).toMatchObject({ action: 'stop', reason: 'abort', cooldownEligible: false, skipGeminiSiblings: false });

    const prompt = failureFor(new Error('prompt_exceeds_provider_limit'), 'groq');
    expect(decideCallTransition({
      failure: prompt,
      attempt: 1,
      hasNextProvider: true,
      provider: 'groq'
    })).toMatchObject({ action: 'failover', cooldownEligible: false });
  });
});

describe('createProviderFailureBudget', () => {
  it('parks a target after two failures by default and tracks keys independently', () => {
    const budget = createProviderFailureBudget();
    expect(budget.maxFailures).toBe(2);
    expect(budget.getFailures('a')).toBe(0);
    expect(budget.isParked('a')).toBe(false);

    expect(budget.recordFailure('a')).toEqual({ failures: 1, exhausted: false });
    expect(budget.isParked('a')).toBe(false);
    expect(budget.recordFailure('b')).toEqual({ failures: 1, exhausted: false });
    expect(budget.recordFailure('a')).toEqual({ failures: 2, exhausted: true });
    expect(budget.isParked('a')).toBe(true);
    expect(budget.isParked('b')).toBe(false);
    expect(budget.getFailures('a')).toBe(2);

    budget.park('c');
    expect(budget.isParked('c')).toBe(true);
    budget.reset();
    expect(budget.getFailures('a')).toBe(0);
    expect(budget.isParked('a')).toBe(false);
    expect(budget.isParked('c')).toBe(false);
  });

  it('honors a custom failure budget', () => {
    const budget = createProviderFailureBudget({ maxFailures: 3 });
    expect(budget.maxFailures).toBe(3);
    expect(budget.recordFailure('a').exhausted).toBe(false);
    expect(budget.recordFailure('a').exhausted).toBe(false);
    expect(budget.recordFailure('a')).toEqual({ failures: 3, exhausted: true });
    expect(budget.isParked('a')).toBe(true);
  });
});

describe('seat failure budget and parking', () => {
  it('shares two generic failures per seat + target and isolates seats', () => {
    const scope = new SwarmContext();
    const state = getSeatChainState(scope, 'a1')!;
    expect(recordSeatTargetFailure(state, 'gemini', 'gemini-3.5-flash-lite')).toMatchObject({ failures: 1, exhausted: false });
    expect(isSeatTargetParked(scope, 'a1', 'gemini', 'gemini-3.5-flash-lite')).toBe(false);
    expect(recordSeatTargetFailure(state, 'gemini', 'gemini-3.5-flash-lite')).toMatchObject({ failures: 2, exhausted: true });
    expect(isSeatTargetParked(scope, 'a1', 'gemini', 'gemini-3.5-flash-lite')).toBe(true);
    expect(getSeatTargetParkReason(scope, 'a1', 'gemini', 'gemini-3.5-flash-lite')).toBe('seat_failure_budget');
    expect(isSeatTargetParked(scope, 'a2', 'gemini', 'gemini-3.5-flash-lite')).toBe(false);

    parkSeatTarget(scope, 'a2', 'gemini', 'gemini-3.5-flash-lite', 'max_tokens');
    expect(getSeatTargetParkReason(scope, 'a2', 'gemini', 'gemini-3.5-flash-lite')).toBe('max_tokens');
    clearSeatTargetParks(scope);
    expect(isSeatTargetParked(scope, 'a1', 'gemini', 'gemini-3.5-flash-lite')).toBe(false);
    clearSeatChainState(scope);
    expect(getSeatChainState(scope, 'a1')!.failureBudget.getFailures('gemini::gemini-3.5-flash-lite')).toBe(0);
  });

  it('parks cap failures immediately, manager cap/TPM immediately, and generic failures after two', () => {
    const maxTokens = failureFor(new Error('[PARSE_FAILED:max_tokens]'), 'gemini');
    const empty = failureFor(new Error('[EMPTY_COMPLETION]'), 'gemini');
    const reasoning = failureFor(new Error('[EMPTY_REASONING] finish_reason=length'), 'nvidia');
    const cap = failureFor(new Error('context length cap'), 'gemini');
    const generic = failureFor(new Error('[SERVER_ERROR_503] down'), 'gemini');
    expect(evaluateSeatFailureParking({ seatKind: 'analyst', failure: maxTokens, failures: 1 })).toEqual({ parkNow: true, reason: 'max_tokens' });
    expect(evaluateSeatFailureParking({ seatKind: 'critic', failure: empty, failures: 1 })).toEqual({ parkNow: true, reason: 'empty_completion' });
    expect(evaluateSeatFailureParking({ seatKind: 'analyst', failure: reasoning, failures: 1 })).toEqual({ parkNow: true, reason: 'reasoning_exhausted' });
    expect(evaluateSeatFailureParking({ seatKind: 'analyst', failure: cap, capOrTpm: true, failures: 1 })).toEqual({ parkNow: false, reason: null });
    expect(evaluateSeatFailureParking({ seatKind: 'manager', failure: cap, capOrTpm: true, failures: 1 })).toEqual({ parkNow: true, reason: 'cap_or_tpm' });
    expect(evaluateSeatFailureParking({ seatKind: 'analyst', failure: generic, failures: 1 })).toEqual({ parkNow: false, reason: null });
    expect(evaluateSeatFailureParking({ seatKind: 'analyst', failure: generic, failures: 2 })).toEqual({ parkNow: true, reason: 'seat_failure_budget' });
  });
});

describe('sibling skip and target selection', () => {
  it('skips Gemini siblings only for timeout with a non-Gemini fallback or project-wide failure', () => {
    const timeout = failureFor(new Error('[TIMEOUT] timed out'), 'gemini');
    const model503 = failureFor({ status: 503, message: '[SERVER_ERROR_503] overloaded' }, 'gemini');
    expect(shouldSkipSiblingTargets({ provider: 'gemini', failure: timeout, hasNonSiblingFallback: true })).toBe(true);
    expect(shouldSkipSiblingTargets({ provider: 'gemini', failure: timeout, hasNonSiblingFallback: false })).toBe(false);
    expect(shouldSkipSiblingTargets({ provider: 'gemini', failure: model503, hasNonSiblingFallback: true, projectWideSiblingFailure: false })).toBe(false);
    expect(shouldSkipSiblingTargets({ provider: 'gemini', failure: model503, hasNonSiblingFallback: true, projectWideSiblingFailure: true })).toBe(true);
    expect(shouldSkipSiblingTargets({ provider: 'groq', failure: timeout, hasNonSiblingFallback: true })).toBe(false);
  });

  it('selects the first non-Gemini target in one hop and preserves model-specific fallback order', () => {
    const chain: any[] = [
      { provider: 'gemini', modelName: 'gemini-3.5-flash-lite', apiKey: 'k' },
      { provider: 'gemini', modelName: 'gemini-3.1-flash-lite', apiKey: 'k' },
      { provider: 'cloudflare', modelName: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', apiKey: 'k' }
    ];
    const timeout = failureFor(new Error('[TIMEOUT] timed out'), 'gemini');
    const skipped = selectSeatFailoverTarget({
      chain,
      currentIndex: 0,
      provider: 'gemini',
      failure: timeout,
      hasNonSiblingFallback: true
    });
    expect(skipped.targetIndex).toBe(2);
    expect(skipped.target?.provider).toBe('cloudflare');
    expect(skipped.skipSiblingProviders).toEqual(['gemini']);
    expect(skipped.skippedCount).toBe(1);
    expect(skipped.nextIndex).toBe(1);

    const model503 = failureFor({ status: 503, message: '[SERVER_ERROR_503] model overloaded' }, 'gemini');
    const normal = selectSeatFailoverTarget({
      chain,
      currentIndex: 0,
      provider: 'gemini',
      failure: model503,
      hasNonSiblingFallback: true
    });
    expect(normal.targetIndex).toBe(1);
    expect(normal.target?.provider).toBe('gemini');
    expect(normal.skipSiblingProviders).toEqual([]);
  });

  it('finds the next usable target while skipping parked and dead targets', () => {
    const scope = new SwarmContext();
    const chain: any[] = [
      { provider: 'gemini', modelName: 'gemini-3.5-flash-lite', apiKey: 'k' },
      { provider: 'groq', modelName: 'openai/gpt-oss-20b', apiKey: 'k' },
      { provider: 'cloudflare', modelName: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', apiKey: 'k' }
    ];
    parkSeatTarget(scope, 'a1', 'groq', 'openai/gpt-oss-20b', 'max_tokens');
    const next = findNextSeatTarget({ chain, startIndex: 0, scope, seat: 'a1' });
    expect(next?.index).toBe(0);
    const after = findNextSeatTarget({ chain, startIndex: 1, scope, seat: 'a1' });
    expect(after?.index).toBe(2);
    expect(after?.target.provider).toBe('cloudflare');
  });
});

describe('resolveAgentTargets and recovery target order', () => {
  it('keeps stored order, lowercases providers, and skips duplicates', () => {
    const agent = {
      getPrimaryCredential: () => ({ provider: 'Gemini', modelName: 'gemini-3.5-flash-lite', apiKey: 'k' }),
      getFallbacks: () => [
        { provider: 'Groq', modelName: 'openai/gpt-oss-20b', apiKey: 'k2' },
        { provider: 'gemini', modelName: 'gemini-3.5-flash-lite', apiKey: 'k3' }
      ]
    };
    expect(resolveAgentTargets(agent).map((t) => `${t.provider}:${t.modelName}`)).toEqual([
      'gemini:gemini-3.5-flash-lite',
      'groq:openai/gpt-oss-20b'
    ]);
  });

  it('keeps every a1 Cloudflare fallback on a Workers AI @cf/ model ID', () => {
    globalProviderLimiter.reset();
    const resolved = resolveSeatTargets({
      seat: 'a1',
      role: 'Quant Proposer',
      seatKind: 'analyst',
      primary: { provider: 'gemini', modelName: 'gemini-4-hydrogen', apiKey: 'gem-key' },
      rawConfigFallbacks: [{ provider: 'cloudflare', modelName: 'openai/gpt-oss-120b' }],
      rawAgents: [
        { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-4-hydrogen' },
        { id: 'a2', role: 'Market Proposer', provider: 'cloudflare', model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' }
      ] as any,
      settings: { cloudflareApiToken: 'cf-token', cloudflareAccountId: 'cf-account' } as any,
      isMorningRun: false,
      seatIndependenceEnabled: false,
      managerLongContextEnabled: false,
      isQuantA1: true
    });
    const cloudflareModels = resolved.fallbacks
      .filter((f) => f.provider === 'cloudflare')
      .map((f) => String(f.modelName));
    expect(cloudflareModels.length).toBeGreaterThan(0);
    expect(cloudflareModels.every((m) => m.startsWith('@cf/'))).toBe(true);
    expect(cloudflareModels[0]).toBe('@cf/openai/gpt-oss-120b');
    globalProviderLimiter.reset();
  });

  it('uses a1-only Gemini Hydrogen recovery candidate and honors peer filtering', () => {
    const previousGemini = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'gem-key';
    globalProviderLimiter.reset();
    try {
      const analyst = {
        provider: 'groq',
        modelName: 'openai/gpt-oss-20b',
        getFallbacks: () => []
      };
      const a2Targets = resolveAnalystJsonRecoveryTargets({ analyst, isQuantA1: false });
      expect(a2Targets[0]?.modelName).not.toBe('gemini-4-hydrogen');
      const a1Targets = resolveAnalystJsonRecoveryTargets({ analyst, isQuantA1: true });
      expect(a1Targets[0]).toMatchObject({ provider: 'gemini', modelName: 'gemini-4-hydrogen' });
      const filtered = resolveAnalystJsonRecoveryTargets({
        analyst,
        isQuantA1: true,
        peerPrimaryModels: ['gemini-4-hydrogen']
      });
      expect(filtered[0]?.modelName).not.toBe('gemini-4-hydrogen');
    } finally {
      if (previousGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = previousGemini;
      globalProviderLimiter.reset();
    }
  });

  it('resolves verifier candidates in the existing zero-wait order and respects manager Gemini 503', () => {
    const prev: Record<string, string | undefined> = {};
    for (const key of ['GEMINI_API_KEY', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'GROQ_API_KEY']) {
      prev[key] = process.env[key];
    }
    process.env.GEMINI_API_KEY = 'gem';
    process.env.CLOUDFLARE_API_TOKEN = 'cf';
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acct';
    process.env.GROQ_API_KEY = 'gsk';
    globalProviderLimiter.reset();
    try {
      const base = {
        provider: 'groq',
        modelName: 'openai/gpt-oss-120b',
        apiKey: 'gsk',
        getFallbacks: () => [{ provider: 'gemini', modelName: 'gemini-3.1-flash-lite', apiKey: 'gem' }]
      };
      const normal = resolveVerifierSeatTargets({
        baseCriticAgent: base,
        managerSawGemini503: false,
        pass1Provider: 'groq',
        pass1ModelLower: 'openai/gpt-oss-120b',
        settings: {},
        estimatedTokens: 1500
      });
      expect(normal?.primary.provider).toBe('gemini');
      expect(normal?.primary.modelName).toBe('gemini-3.5-flash-lite');
      expect(normal?.fallbacks.some((f) => f.modelName === 'gemini-3.1-flash-lite')).toBe(true);

      const seen503 = resolveVerifierSeatTargets({
        baseCriticAgent: base,
        managerSawGemini503: true,
        pass1Provider: 'groq',
        pass1ModelLower: 'openai/gpt-oss-120b',
        settings: {},
        estimatedTokens: 1500
      });
      expect(seen503?.primary.provider).toBe('cloudflare');
      expect(seen503?.fallbacks.some((f) => f.modelName === 'gemini-3.1-flash-lite')).toBe(false);
    } finally {
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      globalProviderLimiter.reset();
    }
  });
});

describe('seat-chain runtime regressions', () => {
  const okJson = JSON.stringify({ summary: 'ok', insights: [], anomalies: [], picks: [] });
  const lbStub: any = {
    calculateScore: () => 0,
    executeWithTelemetry: (_p: any, fn: () => Promise<any>) => fn()
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    globalProviderLimiter.reset();
    vi.spyOn(globalProviderLimiter, 'run').mockImplementation(async (_req: any, fn: () => Promise<any>) => fn());
  });

  afterEach(() => {
    ProviderRegistry.register(new NvidiaAdapter());
    ProviderRegistry.register(new GeminiAdapter());
    ProviderRegistry.register(new GroqAdapter());
    ProviderRegistry.register(new CloudflareAdapter());
    vi.restoreAllMocks();
    globalProviderLimiter.reset();
  });

  it('parks an Agent target after two generic failures and skips it on the third seat call', async () => {
    const calls: string[] = [];
    ProviderRegistry.register({
      providerName: 'gemini',
      async call(opts: any) {
        calls.push(`gemini:${opts.modelName}`);
        throw new Error('[SERVER_ERROR_503] unavailable');
      }
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call(opts: any) {
        calls.push(`groq:${opts.modelName}`);
        return okJson;
      }
    } as any);
    const context = new SwarmContext();
    const agent = new Agent(
      'Quant Proposer',
      'gemini-3.5-flash-lite',
      'gemini',
      'gem-key',
      undefined,
      [{ provider: 'groq', modelName: 'openai/gpt-oss-20b', apiKey: 'groq-key' }],
      lbStub,
      'a1'
    );
    agent.preserveFallbackOrder = true;
    for (let i = 0; i < 3; i++) {
      await agent.run(`Propose picks ${i}`, context, { responseMimeType: 'application/json', bypassCache: true });
    }
    expect(calls.filter((call) => call.startsWith('gemini:'))).toHaveLength(2);
    expect(calls.filter((call) => call.startsWith('groq:'))).toHaveLength(3);
    expect(isSeatTargetParked(context, 'a1', 'gemini', 'gemini-3.5-flash-lite')).toBe(true);
    expect(getSeatTargetParkReason(context, 'a1', 'gemini', 'gemini-3.5-flash-lite')).toBe('seat_failure_budget');
    expect(context.events.some((e: any) =>
      e.action === 'Provider Skipped' &&
      e.output?.reason === 'seat_model_failed_in_run' &&
      e.output?.failureReason === 'seat_failure_budget'
    )).toBe(true);
  });

  it('skips a Gemini sibling on a manager page timeout and lands on Cloudflare', async () => {
    const headers = parseGameHeaders(
      'event_id=nba-1 | sport=basketball_nba | Away Team @ Home Team | commence=2026-12-16T02:00:00Z | options: R1 ML Home (-110), R2 ML Away (+110)'
    );
    const entries = [
      {
        eventId: 'nba-1',
        matchup: 'Away Team @ Home Team',
        sport: 'basketball_nba',
        rows: 'R1:ML Home (-110) | R2:ML Away (+110)',
        fundamentals: 'Home: W-L 5-5 | Away: W-L 5-5',
        injuries: 'Summary: none',
        market: 'Spread: Latest -3.5',
        hasDirectionalSteam: false,
        outCountDiff: 0,
        netMarginGap: 0
      }
    ];
    let system = 'Manager system instruction.';
    const manager: any = {
      id: 'manager-sibling',
      role: 'Manager Node',
      provider: 'gemini',
      modelName: 'gemini-3.5-flash-lite',
      setSystemInstruction(value: string) { system = value; },
      getSystemInstruction() { return system; },
      getPrimaryCredential() { return { provider: 'gemini', modelName: 'gemini-3.5-flash-lite', apiKey: 'k' }; },
      getFallbacks() {
        return [
          { provider: 'gemini', modelName: 'gemini-3.1-flash-lite', apiKey: 'k' },
          { provider: 'cloudflare', modelName: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', apiKey: 'k' }
        ];
      }
    };
    const calls: string[] = [];
    const context = new SwarmContext();
    const result = await dispatchManagerPagesByProvider({
      managerAgent: manager,
      context,
      runConfig: {},
      sharedFrame: 'Shared fixed manager frame.',
      baseSystemInstruction: 'Manager system instruction.',
      pages: [{ index: 0, total: 1, eventIds: ['nba-1'], headersText: '', dossierText: '' }],
      allHeaders: headers,
      allEntries: entries as any,
      composePrompt: composePagedManagerBoardPrompt,
      runCall: async (_agent: any, _prompt: string, _context: any, cfg: any) => {
        const target = cfg.forceTarget;
        calls.push(`${target.provider}:${target.modelName || ''}`);
        if (target.provider === 'gemini' && target.modelName === 'gemini-3.5-flash-lite') {
          const err: any = new Error('[TIMEOUT] timed out');
          err.name = 'TimeoutError';
          throw err;
        }
        return JSON.stringify({ summary: 'page ok', picks: [], components: [] });
      },
      label: 'test-manager-sibling-skip'
    });
    expect(calls).toEqual([
      'gemini:gemini-3.5-flash-lite',
      'cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast'
    ]);
    expect(result.providersUsed).toEqual(['cloudflare']);
  });

  it('still parks a manager page target immediately on cap or TPM failure', async () => {
    const headers = parseGameHeaders(
      'event_id=nba-1 | sport=basketball_nba | Away Team @ Home Team | commence=2026-12-16T02:00:00Z | options: R1 ML Home (-110), R2 ML Away (+110)'
    );
    const entries = [
      {
        eventId: 'nba-1',
        matchup: 'Away Team @ Home Team',
        sport: 'basketball_nba',
        rows: 'R1:ML Home (-110) | R2:ML Away (+110)',
        fundamentals: 'Home: W-L 5-5 | Away: W-L 5-5',
        injuries: 'Summary: none',
        market: 'Spread: Latest -3.5',
        hasDirectionalSteam: false,
        outCountDiff: 0,
        netMarginGap: 0
      }
    ];
    let system = 'Manager system instruction.';
    const manager: any = {
      id: 'manager-cap',
      role: 'Manager Node',
      provider: 'gemini',
      modelName: 'gemini-3.5-flash-lite',
      setSystemInstruction(value: string) { system = value; },
      getSystemInstruction() { return system; },
      getPrimaryCredential() { return { provider: 'gemini', modelName: 'gemini-3.5-flash-lite', apiKey: 'k' }; },
      getFallbacks() {
        return [{ provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b', apiKey: 'k' }];
      }
    };
    const calls: string[] = [];
    const context = new SwarmContext();
    const result = await dispatchManagerPagesByProvider({
      managerAgent: manager,
      context,
      runConfig: {},
      sharedFrame: 'Shared fixed manager frame.',
      baseSystemInstruction: 'Manager system instruction.',
      pages: [0, 1, 2].map((index) => ({ index, total: 3, eventIds: ['nba-1'], headersText: '', dossierText: '' })),
      allHeaders: headers,
      allEntries: entries as any,
      composePrompt: composePagedManagerBoardPrompt,
      runCall: async (_agent: any, _prompt: string, _context: any, cfg: any) => {
        const target = cfg.forceTarget;
        calls.push(`${target.provider}:${target.modelName || ''}`);
        if (target.provider === 'gemini') {
          throw new Error('token budget remaining 0 < 100; shifting seat');
        }
        return JSON.stringify({ summary: 'page ok', picks: [], components: [] });
      },
      label: 'test-manager-cap-park'
    });
    expect(calls).toEqual([
      'gemini:gemini-3.5-flash-lite',
      'nvidia:nvidia/nemotron-3.5-lightning-30b-a3b',
      'nvidia:nvidia/nemotron-3.5-lightning-30b-a3b',
      'nvidia:nvidia/nemotron-3.5-lightning-30b-a3b'
    ]);
    expect(result.pagesCompleted).toBe(3);
    expect(getSeatTargetParkReason(context, 'manager-cap', 'gemini', 'gemini-3.5-flash-lite')).toBe('cap_or_tpm');
    expect(context.events.some((e: any) =>
      e.action === 'Manager Page Re-chunk for Next Provider' &&
      e.output?.reason === 'prompt_cap_or_tpm' &&
      e.output?.sharedRetryBudget === '1/2 for gemini'
    )).toBe(true);
  });
});
