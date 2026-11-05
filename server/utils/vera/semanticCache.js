// VERA semantic cache: the same question, answered once.
//
// People ask the same "how do I..." questions in many wordings. A model answer is
// kept and handed to the next person who asks something close enough, so the
// second asking costs no request and no tokens. That matters on free tiers that
// allow only a few requests a day per model.
//
// "Close enough" is the Jaccard similarity of the question's stems, AND the help
// articles retrieved for it must be the same ones. The second condition is what
// keeps a near-miss from being served: two questions that pull different articles
// get different answers.
//
// Never cached, so a monitoring figure is never served stale or for the wrong
// station (assistant.cacheQuery decides):
//   - an answer that used a data tool or prepared a data change;
//   - a question naming a waterbody, station, parameter, period, year or number;
//   - an answer to a follow-up, since it depends on that conversation.
// Every entry is partitioned by who may see it (realm, role, page, settings), so
// a developer's answer never reaches a viewer.
//
// Process memory only: nothing about a question is written anywhere.
//   VERA_SEMANTIC_CACHE=false     off
//   VERA_CACHE_TTL_MS             how long an answer is kept (default 12 hours)
//   VERA_CACHE_MAX                entries kept (default 500, oldest dropped)
//   VERA_CACHE_SIMILARITY         0.5 to 1, default 0.8

const num = (value, fallback) => (value === undefined || value === '' || !Number.isFinite(Number(value)) ? fallback : Number(value));
const ttlMs = () => num(process.env.VERA_CACHE_TTL_MS, 12 * 60 * 60 * 1000);
const maxEntries = () => num(process.env.VERA_CACHE_MAX, 500);
const threshold = () => Math.min(1, Math.max(0.5, num(process.env.VERA_CACHE_SIMILARITY, 0.8)));

const enabled = (settings) => settings?.semanticCache !== false
  && String(process.env.VERA_SEMANTIC_CACHE || '').toLowerCase() !== 'false';

// "Can I delete it" and "can't I delete it" share every stem but one. A negation
// on one side only is never a match.
const NEGATION_RE = /\b(not|no|never|cannot|can'?t|don'?t|doesn'?t|won'?t|isn'?t|aren'?t|wasn'?t|without|hindi|wala)\b/i;

const store = new Map(); // partition -> Map(id -> entry); insertion order is age
let size = 0;
let born = 0;
let hits = 0;
let misses = 0;

/** Who may see an answer: entries never cross these lines. */
const partitionOf = (ctx, page, settings) => [
  ctx.realm,
  ctx.role,
  ctx.canWrite ? 'write' : 'read',
  String(page || '').toLowerCase(),
  // A settings change starts afresh.
  settings?.updatedAt ? new Date(settings.updatedAt).getTime() : '',
].join('|');

const jaccard = (a, b) => {
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const token of a) if (b.has(token)) common += 1;
  return common / (a.size + b.size - common);
};

const sameHits = (a, b) => a.length === b.length && a.every((id, i) => id === b[i]);

const dropEntry = (key, id) => {
  const entries = store.get(key);
  if (entries?.delete(id)) size -= 1;
  if (entries && !entries.size) store.delete(key);
};

const prune = (now) => {
  for (const [key, entries] of [...store]) {
    for (const [id, entry] of [...entries]) if (entry.expires <= now) dropEntry(key, id);
  }
  while (size > maxEntries()) {
    let oldest = null;
    for (const [key, entries] of store) {
      const [id, entry] = entries.entries().next().value;
      if (!oldest || entry.born < oldest.born) oldest = { key, id, born: entry.born };
    }
    dropEntry(oldest.key, oldest.id);
  }
};

/**
 * A cached answer for this question, or null.
 * @param {{partition: string, stems: Set<string>, negated: boolean, hitIds: string[]}} query
 */
const lookup = (query) => {
  const entries = store.get(query.partition);
  const now = Date.now();
  let best = null;
  let bestScore = 0;
  if (entries) {
    for (const entry of entries.values()) {
      if (entry.expires <= now || entry.negated !== query.negated || !sameHits(entry.hitIds, query.hitIds)) continue;
      const score = jaccard(entry.stems, query.stems);
      if (score > bestScore) {
        best = entry;
        bestScore = score;
      }
    }
  }
  if (best && bestScore >= threshold()) {
    hits += 1;
    best.uses += 1;
    return { answer: best.answer, similarity: bestScore };
  }
  misses += 1;
  return null;
};

const remember = (query, answer) => {
  if (!answer || !query.stems.size) return;
  const now = Date.now();
  let entries = store.get(query.partition);
  if (!entries) {
    entries = new Map();
    store.set(query.partition, entries);
  }
  const id = `${[...query.stems].sort().join(' ')}|${query.hitIds.join(',')}`;
  // Out and in again when already there: the end of the partition is the youngest.
  if (!entries.delete(id)) size += 1;
  born += 1;
  entries.set(id, { stems: query.stems, negated: query.negated, hitIds: query.hitIds.slice(), answer, expires: now + ttlMs(), uses: 0, born });
  prune(now);
};

const clear = () => {
  store.clear();
  size = 0;
};

/** Counts only, never a question or an answer, for the settings screen. */
const stats = () => ({ entries: size, hits, misses });

module.exports = { enabled, partitionOf, lookup, remember, clear, stats, jaccard, NEGATION_RE };
