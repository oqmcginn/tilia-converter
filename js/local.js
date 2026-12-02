// A local open-weight model (run by Ollama on the user's own computer) as a second opinion on
// fields where the rule-based extraction found several candidates. It never invents values: it
// picks among the candidates (or from Neotoma's vocabulary) and must quote the sentence that
// supports its pick; picks whose quote is not found in the paper are discarded.
// Nothing leaves the user's computer: requests go to Ollama on 127.0.0.1.

import { addCandidate } from './record.js';
import { DEPOSITIONAL_ENVIRONMENTS } from './lookups.js';

export const OLLAMA_URL = 'http://127.0.0.1:11434';
export const DEFAULT_LOCAL_MODEL = 'qwen3:8b';
const TAG = '◆ Local model';

// what each field means, in the terms an expert converter uses
const FIELDS = {
  'site.SiteName': 'the name of the site where the samples in this dataset were collected (the lake, bog, cave, core site or excavation) — the study site itself, not a region, a figure label, a nearby town or another site mentioned for comparison',
  'collectionUnit.CollectionDate': 'the date the core or samples were collected in the field — not the publication date, a radiocarbon date, a calibration period, a climate-normals period or a historical event',
  'collectionUnit.CollectionName': 'the identifier of the core, section or excavation unit the data come from (e.g. "LM1A", "AMD0509-20")',
  'collectionUnit.CollectionType': 'how the material was collected (core, section, excavation, …)',
  'collectionUnit.WaterDepth': 'the water depth (in metres) at the coring location of the study site',
  'site.Altitude': 'the elevation (in metres above sea level) of the study site',
  'dataset.DatasetType': 'the kind of data in this dataset (pollen, vertebrate fauna, charcoal, geochemistry, …)',
  'site.coords': 'the latitude/longitude of the study site or coring location (not of a regional feature, a weather station or another site)',
};
// vocabulary for depositional environment: Neotoma terms seen in the lab's hand-made files
// fields where the model may name a value the rules missed (it must appear word for word in the paper)
// (core names were tried too: 5 found in 70 papers, not worth a question on every paper)
const OPEN_FIELDS = new Set(['site.SiteName']);
const DEPENV = [...new Set([...DEPOSITIONAL_ENVIRONMENTS, 'Bay', 'Tectonic Origin Lake', 'Sinkhole', 'River Terrace', 'Permafrost', 'Glacial', 'Cave Dung Deposit', 'Archaeological Rock Shelter', 'Marine Wave-cut Platform'])];

export async function listLocalModels(base = OLLAMA_URL) {
  const r = await fetch(`${base}/api/tags`);
  if (!r.ok) throw new Error(`Ollama answered ${r.status}`);
  return ((await r.json()).models || []).map((m) => m.name);
}

// compare text loosely: quote marks, primes and degree-sign variants ("34 ◦ 52 ′" vs "34° 52′") and spacing
const squash = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[‐-―−]/g, '-').replace(/[“”"’‘'′″´`]/g, '')
  .replace(/\s*[°º˚◦֯]\s*/g, '°').replace(/\s+/g, ' ').trim();

// the model's quote must really be in the paper (allowing for whitespace, quotes and hyphen styles)
export function quoteFound(quote, text) {
  const q = squash(quote).replace(/^[.…\s]+|[.…\s]+$/g, '');
  if (q.length < 8) return false;
  const t = squash(text);
  if (t.includes(q)) return true;
  // long quotes are often trimmed or rejoined across a line break: accept when most of it matches
  const words = q.split(' ');
  if (words.length < 8) return false;
  const chunks = [words.slice(0, Math.ceil(words.length / 2)).join(' '), words.slice(Math.floor(words.length / 2)).join(' ')];
  return chunks.some((c) => c.length >= 25 && t.includes(c));
}

// passages around where each candidate value appears, so the model sees its context
function contextFor(values, text, max = 5000) {
  const out = [];
  const seen = new Set();
  for (const v of values) {
    const needle = String(v).toLowerCase();
    if (needle.length < 2) continue;
    let from = 0;
    for (let n = 0; n < 2; n++) {
      const i = text.toLowerCase().indexOf(needle, from);
      if (i < 0) break;
      const a = Math.max(0, i - 260), b = Math.min(text.length, i + needle.length + 260);
      const key = Math.floor(a / 200);
      if (!seen.has(key)) { seen.add(key); out.push(text.slice(a, b).replace(/\s+/g, ' ')); }
      from = i + needle.length;
    }
  }
  return out.join('\n…\n').slice(0, max);
}

// one question; a failed answer (e.g. the model looping) skips that question, not the rest
async function ask(base, model, system, user, schema) {
  try { return await askOnce(base, model, system, user, schema); } catch (e) {
    if (/Failed to fetch|NetworkError/i.test(e.message)) throw e; // Ollama not reachable: stop
    return { error: e.message };
  }
}

async function askOnce(base, model, system, user, schema) {
  const r = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model, stream: false, think: false, format: schema,
      options: { temperature: 0, num_ctx: 8192, num_predict: 400, repeat_penalty: 1.1 },
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    }),
  });
  if (!r.ok) throw new Error(`Ollama answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const msg = (await r.json()).message?.content || '{}';
  try { return JSON.parse(msg); } catch { return {}; }
}

// Worked examples are invented (not from the test papers) so the benchmark stays honest.
const SYSTEM = `You check values that a rule-based program extracted from a paleoecology publication for the Neotoma Paleoecology Database. The options are in random order; none is preferred. Use only the text provided. Copy the supporting quote exactly as it appears in the text (a sentence or clause, under 40 words); the quote must contain the value you choose. If none of the options is supported, answer -1.

Example 1. Field: the study site. Options: 0. Lake Superior  1. Lake Tasiq  2. Thunder Bay. Text: "We cored Lake Tasiq, a small lake 40 km north of Lake Superior, in 2011. Modern pollen from Thunder Bay is used for comparison." Answer: 1, quote "We cored Lake Tasiq, a small lake 40 km north of Lake Superior".
Example 2. Field: the date the core was collected. Options: 0. 1998  1. 2014  2. 1850. Text: "Land clearance began after 1850. Climate normals for 1981-2010 were used. The core was retrieved in March 2014." Answer: 1, quote "The core was retrieved in March 2014".
Example 3. Field: the study site. Options: 0. Daisy Cave  1. Mesa Verde. Text: "Fossils from Painted Rock Shelter are compared with those from Daisy Cave." Answer: -1, other "Painted Rock Shelter" (the study site is not an option, but the text names it).`;

const SITE_SYSTEM = 'You read paleoecology papers for the Neotoma Paleoecology Database. Name the site where this paper\'s own fossil or sediment samples come from (the lake, cave, bog, excavation or locality), exactly as written in the text — not a region, and not a site mentioned for comparison. Give a short quote from the text that contains the name.';

// a core or sample code is not a site name ("AMD0509-20"); short site codes like "K1" or "GaI" are fine
// a region is not a site: "East-central Vancouver Island", "Central Canadian Arctic Archipelago",
// "lake basins of the volcanic highlands in central Mexico" (all wrong answers in the benchmark)
const looksLikeRegion = (name) => /^[^A-ZÀ-Ý0-9]/.test(name) || /\b(north|south|east|west)-?central\b|\b(northern|southern|eastern|western|central)\b|\bregion\b/i.test(name);

function looksLikeCoreId(name, state) {
  const cores = (state.candidates['collectionUnit.CollectionName'] || []).map((c) => squash(c.value));
  return cores.includes(squash(name)) || (/[A-Za-z]{2,}/.test(name) && /\d{3,}/.test(name) && !/\s/.test(name.trim()));
}

// "Tocuila Mammoth site" → "Tocuila", "Ziegler Reservoir fossil site" → "Ziegler Reservoir" (when still in the text)
function trimSiteName(name, text) {
  const t = name.replace(/\s+(?:(?:fossil|mammoth|archaeological|paleontological|type|study|coring)\s+)?(?:site|locality)$/i, '').trim();
  return t !== name && t.length >= 3 && squash(text).includes(squash(t)) ? t : name;
}

// the parts of a paper that name the study site: title and abstract, and the site/setting section
function overview(text, max = 3500) {
  const head = text.slice(0, 2200);
  const m = text.match(/\n\s*(?:\d+(?:\.\d+)*\.?\s*)?(study (?:site|area|region)s?|site descriptions?|(?:regional |geographic(?:al)? )?setting|materials and methods|methods)\b/i);
  const sec = m ? text.slice(m.index, m.index + 1800) : '';
  return (head + (sec ? '\n…\n' + sec : '')).replace(/[ \t]+/g, ' ').slice(0, max);
}

// same order every run (for repeatable benchmarks) but unrelated to the rules' ranking
function shuffled(options, seed) {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return options.map((o, i) => ({ o, k: Math.imul(h ^ (i + 1), 2654435761) >>> 0 })).sort((a, b) => a.k - b.k).map((x) => x.o);
}

// the quote has to mention the chosen value itself, not just any true sentence
export function quoteNamesValue(quote, path, option) {
  const q = squash(quote);
  if (path === 'site.coords') return q.includes(String(Math.trunc(Math.abs(option.lat))));
  const v = squash(option.value);
  if (/CollectionDate/.test(path)) return q.includes(v.slice(0, 4));
  if (/Altitude|WaterDepth/.test(path)) return q.includes(String(Math.round(Number(option.value))));
  // names: the distinctive words of the value ("lake" alone doesn't count)
  const words = v.split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !/^(lake|lago|lac|laguna|pond|the|site|cave|core|river|creek|bay)$/.test(w));
  return (words.length ? words : [v]).every((w) => q.includes(w));
}

// The questions to ask for this record: fields with two or more candidates the user hasn't set.
export function questionsFor(state) {
  const qs = [];
  for (const path of Object.keys(FIELDS)) {
    if (path === 'site.coords') continue;
    const cands = (state.candidates[path] || []).filter((c) => !c.local);
    // names are asked even with one candidate: the right one is often not among them
    const open = OPEN_FIELDS.has(path);
    if (state.edited[path] || cands.length < (open ? 0 : 2)) continue;
    qs.push({ path, options: cands.slice(0, 6).map((c) => ({ value: c.value, snippet: c.snippet || '' })) });
  }
  const alt = state.altCoords || [];
  if (alt.length >= 2 && !state.edited['site.LatNorth']) qs.push({ path: 'site.coords', options: alt.slice(0, 6).map((c) => ({ value: `${c.lat}, ${c.lon}`, lat: c.lat, lon: c.lon, snippet: c.raw || '', index: c.index })) });
  if (!state.edited['collectionUnit.DepositionalEnvironment']) qs.push({ path: 'collectionUnit.DepositionalEnvironment', vocab: true });
  return qs;
}

// Ask the local model about each question and add its verified picks to the record.
// Returns [{path, value, quote, reason, verified}] for display and evaluation.
export async function checkWithLocalModel(state, text, { base = OLLAMA_URL, model = DEFAULT_LOCAL_MODEL, onProgress = () => {} } = {}) {
  const results = [];
  const site = state.values['site.SiteName'] || '';
  const qs = questionsFor(state);
  const over = overview(text);
  for (const [n, q] of qs.entries()) {
    onProgress(`${n + 1}/${qs.length}: ${q.path.split('.').pop()}`);
    let out, value;
    if (q.path === 'site.SiteName') {
      // asked openly, with no list: in testing an 8B model stuck to a list's wrong names (0/6 right)
      // but named the study site itself correctly in 4/6; the name must be printed in the paper
      out = await ask(base, model, SITE_SYSTEM, `Title, abstract and site description:\n${over}`,
        { type: 'object', properties: { site: { type: 'string' }, quote: { type: 'string' }, reason: { type: 'string' } }, required: ['site', 'quote'] });
      const name = trimSiteName(String(out.site || '').replace(/\s+/g, ' ').trim(), text);
      value = name.length >= 2 && name.length <= 80 && squash(text).includes(squash(name)) && !looksLikeCoreId(name, state) && !looksLikeRegion(name) ? { value: name, proposed: !q.options.some((o) => squash(o.value) === squash(name)) } : null;
    } else if (q.vocab) {
      const ctx = contextFor([site, 'lake', 'bog', 'cave', 'core', 'site', 'deposit', 'marsh', 'excavat'].filter(Boolean), text, 4500);
      out = await ask(base, model, SYSTEM,
        `Study site: ${site || '(unknown)'}\nQuestion: which depositional environment best describes where this dataset's samples were deposited at the study site?\nChoose one of: ${DEPENV.join('; ')}.\nAnswer "unknown" if the text does not say.\n\nText:\n${ctx}`,
        { type: 'object', properties: { value: { type: 'string', enum: [...DEPENV, 'unknown'] }, quote: { type: 'string' }, reason: { type: 'string' } }, required: ['value', 'quote', 'reason'] });
      value = out.value && out.value !== 'unknown' ? out.value : null;
    } else {
      const options = shuffled(q.options, q.path + text.slice(0, 200));
      const opts = options.length ? options.map((o, i) => `${i}. ${o.value}`).join('\n') : '(none found)';
      // coordinates are written many ways ("56◦23.0340 ◦ N"): use the text where each pair was found
      const ctx = q.path === 'site.coords'
        ? q.options.filter((o) => o.index != null).map((o) => text.slice(Math.max(0, o.index - 300), o.index + 200).replace(/\s+/g, ' ')).join('\n…\n').slice(0, 5000)
        : contextFor(options.map((o) => o.value), text, 4500);
      // the site-name question gets no hint of the current guess
      const hint = q.path === 'site.SiteName' || !site ? '' : `Study site: ${site}\n`;
      const open = OPEN_FIELDS.has(q.path);
      const ask2 = open ? 'Which option is correct? Give its number. If the correct value is not an option but is named in the text, answer -1 and write it exactly as printed in "other".' : 'Which option is correct for this field? Give its number.';
      const props = { choice: { type: 'integer', minimum: -1, maximum: q.options.length - 1 }, quote: { type: 'string' }, reason: { type: 'string' } };
      if (open) props.other = { type: 'string' };
      out = await ask(base, model, SYSTEM,
        `${hint}Field: ${FIELDS[q.path]}.\nOptions:\n${opts}\n\n${ask2}\n\nTitle, abstract and site description:\n${over}\n\nPassages mentioning the options:\n${ctx}`,
        { type: 'object', properties: props, required: ['choice', 'quote', 'reason'] });
      value = Number.isInteger(out.choice) && out.choice >= 0 && out.choice < options.length ? options[out.choice] : null;
      // a value the rules missed: accepted only if printed in the paper (checked below with the quote)
      const other = String(out.other || '').replace(/\s+/g, ' ').trim();
      if (!value && open && other.length >= 2 && other.length <= 80 && squash(text).includes(squash(other))) value = { value: other, proposed: true };
    }
    const verified = value != null && quoteFound(out.quote, text) && (q.vocab || quoteNamesValue(out.quote, q.path, value));
    const shown = value == null ? null : (q.vocab ? value : value.value);
    results.push({ path: q.path, value: shown, quote: out.quote || '', reason: out.reason || out.error || '', verified });
    if (verified) apply(state, q.path, value, out, model);
    if (value?.proposed) results[results.length - 1].proposed = true;
  }
  return results;
}

function apply(state, path, value, out, model) {
  const source = `${TAG} (${model})`;
  const note = { local: true, snippet: out.quote, reason: out.reason };
  if (path === 'site.coords') {
    // a suggestion only: in testing it fixed 3 papers' coordinates and broke 2
    for (const [p, v] of [['site.LatNorth', value.lat], ['site.LongEast', value.lon]]) suggest(state, p, v, source, note);
    return;
  }
  if (path === 'site.SiteName') {
    // a name the rules took from the paper's title stays first (the model once swapped "Langley Lake"
    // for the region around it); otherwise the model's name, which fixed 11 of 70 papers, goes first
    const top = state.candidates[path]?.[0];
    if (top && top.confidence >= 0.75 && squash(top.value) !== squash(value.value)) suggest(state, path, value.value, source, note);
    else promote(state, path, value.value, source, note);
    return;
  }
  if (path === 'collectionUnit.DepositionalEnvironment') {
    // a vocabulary pick is only a suggestion: in testing an 8B model mislabelled marine and lagoon
    // sites, so it is offered as an alternative unless the rules found nothing
    suggest(state, path, value, source, note);
    return;
  }
  promote(state, path, value.value, source, note);
}

// offer as an alternative just below the current best (the user can click it)
function suggest(state, path, value, source, note) {
  const list = state.candidates[path] || [];
  addCandidate(state, path, { value, source, confidence: list.length ? Math.max(0.05, list[0].confidence - 0.1) : 0.4, ...note });
}

// raise the chosen candidate just above the current best, keeping its original source
// (a name the rules missed goes in just above too, but is marked as the model's own find)
function promote(state, path, value, source, note) {
  const list = state.candidates[path] || [];
  const top = list[0]?.confidence ?? 0.5;
  addCandidate(state, path, { value, source, confidence: Math.min(0.95, top + 0.05), ...note });
}
