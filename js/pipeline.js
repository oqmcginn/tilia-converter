// Publication ingestion shared by the app and the evaluation page:
// text heuristics → candidates, CrossRef enrichment, publication + contacts,
// and paper-wide ORCID evidence.

import { extractFromPublication, findCoreDetails } from './extract/text.js';
import { crossrefLookup, crossrefSearchTitle, titleSimilarity } from './extract/bib.js';
import { addCandidate, addPublication, addDates } from './record.js';
import { findOrcidsInText, findAffiliations } from './orcid.js';
import { parseMaterialSections, occurrencesToDataset } from './extract/fauna.js';
import { findFaunalTables, tableToDataset, titleTaxa } from './extract/tables.js';

export async function ingestPublication(state, pages, fileName, { title = '', crossref = true, site = '' } = {}) {
  const found = extractFromPublication(pages, fileName, { title, site });
  const pub = {};
  const notes = [];
  let n = 0;
  for (const f of found) {
    if (f.path === 'geochron') { addDates(state, f.value); n += f.value.length; continue; }
    if (f.path === 'contacts._emails') { state.emails = [...new Set([...(state.emails || []), ...f.value])]; continue; }
    if (f.path === 'site._altCoords') { state.altCoords = f.value; continue; }
    if (f.path === 'dataset._types') {
      // across several papers keep the highest mention score per type
      const m = new Map((state.typeEvidence || []).map((t) => [t.value, t.count]));
      for (const t of f.value) m.set(t.value, Math.max(m.get(t.value) || 0, t.count));
      state.typeEvidence = [...m].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count);
      continue;
    }
    if (f.path.startsWith('publication.')) { pub[f.path.split('.')[1]] ||= f.value; continue; }
    addCandidate(state, f.path, { ...f, fromText: true });
    n++;
  }
  if (title && !pub.ArticleTitle) pub.ArticleTitle = title;
  if (!pub.ArticleTitle && !title) {
    // plain text: first title-like line near the top
    const line = pages[0].text.split('\n').slice(0, 15).map((l) => l.trim())
      .find((l) => l.length >= 20 && l.length <= 250 && !/[.:]$/.test(l) && /[a-z]/.test(l) && !/^(abstract|keywords|doi|http)/i.test(l));
    if (line) pub.ArticleTitle = line;
  }
  if (pub.DOI && crossref) {
    try {
      const hit = await crossrefLookup(pub.DOI);
      // an accepted manuscript may print no DOI of its own, so the first one found is a cited
      // paper's (Issyk-Kul postprint → a 2012 GRL paper): keep it only if the titles agree
      // (a DOI printed on the first two pages is the paper's own, whatever its PDF title says)
      const front = pages.slice(0, 2).map((p) => p.text).join('\n').toLowerCase();
      if (!front.includes(pub.DOI.toLowerCase()) && title && hit.ArticleTitle && titleSimilarity(title, hit.ArticleTitle) < 0.5) {
        notes.push(`DOI ${pub.DOI} belongs to another paper (${hit.ArticleTitle.slice(0, 60)}…); ignored`);
        delete pub.DOI;
      } else {
        Object.assign(pub, hit);
        notes.push('CrossRef ✓');
      }
    } catch {
      notes.push('CrossRef lookup failed');
    }
  }
  if (!pub.DOI && pub.ArticleTitle && crossref) {
    try {
      const hit = await crossrefSearchTitle(pub.ArticleTitle);
      if (hit) { Object.assign(pub, hit); notes.push('CrossRef title match ✓'); }
    } catch {
      notes.push('CrossRef title search failed');
    }
  }
  if (pub.DOI || pub.ArticleTitle) addPublication(state, pub, fileName);

  const text = pages.map((p) => p.text).join('\n');

  // vertebrate papers: specimen lists in "Material and provenience" sections become the data table
  const occ = parseMaterialSections(text);
  if (occ.length) {
    const ds = occurrencesToDataset(occ, fileName);
    state.datasets.push(ds);
    notes.push(`${occ.length} specimens → ${ds.variables.length} taxon × element rows`);
    const flagged = occ.filter((o) => o.note);
    if (flagged.length) (state.notes ||= []).push(`${fileName}: ${flagged.map((o) => o.catalog).join(', ')} — ${flagged[0].note}; the last zone given was used.`);
    const noProv = occ.filter((o) => o.unit === 'Assemblage').length;
    if (noProv) (state.notes ||= []).push(`${fileName}: ${noProv} specimen(s) without a zone were put in an "Assemblage" column.`);
  } else {
    // otherwise faunal lists in tables: the largest one (tables continued on later pages are joined)
    const tabs = findFaunalTables(pages);
    if (tabs.length) {
      const best = tabs.reduce((a, b) => (b.score > a.score ? b : a));
      for (const t of tabs) if (t !== best && t.page === best.page + 1 && t.columns.join('|') === best.columns.join('|')) best.rows.push(...t.rows);
      const ds = tableToDataset(best, fileName, { site });
      if (ds.variables.length >= 2) {
        state.datasets.push(ds);
        notes.push(`table on p.${best.page}: ${ds.variables.length} taxa × ${ds.samples.length} unit(s)`);
      }
    } else {
      const taxa = titleTaxa(pub.ArticleTitle || title);
      if (taxa.length) {
        state.datasets.push({
          source: fileName, sheet: 'Taxa named in the title', layout: 'title-taxa', roles: {},
          samples: [{ name: 'Assemblage', depth: null, thickness: null, age: null, analyst: '' }],
          variables: taxa.map((t) => ({ name: t, rawLabel: t, element: 'bone', units: 'presence/absence', _autoUnits: true, unitHint: 'presence/absence', values: [1], include: true, excludeReason: '', presence: true })),
        });
        (state.notes ||= []).push(`${fileName}: no faunal table found — ${taxa.join(', ')} (named in the title) recorded as present. Check counts and elements.`);
      }
    }
  }

  const os = (state.orcidSources ||= { affiliations: [], printed: [] });
  os.affiliations = [...new Set([...os.affiliations, ...findAffiliations(text)])];
  for (const p of findOrcidsInText(text)) {
    if (!os.printed.some((x) => x.id === p.id)) os.printed.push({ id: p.id, source: fileName });
  }
  return { valuesFound: n, notes };
}

// Country / state / county from the chosen coordinates (OpenStreetMap Nominatim).
// Sends only the coordinates. Nominatim asks for at most one request per second.
let lastGeocode = 0;
export async function geocodeSite(state, { fetchImpl = fetch.bind(globalThis) } = {}) {
  const lat = parseFloat(state.values['site.LatNorth']), lon = parseFloat(state.values['site.LongEast']);
  if (Number.isNaN(lat) || Number.isNaN(lon)) return null;
  const key = `${lat.toFixed(4)},${lon.toFixed(4)}`;
  if (state.geocodedFor === key) return null;
  const wait = 1100 - (Date.now() - lastGeocode);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastGeocode = Date.now();
  const res = await fetchImpl(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&accept-language=en&lat=${lat}&lon=${lon}`);
  if (!res.ok) throw new Error(`OpenStreetMap returned ${res.status}`);
  const a = (await res.json()).address || {};
  state.geocodedFor = key;
  const src = `OpenStreetMap, from ${lat.toFixed(4)}, ${lon.toFixed(4)}`;
  // offshore sites: map boundaries put coastal waters in another unit (Hudson Bay → Nunavut) while
  // papers and experts use the adjacent shore (Quebec), so the paper's wording wins there
  const marine = /^(bay|marine|estuarine)$/i.test(state.values['collectionUnit.DepositionalEnvironment'] || '');
  const put = (path, value) => value && addCandidate(state, path, { value, source: src, confidence: marine && path !== 'site.Country' ? 0.4 : 0.8 });
  put('site.Country', a.country);
  put('site.State', a.state || a.province || a.region);
  put('site.County', (a.county || a.state_district || '').replace(/\s+(County|Borough|Parish|Census Area|Municipality|Regional District|District)$/i, ''));
  return a;
}

// Re-read site-specific fields (coordinates, altitude, water depth, environment) around
// one named site, for papers covering several sites. Called when the user picks a site.
const SITE_PATHS = ['site.LatNorth', 'site.LongEast', 'site.Altitude', 'collectionUnit.WaterDepth', 'collectionUnit.DepositionalEnvironment'];
export function reanchorSite(state, site, publications) {
  for (const path of SITE_PATHS) {
    if (state.edited[path]) continue;
    state.candidates[path] = (state.candidates[path] || []).filter((c) => !c.fromText);
    delete state.values[path];
  }
  for (const { pages, fileName, title } of publications) {
    for (const f of extractFromPublication(pages, fileName, { title, site })) {
      if (SITE_PATHS.includes(f.path)) addCandidate(state, f.path, { ...f, fromText: true, source: `${f.source} · near “${site}”` });
      if (f.path === 'site._altCoords') state.altCoords = f.value;
    }
  }
  for (const path of SITE_PATHS) {
    const list = state.candidates[path] || [];
    if (!state.edited[path] && list.length) state.values[path] = list[0].value;
  }
}

// When the collection unit's core name (often from the spreadsheet) appears in a paper, take that
// core's own details: the paper's spelling of the name and the part of the site it was taken from.
export function anchorCore(state, publications) {
  const core = state.values['collectionUnit.CollectionName'];
  if (!core || state.edited['collectionUnit.Location']) return null;
  for (const { pages, fileName } of publications) {
    const text = pages.map((p) => p.text).join('\n');
    const d = findCoreDetails(text, core, state.values['site.SiteName']);
    if (!d) continue;
    const source = `${fileName} · core ${d.name}`;
    if (d.name !== core && !state.edited['collectionUnit.CollectionName']) addCandidate(state, 'collectionUnit.CollectionName', { value: d.name, source, confidence: 0.92, snippet: d.raw });
    if (d.location) addCandidate(state, 'collectionUnit.Location', { value: d.location, source, confidence: 0.8, snippet: d.raw });
    return d;
  }
  return null;
}
