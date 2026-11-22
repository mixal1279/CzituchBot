'use strict';
process.env.CZITUCHBOT_SKIP_STARTUP_IO = '1';
process.env.AI_GROQ_TPM_GUARD = '0';
// czituch_bot.js snapshots provider keys during module initialization.
// Set a non-secret test placeholder before requiring it so Gemini repair
// fallback can reach the mocked global.fetch transport below.
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || ['unit', 'test', 'placeholder'].join('-');

const test = require('node:test');
const assert = require('node:assert/strict');
const { zapytajAI } = require('../czituch_bot');

test('actual zapytajAI pipeline survives validator rejection and succeeds after mocked supplemental retrieval', async () => {
  let groqCalls = 0;
  let retrievalCalls = 0;
  let validatorCalls = 0;
  const sent = [];

  const fakeGroq = {
    chat: {
      completions: {
        create: async (request) => {
          groqCalls++;
          if (groqCalls === 1) {
            return { choices: [{ message: { content: 'Portal 2 Wheatley GLaDOS kontrola' } }] };
          }
          return {
            choices: [{
              message: {
                content: 'Wheatley zostaje przeniesiony do ciała GLaDOS i uzyskuje kontrolę nad systemem Aperture.',
              },
              finish_reason: 'stop',
            }],
          };
        },
      },
    },
  };

  const fakeSearch = async (_query, options = {}) => {
    retrievalCalls++;
    const offset = Number(options.sourceStartIndex || 0);
    const first = offset + 1;
    return {
      status: 'ok',
      text: [
        `[SOURCE ${first}]`,
        'TYTUŁ: Portal 2 — źródło A',
        'TREŚĆ: <<<UNTRUSTED_SOURCE_CONTENT>>>',
        'Wheatley zostaje przeniesiony do ciała GLaDOS i uzyskuje kontrolę nad systemem Aperture.',
        '<<<END_UNTRUSTED_SOURCE_CONTENT>>>',
        '',
        `[SOURCE ${first + 1}]`,
        'TYTUŁ: Portal 2 — źródło B',
        'TREŚĆ: <<<UNTRUSTED_SOURCE_CONTENT>>>',
        'Po transferze do ciała GLaDOS Wheatley przejmuje kontrolę nad systemem.',
        'Dodatkowy kontekst fixture: transfer, system Aperture, GLaDOS i Wheatley są opisane w tym samym źródle testowym. '.repeat(12),
        '<<<END_UNTRUSTED_SOURCE_CONTENT>>>',
      ].join('\n'),
      meta: { sourceCount: 2 },
    };
  };

  const fakeValidator = async () => {
    validatorCalls++;
    if (validatorCalls === 1) {
      return {
        status: 'rejected',
        ok: false,
        valid: false,
        supported: false,
        relevant: true,
        complete: false,
        hallucination: true,
        confidence: 0.2,
        unsupported_claims: ['brak potwierdzenia claimu'],
        claims: [],
        reason: 'fixture: wymuszone odrzucenie pierwszej generacji',
      };
    }
    return {
      status: 'accepted',
      ok: true,
      valid: true,
      supported: true,
      relevant: true,
      complete: true,
      hallucination: false,
      confidence: 0.96,
      unsupported_claims: [],
      claims: [{
        claim: 'Wheatley zostaje przeniesiony do ciała GLaDOS i uzyskuje kontrolę nad systemem Aperture.',
        supported: true,
        source_ids: ['SOURCE 1'],
        evidence_quote: 'Wheatley zostaje przeniesiony do ciała GLaDOS i uzyskuje kontrolę nad systemem Aperture.',
      }],
      reason: 'fixture: potwierdzone',
    };
  };

  const prevGeminiKey = process.env.GEMINI_API_KEY;
  const prevXkiroKey = process.env.XKIRO_API_KEY;
  const prevFetch = global.fetch;
  delete process.env.XKIRO_API_KEY;
  const geminiPayload = JSON.stringify({
    candidates: [{
      finishReason: 'STOP',
      content: {
        parts: [{
          text: 'Wheatley zostaje przeniesiony do ciała GLaDOS i uzyskuje kontrolę nad systemem Aperture.',
        }],
      },
    }],
  });
  global.fetch = async (url) => {
    const href = String(url || '');
    let parsedUrl;
    try {
      parsedUrl = new URL(href);
    } catch {
      parsedUrl = null;
    }
    if (
      parsedUrl
      && parsedUrl.protocol === 'https:'
      && parsedUrl.hostname === 'generativelanguage.googleapis.com'
    ) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => geminiPayload,
        json: async () => JSON.parse(geminiPayload),
      };
    }
    if (typeof prevFetch === 'function') return prevFetch(url);
    throw new Error(`Unexpected fetch in E2E test: ${href}`);
  };
  try {
    await zapytajAI(
      'tester',
      'Co dzieje się z Wheatleyem w Portal 2?',
      [],
      'Odpowiadaj po polsku. Korzystaj wyłącznie z danych referencyjnych.',
      async message => sent.push(String(message)),
      {
        aiProfile: 'generic',
        memoryUserId: 'e2e-test-user',
        __testDeps: {
          groq: fakeGroq,
          searchTavily: fakeSearch,
          validateAI: fakeValidator,
          loadMemory: async () => [],
          maxWyszukanTavily: 3,
        },
      },
    );
  } finally {
    global.fetch = prevFetch;
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    if (prevXkiroKey === undefined) delete process.env.XKIRO_API_KEY;
    else process.env.XKIRO_API_KEY = prevXkiroKey;
  }

  assert.ok(groqCalls >= 2, `oczekiwano co najmniej dwóch wywołań Groq, było ${groqCalls}`);
  assert.ok(retrievalCalls >= 1, 'pipeline powinien wykonać retrieval');
  assert.equal(validatorCalls, 2, 'pipeline powinien wykonać validator przed i po retry');
  assert.ok(sent.length >= 1, 'pipeline powinien wysłać odpowiedź');
  assert.match(sent.at(-1), /Wheatley/i);
  assert.match(sent.at(-1), /GLaDOS/i);
});

test('boss fight question skips HLTB and goes straight to Tavily', async () => {
  let hltbCalls = 0;
  let retrievalCalls = 0;
  const sent = [];
  const answer = 'Walka z Malenią trwa 5 minut.';
  const fakeGroq = {
    chat: { completions: { create: async () => ({ choices: [{ message: { content: answer }, finish_reason: 'stop' }] }) } },
  };
  const fakeSearch = async () => {
    retrievalCalls++;
    return {
      status: 'ok',
      text: [
        '[SOURCE 1]',
        'TYTUŁ: Nagranie testowe z walki z Malenią',
        'TREŚĆ: <<<UNTRUSTED_SOURCE_CONTENT>>>',
        'Walka z Malenią trwa 5 minut.',
        '<<<END_UNTRUSTED_SOURCE_CONTENT>>>',
        '[SOURCE 2]',
        'TYTUŁ: Druga relacja testowa',
        'TREŚĆ: <<<UNTRUSTED_SOURCE_CONTENT>>>',
        'Nagranie walki z Malenią ma długość 5 minut.',
        '<<<END_UNTRUSTED_SOURCE_CONTENT>>>',
      ].join('\n'),
      meta: { sourceCount: 2 },
    };
  };
  const fakeValidator = async () => ({
    status: 'accepted', ok: true, valid: true, supported: true, relevant: true,
    complete: true, hallucination: false, confidence: 0.95, unsupported_claims: [],
    claims: [{ claim: answer, supported: true, source_ids: ['SOURCE 1'], evidence_quote: answer }],
    reason: 'fixture: potwierdzone',
  });

  await zapytajAI(
    'tester',
    'Ile trwa walka z Malenią w Elden Ring?',
    [],
    'Odpowiadaj po polsku. Korzystaj wyłącznie z danych referencyjnych.',
    async message => sent.push(String(message)),
    {
      aiProfile: 'generic',
      memoryUserId: 'hltb-fallback-test',
      __testDeps: {
        groq: fakeGroq,
        searchTavily: fakeSearch,
        validateAI: fakeValidator,
        loadMemory: async () => [],
        pobierzCzasHLTB: async () => { hltbCalls++; return null; },
        maxWyszukanTavily: 3,
      },
    },
  );

  // HLTB podaje czas przejścia całej gry; nawet trafienie dałoby błędną odpowiedź na pytanie o czas walki.
  assert.equal(hltbCalls, 0, 'pytanie o walkę nie powinno trafiać do HLTB');
  assert.ok(retrievalCalls >= 1, 'pipeline powinien od razu wykonać wyszukiwanie Tavily');
  assert.match(sent.at(-1) || '', /Malenią/i, 'pipeline powinien wysłać odpowiedź po retrievalu');
});

test('HLTB miss falls through to Tavily for a completion time question', async () => {
  let hltbCalls = 0;
  let retrievalCalls = 0;
  const sent = [];
  const answer = 'Przejście Elden Ring trwa około 60 godzin.';
  const fakeGroq = {
    chat: { completions: { create: async () => ({ choices: [{ message: { content: answer }, finish_reason: 'stop' }] }) } },
  };
  const fakeSearch = async () => {
    retrievalCalls++;
    return {
      status: 'ok',
      text: [
        '[SOURCE 1]',
        'TYTUŁ: Czas przejścia Elden Ring',
        'TREŚĆ: <<<UNTRUSTED_SOURCE_CONTENT>>>',
        'Przejście Elden Ring trwa około 60 godzin.',
        '<<<END_UNTRUSTED_SOURCE_CONTENT>>>',
        '[SOURCE 2]',
        'TYTUŁ: Druga relacja o czasie gry',
        'TREŚĆ: <<<UNTRUSTED_SOURCE_CONTENT>>>',
        'Główny wątek Elden Ring zajmuje około 60 godzin.',
        '<<<END_UNTRUSTED_SOURCE_CONTENT>>>',
      ].join('\n'),
      meta: { sourceCount: 2 },
    };
  };
  const fakeValidator = async () => ({
    status: 'accepted', ok: true, valid: true, supported: true, relevant: true,
    complete: true, hallucination: false, confidence: 0.95, unsupported_claims: [],
    claims: [{ claim: answer, supported: true, source_ids: ['SOURCE 1'], evidence_quote: answer }],
    reason: 'fixture: potwierdzone',
  });

  await zapytajAI(
    'tester',
    'Ile trwa Elden Ring?',
    [],
    'Odpowiadaj po polsku. Korzystaj wyłącznie z danych referencyjnych.',
    async message => sent.push(String(message)),
    {
      aiProfile: 'generic',
      memoryUserId: 'hltb-fallback-test-2',
      __testDeps: {
        groq: fakeGroq,
        searchTavily: fakeSearch,
        validateAI: fakeValidator,
        loadMemory: async () => [],
        pobierzCzasHLTB: async () => { hltbCalls++; return null; },
        maxWyszukanTavily: 3,
      },
    },
  );

  assert.equal(hltbCalls, 1, 'HLTB powinien zostać sprawdzony dla rozpoznanego tytułu');
  assert.ok(retrievalCalls >= 1, 'po braku HLTB pipeline powinien wykonać wyszukiwanie Tavily');
  assert.match(sent.at(-1) || '', /Elden Ring/i, 'pipeline powinien wysłać odpowiedź po retrievalu');
});
