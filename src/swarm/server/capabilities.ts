/**
 * @file capabilities.ts
 * @description Self-describing Capabilities Manifest and OpenAPI 3.1.0 Discovery spec
 * for connected apps integrating with The Perfect Swarm.
 */

import { DEFAULT_PROVIDER_MODELS } from '../agent.ts';
import {
  CONTRACT_VERSION,
  WIRE_CONTRACT_V1_DESCRIPTOR
} from '../contract/wireContract.ts';
import { genericBuiltinTools, ToolRegistry } from '../tools/index.ts';

export interface SwarmEndpointSpec {
  id: string;
  method: 'GET' | 'POST';
  path: string;
  summary: string;
  supportsAsync: boolean;
  streaming: boolean;
  authRequired: boolean;
  requestSchema?: string;
  responseSchema?: string;
}

export interface SwarmCapabilitiesManifest {
  name: string;
  version: string;
  contractVersion: number;
  wireContract: typeof WIRE_CONTRACT_V1_DESCRIPTOR;
  features: {
    structuredCallerScorecards: boolean;
    multiPillarConsensus: boolean;
    twoHopTriage: boolean;
    asyncJobs: boolean;
    morningV2: boolean;
    sseStreaming: boolean;
    retrievalScopeIsolation: boolean;
    offlineFailureReflection: boolean;
    universalFormatNormalizer: boolean;
    relationalQueryEngine: boolean;
    autoDomainPersonas: boolean;
    universalFactVerifier: boolean;
    generalizedOutcomeFeedback: boolean;
  };
  scorecardSpec: {
    confluenceTiers: string[];
    archetypeStatuses: string[];
    coldSpotRules: string[];
    textHeaders: string[];
  };
  groundingInvariants: Array<{
    id: string;
    stage: string;
    description: string;
  }>;
  endpoints: SwarmEndpointSpec[];
  toolCatalog: Array<{
    name: string;
    description: string;
    parameters?: any;
  }>;
  activeProviders: Array<{
    provider: string;
    defaultModel: string;
    configured: boolean;
  }>;
}

const PROVIDER_ENV_KEYS: Record<string, string[]> = {
  gemini: ['GEMINI_API_KEY'],
  groq: ['GROQ_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  mistral: ['MISTRAL_API_KEY'],
  cohere: ['COHERE_API_KEY'],
  cloudflare: ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_WORKERS_AI_TOKEN'],
  nvidia: ['NVIDIA_API_KEY'],
  github: ['GITHUB_TOKEN']
};

export function buildSwarmCapabilitiesManifest(options?: {
  env?: Record<string, any>;
  toolRegistry?: ToolRegistry;
}): SwarmCapabilitiesManifest {
  const env = options?.env || (typeof process !== 'undefined' ? process.env : {});
  // P0-G: the embedded default is the app-neutral catalog only. A DuelOdds
  // catalog comes from the caller's scoped registry.
  const registry = options?.toolRegistry || new ToolRegistry(genericBuiltinTools);

  const activeProviders = Object.entries(DEFAULT_PROVIDER_MODELS).map(([provider, defaultModel]) => {
    const keys = PROVIDER_ENV_KEYS[provider] || [];
    const configured = keys.some((k) => Boolean(env?.[k] && String(env[k]).trim()));
    return {
      provider,
      defaultModel: String(defaultModel),
      configured
    };
  });

  const toolCatalog = registry.list().map((t) => ({
    name: t.name,
    description: t.description,
    ...(t.parameters ? { parameters: t.parameters } : {})
  }));

  return {
    name: '@perfect-swarm/core',
    version: '1.0.0',
    contractVersion: CONTRACT_VERSION,
    wireContract: WIRE_CONTRACT_V1_DESCRIPTOR,
    features: {
      structuredCallerScorecards: true,
      multiPillarConsensus: true,
      twoHopTriage: true,
      asyncJobs: true,
      morningV2: true,
      sseStreaming: true,
      retrievalScopeIsolation: true,
      offlineFailureReflection: true,
      universalFormatNormalizer: true,
      relationalQueryEngine: true,
      autoDomainPersonas: true,
      universalFactVerifier: true,
      generalizedOutcomeFeedback: true
    },
    scorecardSpec: {
      confluenceTiers: ['VERIFIED_ANCHOR', 'BLOCKED_TRAP', 'NEUTRAL'],
      archetypeStatuses: ['PROVEN', 'ACTIVE', 'QUARANTINED'],
      coldSpotRules: ['COLD_SPOT', 'PARLAY_COLD_SPOT'],
      textHeaders: [
        '=== PRE-SWARM CONFLUENCE & TRAP SCORECARD ===',
        '=== EMPIRICAL ARCHETYPE SCORECARD ===',
        '=== LEDGER LOSS GUARDRAILS & COLD SPOTS ==='
      ]
    },
    groundingInvariants: [
      {
        id: 'row_binding_lock',
        stage: 'Stage 2/3',
        description: 'Proposed and compiled picks must bind strictly to valid R# slate rows and matching teams.'
      },
      {
        id: 'steam_and_price_tier_truth',
        stage: 'Stage 3',
        description: 'Rejects neutral steam misreads, taxed late-steam chases, and all-taxed 2+ leg parlays.'
      },
      {
        id: 'empty_health_unavailable',
        stage: 'Stage 1/2/3',
        description: 'Missing injury RPC responses map deterministically to Health Balance: unavailable rather than symmetric.'
      },
      {
        id: 'caller_trap_deterministic_block',
        stage: 'Stage 3',
        description: 'Deterministically blocks any pick matching caller [BLOCKED TRAP - DO NOT BET] or structured BLOCKED_TRAP rules.'
      },
      {
        id: 'quarantined_archetype_block',
        stage: 'Stage 3',
        description: 'Blocks selections matching [QUARANTINED <55% ARCHETYPE - BLOCKED] rules.'
      },
      {
        id: 'parlay_cold_spot_downgrade',
        stage: 'Stage 3',
        description: 'Downgrades multi-leg parlays violating [PARLAY COLD SPOT] rules to the top anchor-aligned single leg.'
      },
      {
        id: 'metric_card_odds_ban',
        stage: 'Stage 3',
        description: 'Strips speculative parlay odds or win-probability MetricCards from compiler output.'
      },
      {
        id: 'universal_fact_ledger_audit',
        stage: 'Stage 1/3',
        description: 'Normalizes arbitrary payloads into ROW_1..ROW_N Fact Ledgers, strips invalid [ROW_#] citations, and audits numeric claims against deterministic rollups and tool outputs.'
      }
    ],
    endpoints: [
      {
        id: 'health',
        method: 'GET',
        path: '/api/health',
        summary: 'Liveness probe for edge/node swarm servers.',
        supportsAsync: false,
        streaming: false,
        authRequired: false
      },
      {
        id: 'capabilities',
        method: 'GET',
        path: '/api/swarm/capabilities',
        summary: 'Self-describing runtime capabilities, grounding invariants, tools, and provider availability.',
        supportsAsync: false,
        streaming: false,
        authRequired: true,
        responseSchema: 'SwarmCapabilitiesManifest'
      },
      {
        id: 'openapi',
        method: 'GET',
        path: '/api/swarm/openapi.json',
        summary: 'OpenAPI 3.1.0 specification and JSON schemas for multi-app integration.',
        supportsAsync: false,
        streaming: false,
        authRequired: true
      },
      {
        id: 'analyze',
        method: 'POST',
        path: '/api/swarm/analyze',
        summary: 'Execute full multi-agent swarm analysis (supports Slim-v1, SeedManifest, CallerScorecards, and Prefer: respond-async).',
        supportsAsync: true,
        streaming: false,
        authRequired: true,
        requestSchema: 'AnalyzeRequest',
        responseSchema: 'AnalyzeResponse'
      },
      {
        id: 'stream',
        method: 'POST',
        path: '/api/swarm/stream',
        summary: 'Stream real-time swarm stage events, reasoning trace, and final analysis via Server-Sent Events (SSE).',
        supportsAsync: false,
        streaming: true,
        authRequired: true,
        requestSchema: 'AnalyzeRequest'
      },
      {
        id: 'job_status',
        method: 'GET',
        path: '/api/swarm/analyze/status/:workflowId',
        summary: 'Poll async execution status and final result for Prefer: respond-async analyze/morning jobs.',
        supportsAsync: false,
        streaming: false,
        authRequired: true
      },
      {
        id: 'morning',
        method: 'POST',
        path: '/api/swarm/morning',
        summary: 'Run Morning V2 daily baseline and judgment slate pipeline (supports Prefer: respond-async).',
        supportsAsync: true,
        streaming: false,
        authRequired: true,
        requestSchema: 'MorningRequest'
      },
      {
        id: 'feedback',
        method: 'POST',
        path: '/api/swarm/feedback',
        summary: 'Submit graded bet/decision outcome feedback, update Analyst Ledger, and trigger offline failure reflection.',
        supportsAsync: false,
        streaming: false,
        authRequired: true,
        requestSchema: 'FeedbackRequest'
      },
      {
        id: 'calibrate',
        method: 'POST',
        path: '/api/swarm/calibrate',
        summary: 'Calibrate RL reward weights from historical outcomes or explicit observations.',
        supportsAsync: false,
        streaming: false,
        authRequired: true
      },
      {
        id: 'backtest',
        method: 'POST',
        path: '/api/swarm/backtest',
        summary: 'Simulate swarm analysis over historical slate snapshots in a sandboxed memory cortex.',
        supportsAsync: false,
        streaming: false,
        authRequired: true
      },
      {
        id: 'metrics',
        method: 'GET',
        path: '/api/swarm/metrics',
        summary: 'Retrieve cache telemetry, Analyst Ledger accuracy records, and specialist profiles.',
        supportsAsync: false,
        streaming: false,
        authRequired: true
      },
      {
        id: 'cortex_diagnostics',
        method: 'GET',
        path: '/api/swarm/cortex/diagnostics',
        summary: 'Inspect Qdrant memory statistics, seat accuracy metrics, and adaptive recommendations.',
        supportsAsync: false,
        streaming: false,
        authRequired: true
      },
      {
        id: 'run_debug',
        method: 'GET',
        path: '/api/debug/runs/:workflowId',
        summary: 'Retrieve detailed Flight Recorder diagnostic trace for a workflow run.',
        supportsAsync: false,
        streaming: false,
        authRequired: true
      }
    ],
    toolCatalog,
    activeProviders
  };
}

export function buildSwarmOpenApiSpec(options?: {
  serverUrl?: string;
  env?: Record<string, any>;
  toolRegistry?: ToolRegistry;
}): Record<string, any> {
  const manifest = buildSwarmCapabilitiesManifest(options);
  const serverUrl = options?.serverUrl || 'http://127.0.0.1:3000';

  const paths: Record<string, any> = {};
  for (const ep of manifest.endpoints) {
    const openApiPath = ep.path.replace(/:([a-zA-Z0-9_]+)/g, '{$1}');
    const methodKey = ep.method.toLowerCase();
    const pathParams = Array.from(ep.path.matchAll(/:([a-zA-Z0-9_]+)/g)).map((m) => ({
      name: m[1],
      in: 'path',
      required: true,
      schema: { type: 'string' }
    }));

    paths[openApiPath] = paths[openApiPath] || {};
    paths[openApiPath][methodKey] = {
      operationId: ep.id,
      summary: ep.summary,
      ...(ep.authRequired ? { security: [{ bearerAuth: [] }] } : {}),
      ...(pathParams.length > 0 ? { parameters: pathParams } : {}),
      ...(ep.requestSchema
        ? {
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: { $ref: `#/components/schemas/${ep.requestSchema}` }
                }
              }
            }
          }
        : {}),
      responses: {
        '200': {
          description: 'Successful response',
          ...(ep.responseSchema
            ? {
                content: {
                  'application/json': {
                    schema: { $ref: `#/components/schemas/${ep.responseSchema}` }
                  }
                }
              }
            : {})
        },
        ...(ep.supportsAsync ? { '202': { description: 'Accepted for async execution' } } : {})
      }
    };
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'The Perfect Swarm API',
      version: manifest.version,
      description: 'Multi-agent analysis engine, deterministic grounding verification, and continuous learning cortex API.',
      'x-contract-version': manifest.contractVersion
    },
    servers: [{ url: serverUrl }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer'
        }
      },
      schemas: {
        CallerScorecardPayload: {
          type: 'object',
          properties: {
            version: { type: 'string' },
            confluenceEntries: {
              type: 'array',
              items: {
                type: 'object',
                required: ['selection', 'tier'],
                properties: {
                  rowId: { type: 'string', pattern: '^R\\d+$' },
                  eventId: { type: 'string' },
                  sport: { type: 'string' },
                  market: { type: 'string' },
                  selection: { type: 'string' },
                  tier: { type: 'string', enum: ['VERIFIED_ANCHOR', 'BLOCKED_TRAP', 'NEUTRAL'] },
                  confluenceScore: { type: 'number' },
                  clvDelta: { type: 'number' },
                  reason: { type: 'string' }
                }
              }
            },
            archetypeEntries: {
              type: 'array',
              items: {
                type: 'object',
                required: ['marketType', 'description', 'status'],
                properties: {
                  sport: { type: 'string' },
                  marketType: { type: 'string' },
                  description: { type: 'string' },
                  winRatePct: { type: 'number' },
                  sampleSize: { type: 'integer' },
                  status: { type: 'string', enum: ['PROVEN', 'ACTIVE', 'QUARANTINED'] }
                }
              }
            },
            coldSpotGuardrails: {
              type: 'array',
              items: {
                type: 'object',
                required: ['rule', 'description'],
                properties: {
                  sport: { type: 'string' },
                  marketType: { type: 'string' },
                  rule: { type: 'string', enum: ['COLD_SPOT', 'PARLAY_COLD_SPOT'] },
                  description: { type: 'string' },
                  maxLegs: { type: 'integer' },
                  record: { type: 'string' }
                }
              }
            }
          }
        },
        RetrievalContextEnvelope: {
          type: 'object',
          required: ['version', 'groups'],
          properties: {
            version: { type: 'integer', const: 1 },
            requestId: { type: 'string' },
            purpose: { type: 'string', enum: ['parlay', 'bet-chat', 'morning'] },
            asOf: { type: 'string', format: 'date-time' },
            groups: {
              type: 'array',
              maxItems: WIRE_CONTRACT_V1_DESCRIPTOR.caps.MAX_RETRIEVAL_GROUPS,
              items: {
                type: 'object',
                required: ['sport', 'date', 'eventIds'],
                properties: {
                  sport: { type: 'string' },
                  date: { type: 'string' },
                  eventIds: { type: 'array', items: { type: 'string' } },
                  entityIds: { type: 'array', items: { type: 'string' } }
                }
              }
            },
            requiredContext: {
              type: 'array',
              items: { type: 'string', enum: [...WIRE_CONTRACT_V1_DESCRIPTOR.historyContextSections] }
            }
          }
        },
        AnalyzeRequest: {
          type: 'object',
          required: ['task'],
          properties: {
            task: { type: 'string' },
            data: { type: 'string' },
            userPrompt: { type: 'string' },
            enableDeepAnalysis: { type: 'boolean' },
            forceFullSwarm: { type: 'boolean' },
            triageMode: { type: 'string', enum: ['two-hop', 'legacy'] },
            allowParlay: { type: 'boolean' },
            callerScorecards: { $ref: '#/components/schemas/CallerScorecardPayload' },
            retrievalContext: { $ref: '#/components/schemas/RetrievalContextEnvelope' }
          }
        },
        PillarConsensusCandidate: {
          type: 'object',
          properties: {
            eventId: { type: 'string' },
            rowId: { type: 'string' },
            selection: { type: 'string' },
            seatVoteCount: { type: 'integer' },
            weightedConsensusScore: { type: 'number' },
            alignedPillarCount: { type: 'integer' },
            callerTag: { type: 'string', enum: ['VERIFIED_ANCHOR', 'BLOCKED_TRAP', 'COLD_SPOT', 'NONE'] },
            hasDirectionalConflict: { type: 'boolean' },
            recommendedAction: { type: 'string', enum: ['prioritize', 'caution', 'block'] }
          }
        },
        AnalyzeResponse: {
          type: 'object',
          properties: {
            workflowId: { type: 'string' },
            status: { type: 'string', enum: ['complete', 'partial'] },
            degraded: { type: 'array', items: { type: 'string' } },
            tools_called: { type: 'array', items: { type: 'string' } },
            consensus: { type: 'object' },
            finalAnalysis: { type: 'object' }
          }
        },
        MorningRequest: {
          type: 'object',
          properties: {
            date: { type: 'string', description: 'Target date YYYY-MM-DD (America/Chicago)' }
          }
        },
        UniversalGroundingAudit: {
          type: 'object',
          properties: {
            applied: { type: 'boolean' },
            domainProfile: { type: 'string' },
            verifiedRowCitations: { type: 'array', items: { type: 'string' } },
            invalidRowCitations: { type: 'array', items: { type: 'string' } },
            corroboratedNumericClaims: { type: 'array', items: { type: 'number' } },
            uncorroboratedNumericClaims: { type: 'array', items: { type: 'number' } },
            groundingRatio: { type: 'number' },
            sanitizedClaimsCount: { type: 'integer' }
          }
        },
        FeedbackRequest: {
          type: 'object',
          required: ['workflowId'],
          properties: {
            workflowId: { type: 'string' },
            outcome: { type: 'string', enum: ['win', 'loss', 'push'] },
            rubricScore: { type: 'number', minimum: 0, maximum: 1 },
            numericActual: { type: 'number' },
            numericPredicted: { type: 'number' },
            correctionText: { type: 'string' },
            domain: { type: 'string' },
            pickId: { type: 'string' },
            predictedProbability: { type: 'number' },
            closingLineValue: { type: 'number' },
            sportKey: { type: 'string' },
            market: { type: 'string' },
            reason: { type: 'string' }
          }
        },
        SwarmCapabilitiesManifest: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            version: { type: 'string' },
            contractVersion: { type: 'integer' },
            features: { type: 'object' },
            endpoints: { type: 'array', items: { type: 'object' } }
          }
        }
      }
    },
    paths
  };
}
