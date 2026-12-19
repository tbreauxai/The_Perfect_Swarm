import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import {
  CONTRACT_VERSION,
  WIRE_CONTRACT_V1_DESCRIPTOR,
  WIRE_CONTRACT_DRIFT,
  MAX_RETRIEVAL_GROUPS,
  MAX_UNIQUE_EVENTS,
  MAX_SLATE_EVENTS,
  MAX_UNIQUE_ENTITIES,
  MAX_ENVELOPE_METADATA_BYTES,
  ALLOWED_SNAPSHOT_REF_KEYS,
  SCORECARD_ROW_ID,
  type VerdictV1,
  type VerdictV1Pick
} from './wireContract.ts';
import {
  MAX_ENVELOPE_METADATA_BYTES as SCOPE_MAX_BYTES,
  ALLOWED_SNAPSHOT_REF_KEYS as SCOPE_SNAP_KEYS,
  resolveTrustedRetrievalScope
} from '../engine/historyScope.ts';
import {
  SLIM_PAYLOAD_VERSION,
  SEED_MANIFEST_VERSION,
  isSlimSwarmRequest,
  validateSlimSwarmRequest
} from '../server/slimPayload.ts';

describe('S1: wireContract v1 & drift pin', () => {
  it('matches fixtures/wire_contract_v1.json and pins its sha256 hash', () => {
    const jsonPath = path.resolve(process.cwd(), 'fixtures/wire_contract_v1.json');
    const shaPath = path.resolve(process.cwd(), 'fixtures/wire_contract_v1.sha256');
    const rawJson = fs.readFileSync(jsonPath, 'utf8');
    const rawSha = fs.readFileSync(shaPath, 'utf8').trim().split(/\s+/)[0];

    const computedSha = createHash('sha256').update(rawJson).digest('hex');
    expect(computedSha).toBe(rawSha);
    expect(JSON.parse(rawJson)).toEqual(WIRE_CONTRACT_V1_DESCRIPTOR);
  });

  it('re-exports identical constants through historyScope.ts and slimPayload.ts facades', () => {
    expect(SCOPE_MAX_BYTES).toBe(MAX_ENVELOPE_METADATA_BYTES);
    expect(SCOPE_SNAP_KEYS).toBe(ALLOWED_SNAPSHOT_REF_KEYS);
    expect(MAX_RETRIEVAL_GROUPS).toBe(4);
    expect(MAX_UNIQUE_EVENTS).toBe(20);
    expect(MAX_SLATE_EVENTS).toBe(64);
    expect(MAX_UNIQUE_ENTITIES).toBe(40);
    expect(MAX_ENVELOPE_METADATA_BYTES).toBe(4096);
    expect(SLIM_PAYLOAD_VERSION).toBe('slim-v1');
    expect(SEED_MANIFEST_VERSION).toBe('v2-seed');
    expect(CONTRACT_VERSION).toBe(1);
    expect(SCORECARD_ROW_ID.test('R1')).toBe(true);
    expect(WIRE_CONTRACT_DRIFT).toEqual({
      hardCap: 4096,
      clientBound: 3072,
      safe: 2800,
      slimSwarmRequestOmits: ['asOf', 'purpose', 'snapshotRefs']
    });
  });

  it('keeps the optional per-pick signals additive and JSON-safe', () => {
    const pick: VerdictV1Pick = {
      row: 'R1',
      eventId: 'evt-1',
      side: 'home',
      market: 'h2h',
      line: null,
      ensembleProb: 0.61,
      ci95: [0.55, 0.67],
      seatVotes: [{ seat: 'quant', prob: 0.62, weight: 1 }],
      alignedPillars: 3,
      proposingSeats: ['quant', 'market']
    };
    const verdict: VerdictV1 = {
      picks: [pick],
      vetoedLegs: [],
      criticApproved: true,
      wageringPass: true,
      contractVersion: CONTRACT_VERSION
    };
    const roundTrip = JSON.parse(JSON.stringify(verdict)) as VerdictV1;
    expect(roundTrip.picks[0]).toEqual(pick);

    // The old shape still compiles: all new fields are optional.
    const legacy: VerdictV1Pick = { row: null, eventId: null, side: null, market: null, line: null };
    expect(legacy).toEqual({ row: null, eventId: null, side: null, market: null, line: null });
  });

  it('validates fixtures/wire_contract_20_game_sample.json against slim-v1 and historyScope', () => {
    const samplePath = path.resolve(process.cwd(), 'fixtures/wire_contract_20_game_sample.json');
    const sample = JSON.parse(fs.readFileSync(samplePath, 'utf8'));

    expect(isSlimSwarmRequest(sample)).toBe(true);
    expect(validateSlimSwarmRequest(sample)).toBeNull();
    expect(sample.eventIds).toHaveLength(20);

    const scopeRes = resolveTrustedRetrievalScope({ body: sample, callerAppId: 'duelodds' });
    expect(scopeRes.ok).toBe(true);
    if (scopeRes.ok) {
      expect(scopeRes.scope.eventIds).toHaveLength(20);
      expect(scopeRes.scope.snapshotRefs).toHaveLength(3);
    }
  });
});
