/**
 * get_historical_lessons tool.
 *
 * Split out of tools/dueloddsRpcTools.ts; reads the shared Supabase lessons table.
 */
import type { SwarmTool } from '../types.ts';
import { resolveSupabaseServiceConfig } from './rpcClient.ts';

/**
 * Tool 6: get_historical_lessons
 * Parameters: sport: string, market_type: string, tags?: string[]
 * Reads reasoning lessons from the shared Supabase lessons table. The live
 * reasoning lessons are sport-level and have a null market_type, so the query
 * includes both an exact market match and the null market.
 */
export const getHistoricalLessonsTool: SwarmTool = {
  name: 'get_historical_lessons',
  description: 'Pulls historical lessons and blind spots for a sport/market.',
  parameters: {
    sport: {
      type: 'string',
      description: 'Sport key (e.g. "nfl", "nba")',
      required: true
    },
    market_type: {
      type: 'string',
      description: 'Market type (e.g. "spread", "total")',
      required: true
    },
    tags: {
      type: 'array',
      description: 'Optional tags'
    }
  },
  execute: async (args: Record<string, any>, context?: {
    fetchFn?: typeof fetch;
    env?: Record<string, string | undefined>;
  }) => {
    if (!args || typeof args.sport !== 'string' || !args.sport.trim()) {
      return {
        success: false,
        error: 'invalid_sport',
        message: 'Missing or empty sport parameter.',
        summary: 'Error: Missing or empty sport parameter.'
      };
    }
    if (typeof args.market_type !== 'string' || !args.market_type.trim()) {
      return {
        success: false,
        error: 'invalid_market_type',
        message: 'Missing or empty market_type parameter.',
        summary: 'Error: Missing or empty market_type parameter.'
      };
    }
    if (args.tags !== undefined && (!Array.isArray(args.tags) || !args.tags.every((t: any) => typeof t === 'string'))) {
      return {
        success: false,
        error: 'invalid_tags',
        message: "Parameter 'tags' must be an array of strings.",
        summary: "Error: Invalid tags parameter (must be an array of strings)."
      };
    }

    const sport = args.sport.trim().toLowerCase();
    const marketType = args.market_type.trim().toLowerCase();
    const tags = Array.isArray(args.tags) ? args.tags.map((t: string) => t.trim().toLowerCase()) : [];
    const env = context?.env || (typeof process !== 'undefined' ? process.env : {});
    const fetchFn = context?.fetchFn || globalThis.fetch;
    const failure = (code: string, message: string) => ({
      success: false,
      error: code,
      message,
      summary: `Error: ${message}`
    });

    let lessons: Array<{ id?: string; content?: string; lesson?: string; rule?: string }> = [];
    let source: 'supabase' | 'none' = 'none';

    // The lessons RLS policies are per-user; this tool runs on the swarm server.
    // Read with the service key so the shared learning history is available.
    const cfg = resolveSupabaseServiceConfig(env);
    if (!cfg) {
      return failure(
        'supabase_not_configured',
        'Supabase service credentials are missing. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to read historical lessons.'
      );
    }

    try {
      const queryParams = new URLSearchParams({
        rule_type: 'eq.reasoning_lesson',
        sport: `eq.${sport}`,
        or: `(market_type.eq.${marketType},market_type.is.null)`,
        select: 'id,sport,market_type,rule_type,content,lesson,tags',
        limit: '5'
      });
      if (tags.length > 0) {
        queryParams.set('tags', `ov.{${tags.join(',')}}`);
      }

      const res = await fetchFn(`${cfg.supabaseUrl}/rest/v1/lessons?${queryParams.toString()}`, {
        method: 'GET',
        headers: {
          apikey: cfg.key,
          Authorization: `Bearer ${cfg.key}`,
          Accept: 'application/json'
        }
      });
      if (!res.ok) {
        return failure('supabase_read_failed', `Supabase lessons read failed [${res.status}].`);
      }

      let rows: unknown;
      try {
        rows = await res.json();
      } catch {
        return failure('supabase_read_failed', 'Supabase lessons read failed: invalid JSON response.');
      }
      if (!Array.isArray(rows)) {
        return failure('supabase_read_failed', 'Supabase lessons read failed: unexpected response shape.');
      }
      if (rows.length > 0) {
        lessons = rows.slice(0, 5).map((r: any) => ({
          id: String(r.id),
          content: r.lesson || r.content || r.rule || 'Historical lesson',
          lesson: r.lesson ?? r.content,
          rule: r.rule
        }));
        source = 'supabase';
      }
    } catch (error: any) {
      const detail = error?.message || String(error);
      return failure('supabase_read_failed', `Supabase lessons read failed: ${detail}`);
    }

    const lessonLines = lessons.map(l => `- [${l.id || 'lesson'}]: ${l.content || l.lesson || l.rule || 'lesson'}`);
    const summary = [
      `[HISTORICAL LESSONS: ${sport} | ${marketType}]`,
      lessonLines.length > 0 ? lessonLines.join('\n') : `No historical lessons found for ${sport} / ${marketType}.`
    ].join('\n');

    return {
      success: true,
      sport,
      market_type: marketType,
      source,
      count: lessons.length,
      lessons,
      summary
    };
  }
};
