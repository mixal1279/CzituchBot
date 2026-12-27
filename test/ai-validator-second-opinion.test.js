'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { czyWartoDrugaOpinieWalidatora } = require('../ai/validator');

test('hard negation conflict skips redundant second opinions and goes to repair', () => {
  const result = {
    status: 'rejected',
    reason: 'claim i dowód mają inną negację',
    diagnostics: {
      localRejectReasons: ['evidence_not_verified'],
      unsupportedEvidenceClaims: [{ reasons: ['claim i dowód mają inną negację'] }],
    },
  };
  assert.equal(czyWartoDrugaOpinieWalidatora(result), false);
});

test('unsupported causal inference skips redundant second opinions', () => {
  const result = {
    status: 'rejected',
    diagnostics: {
      localRejectReasons: ['evidence_not_verified'],
      unsupportedEvidenceClaims: [{
        reasons: ['claim dodaje relację przyczynową nieobecną w kontekście cytatu: SOURCE 5'],
      }],
    },
  };
  assert.equal(czyWartoDrugaOpinieWalidatora(result), false);
});

test('deterministic answer coverage failure skips a redundant second opinion', () => {
  const result = {
    status: 'rejected',
    diagnostics: {
      localRejectReasons: ['evidence_not_verified', 'answer_not_covered_by_claims', 'claims_too_coarse_for_answer'],
    },
  };
  assert.equal(czyWartoDrugaOpinieWalidatora(result), false);
});

test('non-verbatim evidence quote skips a redundant second opinion', () => {
  const result = {
    status: 'rejected',
    diagnostics: { localRejectReasons: ['evidence_quote_not_exact'] },
  };
  assert.equal(czyWartoDrugaOpinieWalidatora(result), false);
});

test('unknown source IDs skip a redundant second opinion', () => {
  const result = {
    status: 'rejected',
    diagnostics: { localRejectReasons: ['unknown_source_id'] },
  };
  assert.equal(czyWartoDrugaOpinieWalidatora(result), false);
});

test('ambiguous proper-name/evidence binding can still receive an independent opinion', () => {
  const result = {
    status: 'rejected',
    diagnostics: {
      localRejectReasons: ['evidence_not_verified'],
      unsupportedEvidenceClaims: [{
        reasons: ['dowód nie zawiera wszystkich istotnych nazw własnych claimu'],
      }],
    },
  };
  assert.equal(czyWartoDrugaOpinieWalidatora(result), true);
});

test('semantic scope overgeneralization can receive an independent second opinion', () => {
  const result = {
    status: 'rejected',
    reason: "Źródło opisuje wieżę obserwacyjną, a odpowiedź uogólnia do wieży. Nie ma wystarczających dowodów.",
    diagnostics: { localRejectReasons: ['evidence_not_verified'] },
  };
  assert.equal(czyWartoDrugaOpinieWalidatora(result), true);
});

test('accepted results never trigger a second opinion', () => {
  assert.equal(czyWartoDrugaOpinieWalidatora({ status: 'accepted' }), false);
});

// --- Etap 1 naprawy AI (2026-12-21): drugie opinie przy zaliczonych bramkach ---

function wsparcieUzyteczne(overrides = {}) {
  return {
    totalClaims: 3,
    claimSupportUsableRate: 0.67,
    claimSupportPassRate: 0.67,
    verdictCounts: { entailed: 2, partial: 0, unsupported: 1, contradicted: 0, unverifiable: 0 },
    claimSourceVerdictCounts: { supported: 2, partial: 0, contradicted: 0, not_enough_evidence: 0, unsupported_by_cited_source: 1 },
    records: [
      { claimIndex: 0, quoteVerified: true, verdict: 'entailed' },
      { claimIndex: 1, quoteVerified: true, verdict: 'entailed' },
      { claimIndex: 2, quoteVerified: true, verdict: 'unsupported' },
    ],
    ...overrides,
  };
}

test('semantic rejection with deterministic gates passed receives a second opinion', () => {
  const result = {
    status: 'rejected',
    reason: 'model uznał odpowiedź za niekompletną',
    diagnostics: {
      localRejectReasons: ['model_marked_incomplete', 'unsupported_claims_reported'],
      claimSupport: wsparcieUzyteczne(),
    },
  };
  assert.equal(czyWartoDrugaOpinieWalidatora(result), true);
});

test('coverage failure with usable claim support receives a second opinion (run 2026-12-21 pattern)', () => {
  // Wzorzec z live benchmarku: pokrycie zależy od segmentacji claimów
  // pierwszego walidatora; drugi walidator segmentuje od nowa i przechodzi
  // ten sam lokalny kontrakt.
  const result = {
    status: 'rejected',
    diagnostics: {
      localRejectReasons: ['evidence_not_verified', 'answer_not_covered_by_claims', 'claims_too_coarse_for_answer'],
      claimSupport: wsparcieUzyteczne(),
    },
  };
  assert.equal(czyWartoDrugaOpinieWalidatora(result), true);
});

test('coverage failure without usable claim support still skips the second opinion', () => {
  const result = {
    status: 'rejected',
    diagnostics: {
      localRejectReasons: ['evidence_not_verified', 'answer_not_covered_by_claims', 'claims_too_coarse_for_answer'],
      claimSupport: wsparcieUzyteczne({
        claimSupportUsableRate: 0.33,
        verdictCounts: { entailed: 1, partial: 0, unsupported: 2, contradicted: 0, unverifiable: 0 },
        claimSourceVerdictCounts: { supported: 1, partial: 0, contradicted: 0, not_enough_evidence: 0, unsupported_by_cited_source: 2 },
      }),
    },
  };
  assert.equal(czyWartoDrugaOpinieWalidatora(result), false);
});

test('contradicted claim blocks the second opinion even with usable support elsewhere', () => {
  const result = {
    status: 'rejected',
    diagnostics: {
      localRejectReasons: ['evidence_not_verified'],
      claimSupport: wsparcieUzyteczne({
        verdictCounts: { entailed: 2, partial: 0, unsupported: 0, contradicted: 1, unverifiable: 0 },
      }),
    },
  };
  assert.equal(czyWartoDrugaOpinieWalidatora(result), false);
});

test('non-verbatim quote with usable support from other claims receives a second opinion', () => {
  const result = {
    status: 'rejected',
    diagnostics: {
      localRejectReasons: ['evidence_quote_not_exact'],
      claimSupport: wsparcieUzyteczne(),
    },
  };
  assert.equal(czyWartoDrugaOpinieWalidatora(result), true);
});
