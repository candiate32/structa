// UNDERSTAND (offline): a rule-based parser for short site updates in English, Hindi (romanised) and Hinglish.
// It returns the same shape as the Claude parser (see ai.js), so the ACT engine does not care which one ran.
//
// Shape:
// {
//   tower, floor, zone,               // location (null when not mentioned)
//   activity,                         // canonical trade key, see TRADES
//   progress,                         // 0-100
//   workers,                          // head count today
//   remaining: { qty, unit } | null,  // "500 blocks left"
//   expected_finish_days,             // 0 = today, 1 = tomorrow ...
//   issues: [{ type, text, material }],
//   confidence                        // 0-1, how much of the update was understood
// }

export const TRADES = {
  excavation: ['excavation', 'excavating', 'digging', 'khudai'],
  shuttering: ['shuttering', 'formwork', 'centering'],
  slab: ['slab', 'rcc', 'casting', 'concrete', 'concreting', 'dhalai', 'lantern', 'lintel', 'column', 'beam'],
  blockwork: ['blockwork', 'block work', 'blocks', 'block', 'brickwork', 'brick work', 'masonry', 'chinai', 'eent', 'int ka kaam'],
  plaster: ['plaster', 'plastering', 'palastar', 'plastar'],
  electrical: ['electrical', 'conduit', 'wiring', 'bijli'],
  plumbing: ['plumbing', 'piping', 'pipeline', 'drainage'],
  waterproofing: ['waterproofing', 'water proofing', 'wp treatment'],
  tiling: ['tiling', 'tiles', 'tile', 'flooring'],
  painting: ['painting', 'paint', 'putty', 'rangai'],
};

const NUMBER_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5, chhe: 6, chhah: 6, cheh: 6,
  saat: 7, aath: 8, nau: 9, das: 10, barah: 12, pandrah: 15, bees: 20, tees: 30, pachas: 50,
};

const ORDINALS = {
  ground: 0, first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
  pehli: 1, pehla: 1, doosri: 2, dusri: 2, doosra: 2, teesri: 3, tisri: 3, teesra: 3, chauthi: 4, chautha: 4,
  paanchvi: 5, panchvi: 5, chhathi: 6, saatvi: 7, aathvi: 8,
};

const UNITS = {
  blocks: 'nos', block: 'nos', bricks: 'nos', brick: 'nos', nos: 'nos', pcs: 'nos',
  bags: 'bag', bag: 'bag', bori: 'bag',
  cum: 'm3', m3: 'm3', cubic: 'm3',
  sqm: 'm2', m2: 'm2', sqft: 'sqft',
  kg: 'kg', ton: 't', tons: 't', tonne: 't', tonnes: 't', mt: 't',
  rmt: 'rm', running: 'rm', meter: 'm', metre: 'm', meters: 'm', metres: 'm',
};

export const MATERIAL_WORDS = {
  cement: ['cement', 'siment'],
  sand: ['sand', 'reti', 'balu'],
  steel: ['steel', 'rebar', 'saria', 'sariya', 'tmt'],
  blocks: ['blocks', 'block', 'aac'],
  bricks: ['bricks', 'brick', 'eent', 'int'],
  aggregate: ['aggregate', 'gitti', 'kapchi'],
  tiles: ['tiles', 'tile'],
  plaster: ['plaster mix', 'gypsum'],
};

const ISSUE_RULES = [
  { type: 'material', re: /\b(shortage|short of|ran out|run out|out of stock|finished|khatam|nahi hai|nahin hai|kam (hai|pad)|not (arrived|delivered|received)|nahi aaya|nahi aayi|delivery (late|delayed)|need more)\b/i },
  { type: 'safety', re: /\b(accident|injur(y|ed)|fell|fall|chot|unsafe|no helmet|harness|fire|electrocut\w*)\b/i },
  { type: 'quality', re: /\b(crack(s|ed)?|honeycomb\w*|leak(age|ing)?|seepage|rework|defect|misalign\w*|out of plumb)\b/i },
  { type: 'delay', re: /\b(delay(ed)?|late|stopped|halted|ruk gaya|band (hai|tha)|rain|baarish|barish|breakdown|broke down|kharab|not working|absent|strike|no power|power cut|bijli nahi)\b/i },
];

const ZONES = [
  ['east', /\b(east|purab|poorv)\b/i],
  ['west', /\b(west|paschim)\b/i],
  ['north', /\b(north|uttar)\b/i],
  ['south', /\b(south|dakshin)\b/i],
  ['core', /\b(core|lift|staircase|stair)\b/i],
];

function toNumber(token) {
  if (token == null) return null;
  const t = String(token).toLowerCase().replace(/,/g, '');
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
  return NUMBER_WORDS[t] ?? null;
}

const NUM = `\\b(\\d[\\d,]*(?:\\.\\d+)?|${Object.keys(NUMBER_WORDS).join('|')})`;

export function detectTrade(text) {
  const s = ` ${text.toLowerCase()} `;
  let best = null;
  let bestPos = Infinity;
  for (const [trade, words] of Object.entries(TRADES)) {
    for (const w of words) {
      const m = new RegExp(`\\b${w.replace(/ /g, '\\s+')}\\b`, 'i').exec(s);
      // The first trade word mentioned wins; "blocks left" later in the sentence should not
      // override "plastering" mentioned first, so we take the earliest match.
      if (m && m.index < bestPos) {
        best = trade;
        bestPos = m.index;
      }
    }
  }
  return best;
}

export function parseUpdate(input) {
  const text = String(input || '').replace(/\s+/g, ' ').trim();
  const lower = text.toLowerCase();
  const out = {
    tower: null, floor: null, zone: null, activity: null, progress: null, workers: null,
    remaining: null, expected_finish_days: null, issues: [], confidence: 0,
  };
  if (!text) return out;

  // --- tower: "Tower A", "T-A", "tower 2", "A wing"
  let m = /\btower\s*[-:]?\s*([a-z0-9]{1,2})\b/i.exec(text) || /\bt[-\s]?([a-d])\b/i.exec(text) || /\b([a-d])\s*wing\b/i.exec(text);
  if (m) out.tower = m[1].toUpperCase();

  // --- floor: "Floor 4", "4th floor", "4 floor", "fourth floor", "chauthi manzil", "ground floor"
  m = /\bfloor\s*(?:no\.?\s*)?(\d{1,2})\b/i.exec(text)
    || /\b(\d{1,2})\s*(?:st|nd|rd|th)?\s*(?:floor|fl|manzil|mala|maala)\b/i.exec(text)
    || /\bL\s?(\d{1,2})\b/.exec(text);
  if (m) out.floor = Number(m[1]);
  else {
    m = new RegExp(`\\b(${Object.keys(ORDINALS).join('|')})\\s*(floor|manzil|mala)\\b`, 'i').exec(text);
    if (m) out.floor = ORDINALS[m[1].toLowerCase()];
  }

  // --- zone
  for (const [zone, re] of ZONES) if (re.test(text)) { out.zone = zone; break; }

  // --- activity
  out.activity = detectTrade(text);

  // --- progress: "80%", "80 percent", "80 pratishat", "half done", "complete", "ho gaya"
  m = /(\d{1,3}(?:\.\d+)?)\s*(%|percent|per cent|pratishat|takka)/i.exec(text);
  if (m) out.progress = Math.min(100, Number(m[1]));
  else if (/\b(half|aadha|adha)\b/i.test(text)) out.progress = 50;
  else if (/\b(fully complete|completed|100 ?%|finished|done|ho gaya|ho gayi|poora|pura|khatam ho gaya)\b/i.test(text)
    && !/\b(finish|complete)\s+(tomorrow|today|kal|aaj|by|in)\b/i.test(text)
    && !ISSUE_RULES[0].re.test(text)) out.progress = 100;

  // --- workers: "six workers", "6 labour", "12 mazdoor", "workers: 8"
  m = new RegExp(`${NUM}\\s*(workers?|labou?rs?|labou?rers?|mazdoor|mistri|men|log|people|helpers?|masons?)\\b`, 'i').exec(text)
    || /\b(?:workers?|labou?r|manpower)\s*[:=-]?\s*(\d{1,3})\b/i.exec(text);
  if (m) out.workers = toNumber(m[1]);

  // --- remaining quantity: "500 blocks left", "around 500 blocks are left", "200 bags baaki", "remaining 40 cum"
  const unitAlt = Object.keys(UNITS).join('|');
  m = new RegExp(`${NUM}\\s*(${unitAlt})\\b[^.;,]{0,25}?\\b(left|remaining|pending|balance|baaki|baki|bache|bacha|bachi)\\b`, 'i').exec(text)
    || new RegExp(`\\b(?:remaining|balance|pending|baaki|baki)\\s*(?:is|hai)?\\s*${NUM}\\s*(${unitAlt})\\b`, 'i').exec(text);
  if (m) out.remaining = { qty: toNumber(m[1]), unit: UNITS[m[2].toLowerCase()], word: m[2].toLowerCase() };

  // --- expected finish
  if (/\b(day after tomorrow|parso|parson)\b/i.test(text)) out.expected_finish_days = 2;
  else if (/\b(tomorrow|kal tak|kal)\b/i.test(text)) out.expected_finish_days = 1;
  else if (/\b(today|aaj|by evening|shaam tak)\b/i.test(text) && /\b(finish|complete|ho jayega|khatam|done)\b/i.test(text)) out.expected_finish_days = 0;
  else {
    m = new RegExp(`\\b(?:in|within|another|aur)\\s*${NUM}\\s*(days?|din)\\b`, 'i').exec(text)
      || new RegExp(`${NUM}\\s*(days?|din)\\s*(?:more|aur|me|mein|lagenge|needed)\\b`, 'i').exec(text);
    if (m) out.expected_finish_days = toNumber(m[1]);
    else if (/\b(next week|agle hafte)\b/i.test(text)) out.expected_finish_days = 7;
  }

  // --- issues (split on sentence boundaries so each issue keeps its own text)
  const sentences = text.split(/(?<=[.!?;])\s+|\s+(?:but|lekin|par|however)\s+/i);
  for (const s of sentences) {
    for (const rule of ISSUE_RULES) {
      if (rule.re.test(s)) {
        let material = null;
        if (rule.type === 'material') {
          for (const [mat, words] of Object.entries(MATERIAL_WORDS)) {
            if (words.some((w) => new RegExp(`\\b${w}\\b`, 'i').test(s))) { material = mat; break; }
          }
        }
        // "finished" alone in a progress sentence is not a shortage
        if (rule.type === 'material' && !material) continue;
        out.issues.push({ type: rule.type, text: s.trim(), material });
        break;
      }
    }
  }

  const found = ['tower', 'floor', 'activity', 'progress'].filter((k) => out[k] != null).length;
  out.confidence = Math.round((found / 4) * 100) / 100;
  if (lower.length < 6) out.confidence = 0;
  return out;
}
