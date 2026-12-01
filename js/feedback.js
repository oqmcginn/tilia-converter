// Feedback and suggestions. The site has no server, so a report is composed here and handed to
// the project's Microsoft Form (no account needed; responses go to the form owner, whose address
// is never shown), or to a pre-filled GitHub issue for people with an account.
// Nothing is sent anywhere until the user clicks one of those buttons.

import { FIELD_DEFS, toRecord } from './record.js';
import { validate } from './tilia.js';

const REPO = 'oqmcginn/tilia-converter';
// The project's Microsoft Forms link (forms.office.com/…). Empty: the form button is hidden.
export const FEEDBACK_FORM_URL = 'https://forms.cloud.microsoft/Pages/ResponsePage.aspx?id=IYOmLNoOCEmIskJKjLSw-flzwSzU_pdMqAz9srNe7w1UNkdLUEU2VENQNERSNVNKOThXR1VKSlhOSi4u';
// Optional pre-fill: Microsoft Forms question IDs (from the form's "Get pre-filled URL", e.g. 'r1a2b3c…')
// for each part of the report. Unmapped parts are copied to the clipboard for the user to paste.
export const FORM_FIELDS = {
  text: 'rccadc6fd5c964d7ab96b3b6dfc826ee0', kind: 'r2d7566c13cce4f9a8c30dc3dcd5788ee', part: 'r463076b128a141bb984318cf6aefa746',
  expected: 'rbb1ec6263ed042f584ada8e604a7c9c3', name: 'r645fab80ac2e4f5db3c8e9f591451ae9', summary: 'rb30aafda3b144e38bd22de4fa3fbf148',
};
// choice questions take the option text in double quotes, matching the form's options exactly
const CHOICE_FIELDS = new Set(['kind', 'part']);
// Set an address here to offer an "Email" button as well (left empty: no address is published).
export const FEEDBACK_EMAIL = '';
// GitHub rejects very long pre-filled URLs; keep the issue body under this many characters
const MAX_BODY = 6000;

export const KINDS = [
  ['wrong', 'A value came out wrong'],
  ['missing', 'Something was missed'],
  ['bug', "Something broke or didn't work"],
  ['idea', 'Suggestion or feature request'],
  ['question', 'Question'],
];
export const PARTS = ['Site', 'Collection unit', 'Dataset / data table', 'Dates & age model', 'Publications & contacts', 'Claude extraction', 'Exported .tlx file', 'Website / other'];

// A short, readable summary of the current conversion: file names, chosen metadata, table size,
// dates and warnings. No data cells, no contact details, no API key.
export function conversionSummary(state) {
  const lines = [];
  const files = (state.sources || []).map((s) => `${s.name} (${s.kind})`);
  if (files.length) lines.push(`Files: ${files.join('; ')}`);
  for (const section of ['site', 'collectionUnit', 'dataset']) {
    for (const [key, label] of FIELD_DEFS[section]) {
      const v = state.values?.[`${section}.${key}`];
      if (v == null || v === '' || v === false) continue;
      lines.push(`${label}: ${String(v).replace(/\s+/g, ' ').slice(0, 120)}${state.edited?.[`${section}.${key}`] ? ' (typed by user)' : ''}`);
    }
  }
  const ds = state.datasets?.[state.activeDataset];
  if (ds) lines.push(`Data table: ${ds.sheet || ds.source} — ${ds.samples.length} samples × ${ds.variables.filter((v) => v.include).length} variables (layout: ${ds.layout || '?'})`);
  lines.push(`Dates: ${state.geochron?.length || 0}; publications: ${state.publications?.length || 0}; contacts: ${state.contacts?.length || 0}`);
  try {
    const issues = validate(toRecord(state));
    if (issues.length) lines.push(`Export warnings: ${issues.map((i) => `${i.level}: ${i.msg}`).join(' | ')}`);
  } catch { /* summary is best-effort */ }
  return lines.join('\n');
}

export function composeReport({ kind, part, text, expected, name, includeSummary }, state) {
  const kindLabel = (KINDS.find((k) => k[0] === kind) || KINDS[0])[1];
  const first = String(text || '').trim().split('\n')[0].slice(0, 70);
  const title = `[${kind === 'idea' ? 'Suggestion' : kind === 'question' ? 'Question' : 'Feedback'}] ${part}: ${first || kindLabel}`;
  const parts = [
    `**Type:** ${kindLabel}`,
    `**Part of the conversion:** ${part}`,
    '',
    '**What happened / suggestion**',
    String(text || '').trim() || '_(none given)_',
  ];
  if (String(expected || '').trim()) parts.push('', '**What it should be**', String(expected).trim());
  if (String(name || '').trim()) parts.push('', `**From:** ${String(name).trim()}`);
  let summary = includeSummary && state ? conversionSummary(state) : '';
  const head = parts.join('\n');
  const wrap = (s) => `\n\n<details><summary>Conversion summary</summary>\n\n\`\`\`\n${s}\n\`\`\`\n</details>`;
  if (summary && head.length + wrap(summary).length > MAX_BODY) summary = summary.slice(0, Math.max(0, MAX_BODY - head.length - 120)) + '\n… (shortened)';
  const footer = `\n\n— Sent from the Tilia Converter feedback form, ${new Date().toISOString().slice(0, 10)}`;
  const body = head + (summary ? wrap(summary) : '') + footer;
  return { title, body, plain: `${title}\n\n${body.replace(/<\/?details>|<\/?summary>/g, '')}` };
}

export function githubIssueUrl({ title, body }, kind) {
  const labels = kind === 'idea' ? 'enhancement' : kind === 'question' ? 'question' : 'feedback';
  return `https://github.com/${REPO}/issues/new?${new URLSearchParams({ title, body, labels })}`;
}

export function mailtoUrl({ title, plain }) {
  return FEEDBACK_EMAIL ? `mailto:${FEEDBACK_EMAIL}?${new URLSearchParams({ subject: title, body: plain }).toString().replace(/\+/g, '%20')}` : '';
}

// Link to the Microsoft Form, pre-filled where question IDs are configured (values are kept short:
// long URLs are rejected, so the full report is also copied to the clipboard)
export function msFormUrl(f, state) {
  if (!FEEDBACK_FORM_URL) return { url: '', prefilled: false };
  const url = new URL(FEEDBACK_FORM_URL);
  const kindLabel = (KINDS.find((k) => k[0] === f.kind) || KINDS[0])[1];
  const vals = { kind: kindLabel, part: f.part, text: f.text, expected: f.expected, name: f.name, summary: f.includeSummary && state ? conversionSummary(state) : '' };
  let filled = 0;
  for (const [k, id] of Object.entries(FORM_FIELDS)) {
    if (!id || !String(vals[k] || '').trim()) continue;
    const v = String(vals[k]).slice(0, k === 'summary' ? 1200 : 600);
    url.searchParams.set(id, CHOICE_FIELDS.has(k) ? `"${v}"` : v);
    filled++;
  }
  // spaces as %20, as in the links Forms itself generates (a literal + is already %2B)
  return { url: url.toString().replace(/\+/g, '%20'), prefilled: filled > 0 };
}
