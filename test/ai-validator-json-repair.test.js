'use strict';

// Etap 1 planu naprawy AI: składniowa naprawa JSON walidatora dla providerów
// bez strict json_schema (xKiro zwraca json_object). Naprawa nie może sama
// zaakceptować odpowiedzi — o tym nadal decyduje normalizujWynikWalidatora.

const test = require('node:test');
const assert = require('node:assert/strict');

const { wytnijJsonWalidatora, naprawJsonWalidatora, normalizujWynikWalidatora } = require('../ai/validator');

const VERDICT = {
  valid: true,
  reason: 'The claim is supported by the source.',
  confidence: 0.99,
  unsupported_claims: [],
  supported: true,
  relevant: true,
  complete: true,
  hallucination: false,
  claims: [{
    claim: 'Portal 2 was released on 19 April 2011.',
    claim_en: 'Portal 2 was released on 19 April 2011.',
    supported: true,
    source_ids: ['SOURCE 1'],
    evidence_quote: 'Portal 2 was released on 19 April 2011.',
    reason: 'Exact source quote.',
  }],
};

test('poprawny JSON przechodzi bez zmian', () => {
  assert.deepEqual(wytnijJsonWalidatora(JSON.stringify(VERDICT)), VERDICT);
});

test('przecinki na końcu obiektu i tablicy są naprawiane', () => {
  const broken = '{"valid":true,"reason":"ok","confidence":0.9,"unsupported_claims":[],' +
    '"claims":[{"claim":"x","supported":true,},],}';
  const parsed = wytnijJsonWalidatora(broken);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.claims[0].supported, true);
});

test('surowy znak nowej linii i tabulator w stringu są escapowane', () => {
  const broken = '{"valid":false,"reason":"pierwsza linia\ndruga\tlinia","confidence":0.5,"unsupported_claims":[],"claims":[]}';
  const parsed = wytnijJsonWalidatora(broken);
  assert.equal(parsed.reason, 'pierwsza linia\ndruga\tlinia');
});

test('pojedyncze cudzysłowy i klucze bez cudzysłowów są naprawiane', () => {
  const broken = "{valid: True, reason: 'it\\'s supported', confidence: 0.8, unsupported_claims: [], claims: [], hallucination: False, extra: None}";
  const parsed = wytnijJsonWalidatora(broken);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.reason, "it's supported");
  assert.equal(parsed.hallucination, false);
  assert.equal(parsed.extra, null);
});

test('komentarze w JSON są usuwane', () => {
  const broken = '{"valid":true, // werdykt\n"reason":"ok","confidence":0.9,"unsupported_claims":[],"claims":[]}';
  assert.equal(wytnijJsonWalidatora(broken).valid, true);
});

test('JSON otoczony tekstem z przecinkiem na końcu jest naprawiany', () => {
  const broken = 'Oto werdykt: {"valid":true,"reason":"ok","confidence":0.9,"unsupported_claims":[],"claims":[],} koniec';
  assert.equal(wytnijJsonWalidatora(broken).valid, true);
});

test('ucięty JSON (finish_reason=length) zachowuje kompletne pola początkowe', () => {
  const full = JSON.stringify(VERDICT);
  const truncated = full.slice(0, full.indexOf(']}')); // urwany przed domknięciem claims i obiektu
  const parsed = wytnijJsonWalidatora(truncated);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.claims.length, 1);
  assert.equal(parsed.claims[0].evidence_quote, 'Portal 2 was released on 19 April 2011.');
});

test('ucięcie w środku stringa domyka string bez wymyślania dalszej treści', () => {
  const broken = '{"valid":false,"reason":"brak dowodu na tę dat';
  const parsed = wytnijJsonWalidatora(broken);
  assert.equal(parsed.valid, false);
  assert.equal(parsed.reason, 'brak dowodu na tę dat');
});

test('ucięty drugi claim nie kasuje pierwszego kompletnego', () => {
  const broken = '{"valid":true,"reason":"ok","confidence":0.9,"unsupported_claims":[],"claims":[' +
    '{"claim":"a","supported":true,"source_ids":["SOURCE 1"],"evidence_quote":"q"},' +
    '{"claim":"b","supported":tr';
  const parsed = wytnijJsonWalidatora(broken);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.claims[0].claim, 'a');
});

test('niedopasowane nawiasy (garbage) nadal zwracają null', () => {
  assert.equal(wytnijJsonWalidatora('{"valid":true,"claims":[}'), null);
  assert.equal(naprawJsonWalidatora('to nie jest json'), null);
  assert.equal(naprawJsonWalidatora(''), null);
});

test('naprawa nigdy nie wymyśla wartości pól', () => {
  assert.equal(wytnijJsonWalidatora('{"valid":'), null);
  assert.equal(wytnijJsonWalidatora('{"valid":tru'), null);
});

test('naprawiony JSON nadal musi przejść lokalny kontrakt walidatora', () => {
  // Składniowo naprawialny, ale bez confidence/claims kontrakt ma go odrzucić.
  const parsed = wytnijJsonWalidatora('{"valid":true,"reason":"ok",}');
  assert.equal(parsed.valid, true);
  const normalized = normalizujWynikWalidatora(parsed, 'test-model', 'xkiro', null, '', '');
  assert.equal(normalized, null);
});

test('naprawa nie zmienia znaczenia poprawnego JSON z nawiasami w stringach', () => {
  const verdict = { ...VERDICT, reason: 'Zawiera {nawias} i [listę], oraz "cudzysłów".' };
  assert.deepEqual(wytnijJsonWalidatora(JSON.stringify(verdict)), verdict);
});
