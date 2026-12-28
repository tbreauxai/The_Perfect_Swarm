import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import {
    parseJsonSafe,
    repairJson,
    repairAndValidate,
    guardAnalystResponse,
    guardManagerResponse,
    guardVerificationResult
} from './parser.ts';


describe('parseJsonSafe', () => {
    it('returns the object directly if the input is an object', () => {
        const input = { a: 1, b: 'two' };
        expect(parseJsonSafe(input)).toEqual(input);
    });

    it('returns fallback or empty object if input is not a string or object', () => {
        expect(parseJsonSafe(42)).toEqual({});
        expect(parseJsonSafe(true)).toEqual({});
        expect(parseJsonSafe(null)).toEqual({});
        expect(parseJsonSafe(undefined)).toEqual({});

        expect(parseJsonSafe(42, { fallback: true })).toEqual({ fallback: true });
        expect(parseJsonSafe(null, { default: 'val' })).toEqual({ default: 'val' });
    });

    it('returns fallback or empty object if string is empty or whitespace', () => {
        expect(parseJsonSafe('')).toEqual({});
        expect(parseJsonSafe('   ')).toEqual({});

        expect(parseJsonSafe('', { empty: true })).toEqual({ empty: true });
    });

    it('parses valid JSON string', () => {
        expect(parseJsonSafe('{"hello": "world"}')).toEqual({ hello: 'world' });
        expect(parseJsonSafe('[1, 2, 3]')).toEqual([1, 2, 3]);
        expect(parseJsonSafe('"string"')).toEqual('string');
        expect(parseJsonSafe('42')).toEqual(42);
        expect(parseJsonSafe('true')).toEqual(true);
        expect(parseJsonSafe('null')).toEqual(null);
    });

    it('parses JSON string with extra text around it', () => {
        const input = `
Some text before the json
{
    "key": "value"
}
Some text after the json
        `;
        expect(parseJsonSafe(input)).toEqual({ key: 'value' });
    });

    it('parses JSON inside markdown fences', () => {
        const input = `
\`\`\`json
{
    "status": "success",
    "data": [1, 2]
}
\`\`\`
`;
        expect(parseJsonSafe(input)).toEqual({ status: 'success', data: [1, 2] });
    });

    it('parses JSON string with trailing commas', () => {
        const input = `
        {
            "a": 1,
            "b": 2,
        }
        `;
        expect(parseJsonSafe(input)).toEqual({ a: 1, b: 2 });
    });

    it('parses JSON with unquoted keys', () => {
        const input = `{ name: "John", age: 30 }`;
        expect(parseJsonSafe(input)).toEqual({ name: 'John', age: 30 });
    });

    it('parses JSON with single quotes', () => {
        const input = `{ 'key': 'value', 'number': 42 }`;
        expect(parseJsonSafe(input)).toEqual({ key: 'value', number: 42 });
    });

    it('parses Python literal syntax (True/False/None)', () => {
        const input = `{ "active": True, "payload": None, "deleted": False }`;
        expect(parseJsonSafe(input)).toEqual({ active: true, payload: null, deleted: false });
    });

    it('falls back to fuzzy regex extraction if standard parsing and repairing fail', () => {
        const input = `
summary: this is great
insights:
- a
- b
anomalies: none
        `;
        const result = parseJsonSafe(input);
        expect(result).toHaveProperty('summary', 'this is great');
        expect(result).toHaveProperty('insights', ['a', 'b']);
        expect(result).toHaveProperty('anomalies', []);
    });

    it('returns fallback when everything fails', () => {
        const input = `This is just a random string with no recognizable json or key value pairs`;
        expect(parseJsonSafe(input)).toEqual({});
        expect(parseJsonSafe(input, { failed: true })).toEqual({ failed: true });
    });
});

describe('repairJson', () => {
    it('returns empty object for empty or non-string input', () => {
        expect(repairJson('')).toBe('{}');
        expect(repairJson(null as any)).toBe('{}');
        expect(repairJson(undefined as any)).toBe('{}');
    });

    it('strips reasoning tags and markdown fences', () => {
        const input = `<think>
This is some thinking...
</think>
\`\`\`json
{"a": 1}
\`\`\`
`;
        expect(repairJson(input)).toBe('{"a": 1}');
    });

    it('handles unclosed think tags', () => {
        const input = `<think>
I should return a JSON
{"b": 2}`;
        expect(repairJson(input)).toBe('{"b": 2}');
    });

    it('repairs unquoted keys, python literals, and single quotes', () => {
        const input = `{ name: 'John', active: True, val: None }`;
        expect(repairJson(input)).toBe('{ "name": "John", "active": true, "val": null }');
    });

    it('strips comments', () => {
        const input = `{
            // single line comment
            "a": 1,
            /* multi
               line
               comment */
            "b": 2
        }`;
        expect(repairJson(input).replace(/\s+/g, '')).toBe('{"a":1,"b":2}');
    });

    it('repairs truncated JSON', () => {
        expect(repairJson('{"a": {"b": 1')).toBe('{"a": {"b": 1}}');
        expect(repairJson('{"a": 1, ')).toBe('{"a": 1}');
        expect(repairJson('{"a": "string without en')).toBe('{"a": "string without en"}');
        expect(repairJson('[{"a": 1}, {"b": 2')).toBe('[{"a": 1}, {"b": 2}]');
        expect(repairJson('{"key":')).toBe('{"key": null}');
    });
});


describe('repairAndValidate', () => {
    const TestSchema = z.object({
        name: z.string(),
        age: z.number(),
        insights: z.array(z.string()).optional(),
        anomalies: z.array(z.string()).optional()
    });

    it('returns success immediately if input satisfies schema', () => {
        const input = { name: 'Alice', age: 25, insights: ['A', 'B'] };
        const result = repairAndValidate(input, TestSchema);
        expect(result.success).toBe(true);
        expect(result.data).toEqual(input);
        expect(result.repaired).toBe(false);
    });

    it('auto-coerces string into array for keys like "insights" and "anomalies"', () => {
        const input = {
            name: 'Bob',
            age: 30,
            insights: '- Insight 1\n- Insight 2\n* Insight 3',
            anomalies: '1. Error A\n2. Error B'
        };
        const result = repairAndValidate(input, TestSchema);
        expect(result.success).toBe(true);
        expect(result.repaired).toBe(true);
        expect(result.data).toEqual({
            name: 'Bob',
            age: 30,
            insights: ['Insight 1', 'Insight 2', 'Insight 3'],
            anomalies: ['Error A', 'Error B']
        });
    });

    it('returns success with fallback factory if auto-coercion fails', () => {
        const input = { name: 'Charlie', age: 'invalid-age' };

        const fallbackFactory = (raw: any, errors: string[]) => ({
            name: raw.name || 'Unknown',
            age: 0,
            insights: [`Fallback generated due to errors: ${errors.join(', ')}`]
        });

        const result = repairAndValidate(input, TestSchema, fallbackFactory);
        expect(result.success).toBe(true);
        expect(result.repaired).toBe(true);
        expect(result.data.name).toBe('Charlie');
        expect(result.data.age).toBe(0);
        expect(result.data.insights?.[0]).toContain('Fallback generated due to errors');
        expect(result.errors).toBeDefined();
        expect(result.errors?.length).toBeGreaterThan(0);
    });

    it('returns failure with errors if coercion fails and no fallback is provided', () => {
        const input = { name: 'Dave', age: 'thirty' };
        const result = repairAndValidate(input, TestSchema);
        expect(result.success).toBe(false);
        expect(result.repaired).toBe(true);
        expect(result.data).toEqual({ name: 'Dave', age: 'thirty' });
        expect(result.errors).toBeDefined();
        expect(result.errors?.length).toBeGreaterThan(0);
    });

    it('properly copies input if it is an array before coercion', () => {
        const ArraySchema = z.array(z.string());
        const input = ['A', 'B'];
        const result = repairAndValidate(input, { safeParse: ArraySchema.safeParse });
        expect(result.success).toBe(true);
        expect(result.repaired).toBe(false);
        expect(result.data).toEqual(['A', 'B']);

        const invalidInput = [1, 2];
        const resultFail = repairAndValidate(invalidInput, { safeParse: ArraySchema.safeParse });
        expect(resultFail.success).toBe(false);
        expect(resultFail.repaired).toBe(true);
        expect(resultFail.data).toEqual([1, 2]);
    });

    it('handles coercion for keys ending in "s"', () => {
        const ItemsSchema = z.object({ items: z.array(z.string()) });
        const input = { items: 'item1\nitem2\nitem3' };
        const result = repairAndValidate(input, ItemsSchema);
        expect(result.success).toBe(true);
        expect(result.repaired).toBe(true);
        expect(result.data).toEqual({ items: ['item1', 'item2', 'item3'] });
    });
});

describe('guardAnalystResponse', () => {
    it('parses a standard valid response', () => {
        const input = {
            insights: ['A', 'B'],
            anomalies: ['C'],
            summary: 'Good'
        };
        const result = guardAnalystResponse(input);
        expect(result).toEqual(input);
    });

    it('coerces strings into arrays', () => {
        const input = {
            insights: 'Just one insight',
            anomalies: 'Just one anomaly'
        };
        const result = guardAnalystResponse(input);
        expect(result.insights).toEqual(['Just one insight']);
        expect(result.anomalies).toEqual(['Just one anomaly']);
    });

    it('handles empty or missing fields and provides fallbacks', () => {
        const result = guardAnalystResponse({});
        expect(result.insights.length).toBe(1);
        expect(result.insights[0]).toContain('[Analyst]');
        expect(result.anomalies).toEqual([]);
        expect(result.summary).toContain('assessment completed');
    });
});

describe('guardManagerResponse', () => {
    it('returns valid components natively', () => {
        const input = {
            ui_title: 'Title',
            components: [
                {
                    id: '1',
                    type: 'MetricCard',
                    props: { title: 'T', value: 'V', trend: 'up' }
                }
            ]
        };
        const result = guardManagerResponse(input);
        expect(result.ui_title).toBe('Title');
        expect(result.components[0]?.type).toBe('MetricCard');
    });

    it('salvages poorly formatted components', () => {
        const input = {
            components: [
                {
                    type: 'MetricCard',
                    props: { title: 'T', value: 'V' } // missing id and trend
                }
            ]
        };
        const result = guardManagerResponse(input);
        expect(result.components.length).toBe(1);
        expect(result.components[0]?.type).toBe('MetricCard');
        expect(result.components[0]?.id).toBe('metric-0');
    });

    it('preserves winProbability values and aliases for the lock gate', () => {
        expect(guardManagerResponse({ ui_title: 'T', components: [], winProbability: 0.62 }).winProbability).toBe(0.62);
        expect(guardManagerResponse({ ui_title: 'T', components: [], winProbability: 1.5 }).winProbability).toBe(1.5);
        expect(guardManagerResponse({ ui_title: 'T', components: [], win_probability: 0.58 }).winProbability).toBe(0.58);
        expect(guardManagerResponse({ ui_title: 'T', components: [] }).winProbability).toBeNull();
    });

    it('preserves summary field when provided in native valid payload', () => {
        const input = {
            ui_title: 'Executive Title',
            summary: 'Bottom-line call: proceed with Option B. Quant and Market disagreed on volatility.',
            components: [
                {
                    id: 'c1',
                    type: 'MetricCard',
                    props: { title: 'Win Rate', value: '64.2%' }
                }
            ]
        };
        const result = guardManagerResponse(input);
        expect(result.ui_title).toBe('Executive Title');
        expect(result.summary).toBe('Bottom-line call: proceed with Option B. Quant and Market disagreed on volatility.');
        expect(result.components.length).toBe(1);
    });

    it('preserves summary field in salvage fallback mode', () => {
        const input = {
            summary: 'Salvaged summary: arbitrage resolved.',
            insights: ['Key insight message']
        };
        const result = guardManagerResponse(input);
        expect(result.summary).toBe('Salvaged summary: arbitrage resolved.');
        expect(result.components.length).toBe(1);
        expect(result.components[0]?.type).toBe('InsightList');
    });
});

describe('guardVerificationResult', () => {
    it('extracts from valid objects directly', () => {
        expect(guardVerificationResult({ pass: true, feedback: 'ok' })).toEqual({ pass: true, feedback: 'ok' });
        expect(guardVerificationResult({ passed: false, feedback: 'bad' })).toEqual({ pass: false, feedback: 'bad' });
        expect(guardVerificationResult({ approved: true })).toEqual({ pass: true, feedback: '' });
    });

    it('parses JSON strings', () => {
        expect(guardVerificationResult('{"pass": true, "feedback": "good"}')).toEqual({ pass: true, feedback: 'good' });
    });

    it('uses text heuristics', () => {
        expect(guardVerificationResult('The test VERIFICATION PASSED easily.')).toEqual({ pass: true, feedback: 'The test VERIFICATION PASSED easily.' });
        expect(guardVerificationResult('This CRITIQUE FAILED miserably.')).toEqual({ pass: false, feedback: 'This CRITIQUE FAILED miserably.', parseFailed: false });
    });

    it('falls back to false for ambiguous strings', () => {
        const result = guardVerificationResult('I am not sure what to say about this.');
        expect(result.pass).toBe(false);
        expect(result.feedback).toContain('Ambiguous critic output could not be verified');

    });

    it('sets _repaired: true when guardAnalystResponse repairs conversational or malformed JSON without retry', () => {
        const malformed = 'Here is the analysis:\n```json\n{"insights": ["High CPU on node 1"], "summary": "Degraded state"';
        const result = guardAnalystResponse(malformed);
        expect(result._repaired).toBe(true);
        expect(result.insights).toEqual(['High CPU on node 1']);
        expect(result.summary).toBe('Degraded state');
    });

    it('sets _repaired: true when guardManagerResponse repairs truncated or unescaped JSON without retry', () => {
        const malformed = 'Here is your dashboard:\n{"ui_title": "System Status", "components": [{"id": "c1", "type": "MetricCard", "props": {"title": "CPU", "value": "99%"}}';
        const result = guardManagerResponse(malformed);
        expect(result._repaired).toBe(true);
        expect(result.ui_title).toBe('System Status');
        expect(result.components[0]?.type).toBe('MetricCard');
    });

    it('wraps a bare Manager JSON array as picks before validation', () => {
        const picks = [
            { row: 'R12', side: 'Home', reason: 'line value' },
            { row: 'R40', side: 'Away', reason: 'steam move' },
        ];
        for (const input of [JSON.stringify(picks), picks]) {
            const result = guardManagerResponse(input);
            expect(result._repaired).toBe(true);
            expect(result.picks).toHaveLength(2);
            expect(result.ui_title).toBeTruthy();
            expect(result.components.length).toBeGreaterThan(0);
        }
    });

    it('handles minified keys in guardAnalystResponse and inverts them with _repaired: true', () => {
        const minifiedJson = JSON.stringify({
            ins: ['Key minified insight'],
            ano: ['Memory leak detected'],
            sum: 'All systems monitored'
        });
        const result = guardAnalystResponse(minifiedJson);
        expect(result._repaired).toBe(true);
        expect(result.insights).toEqual(['Key minified insight']);
        expect(result.anomalies).toEqual(['Memory leak detected']);
        expect(result.summary).toBe('All systems monitored');
    });
});
