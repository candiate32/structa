// UNDERSTAND (Claude): optional. Used only when ANTHROPIC_API_KEY is set (or STRUCTA_AI=claude with an
// `ant auth login` profile). Any failure falls back to the offline parser, so the app never depends on it.
import Anthropic from '@anthropic-ai/sdk';
import { TRADES } from './parser.js';

const MODEL = process.env.STRUCTA_MODEL || 'claude-opus-5-5';

export function claudeEnabled() {
  if (process.env.STRUCTA_AI === 'off') return false;
  return Boolean(process.env.ANTHROPIC_API_KEY || process.env.STRUCTA_AI === 'claude');
}

let client = null;
function getClient() {
  if (!client) client = new Anthropic();
  return client;
}

const nullable = (type) => ({ anyOf: [{ type }, { type: 'null' }] });
const nullableEnum = (values) => ({ anyOf: [{ type: 'string', enum: values }, { type: 'null' }] });

// Same shape as parser.js returns. Structured outputs guarantee Claude's JSON matches it.
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['tower', 'floor', 'zone', 'activity', 'progress', 'workers', 'remaining', 'expected_finish_days', 'issues', 'confidence'],
  properties: {
    tower: nullable('string'),
    floor: nullable('integer'),
    zone: nullableEnum(['east', 'west', 'north', 'south', 'core']),
    activity: nullableEnum(Object.keys(TRADES)),
    progress: nullable('number'),
    workers: nullable('integer'),
    remaining: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: ['qty', 'unit', 'word'],
          properties: { qty: { type: 'number' }, unit: { type: 'string' }, word: { type: 'string' } },
        },
      ],
    },
    expected_finish_days: nullable('integer'),
    issues: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'text', 'material'],
        properties: {
          type: { type: 'string', enum: ['material', 'delay', 'safety', 'quality'] },
          text: { type: 'string' },
          material: nullableEnum(['cement', 'sand', 'steel', 'blocks', 'bricks', 'aggregate', 'tiles', 'plaster']),
        },
      },
    },
    confidence: { type: 'number' },
  },
};

const SYSTEM = `You read short construction-site updates from Indian site engineers and supervisors and extract structured data.
Updates may be in English, romanised Hindi, Hinglish or a mix, and are often informal or voice-transcribed.

Rules:
- tower: the tower/wing letter or number as written, upper-case (e.g. "A"). null if not stated.
- floor: integer floor number; ground floor is 0. null if not stated.
- zone: east/west/north/south/core if a side, wing or core area is named, else null.
- activity: the trade being reported, mapped to one of the allowed keys. "chinai"/brickwork/blockwork -> blockwork, "dhalai"/casting/RCC -> slab.
- progress: percent complete of that activity at that location (0-100). "done"/"ho gaya" -> 100, "half"/"aadha" -> 50. null if not stated.
- workers: head count on that activity today. null if not stated.
- remaining: quantity of work or material still left, as stated ("500 blocks left" -> {qty: 500, unit: "nos", word: "blocks"}). Units: nos, bag, m3, m2, kg, t, rm. null if not stated.
- expected_finish_days: days from today until they expect to finish (today 0, tomorrow/kal 1, parso 2). null if not stated.
- issues: every problem mentioned: material shortages (with the material), delays and their causes, safety incidents, quality defects. Keep each issue's text short, in the original wording.
- confidence: 0-1, how sure you are the update was understood.
Never invent values that are not in the message.`;

/**
 * Parse an update with Claude. Returns { parsed, model } or null when Claude is off or fails.
 * @param {string} text
 * @param {{ towers: string[], floors: number[], activities: string[] }} context known names for this project
 */
export async function parseWithClaude(text, context) {
  if (!claudeEnabled()) return null;
  try {
    const response = await getClient().beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: SYSTEM,
      output_config: {
        effort: 'low',
        format: { type: 'json_schema', schema: SCHEMA },
      },
      messages: [
        {
          role: 'user',
          content: `Project context: towers ${context.towers.join(', ') || 'unknown'}; floors ${context.floors.join(', ') || 'unknown'}; scheduled activities include ${context.activities.join(', ') || 'unknown'}.\n\nSite update:\n${text}`,
        },
      ],
    });

    if (response.stop_reason === 'refusal') {
      console.warn('[ai] Claude declined to parse this update; using the offline parser.');
      return null;
    }
    const block = response.content.find((b) => b.type === 'text');
    if (!block) return null;
    const parsed = JSON.parse(block.text);
    return { parsed: sanitize(parsed), model: response.model };
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) console.warn('[ai] Claude credentials rejected; using the offline parser.');
    else if (err instanceof Anthropic.RateLimitError) console.warn('[ai] Claude rate limited; using the offline parser.');
    else if (err instanceof Anthropic.APIConnectionError) console.warn('[ai] Could not reach Claude; using the offline parser.');
    else if (err instanceof Anthropic.APIError) console.warn(`[ai] Claude API error ${err.status}; using the offline parser.`);
    else console.warn('[ai] Claude parse failed; using the offline parser:', err.message);
    return null;
  }
}

// Belt and braces: clamp values even though the schema already constrains types.
function sanitize(p) {
  const num = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : null);
  return {
    tower: typeof p.tower === 'string' && p.tower.trim() ? p.tower.trim().toUpperCase() : null,
    floor: Number.isInteger(p.floor) ? p.floor : null,
    zone: p.zone ?? null,
    activity: p.activity && TRADES[p.activity] ? p.activity : null,
    progress: num(p.progress, 0, 100),
    workers: Number.isInteger(p.workers) && p.workers >= 0 ? p.workers : null,
    remaining: p.remaining && typeof p.remaining.qty === 'number' ? p.remaining : null,
    expected_finish_days: Number.isInteger(p.expected_finish_days) && p.expected_finish_days >= 0 ? p.expected_finish_days : null,
    issues: Array.isArray(p.issues) ? p.issues.slice(0, 10) : [],
    confidence: num(p.confidence, 0, 1) ?? 0.5,
  };
}
