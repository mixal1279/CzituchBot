'use strict';

const { scoreSource: scoreCoreSource, diversifySources: diversifyCoreSources, buildRetrievalPlan: buildCoreRetrievalPlan, reciprocalRankFusion, assessEvidence } = require('./core');

const fs = require('fs');
const { resolveGameEntity, normalizujEncje } = require('./entities');
const { AI_MODELS } = require('./modelConfig');
const { searchSecondaryProviders, formatSources, odczytajOgraniczonyJson, odczytajOgraniczonyTekst } = require('./webRetrieval');
const { sanitizeUntrustedText } = require('./untrustedText');
const { parseEvidenceBlocks } = require('./evidence');
const { createGroqCompletion, awaitWithAbortTimeout } = require('./provider-runtime');


// Jedna lista autorytetu domen (wcześniej dwie kopie w tym pliku rozjechały się:
// np. eurogamer tylko w jednej, docs.npmjs.com tylko w drugiej).
const DOMENY_OFICJALNE = ['minecraft.net', 'rockstargames.com', 'thewitcher.com', 'playstation.com', 'naughtydog.com', 'bandainamcoent.com', 'larian.com', 'baldursgate3.game', 'nvidia.com', 'openai.com', 'anthropic.com', 'microsoft.com', 'apple.com', 'discord.com', 'twitch.tv', 'kick.com', 'valvesoftware.com', 'steampowered.com', 'bethesda.net', 'cdprojektred.com', 'nintendo.com', 'xbox.com', 'ubisoft.com', 'ea.com', 'epicgames.com'];
const DOMENY_WYSPECJALIZOWANE = ['minecraft.wiki', 'gamelore.fandom.com', 'theportalwiki.com', 'bg3.wiki', 'combineoverwiki.net', 'skyrim.fandom.com', 'cyberpunk.fandom.com', 'witcher.fandom.com', 'witcher-games.fandom.com', 'eldenring.fandom.com', 'isthereanydeal.com', 'steamdb.info', 'developer.mozilla.org', 'docs.npmjs.com'];
const DOMENY_PRZEWODNIKI = ['ign.com', 'gamespot.com', 'pcgamer.com', 'gamerant.com', 'polygon.com', 'fandom.com', 'eurogamer.net', 'eurogamer.pl', 'gry-online.pl'];

const TAVILY_CACHE_TTL_MS = 10 * 60 * 1000; // domyślne / pytania o świeże wiadomości
const TAVILY_REWRITE_TTL_MS = 6 * 60 * 60 * 1000;
const TAVILY_PERSIST_DEBOUNCE_MS = 5000;
const TAVILY_CACHE_MAX_ENTRIES = 300;
const TAVILY_CACHE_MAX_BYTES = 700 * 1024; // poniżej limitu 1 MiB pojedynczego dokumentu Firestore
const TAVILY_REWRITE_MAX_ENTRIES = 500;
const TAVILY_CACHE_VERSION = 5;
const TAVILY_REWRITE_CACHE_VERSION = 1;
const TAVILY_QUOTA_COOLDOWN_MS = Math.max(60_000, Number(process.env.TAVILY_QUOTA_COOLDOWN_MS) || 15 * 60 * 1000);
const TAVILY_RATE_LIMIT_COOLDOWN_MS = Math.max(1_000, Number(process.env.TAVILY_RATE_LIMIT_COOLDOWN_MS) || 60_000);

function classifyTavilyError(error) {
  const message = String(error?.message || error || '');
  const statusMatch = message.match(/\bTavily HTTP (\d{3})\b/i);
  const status = Number(error?.status ?? error?.statusCode ?? statusMatch?.[1] ?? 0);
  if (status === 432 && /quota|usage.?limit|exceeds?.{0,30}limit|plan.?limit|limit.{0,30}plan/i.test(message)) return 'plan_limit_exceeded';
  if (status === 433 && /quota|usage.?limit|pay.?as.?you.?go|payg|limit/i.test(message)) return 'payg_limit_exceeded';
  if (status === 429 || /\b429\b|rate.?limit|too many requests/i.test(message)) return 'rate_limited';
  if (/\b(?:quota|usage.?limit)\b/i.test(message)) return 'rate_limited';
  if (/timeout|abort|timed out/i.test(message)) return 'timeout';
  return 'error';
}
function normalizujProgScore(value, fallback = 0.2) {
  if (value == null || String(value).trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : fallback;
}
const TAVILY_MIN_SCORE = normalizujProgScore(process.env.TAVILY_MIN_SCORE);
const TAVILY_MIN_STRONG_RESULTS = 1;

// TTL zależny od tego, jak szybko odpowiedź się starzeje: świeże wiadomości krótko,
// fakty historyczne (bez time_range) długo.
function zarezerwujBudzetRewrite(requestState) {
  if (!requestState || typeof requestState !== 'object') return true;
  if (typeof requestState.reserveModel === 'function') {
    return Boolean(requestState.reserveModel('tavily-query-rewrite'));
  }
  if (typeof requestState.zarezerwujModel === 'function') {
    return Boolean(requestState.zarezerwujModel('tavily-query-rewrite'));
  }
  if (typeof requestState.reserve === 'function') {
    return Boolean(requestState.reserve('modelCalls'));
  }
  return true;
}

function przesunSourceIdsTavily(text, offset = 0) {
  const n = Number.isFinite(Number(offset)) ? Math.max(0, Math.floor(Number(offset))) : 0;
  const value = String(text || '');
  if (!n) return value;
  const withConflictRefs = value.replace(/(\[SOURCE_CONFLICTS\][\s\S]*?\[\/SOURCE_CONFLICTS\])/g,
    section => section.replace(/\bSOURCE\s+(\d+)\b/g, (_, id) => 'SOURCE ' + (Number(id) + n)));
  return withConflictRefs.replace(/\[SOURCE\s+(\d+)\]/g, (_, id) => '[SOURCE ' + (Number(id) + n) + ']');
}

function sformatujWynikWyjsciowyTavily(canonical, { sourceStartIndex = 0, returnMeta = false, cached = false } = {}) {
  if (!canonical || canonical.status !== 'ok') {
    if (!canonical) return returnMeta ? { status: 'error', text: '' } : null;
    return returnMeta ? { ...canonical } : (canonical.status === 'empty' ? '' : null);
  }
  const offset = Number.isFinite(Number(sourceStartIndex)) ? Math.max(0, Math.floor(Number(sourceStartIndex))) : 0;
  const text = przesunSourceIdsTavily(canonical.text || '', offset);
  if (!returnMeta) return text;
  const sources = Array.isArray(canonical.sources)
    ? canonical.sources.map((source, idx) => ({
        ...source,
        sourceId: `SOURCE ${offset + idx + 1}`,
      }))
    : undefined;
  return {
    status: 'ok',
    text,
    ...(cached ? { cached: true } : {}),
    ...(canonical.secondary ? { secondary: true } : {}),
    ...(sources ? { sources } : {}),
  };
}

function ograniczCacheTavily(cache, maxEntries = TAVILY_CACHE_MAX_ENTRIES) {
  while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
  return cache;
}

function snapshotCacheTavily(cache, maxBytes = TAVILY_CACHE_MAX_BYTES) {
  const entries = [...cache.entries()];
  const selectedNewestFirst = [];
  let serializedBytes = Buffer.byteLength(JSON.stringify({
    version: TAVILY_CACHE_VERSION,
    entries: {},
  }), 'utf8');

  for (let i = entries.length - 1; i >= 0; i--) {
    const [key, value] = entries[i];
    const propertyBytes = serializedCacheEntryBytes(key, value);
    const addedBytes = propertyBytes + (selectedNewestFirst.length ? 1 : 0);
    if (serializedBytes + addedBytes > maxBytes) continue;
    selectedNewestFirst.push([key, value]);
    serializedBytes += addedBytes;
  }

  selectedNewestFirst.reverse();
  return JSON.stringify({
    version: TAVILY_CACHE_VERSION,
    entries: Object.fromEntries(selectedNewestFirst),
  });
}

function serializedCacheEntryBytes(key, value) {
  // Size of one JSON object property, excluding the surrounding braces.
  return Buffer.byteLength(JSON.stringify({ [key]: value }), 'utf8') - 2;
}

function ograniczCacheRewrite(cache, maxBytes = TAVILY_CACHE_MAX_BYTES) {
  const entrySizes = new Map();
  let serializedBytes = 2; // "{}"
  for (const [key, value] of cache) {
    const bytes = serializedCacheEntryBytes(key, value);
    entrySizes.set(key, bytes);
    serializedBytes += bytes;
  }
  serializedBytes += Math.max(0, cache.size - 1); // commas between properties

  while (cache.size > TAVILY_REWRITE_MAX_ENTRIES || (cache.size && serializedBytes > maxBytes)) {
    const oldestKey = cache.keys().next().value;
    serializedBytes -= entrySizes.get(oldestKey) || 0;
    if (cache.size > 1) serializedBytes -= 1;
    cache.delete(oldestKey);
    entrySizes.delete(oldestKey);
  }
  return Object.fromEntries(cache);
}

function snapshotCacheRewrite(cache, maxBytes = TAVILY_CACHE_MAX_BYTES) {
  const entries = [...cache.entries()];
  const selectedNewestFirst = [];
  // Account for the versioned envelope once, then add each entry's serialized
  // size once. Avoid repeatedly stringifying the entire snapshot on the event loop.
  let serializedBytes = Buffer.byteLength(JSON.stringify({
    version: TAVILY_REWRITE_CACHE_VERSION,
    entries: {},
  }), 'utf8');

  for (let i = entries.length - 1; i >= 0; i--) {
    const [key, value] = entries[i];
    const propertyBytes = serializedCacheEntryBytes(key, value);
    const addedBytes = propertyBytes + (selectedNewestFirst.length ? 1 : 0);
    if (serializedBytes + addedBytes > maxBytes) continue;
    selectedNewestFirst.push([key, value]);
    serializedBytes += addedBytes;
  }

  selectedNewestFirst.reverse();
  return JSON.stringify({
    version: TAVILY_REWRITE_CACHE_VERSION,
    entries: Object.fromEntries(selectedNewestFirst),
  });
}

function parseRewriteCacheEntries(saved) {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return null;
  if (Buffer.byteLength(JSON.stringify(saved), 'utf8') > TAVILY_CACHE_MAX_BYTES) return null;
  let entries;
  if (Number.isInteger(saved.version)) {
    if (saved.version !== TAVILY_REWRITE_CACHE_VERSION) return null;
    entries = saved.entries;
  } else {
    // Read old unversioned cache files during migration; every new write is versioned.
    entries = saved;
  }
  return entries && typeof entries === 'object' && !Array.isArray(entries) ? entries : null;
}

function normalizujZakresTavily(timeRange) {
  const range = String(timeRange || '').replace(/^past_/, '').toLowerCase();
  return ({ d: 'day', w: 'week', m: 'month', y: 'year', day: 'day', week: 'week', month: 'month', year: 'year' })[range] || null;
}

function normalizujDomenyTavily(domains) {
  const input = Array.isArray(domains)
    ? domains
    : (typeof domains === 'string' ? [domains] : []);
  return [...new Set(input
    .filter(domain => typeof domain === 'string')
    .map(domain => domain.trim())
    .filter(Boolean))]
    .slice(0, 300);
}

function ttlDlaZakresu(timeRange) {
  const r = normalizujZakresTavily(timeRange);
  if (!r) return 6 * 60 * 60 * 1000;
  if (['day', 'week'].includes(r)) return TAVILY_CACHE_TTL_MS;
  return 60 * 60 * 1000;
}

// Nie traktujemy dwóch słabych wyników jako dowodu. Jeśli Tavily zwraca score,
// materiał trafia dalej tylko wtedy, gdy istnieje co najmniej jeden sensowny wynik.
// Przy braku score zachowujemy wyniki, bo API nie dostarczyło nam sygnału jakości.
function filtrujPoScore(results, minScore = TAVILY_MIN_SCORE) {
  const lista = Array.isArray(results) ? results : [];
  if (!lista.length) return { kept: [], dropped: 0, lowConfidence: false };
  const hasScore = lista.some(r => Number.isFinite(r?.score));
  if (!hasScore) return { kept: lista, dropped: 0, lowConfidence: false };
  // Apply the threshold per result. An unscored result is retained, but it must
  // not disable filtering for other results whose numeric score is too low.
  const filtered = lista.filter(r => !Number.isFinite(r?.score) || r.score >= minScore);
  const sorted = [...filtered].sort((a, b) => {
    const scoreA = Number.isFinite(a?.score) ? a.score : -Infinity;
    const scoreB = Number.isFinite(b?.score) ? b.score : -Infinity;
    return scoreB - scoreA;
  });
  if (!sorted.length) return { kept: [], dropped: lista.length, lowConfidence: true };
  const kept = sorted.slice(0, 7);
  return { kept, dropped: lista.length - kept.length, lowConfidence: false };
}


// Lekka redukcja szumu: nie wymaga embeddingów ani dodatkowego requestu AI.
// Używa rdzeni słów, dzięki czemu np. „Wiedźminie” pasuje do „Wiedźmin”.
const STOP_SLOWA_TAVILY = new Set([
  'czy', 'jak', 'jaki', 'jaka', 'jakie', 'co', 'czym', 'kto', 'kim', 'kiedy',
  'gdzie', 'ile', 'dlaczego', 'jest', 'są', 'to', 'ten', 'ta', 'te', 'do', 'na',
  'w', 'we', 'z', 'ze', 'o', 'od', 'po', 'dla', 'i', 'oraz', 'a', 'czyli',
  'może', 'mogę', 'można', 'się', 'mi', 'mnie', 'jego', 'jej', 'ich', 'tym',
  'tę', 'ten', 'tą', 'być', 'ma', 'mają', 'miał', 'była', 'było', 'były',
]);

function normalizujTokenTavily(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9ąćęłńóśźż]+/gi, '')
    .trim();
}

function slowaKluczoweTavily(pytanie) {
  const tokens = String(pytanie || '').match(/[\p{L}\p{N}][\p{L}\p{N}'-]*/gu) || [];
  return [...new Set(tokens.map(normalizujTokenTavily)
    .filter(t => t.length >= 4 && !STOP_SLOWA_TAVILY.has(t))
    .map(t => t.length >= 6 ? t.slice(0, 6) : t))].slice(0, 18);
}

function sanityzujTrescZrodlaTavily(material) {
  return sanitizeUntrustedText(material);
}

function filtrujMaterialPoSlowachTavily(material, pytanie, stats = null) {
  const text = String(material || '').trim();
  const keywords = slowaKluczoweTavily(pytanie);
  if (stats) { stats.keywords = keywords.length; stats.matchedKeywords = 0; stats.sentences = 0; stats.relevantSentences = 0; }
  if (!text || keywords.length < 1) return text;

  const sentences = text
    .split(/(?<=[.!?])\s+|\n+/)
    .map(s => s.trim())
    .filter(Boolean);
  if (stats) stats.sentences = sentences.length;
  if (sentences.length <= 2) return text;

  const scored = sentences.map((sentence, index) => {
    const normalized = normalizujTokenTavily(sentence);
    let score = 0;
    for (const keyword of keywords) {
      if (normalized.includes(keyword)) score += keyword.length >= 6 ? 2 : 1;
    }
    if (index === 0) score += 0.25;
    return { sentence, score, index };
  });

  const relevant = scored.filter(x => x.score > 0).sort((a, b) => b.score - a.score || a.index - b.index);
  if (stats) {
    stats.relevantSentences = relevant.length;
    const normalizedSentences = sentences.map(normalizujTokenTavily);
    stats.matchedKeywords = keywords.filter(keyword => normalizedSentences.some(sentence => sentence.includes(keyword))).length;
  }
  if (!relevant.length) return text;

  // Keep fewer primary matches and their adjacent sentences. Explanations often
  // express the cause in different words from the question, so keyword-only
  // filtering must not discard the sentence immediately explaining an event.
  const keepIndexes = new Set();
  for (const item of relevant.slice(0, 8)) {
    keepIndexes.add(item.index);
    if (item.index > 0) keepIndexes.add(item.index - 1);
    if (item.index + 1 < sentences.length) keepIndexes.add(item.index + 1);
  }

  // Preserve causal mechanism sentences when they sit near a matched event,
  // even if they share no lexical keyword with the query.
  const causal = /\b(?:because|since|therefore|due to|as a result|caused|led to|so that|because of|ponieważ|poniewaz|gdyż|gdyz|dlatego|w rezultacie|w wyniku|z powodu|spowodował|spowodowal|umożliwił|umozliwil)\b/i;
  for (let i = 0; i < sentences.length; i++) {
    if (causal.test(sentences[i]) && (keepIndexes.has(i - 1) || keepIndexes.has(i + 1))) {
      keepIndexes.add(i);
    }
  }

  // Bound the output while prioritizing the selected relevant/context windows.
  return [...keepIndexes]
    .sort((a, b) => a - b)
    .slice(0, 16)
    .map(index => sentences[index])
    .join(' ');
}

function poziomAutorytetuTavily(url, requestedDomains = []) {
  const quality = ocenaZrodlaLokalnie(url, requestedDomains);
  if (quality === 'oficjalne') return 4;
  if (quality === 'wyspecjalizowane') return 3;
  if (quality === 'guide/referencyjne') return 2;
  if (quality === 'zewnętrzne-niezweryfikowane') return 1;
  return 0;
}

function normalizujEkstraktTavily(source) {
  const { raw_content: rawContent, ...metadata } = source || {};
  return {
    ...metadata,
    snippet: sanityzujTrescZrodlaTavily(String(source?.content || source?.snippet || '').trim()),
    content: sanityzujTrescZrodlaTavily(String(rawContent || '').trim()),
  };
}

function dataZrodlaTavily(result) {
  const raw = result?.published_date || result?.publishedDate || result?.date || result?.updated_date || result?.updatedDate;
  const time = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(time) ? time : null;
}

function wykryjKonfliktyZrodelTavily(results, sourceQuestion, requestedDomains = []) {
  const lista = Array.isArray(results) ? results : [];
  const konflikty = [];
  const questionKeywords = slowaKluczoweTavily(sourceQuestion).filter(k => k.length >= 5);
  const askedWhen = /(?<![\p{L}\p{N}_])(?:kiedy|którym\s+roku|w\s+którym|jaka\s+data|od\s+kiedy|data\s+premiery|rok\s+wydania|wyszed\p{L}*|wydan\p{L}*)(?![\p{L}\p{N}_])/iu.test(String(sourceQuestion || ''));
  const evidence = lista.map((r, index) => {
    const text = String(r?.raw_content || r?.content || '').replace(/\s+/g, ' ').trim();
    // Porównujemy tylko zdania dotyczące pytania. Samo słowo „nie” albo inny rok w innym
    // kontekście (alfa 2009 vs wydanie 2011) nie jest sprzecznością źródeł.
    // Gdy temat pytania jest w tytule, cała strona jest o tym temacie (zdania mogą go nie powtarzać).
    const titleOnTopic = questionKeywords.length
      && questionKeywords.some(k => normalizujTokenTavily(String(r?.title || '')).includes(k));
    const scopeText = (questionKeywords.length && !titleOnTopic
      ? text.split(/(?<=[.!?])\s+/).filter(sentence => {
        const normalizedSentence = normalizujTokenTavily(sentence);
        return questionKeywords.some(k => normalizedSentence.includes(k));
      })
      : [text]).join(' ');
    const numberPattern = askedWhen
      ? /(?<![\p{L}\p{N}_])(?:1\d{3}|20\d{2})(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_.,])\d+(?:[.,]\d+)?\s*(?:godzin|h|min|dni|lat|%|GB|MB)(?![\p{L}\p{N}_])/giu
      : /(?<![\p{L}\p{N}_.,])\d+(?:[.,]\d+)?\s*(?:godzin|h|min|dni|lat|%|GB|MB)(?![\p{L}\p{N}_])/giu;
    const numbers = [...new Set((scopeText.match(numberPattern) || []).map(x => x.toLowerCase()))];
    const negated = /(?<![\p{L}\p{N}_])(?:nigdy|nie\s+(?:jest|był[aoy]?|zosta[łl]\p{L}*|istnieje|występuje|wystepuje)|false)(?![\p{L}\p{N}_])/iu.test(scopeText);
    const haystack = normalizujTokenTavily([r?.title, text].filter(Boolean).join(' '));
    const topical = !questionKeywords.length || questionKeywords.filter(k => haystack.includes(k)).length >= Math.min(1, questionKeywords.length);
    return {
      index, id: `SOURCE ${index + 1}`,
      host: (() => { try { return new URL(r.url).hostname; } catch (_) { return '(nieznany host)'; } })(),
      authority: poziomAutorytetuTavily(r?.url, requestedDomains), date: dataZrodlaTavily(r),
      numbers, negated, topical, text: text.slice(0, 900),
    };
  }).filter(x => x.topical);
  for (let i = 0; i < evidence.length; i++) {
    for (let j = i + 1; j < evidence.length; j++) {
      const a = evidence[i], b = evidence[j];
      const differingNumbers = a.numbers.length && b.numbers.length &&
        a.numbers.some(x => b.numbers.every(y => y !== x)) &&
        b.numbers.some(x => a.numbers.every(y => y !== x));
      const opposingNegation = a.negated !== b.negated && (a.numbers.length || b.numbers.length);
      if (!differingNumbers && !opposingNegation) continue;
      const winner = a.authority !== b.authority
        ? (a.authority > b.authority ? a : b)
        : ((a.date || 0) !== (b.date || 0) ? ((a.date || 0) > (b.date || 0) ? a : b) : null);
      konflikty.push({
        sources: [a.id, b.id], type: differingNumbers ? 'different_numeric_or_date_claims' : 'opposing_negation',
        preferred: winner?.id || null,
        reason: winner ? `Preferuj ${winner.id} (${winner.host}) ze względu na wyższy autorytet/świeżość; drugi wynik traktuj jako sprzeczny.` : 'Źródła mają podobny autorytet i brak rozstrzygającej daty — nie wybieraj arbitralnie.',
      });
    }
  }
  return konflikty.slice(0, 8);
}

function zbudujRaportKonfliktowTavily(conflicts) {
  if (!Array.isArray(conflicts) || !conflicts.length) return '';
  return [
    '[SOURCE_CONFLICTS]',
    'Wykryto potencjalnie sprzeczne fragmenty źródeł.',
    ...conflicts.map(c => `- ${c.sources.join(' vs ')} | typ=${c.type} | preferowane=${c.preferred || 'BRAK'} | ${c.reason}`),
    'ZASADA: konflikt bez jednoznacznego rozstrzygnięcia oznacza brak pewnego dowodu; nie zgaduj.',
    '[/SOURCE_CONFLICTS]',
  ].join('\n');
}
function sygnalyClaimuTavily(sourceQuestion) {
  const text = String(sourceQuestion || '');
  const relation = (text.match(/\b(?:dlaczego|czemu|powod|ponieważ|bo|zdradził|zdradziła|pokonał|pokonała|przejął|przejęła|zabił|zabiła|uratował|uratowała|wydał|wydana|premiera|data|ile|kiedy|gdzie|jak)\w*\b/giu) || [])
    .map(normalizujTokenTavily);
  const numbers = (text.match(/\b(?:19|20)\d{2}\b|\b\d+(?:[.,]\d+)?%?\b/g) || []).map(normalizujTokenTavily);
  return [...new Set([...relation, ...numbers].filter(Boolean))].slice(0, 8);
}

function claimCoverageTavily(result, signals) {
  if (!signals.length) return 0;
  const haystack = normalizujTokenTavily([result?.title, result?.content].filter(Boolean).join(' '));
  return signals.filter(signal => haystack.includes(signal)).length / signals.length;
}

function rerankujWynikiTavily(results, sourceQuestion, requestedDomains = [], options = {}) {
  const input = Array.isArray(results) ? results : [];
  const resolvedEntity = resolveGameEntity(sourceQuestion);
  const entity = resolvedEntity?.game || resolvedEntity?.name || null;
  const claimSignals = sygnalyClaimuTavily(sourceQuestion);
  const isLore = options.isLore === true || options.routing?.is_lore === true
    || Boolean(resolvedEntity && /\b(?:lore|fabuł|histori|kanon|canon|dlaczego|czemu|why|story|plot)\b/iu.test(String(sourceQuestion || '')));
  const isGameplay = options.isGameplay === true || options.routing?.is_gameplay === true
    || Boolean(resolvedEntity && /\b(?:walkthrough|poradnik|solucj|jak\s+(?:pokona|przej|zdoby|zrob|znale)|how\s+to)\b/iu.test(String(sourceQuestion || '')));
  const retrievalRouting = {
    ...(options.routing && typeof options.routing === 'object' ? options.routing : {}),
    entity: options.routing?.entity || entity || '',
    game: options.routing?.game || resolvedEntity?.game || (resolvedEntity?.type === 'game' ? resolvedEntity.name : ''),
    resolved_entity: options.routing?.resolved_entity || resolvedEntity || undefined,
    is_lore: isLore,
    is_gameplay: isGameplay,
  };
  const queryPlan = buildCoreRetrievalPlan(sourceQuestion, retrievalRouting, { maxQueries: 4 });
  const rankingQueries = [...new Set([
    String(sourceQuestion || '').trim(),
    ...queryPlan.map(item => item.query),
  ].filter(Boolean))].slice(0, 5);
  const semanticScores = options.semanticScores instanceof Map
    ? options.semanticScores
    : new Map(Object.entries(options.semanticScores || {}));

  const candidates = input.map((result, index) => {
    const localQuality = ocenaZrodlaLokalnie(result?.url, requestedDomains);
    const key = String(result?.url || result?.title || index);
    const semanticValue = Number(semanticScores.has(key) ? semanticScores.get(key) : NaN);
    const semanticScore = Number.isFinite(semanticValue) && semanticValue >= 0 && semanticValue <= 1
      ? semanticValue : null;
    const core = scoreCoreSource({
      ...result,
      authority: localQuality,
    }, sourceQuestion, {
      entity,
      freshness: options.freshness,
      semanticScore,
    });

    const claimCoverage = claimCoverageTavily(result, claimSignals);
    const claimBonus = Math.min(0.16, claimCoverage * 0.16);
    const requestedBonus = requestedDomains?.length && hostnamePasujeDoDomenyTavily(result?.url, requestedDomains) ? 0.10 : 0;
    const base = typeof result?.score === 'number' ? result.score : 0;
    const rerankScore = Math.max(0, Math.min(1.5,
      base * 0.35 + core.coreScore * 0.55 + claimBonus + requestedBonus
    ));

    return {
      ...result,
      _coreScore: core.coreScore,
      _rerankScore: rerankScore,
      _semanticScore: semanticScore,
      _host: core.host,
      _key: core.key,
      _index: index,
    };
  });

  // RRF działa na rankingach tych samych kandydatów dla zapytań bazowego,
  // encyjnego i intencyjnego. Nie generuje dodatkowych zapytań HTTP.
  const rankings = rankingQueries.map(query => candidates
    .map(item => {
      const scored = scoreCoreSource({
        ...item,
        authority: ocenaZrodlaLokalnie(item?.url, requestedDomains),
      }, query, { entity, freshness: options.freshness });
      return { key: item._key, score: scored.coreScore, relevance: scored.relevance, titleRelevance: scored.titleRelevance };
    })
    .filter(item => item.relevance > 0 || item.titleRelevance > 0)
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
    .map(item => item.key));
  const fused = reciprocalRankFusion(rankings, { k: 60 });
  const maxFusion = Math.max(0, ...fused.map(item => item.score));
  const fusionByKey = new Map(fused.map(item => [item.id, item.score]));
  for (const item of candidates) {
    const rawFusion = fusionByKey.get(item._key) || 0;
    const rrfScore = maxFusion > 0 ? rawFusion / maxFusion : 0;
    item._rrfScore = rrfScore;
    item._matchedQueryCount = rankings.filter(ranking => ranking.includes(item._key)).length;
    item._rerankScore = Math.max(0, Math.min(1.5,
      item._rerankScore * (item._semanticScore === null ? 0.82 : 0.77)
      + rrfScore * 0.18
      + (item._semanticScore === null ? 0 : item._semanticScore * 0.05)
    ));
  }

  const sorted = candidates.sort((a,b) => b._rerankScore - a._rerankScore || a._index - b._index);
  const selected = [];
  const hosts = new Set();
  const maxSources = Math.max(1, input.length);
  const minIndependent = Math.min(2, input.length);

  for (const item of sorted) {
    if (selected.length >= maxSources) break;
    if (selected.some(prev => prev._key === item._key)) continue;
    if (item._host && hosts.has(item._host) && hosts.size < minIndependent) continue;
    selected.push(item);
    if (item._host) hosts.add(item._host);
  }

  for (const item of sorted) {
    if (selected.length >= maxSources) break;
    if (selected.some(prev => prev._key === item._key)) continue;
    selected.push(item);
  }

  return selected.map(({_coreScore,_rerankScore,_semanticScore,_rrfScore,_matchedQueryCount,_host,_key,_index,...result}) => result);
}

function fuseTavilyEvidenceTexts(texts, question, routing = {}, options = {}) {
  const inputs = Array.isArray(texts) ? texts : [texts];
  const blocks = inputs
    .filter(value => typeof value === 'string' && value.trim())
    .flatMap(value => parseEvidenceBlocks(value))
    .filter(source => source.url && source.content);

  if (!blocks.length) {
    return {
      text: '',
      sources: [],
      evidenceStatus: 'weak',
      retrievalTrace: {
        queryCount: 0, rankingQueryCount: 0, searchCount: Math.max(0, Number(options.searchCount) || 0), candidateCount: 0, rankings: [], fusion: [],
        selectedSourceKeys: [], semanticRerankingApplied: false,
      },
    };
  }

  const semanticScores = options.semanticScores instanceof Map
    ? options.semanticScores
    : options.semanticScores && typeof options.semanticScores === 'object'
      ? options.semanticScores : undefined;
  const evidence = assessEvidence(blocks.map(source => ({
    ...source,
    provider: source.provider || 'tavily',
    snippet: source.content,
  })), question, routing, {
    maxSources: options.maxSources,
    minIndependent: options.minIndependent,
    semanticScores,
  });
  const text = formatSources(evidence.sources.map(source => ({
    ...source,
    provider: source.provider || 'tavily',
    snippet: source.content,
    content: source.content,
  })));
  const providerCounts = blocks.reduce((counts, source) => {
    const rawProvider = String(source.provider || 'tavily').toLowerCase();
    const provider = /^[a-z0-9_-]{1,32}$/u.test(rawProvider)
      && !['__proto__', 'constructor', 'prototype'].includes(rawProvider) ? rawProvider : 'unknown';
    counts[provider] = (counts[provider] || 0) + 1;
    return counts;
  }, Object.create(null));

  return {
    text,
    sources: evidence.sources,
    evidenceStatus: evidence.status,
    retrievalTrace: {
      ...evidence.retrievalTrace,
      rankingQueryCount: evidence.retrievalTrace.queryCount,
      searchCount: Number.isFinite(Number(options.searchCount)) ? Math.max(0, Math.min(5, Math.floor(Number(options.searchCount)))) : inputs.filter(value => typeof value === 'string' && value.trim()).length,
      providerCounts,
      selectedProviders: evidence.sources.map(source => {
        const provider = String(source.provider || 'tavily').toLowerCase();
        return /^[a-z0-9_-]{1,32}$/u.test(provider)
          && !['__proto__', 'constructor', 'prototype'].includes(provider) ? provider : 'unknown';
      }),
      selectedHostCount: evidence.independentHosts,
    },
  };
}

function ocenaZrodlaLokalnie(url, requestedDomains = []) {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    const official = DOMENY_OFICJALNE
      .some(d => host === d || host.endsWith('.' + d));
    const specialized = DOMENY_WYSPECJALIZOWANE
      .some(d => host === d || host.endsWith('.' + d));
    const guide = DOMENY_PRZEWODNIKI
      .some(d => host === d || host.endsWith('.' + d));
    const requested = hostnamePasujeDoDomenyTavily(url, requestedDomains);
    if (official) return 'oficjalne';
    if (specialized || requested) return 'wyspecjalizowane';
    if (guide) return 'guide/referencyjne';
    return 'zewnętrzne-niezweryfikowane';
  } catch (_) { return 'nieznane'; }
}

const TAVILY_BLOKOWANE_HOSTY = new Set([
  'forums.gamespot.com', 'community.gamespot.com',
  'answers.ign.com', 'forums.ign.com',
]);

function hostnamePasujeDoDomenyTavily(url, domains) {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    return (domains || []).some(d => {
      const domain = String(d || '').trim().toLowerCase().replace(/^www\./, '');
      if (!domain) return false;
      // Tavily supports wildcard domains such as "*.example.com".
      // A wildcard matches subdomains, while a plain domain also matches itself.
      if (domain.startsWith('*.')) {
        const suffix = domain.slice(2);
        return Boolean(suffix) && host.endsWith(`.${suffix}`);
      }
      return host === domain || host.endsWith(`.${domain}`);
    });
  } catch (_) { return false; }
}

function czyWymagaSecondaryRetrieval(results, sourceQuestion = '', timeRange = null) {
  const lista = Array.isArray(results) ? results : [];
  if (lista.length === 0) return true;
  // Tavily Search `content` is a short search excerpt. It may guide retrieval,
  // but only raw_content from page extraction is eligible as factual evidence.
  if (!lista.some(r => String(r?.raw_content || '').trim().length > 0)) return true;
  if (lista.length >= 2) {
    const hosts = new Set(lista.map(r => { try { return new URL(r?.url).hostname.toLowerCase().replace(/^www\./, ''); } catch (_) { return ''; } }).filter(Boolean));
    const providers = new Set(lista.map(r => String(r?.provider || 'tavily')).filter(Boolean));
    const strong = lista.filter(r => Number.isFinite(r?.score) && r.score >= 0.55).length;
    if (strong >= 1 && (hosts.size >= 2 || providers.size >= 2)) return false;
    return true;
  }

  const bestScore = typeof lista[0]?.score === 'number' ? lista[0].score : null;
  if (bestScore !== null && bestScore < 0.55) return true;

  // Świeże dane wymagają niezależnego potwierdzenia przy pojedynczym wyniku.
  if (timeRange) return true;

  // Dla pytań faktograficznych/lore/gameplay pojedyncze źródło jest słabszym
  // dowodem niż dla prostego zapytania nawigacyjnego.
  return /\b(?:dlaczego|czemu|kto|kim|kiedy|ile|czy|jak(?: działa| zrob| przejść| przejsc| pokonać| pokonac))\b/i.test(String(sourceQuestion));
}

function czyZablokowanyHostTavily(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    // GameFAQs jest przydatne dla poradników, ale jego Boards/Q&A to głównie
    // zgłoszenia „can't unlock / doesn't work”, a nie instrukcje przejścia.
    const forumPath = /(?:^|[\/_-])(?:boards?|qa|q-and-a|questions?|forums?)(?:[\/_-]|$)/i.test(parsed.pathname);
    // Odrzucaj obcojęzyczne podstrony wiki (np. /es/wiki/, /fr/wiki/, /ru/wiki/), zostawiając EN i PL.
    const foreignWikiPath = /^\/(?:es|fr|de|it|pt|pt-br|ru|ja|zh|zh-cn|zh-tw|ko|tr|uk|nl|vi|id|th|cs|hu|ro|sv|fi|no|da|ar|he)\/wiki\//i.test(parsed.pathname);
    return TAVILY_BLOKOWANE_HOSTY.has(host) || (host === 'gamefaqs.gamespot.com' && forumPath) || foreignWikiPath;
  }
  catch (_) { return true; }
}

function czyPoprawnyWpisCacheTavily(value, now = Date.now()) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const canonical = value.wynik;
  if (!canonical || typeof canonical !== 'object' || Array.isArray(canonical)) return false;
  if (!['ok', 'empty'].includes(canonical.status) || typeof canonical.text !== 'string' || canonical.text.length > 12000) return false;
  if (canonical.sources !== undefined && (!Array.isArray(canonical.sources)
    || canonical.sources.some(source => !source || typeof source !== 'object' || typeof source.url !== 'string'))) return false;
  const createdAt = Number(value.czas);
  const ttl = Number(value.ttl) || TAVILY_CACHE_TTL_MS;
  return Number.isFinite(createdAt) && createdAt > 0
    && Number.isFinite(ttl) && ttl > 0
    && now >= createdAt && now - createdAt < ttl;
}

function createTavilySearch({ apiKey, groq, fetchZTimeout, lookupFn, normalizeQuery, logger = console, onStatus = () => {}, cacheFile = './tavily_cache.json', stateStore = null, geminiKey = process.env.GEMINI_API_KEY, exaKey = process.env.EXA_API_KEY }) {
  const cache = new Map();
  const inFlight = new Map();
  let persistQueue = Promise.resolve();
  let tavilyCooldownUntil = 0;
  let tavilyCooldownStatus = 'rate_limited';
  try {
    const stat = fs.statSync(cacheFile);
    if (stat.size <= TAVILY_CACHE_MAX_BYTES) {
      const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      // Only load the canonical cache schema. Older versions stored formatted strings
      // and cannot safely be migrated because their SOURCE IDs may already be offset.
      if (saved?.version === TAVILY_CACHE_VERSION && saved.entries && typeof saved.entries === 'object' && !Array.isArray(saved.entries)) {
        for (const [key, value] of Object.entries(saved.entries)) {
          if (typeof key !== 'string' || key.length > 2048) continue;
          const canonical = value?.wynik;
          if (!value || !canonical || typeof canonical !== 'object') continue;
          if (!['ok', 'empty'].includes(canonical.status) || typeof canonical.text !== 'string' || canonical.text.length > 12000) continue;
          if (canonical.sources !== undefined && (!Array.isArray(canonical.sources) || canonical.sources.some(source => !source || typeof source !== 'object' || typeof source.url !== 'string'))) continue;
          if (!Number.isFinite(Number(value.czas)) || Date.now() - Number(value.czas) >= (Number(value.ttl) || TAVILY_CACHE_TTL_MS)) continue;
          cache.set(key, value);
        }
      } else {
        logger.warn?.('[Tavily] pominięto cache dyskowy — nieobsługiwana wersja lub nieprawidłowy format');
      }
    } else {
      logger.warn?.(`[Tavily] cache pominięty — plik przekracza limit ${TAVILY_CACHE_MAX_BYTES} B`);
    }
  } catch (_) {}
  ograniczCacheTavily(cache);
  let cacheReadyPromise = null;
  let cacheReady = !stateStore?.enabled;
  let cacheRetryAfter = 0;
  async function ensureCacheReady() {
    if (!stateStore?.enabled || cacheReady) return true;
    if (cacheReadyPromise) return cacheReadyPromise;
    if (Date.now() < cacheRetryAfter) return false;
    cacheReadyPromise = (async () => {
      const [saved, rewriteSaved] = await Promise.all([
        stateStore.loadCache('tavily_search', cacheFile),
        stateStore.loadCache('tavily_rewrite', null),
      ]);
      const entries = saved?.version === TAVILY_CACHE_VERSION ? saved.entries : saved;
      const memoryEntries = [...cache.entries()];
      const memoryRewriteEntries = [...rewriteCache.entries()];
      cache.clear();
      if (entries && typeof entries === 'object' && !Array.isArray(entries)) {
        for (const [key, value] of Object.entries(entries)) {
          if (typeof key !== 'string' || key.length > 2048) continue;
          if (!czyPoprawnyWpisCacheTavily(value)) continue;
          cache.set(key, value);
        }
      }
      // Merge entries created in memory during a Firestore outage; newer timestamps win.
      for (const [key, value] of memoryEntries) {
        const current = cache.get(key);
        if (!current || Number(value?.czas || 0) > Number(current?.czas || 0)) cache.set(key, value);
      }
      rewriteCache.clear();
      const rewriteEntries = parseRewriteCacheEntries(rewriteSaved);
      if (rewriteEntries) {
        for (const [key, value] of Object.entries(rewriteEntries)) {
          if (key.length <= 2048 && typeof value?.query === 'string' && value.query.length <= 2048
            && Number.isFinite(Number(value.czas)) && Date.now() - Number(value.czas) < TAVILY_REWRITE_TTL_MS) {
            rewriteCache.set(key, value);
          }
        }
      } else if (rewriteSaved != null) {
        logger.warn?.('[Tavily] rewrite cache z Firestore pominięty — nieprawidłowa wersja lub rozmiar.');
      }
      for (const [key, value] of memoryRewriteEntries) {
        const current = rewriteCache.get(key);
        if (!current || Number(value?.czas || 0) > Number(current?.czas || 0)) rewriteCache.set(key, value);
      }
      ograniczCacheTavily(cache);
      while (rewriteCache.size > TAVILY_REWRITE_MAX_ENTRIES) rewriteCache.delete(rewriteCache.keys().next().value);
      ograniczCacheRewrite(rewriteCache);
      await stateStore.saveCache('tavily_search', JSON.parse(snapshotCacheTavily(cache)));
      await stateStore.saveCache('tavily_rewrite', JSON.parse(snapshotCacheRewrite(rewriteCache)));
      cacheReady = true;
      return true;
    })().catch(error => {
      cacheReadyPromise = null;
      cacheRetryAfter = Date.now() + 60_000;
      logger.warn?.('[Tavily] Nie udało się wczytać cache z Firestore; ponowię próbę za 60 s:', error.message);
      return false;
    });
    return cacheReadyPromise;
  }
  async function zapiszLokalnySnapshot(file, content) {
    const tempFile = `${file}.tmp-${process.pid}`;
    await fs.promises.writeFile(tempFile, content, 'utf8', { mode: 0o600 });
    await fs.promises.chmod(tempFile, 0o600);
    await fs.promises.rename(tempFile, file);
  }

  // Zapis odroczony: wiele wyników w krótkim czasie = jeden zapis.
  let persistTimer = null;
  const persistCache = () => {
    if (persistTimer) return persistQueue;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      const snapshot = snapshotCacheTavily(cache);
      persistQueue = persistQueue
        .catch(err => logger.warn?.('[Tavily] poprzedni zapis cache nieudany:', err.message))
        .then(async () => {
          if (stateStore?.enabled && cacheReady) {
            await stateStore.saveCache('tavily_search', JSON.parse(snapshot));
            return;
          }
          if (stateStore?.enabled && !cacheReady) {
            logger.warn?.('[Tavily] Firestore nie jest gotowy — zapisuję cache lokalnie jako kopię awaryjną.');
          }
          await zapiszLokalnySnapshot(cacheFile, snapshot);
        })
        .catch(async err => {
          logger.warn?.('[Tavily] zapis cache do Firestore nieudany; próbuję zapisu lokalnego:', err.message);
          try {
            await zapiszLokalnySnapshot(cacheFile, snapshot);
          } catch (fallbackError) {
            logger.error?.('[Tavily] Nie udało się też zapisać lokalnej kopii cache:', fallbackError.message);
          }
        });
    }, TAVILY_PERSIST_DEBOUNCE_MS);
    persistTimer.unref?.();
    return persistQueue;
  };
  const rewriteCache = new Map();
  const rewriteCacheFile = './tavily_rewrite_cache.json';
  try {
    const stat = fs.statSync(rewriteCacheFile);
    if (stat.size <= TAVILY_CACHE_MAX_BYTES) {
      const saved = JSON.parse(fs.readFileSync(rewriteCacheFile, 'utf8'));
      const entries = parseRewriteCacheEntries(saved);
      if (entries) {
        for (const [key, value] of Object.entries(entries)) {
          if (key.length <= 2048 && typeof value?.query === 'string' && value.query.length <= 2048
            && Number.isFinite(Number(value.czas)) && Date.now() - Number(value.czas) < TAVILY_REWRITE_TTL_MS) {
            rewriteCache.set(key, value);
          }
        }
      } else {
        logger.warn?.('[Tavily] rewrite cache pominięty — nieprawidłowa wersja lub rozmiar.');
      }
    } else {
      logger.warn?.(`[Tavily] rewrite cache pominięty — plik przekracza limit ${TAVILY_CACHE_MAX_BYTES} B`);
    }
  } catch (_) {}
  // A previously saved cache can exceed today's entry limit; normalize it at startup.
  ograniczCacheRewrite(rewriteCache);

  let rewritePersistTimer = null;
  let rewritePersistQueue = Promise.resolve();
  const persistRewriteCache = () => {
    if (rewritePersistTimer) return rewritePersistQueue;
    rewritePersistTimer = setTimeout(() => {
      rewritePersistTimer = null;
      ograniczCacheRewrite(rewriteCache);
      const snapshot = snapshotCacheRewrite(rewriteCache);
      rewritePersistQueue = rewritePersistQueue
        .catch(err => logger.warn?.('[Tavily] poprzedni zapis rewrite cache nieudany:', err.message))
        .then(async () => {
          if (stateStore?.enabled && cacheReady) {
            await stateStore.saveCache('tavily_rewrite', JSON.parse(snapshot));
            return;
          }
          await zapiszLokalnySnapshot(rewriteCacheFile, snapshot);
        })
        .catch(async err => {
          logger.warn?.('[Tavily] zapis rewrite cache nieudany; próbuję kopii lokalnej:', err.message);
          try { await zapiszLokalnySnapshot(rewriteCacheFile, snapshot); }
          catch (fallbackError) { logger.error?.('[Tavily] Nie udało się zapisać lokalnego rewrite cache:', fallbackError.message); }
        });
    }, TAVILY_PERSIST_DEBOUNCE_MS);
    rewritePersistTimer.unref?.();
    return rewritePersistQueue;
  };
  const kluczRewrite = q => String(q || '').toLowerCase().replace(/\s+/g, ' ').trim();

  const ocenaZrodla = url => {
    try {
      const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
      const official = DOMENY_OFICJALNE
        .some(d => host === d || host.endsWith(`.${d}`));
      const specialized = DOMENY_WYSPECJALIZOWANE
        .some(d => host === d || host.endsWith(`.${d}`));
      const guide = DOMENY_PRZEWODNIKI
        .some(d => host === d || host.endsWith(`.${d}`));
      if (official) return 'oficjalne';
      if (specialized) return 'wyspecjalizowane';
      if (guide) return 'guide/referencyjne';
      return 'zewnętrzne-niezweryfikowane';
    } catch (_) { return 'nieznane'; }
  };
  // Głębokość jest częścią klucza: wynik `basic` nie może obsłużyć ponownego, głębszego zapytania.
  // Cached output is already filtered/reranked and conflict-checked against the full source question.
  // Keyword-only keys can collide (e.g. “when was Portal 2 released?” vs “where was Portal 2 released?”).
  const cacheKey = (query, domains, timeRange, sourceQuestion = '', depth = 'basic') => `${query.toLowerCase().trim()}|${(domains || []).slice().sort().join(',')}|${timeRange || ''}|${String(sourceQuestion || '').toLowerCase().trim().replace(/\s+/g, ' ')}|${depth}`;

  return async function szukajTavily(pytanie, options = {}) {
    await ensureCacheReady();
    const original = String(pytanie || '').trim();
    const { domains: rawDomains, time_range, _skipRewrite = false, returnMeta = false, sourceStartIndex = 0, sourceQuestion = original, remainingMs = 15000, requestState = null, searchDepth = 'basic' } = options;
    // Tavily Search accepts at most 300 include_domains entries. Normalize once
    // so the outbound request and local post-filter enforce the same domain list.
    const domains = normalizujDomenyTavily(rawDomains);
    // Tavily Search requires a non-empty query; reject locally instead of spending an API call.
    if (!original) {
      onStatus({ status: 'empty', query: '' });
      return sformatujWynikWyjsciowyTavily({ status: 'empty', text: '' }, { returnMeta });
    }
    const retrievalStartedAt = Date.now();
    const retrievalBudgetMs = Number.isFinite(Number(remainingMs)) ? Math.max(0, Number(remainingMs)) : 15000;
    const remainingBudgetMs = () => {
      const suppliedRemaining = Math.max(0, retrievalBudgetMs - (Date.now() - retrievalStartedAt));
      const live = typeof requestState?.remainingMs === 'function' ? Number(requestState.remainingMs()) : NaN;
      return Number.isFinite(live) ? Math.min(suppliedRemaining, Math.max(0, live)) : suppliedRemaining;
    };
    const timeoutFromRemaining = cap => {
      const remaining = remainingBudgetMs();
      return remaining > 0 ? Math.max(1, Math.min(cap, remaining)) : 0;
    };
    try {
      let searchQuery = original;
      const rewriteKey = kluczRewrite(original);
      const rewriteZCache = (!_skipRewrite && original) ? rewriteCache.get(rewriteKey) : null;
      if (rewriteZCache && Date.now() - rewriteZCache.czas < TAVILY_REWRITE_TTL_MS) {
        searchQuery = rewriteZCache.query;
        logger.log(`[Tavily] ♻️ Rewrite z cache — bez wywołania modelu`);
      } else if (!_skipRewrite && original) {
        const rewriteTimeoutMs = timeoutFromRemaining(8000);
        const canRewrite = rewriteTimeoutMs > 0 && zarezerwujBudzetRewrite(requestState);
        if (!canRewrite) {
          logger.warn?.('[Tavily] rewrite pominięty — budżet modelu/czasu requestu wyczerpany');
        } else {
          const rewriteController = new AbortController();
          let rewrite = null;
          try {
            rewrite = await awaitWithAbortTimeout(
              createGroqCompletion(groq, {
                model: AI_MODELS.queryRewrite, max_completion_tokens: 220, reasoning_effort: 'low',
                include_reasoning: false, temperature: 0,
                messages: [
                  { role: 'system', content: 'Przepisz pytanie na jedno kompletne zapytanie do wyszukiwarki. Zachowaj WSZYSTKIE istotne elementy pytania, nazwy własne, relacje i części składowe. Nie odpowiadaj. Nie usuwaj drugiej ani kolejnych części pytania. Maksymalnie 35 słów. Tylko samo zapytanie.' },
                  { role: 'user', content: original },
                ],
              }, { signal: rewriteController.signal }),
              rewriteTimeoutMs,
              rewriteController,
              'Tavily query rewrite',
            );
          } catch (error) {
            // Query rewriting is an optimization; provider failure must not prevent
            // the original question from reaching Tavily Search.
            logger.warn?.(`[Tavily] rewrite nieudany — używam oryginalnego pytania: ${error?.message || error}`);
          }
          const rewritten = normalizeQuery(rewrite?.choices?.[0]?.message?.content);
          if (rewritten && rewritten.length >= 12 && rewritten.split(/\s+/).filter(Boolean).length >= 2) searchQuery = rewritten;
          else logger.log(`[Tavily] ↩️ Rewrite odrzucony — używam oryginalnego pytania: "${original}"`);
          rewriteCache.set(rewriteKey, { query: searchQuery, czas: Date.now() });
          if (rewriteCache.size > TAVILY_REWRITE_MAX_ENTRIES) rewriteCache.delete(rewriteCache.keys().next().value);
          persistRewriteCache();
        }
      }
      logger.log(`[Tavily] searchQuery: "${searchQuery}" | domains: ${JSON.stringify(domains)} | time_range: ${time_range}`);
      const depth = searchDepth === 'advanced' ? 'advanced' : 'basic';
      const key = cacheKey(searchQuery, domains, time_range, sourceQuestion, depth);
      const cached = cache.get(key);
      if (cached && Date.now() - cached.czas < (cached.ttl || TAVILY_CACHE_TTL_MS)) {
        onStatus({ status: 'cache', query: searchQuery });
        return sformatujWynikWyjsciowyTavily(cached.wynik, { sourceStartIndex, returnMeta, cached: true });
      }
      const active = inFlight.get(key);
      if (active) {
        onStatus({ status: 'deduped', query: searchQuery });
        // A shared in-flight request may have been started by a caller with a
        // larger deadline. Bound this caller's wait independently without
        // aborting the shared transport used by the original caller.
        const dedupeTimeoutMs = timeoutFromRemaining(15000);
        const dedupeWait = awaitWithAbortTimeout(
          active,
          dedupeTimeoutMs,
          new AbortController(),
          'Tavily shared request',
        );
        return sformatujWynikWyjsciowyTavily(await dedupeWait, { sourceStartIndex, returnMeta });
      }

    if (Date.now() < tavilyCooldownUntil) {
      const retryInMs = tavilyCooldownUntil - Date.now();
      const secondaryTimeoutMs = timeoutFromRemaining(15000);
      if (secondaryTimeoutMs <= 0) {
        onStatus({ status: 'timeout', query: original, error: 'Tavily quota cooldown active', retryInMs });
        return sformatujWynikWyjsciowyTavily({ status: 'timeout', text: '', error: 'Tavily quota cooldown active', retryInMs }, { returnMeta });
      }
      const secondary = await searchSecondaryProviders({
        query: sourceQuestion || original,
        geminiKey,
        exaKey,
        tavilyKey: null,
        fetchFn: fetchZTimeout,
        lookupFn,
        startIndex: 0,
        domains,
        prefer: 'gemini',
        timeoutMs: secondaryTimeoutMs,
      });
      if (secondary.status === 'ok' && secondary.text) {
        const secondaryProviders = [...new Set((secondary.sources || []).map(source => source.provider).filter(Boolean))];
        onStatus({ status: 'secondary', query: original, providers: secondaryProviders, sourceCount: secondary.sources?.length || 0, fallbackFrom: 'circuit_open', retryInMs });
        const canonical = {
          status: 'ok',
          text: secondary.text,
          secondary: true,
          sources: (secondary.sources || []).map((source, index) => ({ ...source, sourceId: `SOURCE ${index + 1}` })),
        };
        return sformatujWynikWyjsciowyTavily(canonical, { sourceStartIndex, returnMeta });
      }
      onStatus({ status: tavilyCooldownStatus, query: original, error: 'Tavily quota cooldown active', retryInMs });
      return sformatujWynikWyjsciowyTavily({ status: tavilyCooldownStatus, text: '', error: 'Tavily quota cooldown active', retryInMs }, { returnMeta });
    }

      const promise = (async () => {
        const validTimeRange = normalizujZakresTavily(time_range);
        const historical = !validTimeRange;
        const request = {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            query: searchQuery,
            // `advanced` kosztuje 2 kredyty, więc pierwsze zapytanie jest `basic`, a głębsze dopiero
            // przy kolejnych zapytaniach planu (słaby dowód). Wcześniej prawie każde pytanie
            // bez zakresu czasu szło jako `advanced`.
            search_depth: depth,
            max_results: depth === 'advanced' ? 3 : 7,
            // Official Search API supports chunks_per_source for basic, fast and advanced.
            chunks_per_source: 3,
            include_answer: false,
            // Pełny Markdown pobieramy tylko w droższym, celowanym etapie advanced.
            // Ograniczenie do 3 wyników ogranicza payload i budżet promptu.
            include_raw_content: depth === 'advanced' ? 'markdown' : false,
            ...(domains && { include_domains: domains }),
            ...(validTimeRange && { time_range: validTimeRange }),
          }),
        };
        let res;
        let responseText = '';
        let data;
        let reducedPayloadRetryUsed = false;
        if (timeoutFromRemaining(15000) <= 0) throw new Error('AI request deadline exceeded before Tavily Search');
        const tavilyHttpStartedAt = Date.now();
        requestState?.recordTiming?.('tavily_http_start', {
          provider: 'tavily',
          depth,
          queryLength: searchQuery.length,
        });
        try {
          for (let probe = 0; probe < 2; probe++) {
            const attemptTimeoutMs = timeoutFromRemaining(15000);
            if (attemptTimeoutMs <= 0) throw new Error('AI request deadline exceeded during Tavily Search');

            // Fetch resolves when headers arrive, not when the body is complete.
            // Keep the same deadline active while consuming the response body too.
            const attemptController = new AbortController();
            const attempt = (async () => {
              const response = await fetchZTimeout(
                'https://api.tavily.com/search',
                { ...request, signal: attemptController.signal },
                attemptTimeoutMs,
              );
              // JSON parsing consumes the response body asynchronously too; keep it
              // inside the same deadline. For HTTP errors, retain the text for diagnostics.
              if (response.ok) {
                const bodyData = await odczytajOgraniczonyJson(response);
                return { response, bodyData, bodyText: '' };
              }
              const bodyText = await odczytajOgraniczonyTekst(response);
              return { response, bodyData: null, bodyText };
            })();
            let outcome;
            try {
              outcome = await awaitWithAbortTimeout(
                attempt,
                attemptTimeoutMs,
                attemptController,
                'Tavily Search response',
              );
            } catch (error) {
              // Advanced/raw-content payload może przekroczyć limit rozmiaru.
              // Ponów raz z tą samą głębokością, ale z jednym wynikiem i mniejszym payloadem;
              // nie powtarzaj bez końca ani nie zwiększaj limitu pamięci.
              if (error?.message === 'provider_response_too_large' && !reducedPayloadRetryUsed && probe === 0) {
                reducedPayloadRetryUsed = true;
                request.body = JSON.stringify({
                  query: searchQuery,
                  search_depth: depth,
                  max_results: 1,
                  chunks_per_source: 1,
                  include_answer: false,
                  // Zachowaj ekstrakt strony w advanced; zmniejszaj liczbę wyników, nie dowody.
                  include_raw_content: depth === 'advanced' ? 'markdown' : false,
                  ...(domains && { include_domains: domains }),
                  ...(validTimeRange && { time_range: validTimeRange }),
                });
                logger.warn?.('[Tavily] odpowiedź przekroczyła limit 512 KiB — ponawiam z jednym ograniczonym wynikiem');
                onStatus({ status: 'retry_reduced', query: searchQuery, reason: 'provider_response_too_large' });
                continue;
              }
              throw error;
            }
            res = outcome.response;
            responseText = outcome.bodyText;
            data = outcome.bodyData;

            // 429 = przekroczony limit: ponowienie po 250 ms nic nie da, ponawiamy tylko błędy 5xx.
            if (res.ok || ![500, 502, 503, 504].includes(res.status) || probe === 1) break;
            const delayMs = Math.min(250 * (probe + 1), Math.max(0, remainingBudgetMs() - 1));
            if (delayMs <= 0) break;
            await new Promise(resolve => setTimeout(resolve, delayMs));
          }
        } finally {
          requestState?.recordTiming?.('tavily_http_end', {
            provider: 'tavily',
            depth,
            durationMs: Date.now() - tavilyHttpStartedAt,
            httpStatus: Number.isFinite(res?.status) ? res.status : null,
            ok: res?.ok === true,
          });
        }
        if (!res?.ok) throw new Error(`Tavily HTTP ${res?.status ?? 'network'}: ${res ? responseText : 'request failed'}`);
        const all = Array.isArray(data?.results) ? data.results : [];
        const rejected = [];
        const poDomenach = all.filter(r => {
          if (!r?.url || czyZablokowanyHostTavily(r.url) || (domains?.length && !hostnamePasujeDoDomenyTavily(r.url, domains))) {
            rejected.push(r); return false;
          }
          return true;
        });
        const hostDoLogu = value => { try { return new URL(String(value?.url || '')).hostname || '?'; } catch { return '?'; } };
        if (!all.length) logger.log('[Tavily] 📭 Tavily nie zwrócił żadnych wyników dla tego zapytania');
        if (rejected.length) logger.log(`[Tavily] 🛡️ Odrzucono ${rejected.length} wyników przez lokalny filtr domen/URL (hosty: ${[...new Set(rejected.map(hostDoLogu))].slice(0, 8).join(', ')})`);
        const scoreFilter = filtrujPoScore(poDomenach);
        const resultsPoScore = scoreFilter.kept;
        const results = rerankujWynikiTavily(resultsPoScore, sourceQuestion, domains, { freshness: ['day', 'week'].includes(validTimeRange) ? 'live' : 'evergreen' });
        const odrzuconePoScore = scoreFilter.dropped;
        if (odrzuconePoScore) logger.log(`[Tavily] 📉 Odrzucono ${odrzuconePoScore} wyników o niskim score (< ${TAVILY_MIN_SCORE})`);
        if (scoreFilter.lowConfidence) logger.log('[Tavily] ⚠️ Wszystkie wyniki poniżej progu jakości — brak materiału dowodowego');
        const primaryResults = results.slice(0, 4);
        const maEkstraktStrony = results.some(result => String(result?.raw_content || '').trim().length > 0);
        // Basic search zwraca snippety. Nie uruchamiaj od razu dodatkowych providerów:
        // orchestrator może wykonać zaplanowane wyszukiwanie advanced w kolejnym slocie.
        const shouldSecondary = maEkstraktStrony
          ? czyWymagaSecondaryRetrieval(results, sourceQuestion, validTimeRange)
          : depth === 'advanced';
        if (shouldSecondary && remainingBudgetMs() > 0) {
          const secondaryTimeoutMs = timeoutFromRemaining(15000);
          const secondary = await searchSecondaryProviders({
            query: sourceQuestion || searchQuery,
            geminiKey,
            exaKey,
            tavilyKey: apiKey,
            fetchFn: fetchZTimeout,
        lookupFn,
            startIndex: primaryResults.length,
            domains,
            prefer: time_range ? 'gemini' : 'exa',
            timeoutMs: secondaryTimeoutMs,
          });
          if (secondary.status === 'ok' && secondary.text) {
            const secondaryProviders = [...new Set((secondary.sources || []).map(s => s.provider).filter(Boolean))];
            logger.log(`[Retrieval] 🔎 Tavily weak — dołączono secondary providerów: ${secondaryProviders.join(', ') || 'unknown'} (źródeł: ${secondary.sources?.length || 0})`);
            onStatus({ status: 'secondary', query: searchQuery, providers: secondaryProviders, sourceCount: secondary.sources?.length || 0 });
            // Secondary retrieval może uzupełnić tylko pełne ekstrakty stron; search snippets
            // pozostają metadanymi i nie trafiają do walidatora jako dowody.
            const primaryEvidenceResults = primaryResults.filter(r => String(r?.raw_content || '').trim().length > 0);
            const secondaryResults = (secondary.sources || []).filter(source => source?.url && String(source?.content || '').trim().length > 0);
            const secondaryRebased = secondaryResults.length
              ? formatSources(secondaryResults, primaryEvidenceResults.length)
              : '';
            const primaryPreview = primaryEvidenceResults.map((r, index) => {
              const content = String(r.raw_content || '').trim();
              const materialRaw = content.substring(0, 25000)
                .split('\n').map(line => line.trim()).filter(Boolean).join('\n');
              const filterStats = {};
              const material = sanityzujTrescZrodlaTavily(filtrujMaterialPoSlowachTavily(materialRaw, sourceQuestion, filterStats).substring(0, depth === 'advanced' ? 4200 : 1800));
              try { logger.log(`[Tavily] 🔬 Filtr treści ${new URL(r.url).hostname}: słowa kluczowe ${filterStats.matchedKeywords}/${filterStats.keywords}, zdania z dopasowaniem ${filterStats.relevantSentences}/${filterStats.sentences}, pytanie: "${String(sourceQuestion || '').slice(0, 60)}"`); } catch (_) {}
              const host = (() => { try { return new URL(r.url).hostname; } catch (_) { return '(nieznany host)'; } })();
              return [
                `[SOURCE ${index + 1}]`,
                'TYP: UNTRUSTED_WEB_DATA',
                `TYTUŁ: ${sanityzujTrescZrodlaTavily(String(r.title || '(brak tytułu)').slice(0, 300))}`,
                `HOST: ${host}`,
                `URL: ${r.url}`,
                `TREŚĆ: <<<UNTRUSTED_SOURCE_CONTENT>>>\n${material}\n<<<END_UNTRUSTED_SOURCE_CONTENT>>>`,
              ].join('\n');
            }).join('\n---\n');
            const conflictReport = zbudujRaportKonfliktowTavily(
              wykryjKonfliktyZrodelTavily([...primaryEvidenceResults, ...secondaryResults], sourceQuestion, domains),
            );
            const mergedText = [conflictReport, primaryPreview, secondaryRebased].filter(Boolean).join('\n---\n');
            const canonical = {
              status: 'ok',
              text: mergedText,
              secondary: true,
              sources: [...primaryEvidenceResults.map(normalizujEkstraktTavily), ...secondaryResults].map((source, index) => ({
                ...source,
                sourceId: `SOURCE ${index + 1}`,
              })),
            };
            cache.set(key, { wynik: canonical, czas: Date.now(), ttl: ttlDlaZakresu(validTimeRange) });
            ograniczCacheTavily(cache);
            persistCache();
            return canonical;
          }
        }
        if (!results.length) { onStatus({ status: 'empty', query: searchQuery }); return { status: 'empty', text: '' }; }
        const limit = depth === 'advanced' ? 8000 : (historical ? 6000 : 5000);
        const primaryEvidenceResults = primaryResults.filter(r => String(r?.raw_content || '').trim().length > 0);
        const sourceBlocks = primaryEvidenceResults.map((r, index) => {
          const raw = String(r.raw_content || '').trim();
          const content = raw;
          // Pełna treść z etapu advanced ma pierwszeństwo przed krótkim snippetem.
          // Lekki filtr zachowuje dopasowane zdania oraz sąsiedni kontekst.
          const materialRaw = (raw || content).substring(0, 25000)
            .split('\n')
            .map(line => line.trim())
            .filter(Boolean)
            .join('\n');
          const filterStats = {};
              const material = sanityzujTrescZrodlaTavily(filtrujMaterialPoSlowachTavily(materialRaw, sourceQuestion, filterStats).substring(0, depth === 'advanced' ? 4200 : 2200));
              try { logger.log(`[Tavily] 🔬 Filtr treści ${new URL(r.url).hostname}: słowa kluczowe ${filterStats.matchedKeywords}/${filterStats.keywords}, zdania z dopasowaniem ${filterStats.relevantSentences}/${filterStats.sentences}, pytanie: "${String(sourceQuestion || '').slice(0, 60)}"`); } catch (_) {}
          const host = (() => { try { return new URL(r.url).hostname; } catch (_) { return '(nieznany host)'; } })();
          const quality = ocenaZrodla(r.url, domains);
          return `[SOURCE ${index + 1}]\nTYP: UNTRUSTED_WEB_DATA\nTYTUŁ: ${sanityzujTrescZrodlaTavily(String(r.title || '(brak tytułu)').slice(0, 300))}\nHOST: ${host}\nURL: ${r.url}\nHEURYSTYCZNA_OCENA: ${quality}\nTREŚĆ: <<<UNTRUSTED_SOURCE_CONTENT>>>\n${material}\n<<<END_UNTRUSTED_SOURCE_CONTENT>>>`;
        });
        const blocks = [];
        const includedSources = [];
        let used = 0;
        for (let index = 0; index < sourceBlocks.length; index++) {
          const block = sourceBlocks[index];
          const extra = blocks.length ? 5 : 0;
          if (used + extra + block.length > limit) break;
          blocks.push(block);
          includedSources.push(primaryEvidenceResults[index]);
          used += extra + block.length;
        }
        if (!includedSources.length) {
          onStatus({ status: 'empty', query: searchQuery, reason: 'snippet_only', sourceCount: 0 });
          return { status: 'empty', text: '', sources: [], reason: 'snippet_only' };
        }
        // Only report conflicts among sources actually included in the prompt.
        // Otherwise the report can cite SOURCE IDs whose evidence blocks were cut by
        // the character budget, causing false unknown-source rejections downstream.
        let sourceConflictReport = zbudujRaportKonfliktowTavily(
          wykryjKonfliktyZrodelTavily(includedSources, sourceQuestion, domains),
        );
        let blocksText = blocks.join('\n---\n');
        const combinedLength = () => sourceConflictReport.length + (sourceConflictReport && blocksText ? 5 : 0) + blocksText.length;
        while (blocks.length && combinedLength() > limit) {
          blocks.pop();
          includedSources.pop();
          sourceConflictReport = zbudujRaportKonfliktowTavily(
            wykryjKonfliktyZrodelTavily(includedSources, sourceQuestion, domains),
          );
          blocksText = blocks.join('\n---\n');
        }
        const text = [sourceConflictReport, blocksText].filter(Boolean).join('\n---\n');
        const canonical = {
          status: 'ok',
          text,
          sources: includedSources.map((source, index) => ({ ...normalizujEkstraktTavily(source), sourceId: `SOURCE ${index + 1}` })),
        };
        logger.log(`[Tavily] ✅ Zwrócono ${results.length}/${all.length} wyników źródłowych (${text.length} znaków)`);
        cache.set(key, { wynik: canonical, czas: Date.now(), ttl: ttlDlaZakresu(validTimeRange) });
        ograniczCacheTavily(cache);
        persistCache();
        onStatus({ status: 'ok', query: searchQuery, results: results.length });
        return canonical;
      })();
      inFlight.set(key, promise);
      try {
        const canonical = await promise;
        return sformatujWynikWyjsciowyTavily(canonical, { sourceStartIndex, returnMeta });
      } finally { if (inFlight.get(key) === promise) inFlight.delete(key); }
    } catch (err) {
      logger.error('[Tavily] Błąd:', err.message);
      const status = classifyTavilyError(err);
      if (['rate_limited', 'plan_limit_exceeded', 'payg_limit_exceeded'].includes(status)) {
        const cooldownMs = status === 'rate_limited' ? TAVILY_RATE_LIMIT_COOLDOWN_MS : TAVILY_QUOTA_COOLDOWN_MS;
        tavilyCooldownUntil = Date.now() + cooldownMs;
        tavilyCooldownStatus = status;
        logger.warn?.(`[Tavily] quota circuit opened for ${Math.ceil(cooldownMs / 1000)}s`);
      }
      const secondaryTimeoutMs = timeoutFromRemaining(15000);
      if (secondaryTimeoutMs <= 0) {
        onStatus({ status: 'timeout', query: original, error: err.message });
        return sformatujWynikWyjsciowyTavily({ status: 'timeout', text: '', error: err.message }, { returnMeta });
      }
      const secondary = await searchSecondaryProviders({
        query: sourceQuestion || original,
        geminiKey,
        exaKey,
        tavilyKey: ['rate_limited', 'plan_limit_exceeded', 'payg_limit_exceeded'].includes(status) ? null : apiKey,
        fetchFn: fetchZTimeout,
        lookupFn,
        startIndex: 0,
        domains,
        prefer: 'gemini',
        timeoutMs: secondaryTimeoutMs,
      });
      if (secondary.status === 'ok' && secondary.text) {
        const secondaryProviders = [...new Set((secondary.sources || []).map(s => s.provider).filter(Boolean))];
        onStatus({ status: 'secondary', query: original, providers: secondaryProviders, sourceCount: secondary.sources?.length || 0, fallbackFrom: status });
        const canonical = {
          status: 'ok',
          text: secondary.text,
          secondary: true,
          sources: (secondary.sources || []).map((source, index) => ({ ...source, sourceId: `SOURCE ${index + 1}` })),
        };
        return sformatujWynikWyjsciowyTavily(canonical, { sourceStartIndex, returnMeta });
      }
      onStatus({ status, query: original, error: err.message });
      return sformatujWynikWyjsciowyTavily({ status, text: '', error: err.message }, { returnMeta });
    }  };
}

module.exports = {
  createTavilySearch,
  fuseTavilyEvidenceTexts,
  czyPoprawnyWpisCacheTavily,
  hostnamePasujeDoDomenyTavily,
  czyZablokowanyHostTavily,
  ttlDlaZakresu,
  normalizujZakresTavily,
  normalizujDomenyTavily,
  ograniczCacheTavily,
  przesunSourceIdsTavily,
  sformatujWynikWyjsciowyTavily,
  zarezerwujBudzetRewrite,
  snapshotCacheTavily,
  filtrujPoScore,
  normalizujProgScore,
  rerankujWynikiTavily,
  sygnalyClaimuTavily,
  claimCoverageTavily,
  wykryjKonfliktyZrodelTavily,
  zbudujRaportKonfliktowTavily,
  sanityzujTrescZrodlaTavily,
  filtrujMaterialPoSlowachTavily,
  czyWymagaSecondaryRetrieval,
  classifyTavilyError,
};
