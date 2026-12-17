/**
 * get_historical_lessons tool.
 *
 * Split out of tools/dueloddsRpcTools.ts; reads the shared Supabase lessons table.
 */
import type { SwarmTool } from '../types.ts';
import { resolveSupabaseServiceConfig } from './rpcClient.ts';
import { sanitizeStaleRowReferences } from '../../contract/wireContract.ts';

/**
 * Tool 6: get_historical_lessons
 * Parameters: sport: string, market_type: string, tags?: string[]
 * Reads reasoning lessons and routing rules from the shared Supabase lessons
 * table. The live lessons are sport-level and many have a null market_type, so
 * the query includes both an exact market match and the null market. It also
 * includes cross-sport BATCH rules and legacy rows with a null rule_type. Tags
 * are a preference, not a hard filter: the table's tags are sparse, and a tag
 * miss must not hide the live lessons.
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
      description: 'Optional tags; lessons with these tags rank higher'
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

    let lessons: Array<{
      id?: string;
      rule_type?: string;
      content?: string;
      lesson?: string;
      rule?: string;
      tags?: string[];
    }> = [];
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

    const readLessons = async (ruleType: 'routing_rule' | 'reasoning_lesson' | null, limit: number): Promise<any[]> => {
      const queryParams = new URLSearchParams({
        sport: `in.(${sport},BATCH)`,
        or: `(market_type.eq.${marketType},market_type.is.null,market_type.eq.batch)`,
        select: 'id,sport,market_type,rule_type,content,lesson,rule,tags',
        order: 'date.desc',
        limit: String(limit)
      });
      queryParams.set('rule_type', ruleType ? `eq.${ruleType}` : 'is.null');

      const res = await fetchFn(`${cfg.supabaseUrl}/rest/v1/lessons?${queryParams.toString()}`, {
        method: 'GET',
        headers: {
          apikey: cfg.key,
          Authorization: `Bearer ${cfg.key}`,
          Accept: 'application/json'
        }
      });
      if (!res.ok) {
        throw new Error(`Supabase lessons read failed [${res.status}].`);
      }

      let rows: unknown;
      try {
        rows = await res.json();
      } catch {
        throw new Error('Supabase lessons read failed: invalid JSON response.');
      }
      if (!Array.isArray(rows)) {
        throw new Error('Supabase lessons read failed: unexpected response shape.');
      }
      return rows;
    };

    const tagSet = new Set(tags);
    const taggedFirst = (rows: any[]): any[] =>
      rows
        .map((row, index) => ({
          row,
          index,
          rank: Array.isArray(row.tags) && row.tags.some((t: any) => tagSet.has(String(t).trim().toLowerCase())) ? 1 : 0
        }))
        .sort((a, b) => b.rank - a.rank || a.index - b.index)
        .map((entry) => entry.row);

    try {
      // Routing rules are the actionable output for the triage planner. Keep
      // them ahead of reasoning lessons, then prefer rows whose tags match.
      const routingRows = taggedFirst(await readLessons('routing_rule', 5));
      const legacyRows = taggedFirst(await readLessons(null, 10));
      const reasoningRows = taggedFirst(await readLessons('reasoning_lesson', 20));
      const seen = new Set<string>();
      const rows = [...routingRows, ...legacyRows, ...reasoningRows].filter((row) => {
        const id = String(row?.id ?? '');
        if (!id || seen.has(id)) return false;
        seen.add(id);
        return true;
      });

      if (rows.length > 0) {
        lessons = rows.slice(0, 5).map((r: any) => {
          const rawLesson = r.lesson ?? r.content;
          const rawRule = r.rule;
          return {
            id: String(r.id),
            rule_type: r.rule_type ? String(r.rule_type) : undefined,
            content: sanitizeStaleRowReferences(String(r.lesson || r.content || r.rule || 'Historical lesson')),
            lesson: typeof rawLesson === 'string' ? sanitizeStaleRowReferences(rawLesson) : rawLesson,
            rule: typeof rawRule === 'string' ? sanitizeStaleRowReferences(rawRule) : rawRule,
            tags: Array.isArray(r.tags) ? r.tags : undefined
          };
        });
        source = 'supabase';
      }
    } catch (error: any) {
      const detail = error?.message || String(error);
      const message = detail.startsWith('Supabase lessons read failed')
        ? detail
        : `Supabase lessons read failed: ${detail}`;
      return failure('supabase_read_failed', message);
    }

    const lessonLines = lessons.map(l => sanitizeStaleRowReferences(`- [${l.id || 'lesson'}]${l.rule_type ? ` (${l.rule_type})` : ''}: ${l.content || l.lesson || l.rule || 'lesson'}`));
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
