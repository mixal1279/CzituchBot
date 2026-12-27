'use strict';

// Etap 4: benchmark, bramki etapowe, konfiguracja głównego walidatora.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  resolvePrimaryValidator,
  validatorOrder,
  isValidatorDisabled,
} = require('../ai/validator-order');
const {
  buildBenchmarkDiagnostics,
  resolveBenchmarkGates,
  evaluateBenchmarkGates,
  buildBenchmarkSummaryMarkdown,
  resolveBenchmarkSummaryPath,
  writeBenchmarkArtifacts,
  stratifiedCases,
} = require('../scripts/ai-live-benchmark');

const benchmark = JSON.parse(fs.readFileSync(path.join(__dirname, 'ai-benchmark.json'), 'utf8'));
const selected = stratifiedCases(benchmark.cases, 10, 0);

function resultWithValidators(validatorResults) {
  return {
    finalStatus: 'accepted',
    generationAttempts: [{ provider: 'xkiro', model: 'qwen/qwen3.5-397b-a17b:free', status: 'success' }],
    validatorResults,
    timingTrace: [],
  };
}

test('primary validator: domyślnie xKiro, env wybiera innego, XKIRO=0 daje Groqa', () => {
  assert.equal(resolvePrimaryValidator({}), 'xkiro');
  assert.deepEqual(validatorOrder({}), ['xkiro', 'groq', 'gemini', 'openrouter']);
  assert.equal(resolvePrimaryValidator({ AI_VALIDATOR_PRIMARY: 'groq' }), 'groq');
  assert.deepEqual(validatorOrder({ AI_VALIDATOR_PRIMARY: 'groq' }), ['groq', 'xkiro', 'gemini', 'openrouter']);
  assert.deepEqual(validatorOrder({ AI_VALIDATOR_PRIMARY: 'OpenRouter' }), ['openrouter', 'xkiro', 'groq', 'gemini']);
  assert.equal(resolvePrimaryValidator({ AI_VALIDATOR_XKIRO: '0' }), 'groq');
  assert.equal(resolvePrimaryValidator({ AI_VALIDATOR_PRIMARY: 'nieznany' }), 'xkiro');
  assert.equal(isValidatorDisabled('xkiro', { AI_VALIDATOR_XKIRO: '0' }), true);
  assert.equal(isValidatorDisabled('xkiro', {}), false);
});

test('kryteria ważności per primary: Groq primary bez wywołań xKiro może być ważny', () => {
  // Run w stylu runu 5: waliduje tylko Groq, xKiro wyłączony.
  const results = Array.from({ length: 10 }, () => resultWithValidators([
    { provider: 'groq', model: 'openai/gpt-oss-120b', status: 'accepted' },
    { provider: 'xkiro', model: 'qwen/qwen3.5-plus:free', status: 'unavailable', skipped: true },
  ]));
  const diagnostics = buildBenchmarkDiagnostics(results, benchmark.cases, selected, { primaryValidator: 'groq' });
  assert.equal(diagnostics.primaryValidator, 'groq');
  assert.equal(diagnostics.primaryValidatorCalls, 10);
  assert.equal(diagnostics.primaryValidatorVerdictCalls, 10);
  assert.ok(!diagnostics.qualityDegradationReasons.includes('no_primary_validator_calls'));
  assert.equal(diagnostics.qualityComparable, true);
});

test('negatywny: brak wywołań wybranego primary nadal unieważnia run', () => {
  const results = Array.from({ length: 10 }, () => resultWithValidators([
    { provider: 'xkiro', model: 'qwen/qwen3.5-plus:free', status: 'accepted' },
  ]));
  const diagnostics = buildBenchmarkDiagnostics(results, benchmark.cases, selected, { primaryValidator: 'groq' });
  assert.equal(diagnostics.primaryValidatorCalls, 0);
  assert.ok(diagnostics.qualityDegradationReasons.includes('no_primary_validator_calls'));
  assert.equal(diagnostics.qualityComparable, false);
});

test('awaria primary = outage, awaria fallbacku = degradacja (per wybrany primary)', () => {
  const groqDown = Array.from({ length: 10 }, () => resultWithValidators([
    { provider: 'groq', model: 'openai/gpt-oss-120b', status: 'unavailable' },
    { provider: 'xkiro', model: 'qwen/qwen3.5-plus:free', status: 'accepted' },
  ]));
  const asPrimary = buildBenchmarkDiagnostics(groqDown, benchmark.cases, selected, { primaryValidator: 'groq' });
  assert.equal(asPrimary.providerOutage, true);
  assert.ok(asPrimary.outageProviders.includes('groq'));

  const asFallback = buildBenchmarkDiagnostics(groqDown, benchmark.cases, selected, { primaryValidator: 'xkiro' });
  assert.equal(asFallback.providerOutage, false);
  assert.ok(asFallback.degradedProviders.includes('groq:validator'));
});

test('bramki etapowe: próg pośredni 7/7/0,40 przed docelowym 9/8/0,75', () => {
  const gates = resolveBenchmarkGates({
    AI_BENCHMARK_MIN_ANSWERED: '9',
    AI_BENCHMARK_MIN_COMPLETE: '8',
    AI_BENCHMARK_MIN_FACTUAL: '0.75',
  });
  assert.deepEqual(
    [gates.stage.minAnswered, gates.stage.minComplete, gates.stage.minFactual],
    [7, 7, 0.4],
  );
  const mid = evaluateBenchmarkGates({ answered: 7, complete: 7, total: 10, factualRate: 0.5 }, gates);
  assert.equal(mid.stage.passed, true);
  assert.equal(mid.target.passed, false);
  assert.ok(mid.target.reasons.length >= 2);

  const low = evaluateBenchmarkGates({ answered: 5, complete: 5, total: 10, factualRate: 0.1 }, gates);
  assert.equal(low.stage.passed, false);
  assert.equal(low.target.passed, false);

  const custom = resolveBenchmarkGates({ AI_BENCHMARK_STAGE_MIN_ANSWERED: '6', AI_BENCHMARK_REQUIRE_STAGE: '1' });
  assert.equal(custom.stage.minAnswered, 6);
  assert.equal(custom.stage.required, true);
});

test('artefakty zapisywane zawsze: JSON + podsumowanie MD także przy nieważnym runie', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'czituchbot-etap4-'));
  const jsonPath = path.join(dir, 'ai-live-benchmark.json');
  const report = {
    benchmark: 'test',
    mode: 'live',
    seed: 0,
    valid: false,
    outcome: 'invalid_provider_degradation',
    exitCode: 3,
    total: 10,
    primaryValidator: 'groq',
    answeredAccuracy: 0.5,
    completenessAccuracy: 0.5,
    factualAccuracy: 0.1,
    factualFactAccuracy: 0.34,
    factualPassedFacts: 10,
    factualRequiredFacts: 29,
    discardedJudgeAcceptedCount: 5,
    gates: evaluateBenchmarkGates(
      { answered: 5, complete: 5, total: 10, factualRate: 0.1 },
      resolveBenchmarkGates({ AI_BENCHMARK_MIN_ANSWERED: '9', AI_BENCHMARK_MIN_COMPLETE: '8', AI_BENCHMARK_MIN_FACTUAL: '0.75' }),
    ),
    diagnostics: {
      primaryValidator: 'groq',
      primaryValidatorCalls: 0,
      primaryValidatorVerdictCalls: 0,
      validatorCalls: 10,
      validatorUnavailable: 2,
      qualityDegradationReasons: ['no_primary_validator_calls'],
      generationProviderFailures: [],
    },
    failures: [],
  };
  writeBenchmarkArtifacts(report, { AI_BENCHMARK_JSON_PATH: jsonPath });
  const saved = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.equal(saved.outcome, 'invalid_provider_degradation');
  assert.equal(saved.exitCode, 3);
  const summaryPath = resolveBenchmarkSummaryPath({ AI_BENCHMARK_JSON_PATH: jsonPath });
  assert.equal(summaryPath, path.join(dir, 'ai-live-benchmark-summary.md'));
  const summary = fs.readFileSync(summaryPath, 'utf8');
  assert.match(summary, /NIEWAŻNY — degradacja providerów \(exit 3\), nie werdykt o kodzie/);
  assert.match(summary, /Bramka etapowa: NIE PRZESZŁA/);
  assert.match(summary, /główny walidator: groq/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('podsumowanie rozróżnia porażkę jakościową od nieważnego pomiaru', () => {
  const qualityFail = buildBenchmarkSummaryMarkdown({
    valid: true, outcome: 'valid_quality_fail', total: 10, seed: 0,
    diagnostics: { qualityDegradationReasons: [] },
  });
  assert.match(qualityFail, /porażka jakościowa \(exit 1\)/);
  const crash = buildBenchmarkSummaryMarkdown({
    valid: false, outcome: 'invalid_run_error', total: 3, seed: 0, error: 'boom',
    diagnostics: { qualityDegradationReasons: ['benchmark_run_error'] },
  });
  assert.match(crash, /błąd wykonania benchmarku \(exit 3\)/);
  assert.match(crash, /Błąd wykonania: boom/);
});
