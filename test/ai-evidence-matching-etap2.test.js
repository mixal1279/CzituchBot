'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { findFuzzyQuoteMatch, quoteExists } = require('../ai/evidence');
const {
  spojnoscTlumaczeniaClaimu,
  sprawdzTwardeKonflikty,
  tokenyPokrywajaSie,
  pojeciaCrossLanguage,
} = require('../ai/claimValidation');
const { normalizujWynikWalidatora } = require('../ai/validator');

function evidencePayload(sourceText) {
  return ['[SOURCE 1]', 'TYTUŁ: Test', 'TREŚĆ: <<<UNTRUSTED_SOURCE_CONTENT>>>', sourceText, '<<<END_UNTRUSTED_SOURCE_CONTENT>>>'].join('\n');
}

function validateClaim({ claim, claimEn, quote, sourceText, answer }) {
  return normalizujWynikWalidatora({
    valid: true,
    reason: 'ok',
    unsupported_claims: [],
    supported: true,
    relevant: true,
    complete: true,
    hallucination: false,
    confidence: 0.95,
    claims: [{
      claim,
      claim_en: claimEn,
      supported: true,
      source_ids: ['SOURCE 1'],
      evidence_quote: quote,
      reason: 'ok',
    }],
  }, 'test-model', 'gemini', new Set(['SOURCE 1']), evidencePayload(sourceText), answer || claim);
}

// --- how-057: negacja stanu powietrznego vs twierdzenie o lądowaniu ---

test('how-057: quote negation over airborne state supports a landing claim', () => {
  const result = validateClaim({
    claim: 'Dragonrend zmusza smoka do lądowania, dzięki czemu można go atakować na ziemi.',
    claimEn: 'Dragonrend forces the dragon to land so it can be attacked on the ground.',
    quote: 'The dragon cannot remain airborne while affected by the shout, so it lands and can be attacked on the ground.',
    sourceText: 'Dragonrend is a shout that forces a dragon to land. The dragon cannot remain airborne while affected by the shout, so it lands and can be attacked on the ground.',
  });
  assert.equal(result.diagnostics.unsupportedEvidenceClaimIndexes.length, 0);
  assert.ok(['accepted', 'soft_accepted'].includes(result.status), result.status);
});

test('how-057 negative: negation over the landing itself still rejects', () => {
  const hard = sprawdzTwardeKonflikty(
    'Dragonrend does not force the dragon to land; the dragon can ignore the shout.',
    'Dragonrend forces the dragon to land.',
    { checkNegationOnly: true, evidenceQuote: 'Dragonrend does not force the dragon to land; the dragon can ignore the shout.' },
  );
  assert.equal(hard.ok, false);
});

test('how-057: claim_en airborne negation is a faithful translation', () => {
  const ok = spojnoscTlumaczeniaClaimu(
    'Dragonrend zmusza smoka do lądowania.',
    'Dragonrend does not allow the dragon to remain airborne.',
  );
  assert.equal(ok.ok, true, ok.reason);
  const bad = spojnoscTlumaczeniaClaimu(
    'Dragonrend zmusza smoka do lądowania.',
    'Dragonrend does not force the dragon to land.',
  );
  assert.equal(bad.ok, false);
});

// --- comparison-337: bounded fuzzy quote binding ---

const MINECRAFT_SOURCE = "Steve's arms are 4 pixels wide. Alex's arms are 3 pixels wide, making her model slimmer than Steve's.";

test('comparison-337: number-word paraphrase binds to the verbatim source window', () => {
  const match = findFuzzyQuoteMatch(MINECRAFT_SOURCE, "Alex's arms are three pixels wide, making her model slimmer than Steve's.");
  assert.ok(match);
  assert.match(match.quote, /3 pixels wide/);
  const result = validateClaim({
    claim: 'Alex ma węższe ramiona niż Steve: jej ramiona mają 3 piksele szerokości, a Steve\'a 4 piksele.',
    claimEn: "Alex has narrower arms than Steve: her arms are 3 pixels wide, while Steve's are 4 pixels wide.",
    quote: "Alex's arms are three pixels wide, making her model slimmer than Steve's.",
    sourceText: MINECRAFT_SOURCE,
  });
  assert.equal(result.diagnostics.unsupportedEvidenceClaimIndexes.length, 0);
  assert.ok(['accepted', 'soft_accepted'].includes(result.status), result.status);
});

test('fuzzy negative: changed number never binds', () => {
  assert.equal(findFuzzyQuoteMatch(MINECRAFT_SOURCE, "Alex's arms are two pixels wide, making her model slimmer than Steve's."), null);
});

test('fuzzy negative: invented content words never bind', () => {
  assert.equal(findFuzzyQuoteMatch(MINECRAFT_SOURCE, "Alex's arms are three pixels wide and glow brightly in the dark."), null);
});

test('fuzzy negative: ellipsis quotes stay forbidden', () => {
  assert.equal(findFuzzyQuoteMatch(MINECRAFT_SOURCE, "Alex's arms are [...] three pixels wide."), null);
  assert.equal(quoteExists(MINECRAFT_SOURCE, "Alex's arms are [...] three pixels wide."), false);
});

test('fuzzy negative: quote from another text does not bind', () => {
  assert.equal(findFuzzyQuoteMatch('Ciri is a witcher from Cintra. She travels with Geralt.', "Alex's arms are three pixels wide, making her model slimmer than Steve's."), null);
});

test('fuzzy: Polish inflection paraphrase binds', () => {
  const source = 'Ramiona Alex są węższe niż ramiona Steve\'a w modelu postaci.';
  const match = findFuzzyQuoteMatch(source, 'Ramiona Alex są węższe od ramion Steve\'a w modelu postaci.');
  assert.ok(match);
});

// --- where-169: nazwa własna w lokalnym kontekście (promień 2) ---

test('where-169: proper name two sentences away supports via bounded context', () => {
  const result = validateClaim({
    claim: 'Wielki Miecz znajduje się w wozie w pobliżu ruin Caelem w Caelid.',
    claimEn: 'The Greatsword is located in a wagon near the Caelem Ruins in Caelid.',
    quote: 'The Greatsword is inside the chest in the wagon.',
    sourceText: 'Caelem Ruins is a location in Caelid. A wagon carrying a chest can be found here. The Greatsword is inside the chest in the wagon.',
  });
  assert.equal(result.diagnostics.unsupportedEvidenceClaimIndexes.length, 0);
  assert.ok(['accepted', 'soft_accepted'].includes(result.status), result.status);
});

test('where-169 negative: name far outside the bounded window does not support', () => {
  const result = validateClaim({
    claim: 'Wielki Miecz znajduje się w wozie w pobliżu ruin Caelem w Caelid.',
    claimEn: 'The Greatsword is located in a wagon near the Caelem Ruins in Caelid.',
    quote: 'The Greatsword is inside the chest in the wagon.',
    sourceText: 'Caelem Ruins is a location in Caelid. The area is dangerous for travelers. Many enemies patrol the roads at night. A wagon carrying a chest can be found here. The Greatsword is inside the chest in the wagon.',
  });
  assert.equal(result.status, 'rejected');
});

// --- relationship-451: adopcja, pokrycie semantyczne, język claimu ---

test('relationship-451: adoptive relation concepts bridge PL and EN', () => {
  const pl = pojeciaCrossLanguage('Geralt jest przybranym ojcem Ciri.');
  const en = pojeciaCrossLanguage("Geralt is Ciri's adoptive father.");
  assert.ok(pl.has('adopcja') && en.has('adopcja'));
  assert.ok(pl.has('rodzicielstwo') && en.has('rodzicielstwo'));
});

test('relationship-451: Polish adoptive claim passes against English source', () => {
  const result = validateClaim({
    claim: 'Geralt jest przybranym ojcem Ciri.',
    claimEn: "Geralt is Ciri's adoptive father.",
    quote: "Geralt is Ciri's adoptive father.",
    sourceText: "Geralt is Ciri's adoptive father. He rescued her during the fall of Cintra.",
    answer: 'Geralt jest przybranym ojcem Ciri.',
  });
  assert.equal(result.diagnostics.unsupportedEvidenceClaimIndexes.length, 0);
  assert.ok(['accepted', 'soft_accepted'].includes(result.status), result.status);
});

test('relationship-451: correctly translated English claim is not a language mismatch', () => {
  const result = validateClaim({
    claim: 'Geralt is the adoptive father of Ciri.',
    claimEn: 'Geralt is the adoptive father of Ciri.',
    quote: "Geralt is Ciri's adoptive father.",
    sourceText: "Geralt is Ciri's adoptive father. He rescued her during the fall of Cintra.",
    answer: 'Geralt jest przybranym ojcem Ciri. Uratował ją podczas upadku Cintry.',
  });
  assert.deepEqual(result.diagnostics.claimLanguageMismatchIndexes, []);
});

test('relationship-451 negative: unrelated English claim still mismatches', () => {
  const result = validateClaim({
    claim: 'Geralt is a witcher from Rivia.',
    claimEn: 'Geralt is a witcher from Rivia.',
    quote: "Geralt is Ciri's adoptive father.",
    sourceText: "Geralt is Ciri's adoptive father. He rescued her during the fall of Cintra.",
    answer: 'Geralt jest przybranym ojcem Ciri. Uratował ją podczas upadku Cintry.',
  });
  assert.deepEqual(result.diagnostics.claimLanguageMismatchIndexes, [0]);
});

// --- outcome-393: dies/ginie ---

test('outcome-393: death concept covers dies and ginie', () => {
  assert.ok(pojeciaCrossLanguage('Vesemir dies during the battle.').has('zabojstwo'));
  assert.ok(pojeciaCrossLanguage('Vesemir ginie podczas bitwy.').has('zabojstwo'));
});

test('outcome-393: Vesemir death claim passes', () => {
  const result = validateClaim({
    claim: 'Vesemir ginie podczas bitwy w Kaer Morhen.',
    claimEn: 'Vesemir dies during the Battle of Kaer Morhen.',
    quote: 'Vesemir dies during the Battle of Kaer Morhen, killed by Imlerith.',
    sourceText: 'Vesemir dies during the Battle of Kaer Morhen, killed by Imlerith. Geralt mourns his mentor.',
    answer: 'Vesemir ginie podczas bitwy w Kaer Morhen.',
  });
  assert.equal(result.diagnostics.unsupportedEvidenceClaimIndexes.length, 0);
  assert.ok(['accepted', 'soft_accepted'].includes(result.status), result.status);
});

test('outcome-393 negative: survival claim against death evidence rejects', () => {
  const result = validateClaim({
    claim: 'Vesemir przeżywa bitwę w Kaer Morhen.',
    claimEn: 'Vesemir survives the Battle of Kaer Morhen.',
    quote: 'Vesemir dies during the Battle of Kaer Morhen, killed by Imlerith.',
    sourceText: 'Vesemir dies during the Battle of Kaer Morhen, killed by Imlerith. Geralt mourns his mentor.',
    answer: 'Vesemir przeżywa bitwę w Kaer Morhen. Geralt opłakuje swojego mentora.',
  });
  assert.equal(result.status, 'rejected');
});

// --- dopasowanie tokenów: odmiany PL/EN ---

test('token matching: Polish and English inflections share stems', () => {
  assert.equal(tokenyPokrywajaSie('adoptowana', 'adoptowane'), true);
  assert.equal(tokenyPokrywajaSie('przybrany', 'przybranym'), true);
  assert.equal(tokenyPokrywajaSie('ramiona', 'ramion'), true);
  assert.equal(tokenyPokrywajaSie('forces', 'forced'), true);
  assert.equal(tokenyPokrywajaSie('ladowania', 'ladowanie'), true);
  assert.equal(tokenyPokrywajaSie('smoka', 'smok'), false);
  assert.equal(tokenyPokrywajaSie('kota', 'kot'), false);
});
