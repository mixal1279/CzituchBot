'use strict';
process.env.CZITUCHBOT_SKIP_STARTUP_IO = '1';
process.env.AI_GROQ_TPM_GUARD = '0';
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'test-placeholder';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildAnswerPlan,
  assessAnswerCompleteness,
  buildCoverageRepairFeedback,
  describeMissingCoverage,
} = require('../ai/answer-plan');
const {
  hasCausalEvidenceSignal,
  buildCausalSecondRoundQueries,
  shouldRunCausalSecondRound,
} = require('../ai/retrieval');
const { zapytajAI } = require('../czituch_bot');

// Etap 3 naprawy AI: checklista faktów, naprawa celowana w braki, druga runda
// retrieval przyczynowego i anty-abstynencja. Regresje na scenariuszach
// why-001/why-002 (biografie bez sygnału przyczynowego -> odmowa).

test('fact checklist names concrete coverage per question aspect', () => {
  const why = buildAnswerPlan('Dlaczego Geralt zgodził się pomóc Baronowi w grze The Witcher 3: Wild Hunt?', {
    intent: 'lore', is_lore: true, game: 'The Witcher 3: Wild Hunt',
  });
  assert.deepEqual(why.factChecklist.map(item => item.id), ['entity_named', 'why_event', 'why_cause']);
  assert.match(why.instruction, /CHECKLISTA FAKTÓW/);
  assert.match(why.instruction, /przyczynę lub motyw wyłącznie z dowodu/);
  assert.match(why.instruction, /zamiast odmawiać całej odpowiedzi/);

  const where = buildAnswerPlan('Gdzie znajduje się Wielki Miecz w Elden Ring?', {
    intent: 'gameplay', is_gameplay: true, game: 'Elden Ring',
  });
  assert.ok(where.factChecklist.some(item => item.id === 'where_place'));
  assert.ok(where.factChecklist.some(item => item.id === 'where_landmark'));

  const comparison = buildAnswerPlan('Czym różni się model Steve od Alex w Minecraft?', {
    intent: 'gameplay', is_gameplay: true, game: 'Minecraft',
  });
  assert.ok(comparison.factChecklist.some(item => item.id === 'comparison_both'));
  assert.ok(comparison.factChecklist.some(item => item.id === 'comparison_difference'
    && item.factTypes.includes('number')));

  const who = buildAnswerPlan('Kim jest Astarion w Baldur\'s Gate 3?', {
    intent: 'lore', is_lore: true, game: "Baldur's Gate 3",
  });
  assert.ok(who.factChecklist.some(item => item.id === 'who_identity'));
  assert.ok(who.factChecklist.some(item => item.id === 'who_role'));

  const quantity = buildAnswerPlan('Ile trwa walka z Malenią w Elden Ring?', {
    intent: 'gameplay', is_gameplay: true, game: 'Elden Ring',
  });
  assert.ok(quantity.factChecklist.some(item => item.id === 'quantity_value'
    && item.factTypes.includes('number')));

  const outcome = buildAnswerPlan('Co się stało z Vesemirem w The Witcher 3?', {
    intent: 'lore', is_lore: true, game: 'The Witcher 3',
  });
  assert.ok(outcome.factChecklist.some(item => item.id === 'outcome_event'));
});

test('completeness gate reports concrete missing labels without duplicates', () => {
  const plan = buildAnswerPlan('Dlaczego Geralt zgodził się pomóc Baronowi w grze The Witcher 3: Wild Hunt?', {
    intent: 'lore', is_lore: true, game: 'The Witcher 3: Wild Hunt',
  });
  const completeness = assessAnswerCompleteness('Geralt jest wiedźminem.', plan);
  assert.deepEqual(completeness.missing, ['why', 'causal_explanation']);
  const whyDetail = completeness.missingDetails.find(detail => detail.id === 'why');
  assert.ok(whyDetail.labels.some(label => /przyczynę lub motyw/.test(label)));

  const feedback = buildCoverageRepairFeedback(plan, completeness.missing);
  assert.match(feedback, /BRAKUJĄCE ELEMENTY POKRYCIA/);
  assert.match(feedback, /wyłącznie na podstawie DANYCH REFERENCYJNYCH/);
  assert.match(feedback, /odpowiedz częściowo/);
  assert.match(feedback, /odmowa jest dozwolona tylko przy faktycznie pustych źródłach/);
  // Etykieta przyczyny należy do slotów why i causal_explanation — raz, nie dwa.
  assert.equal((feedback.match(/przyczynę lub motyw wyłącznie/g) || []).length, 1);
  assert.equal(buildCoverageRepairFeedback(plan, []), '');
  assert.deepEqual(describeMissingCoverage(plan, []), []);
});

test('causal evidence signal requires a causal sentence about the questioned entity', () => {
  const question = 'Dlaczego Geralt zgodził się pomóc Baronowi w grze The Witcher 3: Wild Hunt?';
  const biography = 'Geralt of Rivia is the main protagonist of the Witcher series. '
    + 'He is a witcher, a mutated monster hunter for hire from the School of the Wolf.';
  const quest = 'Geralt agrees to help the Baron because the Baron promises information '
    + 'about Ciri in exchange for finding his missing wife and daughter.';
  const unrelated = 'The bridge collapsed because the supports were weakened by rust.';
  assert.equal(hasCausalEvidenceSignal(biography, question), false);
  assert.equal(hasCausalEvidenceSignal(quest, question), true);
  assert.equal(hasCausalEvidenceSignal(unrelated, question), false);
  assert.equal(hasCausalEvidenceSignal('', question), false);
});

test('causal second-round queries target quest motivation without duplicating the game', () => {
  const queries = buildCausalSecondRoundQueries(
    'Dlaczego Geralt zgodził się pomóc Baronowi w grze The Witcher 3: Wild Hunt?',
    { game: 'The Witcher 3: Wild Hunt' },
  );
  assert.equal(queries.length, 2);
  assert.match(queries[0], /The Witcher 3: Wild Hunt/);
  assert.match(queries[0], /Baronowi/);
  assert.match(queries[0], /why motivation reason quest wiki/);
  assert.equal((queries[0].match(/Wild Hunt/g) || []).length, 1);
});

test('causal second round runs only conditionally with hard budget limits', () => {
  const question = 'Dlaczego Geralt zgodził się pomóc Baronowi w grze The Witcher 3: Wild Hunt?';
  const biography = 'Geralt of Rivia is the main protagonist of the Witcher series.';
  const quest = 'Geralt agrees to help the Baron because the Baron promises information about Ciri.';
  const base = {
    causalQuestion: true, question, searchesUsed: 2, maxSearches: 4, remainingMs: 60000,
  };
  assert.deepEqual(
    shouldRunCausalSecondRound({ ...base, evidenceText: biography, evidenceStatus: 'ok' }),
    { run: true, reason: 'no_causal_signal' },
  );
  assert.deepEqual(
    shouldRunCausalSecondRound({ ...base, evidenceText: biography, evidenceStatus: 'weak' }),
    { run: true, reason: 'weak_evidence' },
  );
  assert.deepEqual(
    shouldRunCausalSecondRound({ ...base, evidenceText: '', evidenceStatus: 'ok' }),
    { run: true, reason: 'empty_evidence' },
  );
  assert.deepEqual(
    shouldRunCausalSecondRound({ ...base, evidenceText: quest, evidenceStatus: 'ok' }),
    { run: false, reason: 'causal_signal_present' },
  );
  assert.deepEqual(
    shouldRunCausalSecondRound({ ...base, evidenceText: quest, evidenceStatus: 'weak' }),
    { run: false, reason: 'causal_signal_present' },
  );
  assert.equal(shouldRunCausalSecondRound({
    ...base, causalQuestion: false, evidenceText: biography, evidenceStatus: 'weak',
  }).run, false);
  assert.equal(shouldRunCausalSecondRound({
    ...base, evidenceText: biography, evidenceStatus: 'weak', alreadyRan: true,
  }).run, false);
  assert.equal(shouldRunCausalSecondRound({
    ...base, evidenceText: biography, evidenceStatus: 'weak', searchesUsed: 4,
  }).run, false);
  assert.equal(shouldRunCausalSecondRound({
    ...base, evidenceText: biography, evidenceStatus: 'weak', remainingMs: 10000,
  }).run, false);
});

const BIOGRAPHY_FILLER = 'Geralt of Rivia is a witcher from the School of the Wolf. '
  + 'He carries two swords, steel and silver, and travels the Continent hunting monsters for coin. ';
const QUEST_TEXT = 'Geralt agrees to help the Baron because the Baron promises information '
  + 'about Ciri in exchange for finding his missing wife and daughter. '
  + 'The quest is called Family Matters and takes place in Velen. ';

function sourceBlock(index, title, content) {
  return [
    `[SOURCE ${index}]`,
    `TYTUŁ: ${title}`,
    'TREŚĆ: <<<UNTRUSTED_SOURCE_CONTENT>>>',
    content,
    '<<<END_UNTRUSTED_SOURCE_CONTENT>>>',
  ].join('\n');
}

async function runWhyScenario({ causalSignalInFirstRound }) {
  const queries = [];
  const sent = [];
  const answer = 'Geralt zgodził się pomóc Baronowi, ponieważ Baron obiecał mu informacje '
    + 'o Ciri w zamian za odnalezienie żony i córki.';
  const fakeGroq = {
    chat: { completions: { create: async () => ({ choices: [{ message: { content: answer }, finish_reason: 'stop' }] }) } },
  };
  const fakeSearch = async (query, options = {}) => {
    queries.push(String(query));
    const offset = Number(options.sourceStartIndex || 0);
    const isSecondRound = /why motivation reason quest wiki/.test(String(query));
    const content = (isSecondRound || causalSignalInFirstRound)
      ? QUEST_TEXT.repeat(6)
      : BIOGRAPHY_FILLER.repeat(8);
    return {
      status: 'ok',
      text: [
        sourceBlock(offset + 1, 'The Witcher 3 — źródło A', content),
        sourceBlock(offset + 2, 'The Witcher 3 — źródło B', content),
      ].join('\n'),
      meta: { sourceCount: 2 },
    };
  };
  const fakeValidator = async () => ({
    status: 'accepted', ok: true, valid: true, supported: true, relevant: true,
    complete: true, hallucination: false, confidence: 0.95, unsupported_claims: [],
    claims: [{
      claim: answer,
      supported: true,
      source_ids: ['SOURCE 1'],
      evidence_quote: 'Geralt agrees to help the Baron because the Baron promises information about Ciri in exchange for finding his missing wife and daughter.',
    }],
    reason: 'fixture: potwierdzone',
  });

  await zapytajAI(
    'tester',
    'Dlaczego Geralt zgodził się pomóc Baronowi w grze The Witcher 3: Wild Hunt?',
    [],
    'Odpowiadaj po polsku. Korzystaj wyłącznie z danych referencyjnych.',
    async message => sent.push(String(message)),
    {
      aiProfile: 'generic',
      memoryUserId: `why-etap3-${causalSignalInFirstRound ? 'signal' : 'bio'}`,
      __testDeps: {
        groq: fakeGroq,
        searchTavily: fakeSearch,
        validateAI: fakeValidator,
        loadMemory: async () => [],
      },
    },
  );
  return { queries, sent };
}

test('why-001/002 regression: biography-only evidence triggers causal second round before generation', async () => {
  const { queries, sent } = await runWhyScenario({ causalSignalInFirstRound: false });
  assert.ok(
    queries.some(query => /why motivation reason quest wiki/.test(query)),
    `druga runda przyczynowa powinna wykonać celowane wyszukiwanie; zapytania: ${JSON.stringify(queries)}`,
  );
  assert.ok(queries.length <= 4, `twardy limit wyszukiwań dla pytań why; wykonano ${queries.length}`);
  assert.match(sent.at(-1) || '', /Baronowi/);
  assert.match(sent.at(-1) || '', /Ciri/);
  assert.doesNotMatch(sent.at(-1) || '', /nie mam wystarczających danych/i);
});

test('why question with causal signal in first round does not spend the extra search', async () => {
  const { queries, sent } = await runWhyScenario({ causalSignalInFirstRound: true });
  assert.ok(
    !queries.some(query => /why motivation reason quest wiki/.test(query)),
    `sygnał przyczynowy w pierwszej rundzie nie powinien wyzwalać drugiej; zapytania: ${JSON.stringify(queries)}`,
  );
  assert.match(sent.at(-1) || '', /Baronowi/);
});
