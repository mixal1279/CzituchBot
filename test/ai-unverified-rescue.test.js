'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { czyMoznaPublikowacUnverifiedPoOdrzuceniu } = require('../ai/validator');
const { decideValidation, finalText } = require('../ai/pipeline');

const BRAMKI_OK = {
  hasEvidence: true,
  isRefusal: false,
  localFactsOk: true,
  localFormatOk: true,
  completenessAccepted: true,
};

function walidacjaOdrzuconaZBrankami(overrides = {}) {
  const diagnostics = {
    localRejectReasons: ['model_marked_incomplete', 'unsupported_claims_reported'],
    hardOverclaimClaimIndexes: [],
    questionCoverage: { ok: true, totalParts: 1, coveredParts: 1, uncoveredParts: [] },
    claimSupport: {
      totalClaims: 2,
      claimSupportUsableRate: 1,
      claimSupportPassRate: 1,
      verdictCounts: { entailed: 2, partial: 0, unsupported: 0, contradicted: 0, unverifiable: 0 },
      claimSourceVerdictCounts: { supported: 2, partial: 0, contradicted: 0, not_enough_evidence: 0, unsupported_by_cited_source: 0 },
      records: [
        { claimIndex: 0, quoteVerified: true, verdict: 'entailed' },
        { claimIndex: 1, quoteVerified: true, verdict: 'entailed' },
      ],
    },
    ...(overrides.diagnostics || {}),
  };
  return {
    status: 'rejected',
    reason: 'model uznał odpowiedź za niekompletną',
    ...overrides,
    diagnostics,
  };
}

test('rejected answer with all deterministic gates passed publishes as UNVERIFIED', () => {
  const rescue = czyMoznaPublikowacUnverifiedPoOdrzuceniu(walidacjaOdrzuconaZBrankami(), BRAMKI_OK);
  assert.equal(rescue.ok, true);

  const decision = decideValidation('unverified', { allowRetry: false });
  assert.equal(decision.finalStatus, 'unverified');
  const text = finalText('Geralt pomógł Baronowi, aby odnaleźć Ciri.', decision.finalStatus, {});
  assert.match(text, /^⚠️ Odpowiedź niezweryfikowana/);
  assert.match(text, /Geralt pomógł Baronowi/);
});

test('rejection without a positive second opinion stays rejected when support is weak', () => {
  const walidacja = walidacjaOdrzuconaZBrankami({
    diagnostics: {
      claimSupport: {
        totalClaims: 3,
        claimSupportUsableRate: 0.33,
        verdictCounts: { entailed: 1, partial: 0, unsupported: 2, contradicted: 0, unverifiable: 0 },
        claimSourceVerdictCounts: { supported: 1, partial: 0, contradicted: 0, not_enough_evidence: 0, unsupported_by_cited_source: 2 },
        records: [
          { claimIndex: 0, quoteVerified: true, verdict: 'entailed' },
          { claimIndex: 1, quoteVerified: true, verdict: 'unsupported' },
          { claimIndex: 2, quoteVerified: true, verdict: 'unsupported' },
        ],
      },
    },
  });
  assert.equal(czyMoznaPublikowacUnverifiedPoOdrzuceniu(walidacja, BRAMKI_OK).ok, false);
});

test('unverified rescue never publishes a refusal answer', () => {
  const rescue = czyMoznaPublikowacUnverifiedPoOdrzuceniu(
    walidacjaOdrzuconaZBrankami(),
    { ...BRAMKI_OK, isRefusal: true },
  );
  assert.equal(rescue.ok, false);
});

test('unverified rescue requires every claim quote to be verified verbatim', () => {
  const walidacja = walidacjaOdrzuconaZBrankami({
    diagnostics: {
      claimSupport: {
        totalClaims: 2,
        claimSupportUsableRate: 1,
        verdictCounts: { entailed: 2, partial: 0, unsupported: 0, contradicted: 0, unverifiable: 0 },
        claimSourceVerdictCounts: { supported: 2, partial: 0, contradicted: 0, not_enough_evidence: 0, unsupported_by_cited_source: 0 },
        records: [
          { claimIndex: 0, quoteVerified: true, verdict: 'entailed' },
          { claimIndex: 1, quoteVerified: false, verdict: 'entailed' },
        ],
      },
    },
  });
  assert.equal(czyMoznaPublikowacUnverifiedPoOdrzuceniu(walidacja, BRAMKI_OK).ok, false);
});

test('unverified rescue blocks contradicted claims and hard overclaims', () => {
  const sprzeczna = walidacjaOdrzuconaZBrankami({
    diagnostics: {
      claimSupport: {
        totalClaims: 2,
        claimSupportUsableRate: 1,
        verdictCounts: { entailed: 1, partial: 0, unsupported: 0, contradicted: 1, unverifiable: 0 },
        claimSourceVerdictCounts: { supported: 1, partial: 0, contradicted: 1, not_enough_evidence: 0, unsupported_by_cited_source: 0 },
        records: [
          { claimIndex: 0, quoteVerified: true, verdict: 'entailed' },
          { claimIndex: 1, quoteVerified: true, verdict: 'contradicted' },
        ],
      },
    },
  });
  assert.equal(czyMoznaPublikowacUnverifiedPoOdrzuceniu(sprzeczna, BRAMKI_OK).ok, false);

  const nadmierna = walidacjaOdrzuconaZBrankami({ diagnostics: { hardOverclaimClaimIndexes: [1] } });
  assert.equal(czyMoznaPublikowacUnverifiedPoOdrzuceniu(nadmierna, BRAMKI_OK).ok, false);
});

test('unverified rescue requires local facts, format and completeness gates', () => {
  const walidacja = walidacjaOdrzuconaZBrankami();
  assert.equal(czyMoznaPublikowacUnverifiedPoOdrzuceniu(walidacja, { ...BRAMKI_OK, localFactsOk: false }).ok, false);
  assert.equal(czyMoznaPublikowacUnverifiedPoOdrzuceniu(walidacja, { ...BRAMKI_OK, localFormatOk: false }).ok, false);
  assert.equal(czyMoznaPublikowacUnverifiedPoOdrzuceniu(walidacja, { ...BRAMKI_OK, completenessAccepted: false }).ok, false);
  assert.equal(czyMoznaPublikowacUnverifiedPoOdrzuceniu(walidacja, { ...BRAMKI_OK, hasEvidence: false }).ok, false);
});

test('unverified rescue does not apply to non-rejected statuses', () => {
  assert.equal(czyMoznaPublikowacUnverifiedPoOdrzuceniu({ status: 'accepted' }, BRAMKI_OK).ok, false);
  assert.equal(czyMoznaPublikowacUnverifiedPoOdrzuceniu({ status: 'unavailable' }, BRAMKI_OK).ok, false);
});
