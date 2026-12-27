'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { buildAnswerPlan } = require('../ai/answer-plan');
const { judgeAnswer } = require('../ai/answer-judge');
const { normalizeFactText, scoreGoldenFacts } = require('../ai/benchmark-scorer');
const { summarizeClaimSupportAudits } = require('../ai/claim-support');
const { resetProviderQuotaCooldowns } = require('../ai/fallback');
const { agregujMetrykiWalidatorow } = require('../ai/validator-telemetry');
const { resolvePrimaryValidator } = require('../ai/validator-order');

if (require.main === module && process.env.AI_LIVE_BENCHMARK !== '1') {
  console.error('Live benchmark jest celowo zablokowany. Ustaw AI_LIVE_BENCHMARK=1.');
  process.exit(2);
}

const REQUIRED_BENCHMARK_CATEGORIES = new Set(['why', 'how', 'when', 'where', 'who', 'quantity', 'comparison', 'outcome', 'relationship']);

function normalizeBenchmarkQuestion(value) {
  return normalizeFactText(value).replace(/\s+/g, ' ').trim();
}

function validateBenchmarkDataset(data) {
  const errors = [];
  const all = Array.isArray(data?.cases) ? data.cases : [];
  if (all.length < 30) errors.push('benchmark musi zawierać co najmniej 30 przypadków');
  const ids = new Set();
  const questions = new Set();
  const categories = new Map();
  for (const item of all) {
    const id = String(item?.id || '').trim();
    const question = normalizeBenchmarkQuestion(item?.question);
    const category = String(item?.category || '').trim();
    if (!id) errors.push('przypadek bez ID');
    else if (ids.has(id)) errors.push('powtórzone ID: ' + id);
    else ids.add(id);
    if (question.length < 8) errors.push('brak lub zbyt krótkie pytanie: ' + (id || 'unknown'));
    else if (questions.has(question)) errors.push('powtórzone pytanie: ' + (id || 'unknown'));
    else questions.add(question);
    if (!category) errors.push('brak kategorii: ' + (id || 'unknown'));
    else categories.set(category, (categories.get(category) || 0) + 1);
  }
  for (const [category, count] of categories) {
    if (!REQUIRED_BENCHMARK_CATEGORIES.has(category)) errors.push('nieznana kategoria: ' + category);
    if (count < 4) errors.push('zbyt mało przypadków w kategorii ' + category + ': ' + count);
  }
  for (const category of REQUIRED_BENCHMARK_CATEGORIES) {
    if (!categories.has(category)) errors.push('brak wymaganej kategorii: ' + category);
  }

  const gold = all.filter(item => item.expected?.factual?.independentGold === true);
  const goldByCategory = Object.fromEntries([...new Set(gold.map(item => item.category))].sort().map(category => [
    category, gold.filter(item => item.category === category).length,
  ]));
  const goldCategories = new Set(gold.map(item => item.category));
  if (gold.length < Math.max(10, Math.ceil(all.length * 0.15))) errors.push('benchmark musi zawierać co najmniej 10 gold cases dla pełnej próbki live');
  if (goldCategories.size !== REQUIRED_BENCHMARK_CATEGORIES.size) {
    errors.push('gold cases muszą pokrywać wszystkie wymagane kategorie');
  }

  const poprawneGrupy = groups => Array.isArray(groups) && groups.length > 0
    && groups.every(group => Array.isArray(group) && group.length > 0
      && group.every(value => typeof value === 'string' && value.trim().length > 0));
  for (const item of gold) {
    const facts = item.expected.factual;
    if (!poprawneGrupy(facts.mustInclude) && !poprawneGrupy(facts.mustIncludeAny)) errors.push('gold bez wymaganych faktów: ' + item.id);
    if (facts.mustInclude !== undefined && !Array.isArray(facts.mustInclude)) errors.push('nieprawidłowe mustInclude: ' + item.id);
    if (facts.mustIncludeAny !== undefined && !Array.isArray(facts.mustIncludeAny)) errors.push('nieprawidłowe mustIncludeAny: ' + item.id);
    if (!Array.isArray(facts.mustNot) || facts.mustNot.some(value => typeof value !== 'string' || !value.trim())) errors.push('nieprawidłowe mustNot: ' + item.id);
    const sources = facts.independentGoldSources;
    const validSources = Array.isArray(sources) && sources.length > 0 && sources.every(value => {
      try {
        const url = new URL(value);
        return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password;
      } catch (_) { return false; }
    });
    if (!validSources) errors.push('gold bez poprawnych źródeł HTTPS: ' + item.id);
  }
  return {
    valid: errors.length === 0, errors, total: all.length,
    uniqueQuestions: questions.size, categories: Object.fromEntries(categories),
    independentGoldCases: gold.length, goldCategories: [...goldCategories].sort(), goldByCategory,
  };
}
const benchmark = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'test', 'ai-benchmark.json'), 'utf8'));
const benchmarkValidation = validateBenchmarkDataset(benchmark);
if (!benchmarkValidation.valid) throw new Error('Niepoprawny benchmark AI: ' + benchmarkValidation.errors.join('; '));
const defaultLimit = Math.min(10, benchmark.cases.length);
const requestedLimit = Number(process.env.AI_BENCHMARK_LIMIT);
const limit = Math.max(1, Math.min(benchmark.cases.length, Number.isFinite(requestedLimit) && requestedLimit > 0 ? requestedLimit : defaultLimit));
function resolveDelayMs(value, defaultMs = 8000) {
  if (value == null || String(value).trim() === '') return defaultMs;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : defaultMs;
}
const delayMs = resolveDelayMs(process.env.AI_BENCHMARK_DELAY_MS);
function stratifiedCases(all, requested, seed = 0) {
  const limit = Math.max(0, Math.floor(Number(requested)) || 0);
  if (limit >= all.length) return [...all];
  if (limit === 0) return [];
  const offset = Math.max(0, Math.floor(Number(seed)) || 0);
  const groups = new Map();
  for (const item of all) {
    const key = item.category || 'uncategorized';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  if (offset) for (const bucket of groups.values()) {
    if (bucket.length > 1) bucket.push(...bucket.splice(0, offset % bucket.length));
  }

  const selected = [];
  const selectedIds = new Set();
  const selectedCategories = new Set();
  const goldByCategory = new Map();
  for (const item of all.filter(row => row.expected?.factual?.independentGold === true)) {
    const key = item.category || 'uncategorized';
    if (!goldByCategory.has(key)) goldByCategory.set(key, []);
    goldByCategory.get(key).push(item);
  }
  // Każde z 10 pytań live ma własne gold facts. Najpierw bierzemy po jednym
  // przypadku z każdej kategorii, a następny slot rotujemy między kategoriami
  // mającymi więcej niż jeden niezależny przypadek.
  const totalGold = [...goldByCategory.values()].reduce((sum, bucket) => sum + bucket.length, 0);
  const targetGoldCount = Math.min(totalGold, limit);
  const goldCategories = [...goldByCategory.keys()];
  if (offset && goldCategories.length > 1) {
    const shift = offset % goldCategories.length;
    goldCategories.push(...goldCategories.splice(0, shift));
  }
  let goldRound = 0;
  while (selected.length < targetGoldCount) {
    let added = false;
    for (const category of goldCategories) {
      if (selected.length >= targetGoldCount) break;
      const candidates = goldByCategory.get(category) || [];
      if (!candidates.length) continue;
      const startIndex = (offset + goldRound) % candidates.length;
      let candidate = null;
      for (let step = 0; step < candidates.length; step++) {
        const item = candidates[(startIndex + step) % candidates.length];
        if (!selectedIds.has(item.id)) { candidate = item; break; }
      }
      if (!candidate) continue;
      selected.push(candidate);
      selectedIds.add(candidate.id);
      selectedCategories.add(category);
      added = true;
    }
    if (!added) break;
    goldRound++;
  }

  // Najpierw zapewnij obecność każdej kategorii, dopiero potem dobieraj drugi przypadek.
  for (const [category, bucket] of groups) {
    if (selected.length >= limit) break;
    if (selectedCategories.has(category)) continue;
    const candidate = bucket.find(item => !selectedIds.has(item.id) && item.expected?.factual?.independentGold !== true)
      || bucket.find(item => !selectedIds.has(item.id));
    if (!candidate) continue;
    selected.push(candidate);
    selectedIds.add(candidate.id);
    selectedCategories.add(category);
  }

  const keys = [...groups.keys()];
  let cursor = 0;
  while (selected.length < limit && keys.length) {
    const key = keys[cursor % keys.length];
    const bucket = groups.get(key);
    while (bucket.length && selectedIds.has(bucket[0].id)) bucket.shift();
    if (bucket.length) {
      // Po zebraniu docelowej liczby gold nie dokładamy kolejnych do próbki.
      const index = bucket.findIndex(item => !selectedIds.has(item.id) && item.expected?.factual?.independentGold !== true);
      if (index < 0) {
        keys.splice(cursor % keys.length, 1);
        continue;
      }
      const [item] = bucket.splice(index, 1);
      selected.push(item);
      selectedIds.add(item.id);
      cursor++;
    } else {
      keys.splice(cursor % keys.length, 1);
    }
  }
  return selected;
}
const benchmarkSeed = Math.max(0, Math.floor(Number(process.env.AI_BENCHMARK_SEED)) || 0);
const cases = stratifiedCases(benchmark.cases, limit, benchmarkSeed);

// The gold case's game field is context for the bot, not just the judge.
// Without passing it to the production pipeline, short prompts like "Jak pokonać smoka?"
// are ambiguous and the benchmark can accidentally test retrieval for the wrong game.
function buildQuestionForBot(item) {
  const question = String(item?.question || '').trim();
  const game = String(item?.game || '').trim();
  if (!game || question.toLocaleLowerCase('pl-PL').includes(game.toLocaleLowerCase('pl-PL'))) return question;
  return `W grze ${game}: ${question}`;
}

function isFailureText(text) {
  const normalized = normalizeFactText(text);
  // Jawnie oznaczona odpowiedź niezweryfikowana nie jest odmową, ale jej status
  // pozostaje widoczny w raporcie i nie jest liczony jako pełna walidacja.
  if (/^odpowiedz niezweryfikowana walidator niedostepny\b/i.test(normalized)) return false;
  const refusalPatterns = [
    /^(?:benchmark\s+)?nie mam wystarczajacych danych(?:\s+(?:zeby|aby) odpowiedziec(?: na to)?(?: pewnie)?)?$/i,
    /^(?:benchmark\s+)?nie moge(?: wiarygodnie)? potwierdzic(?: tej informacji)?(?: wiec nie bede zgadywac)?$/i,
    /^(?:benchmark\s+)?chwilowo nie moge(?: wiarygodnie)? potwierdzic(?: tej informacji)?(?: wiec nie bede zgadywac)?$/i,
    /^(?:benchmark\s+)?nie bede zgadywac$/i,
    /^(?:benchmark\s+)?brakuje danych(?: referencyjnych)?$/i,
    /^(?:benchmark\s+)?nie jestem pewien(?: tej informacji)?$/i,
    /^(?:benchmark\s+)?nie wiem$/i,
    /^(?:benchmark\s+)?i (?:do not|don t) have enough (?:data|information)(?: to answer(?: this)?(?: confidently)?)?$/i,
    /^(?:benchmark\s+)?i (?:cannot|can t) (?:reliably )?(?:confirm|verify)(?: this information)?(?: so i (?:will not|won t) guess)?$/i,
    /^(?:benchmark\s+)?i (?:will not|won t) guess$/i,
    /^(?:benchmark\s+)?i (?:do not|don t) know$/i,
    /^(?:benchmark\s+)?i cannot answer that confidently$/i,
    /^(?:benchmark\s+)?insufficient (?:data|information)$/i,
    /^(?:benchmark\s+)?odpowiedz niezweryfikowana walidator jest niedostepny$/i,
  ];
  return refusalPatterns.some(pattern => pattern.test(normalized));
}

// Odrzucona treść: to, co pipeline wyrzucił w zamian za odmowę.
// Ostatni wynik walidatora, nie pierwszy — cykl naprawczy może przepisać
// odpowiedź, a to, co pipeline faktycznie wyrzucił, pochodzi z ostatniego
// werdyktu. Bot (czituch_bot.js) iteruje wstecz; benchmark musi tak samo,
// inaczej fałszywe odrzucenia byłyby liczone na innym tekście niż odrzucony.
function wybierzOdrzuconaOdpowiedz(summary, answered) {
  if (answered) return null;
  const rows = summary?.validatorResults || [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const candidate = rows[i]?.validationDiagnostics?.benchmarkTrace?.answer;
    if (typeof candidate === 'string' && candidate.trim()) return candidate;
  }
  return null;
}

function evaluateBenchmarkAnswer(answer, item) {
  const text = String(answer || '');
  const plan = buildAnswerPlan(item.question, { ...item.routing, game: item.game });
  const unverified = /^⚠️\s*Odpowiedź niezweryfikowana\s*[—-]\s*walidator niedostępny\.\s*/iu.test(text);
  const judgeText = unverified
    ? text.replace(/^⚠️\s*Odpowiedź niezweryfikowana\s*[—-]\s*walidator niedostępny\.\s*/iu, '').trim()
    : text;
  const judge = judgeAnswer(judgeText, plan);
  const answered = Boolean(text.trim()) && !isFailureText(text);
  const abstained = Boolean(text.trim()) && !answered;
  return {
    answered,
    abstained,
    unverified,
    completeness: answered && !unverified ? judge.score : 0,
    judgeStatus: unverified ? 'unverified' : (answered ? judge.status : (abstained ? 'abstained' : 'unanswered')),
    judgeReason: unverified ? 'validator unavailable; answer explicitly marked unverified' : (answered ? judge.reason : (abstained ? 'pipeline returned a refusal instead of a substantive answer' : 'pipeline returned no answer')),
    missing: answered && !unverified ? judge.missing : plan.requirements.map(requirement => requirement.id),
    judge,
  };
}

function isFalseReject(discardedEvaluation, discardedFactual, evaluation, item) {
  const hasIndependentGold = item?.expected?.factual?.independentGold === true;
  const discardedFactsPass = hasIndependentGold && discardedFactual?.passed === true;
  return Boolean(
    discardedEvaluation
    && discardedEvaluation.answered
    && discardedEvaluation.judgeStatus === 'accepted'
    && !evaluation.answered
    && discardedFactsPass
  );
}

function summarizeFalseRejectMetrics(results = []) {
  const rows = Array.isArray(results) ? results : [];
  const semantic = rows.filter(result => Boolean(result?.discardedAnswer)
    && result?.discardedJudgeStatus === 'accepted' && !result?.answered);
  const strict = rows.filter(result => result?.falseReject === true);
  return {
    semanticFalseRejects: semantic.length,
    semanticFalseRejectCaseIds: semantic.map(result => result.id),
    strictFactFalseRejects: strict.length,
    strictFactFalseRejectCaseIds: strict.map(result => result.id),
  };
}

function extractRetrievalTrace(summary) {
  if (summary?.retrievalTrace && Array.isArray(summary.retrievalTrace.selectedSourceKeys)) return summary.retrievalTrace;
  const rows = Array.isArray(summary?.validatorResults) ? summary.validatorResults : [];
  const traces = rows.map(row => row?.validationDiagnostics?.retrievalTrace || row?.diagnostics?.retrievalTrace).filter(trace =>
    trace && typeof trace === 'object' && Array.isArray(trace.selectedSourceKeys)
  );
  return traces.length ? traces[traces.length - 1] : null;
}

function extractClaimSupportAudit(summary) {
  const audits = [];
  for (const row of summary?.validatorResults || []) {
    const audit = row?.validationDiagnostics?.claimSupport
      || row?.diagnostics?.claimSupport
      || row?.claimSupport;
    if (audit && Array.isArray(audit.records)) audits.push(audit);
  }
  return summarizeClaimSupportAudits(audits);
}

function writeBenchmarkReport(report, destination = process.env.AI_BENCHMARK_JSON_PATH) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) throw new TypeError('benchmark report must be a JSON object');
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  JSON.parse(serialized);
  if (!destination) return serialized;
  const outputPath = path.resolve(destination);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, serialized, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporaryPath, outputPath);
  } catch (error) {
    try { fs.unlinkSync(temporaryPath); } catch (_) {}
    throw error;
  }
  return serialized;
}

// Etap 4: bramki etapowe. Próg pośredni (domyślnie 7/7/0,40) daje sygnał
// regresji/postępu, zanim osiągalny będzie próg docelowy (9/8/0,75 z env
// AI_BENCHMARK_MIN_*). Oba progi konfigurowalne env; raport zawsze pokazuje,
// który przeszedł. Exit 1 tylko za próg docelowy (gdy skonfigurowany) albo
// za pośredni przy AI_BENCHMARK_REQUIRE_STAGE=1. Nieważny pomiar (exit 3)
// nigdy nie jest porażką jakościową.
function resolveBenchmarkGates(env = process.env) {
  const num = (value, fallback) => {
    const parsed = Number(value);
    return value != null && String(value).trim() !== '' && Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  };
  return {
    stage: {
      minAnswered: num(env.AI_BENCHMARK_STAGE_MIN_ANSWERED, 7),
      minComplete: num(env.AI_BENCHMARK_STAGE_MIN_COMPLETE, 7),
      minFactual: num(env.AI_BENCHMARK_STAGE_MIN_FACTUAL, 0.4),
      required: env.AI_BENCHMARK_REQUIRE_STAGE === '1',
    },
    target: {
      minAnswered: num(env.AI_BENCHMARK_MIN_ANSWERED, 0),
      minComplete: num(env.AI_BENCHMARK_MIN_COMPLETE, 0),
      minFactual: num(env.AI_BENCHMARK_MIN_FACTUAL, 0),
    },
  };
}

function evaluateGate(metrics, gate) {
  const reasons = [];
  if (gate.minAnswered > 0 && metrics.answered < gate.minAnswered) reasons.push(`odpowiedzi ${metrics.answered}/${metrics.total} < wymagane ${gate.minAnswered}`);
  if (gate.minComplete > 0 && metrics.complete < gate.minComplete) reasons.push(`kompletne ${metrics.complete}/${metrics.total} < wymagane ${gate.minComplete}`);
  if (gate.minFactual > 0 && gate.minFactual <= 1 && metrics.factualRate < gate.minFactual) reasons.push(`gold facts (case) ${metrics.factualRate.toFixed(2)} < wymagane ${gate.minFactual}`);
  return { passed: reasons.length === 0, reasons, thresholds: { ...gate } };
}

function evaluateBenchmarkGates(metrics, gates = resolveBenchmarkGates()) {
  return {
    stage: evaluateGate(metrics, gates.stage),
    target: evaluateGate(metrics, gates.target),
    stageRequired: gates.stage.required === true,
  };
}

// Czytelne podsumowanie artefaktu — zapisywane zawsze obok JSON, także przy
// nieważnym runie (exit 3) i crashu, żeby wynik nie ginął w logach.
function buildBenchmarkSummaryMarkdown(report) {
  const d = report.diagnostics || {};
  const gates = report.gates || {};
  const outcomeLabel = {
    valid_pass: 'WAŻNY — progi osiągnięte',
    valid_quality_fail: 'WAŻNY — porażka jakościowa (exit 1)',
    invalid_provider_degradation: 'NIEWAŻNY — degradacja providerów (exit 3), nie werdykt o kodzie',
    invalid_run_error: 'NIEWAŻNY — błąd wykonania benchmarku (exit 3), nie werdykt o kodzie',
  }[report.outcome] || (report.valid ? 'WAŻNY' : 'NIEWAŻNY');
  const gateLine = (label, gate) => gate
    ? `- Bramka ${label}: ${gate.passed ? 'PRZESZŁA' : 'NIE PRZESZŁA'} (próg ${gate.thresholds.minAnswered}/${gate.thresholds.minComplete}/${gate.thresholds.minFactual})${gate.reasons?.length ? ' — ' + gate.reasons.join('; ') : ''}`
    : null;
  const lines = [
    '# AI live benchmark — podsumowanie',
    '',
    `- Wynik: **${outcomeLabel}**`,
    `- Przypadków: ${report.total ?? 0} (ziarno ${report.seed ?? 0}), główny walidator: ${report.primaryValidator || d.primaryValidator || 'xkiro'}`,
    `- Odpowiedzi: ${report.answeredAccuracy ?? 'n/a'}, kompletność: ${report.completenessAccuracy ?? 'n/a'}`,
    `- Gold facts: case=${report.factualAccuracy ?? 'n/a'}, fact-level=${report.factualFactAccuracy ?? 'n/a'} (${report.factualPassedFacts ?? 0}/${report.factualRequiredFacts ?? 0})`,
    gateLine('etapowa', gates.stage),
    gateLine('docelowa', gates.target),
    `- Odrzucone odpowiedzi zaakceptowane przez judge: ${report.discardedJudgeAcceptedCount ?? 0}`,
    `- Wywołania walidatora: ${d.validatorCalls ?? 0}, primary: ${d.primaryValidatorCalls ?? 0} (werdykty ${d.primaryValidatorVerdictCalls ?? 0}), niedostępne: ${d.validatorUnavailable ?? 0}`,
    `- Ograniczenia jakości: ${(d.qualityDegradationReasons || []).join(', ') || 'brak'}`,
    `- Błędy generatora: ${(d.generationProviderFailures || []).join(', ') || 'brak'}`,
    report.error ? `- Błąd wykonania: ${report.error}` : null,
    '',
    'Pełne dane: raport JSON obok tego pliku.',
  ];
  return lines.filter(line => line !== null).join('\n') + '\n';
}

function resolveBenchmarkSummaryPath(env = process.env) {
  if (env.AI_BENCHMARK_SUMMARY_PATH) return env.AI_BENCHMARK_SUMMARY_PATH;
  if (!env.AI_BENCHMARK_JSON_PATH) return null;
  return env.AI_BENCHMARK_JSON_PATH.replace(/\.json$/i, '') + '-summary.md';
}

// Artefakty zawsze: JSON + podsumowanie MD, niezależnie od ważności runu.
function writeBenchmarkArtifacts(report, env = process.env) {
  const serialized = writeBenchmarkReport(report, env.AI_BENCHMARK_JSON_PATH);
  const summaryPath = resolveBenchmarkSummaryPath(env);
  if (summaryPath) {
    const outputPath = path.resolve(summaryPath);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    const temporaryPath = `${outputPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(temporaryPath, buildBenchmarkSummaryMarkdown(report), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(temporaryPath, outputPath);
    } catch (error) {
      try { fs.unlinkSync(temporaryPath); } catch (_) {}
      throw error;
    }
  }
  return serialized;
}

function writeStdoutAndWait(text, stream = process.stdout) {
  return new Promise((resolve, reject) => {
    try {
      stream.write(text, error => error ? reject(error) : resolve());
    } catch (error) {
      reject(error);
    }
  });
}

async function sleep(ms) {
  if (ms > 0) await new Promise(resolve => setTimeout(resolve, ms));
}

function isBenchmarkRunValid(diagnostics = {}) {
  // A technically completed run is not a valid quality measurement when a
  // provider outage, degraded fallback, or missing validator made it incomparable.
  return diagnostics.providerOutage !== true && diagnostics.qualityComparable !== false;
}

function classifyBenchmarkOutcome(result = {}) {
  const attempts = Array.isArray(result.generationAttempts) ? result.generationAttempts : [];
  const validatorResults = Array.isArray(result.validatorResults) ? result.validatorResults : [];
  const details = [
    result.rejectionReason,
    ...(Array.isArray(result.fallbackReasons) ? result.fallbackReasons : []),
    ...attempts.flatMap(attempt => [attempt.failure, attempt.error, attempt.reason, attempt.statusCode, attempt.code, attempt.message, attempt.timeoutAbort]),
    ...validatorResults.flatMap(row => [row.status, row.reason, row.error]),
  ].filter(Boolean).join(' ').toLowerCase();
  if (result.judgeStatus === 'accepted' && result.factualPassed !== false) return 'accepted';
  if (/(?:quota|rate.?limit|resource.?exhausted|tokens? per (?:day|minute)|\b429\b|\b402\b)/i.test(details)) return 'provider_quota';
  if (/(?:timeout|timed.?out|deadline|abort(?:ed)?|etimedout)/i.test(details)) return 'provider_timeout';
  if (/(?:budget_exhausted|budget|budżet|no_healthy_provider|request_deadline|model_calls_exhausted|generation_budget_exhausted)/i.test(details)) return 'no_fallback_budget';
  if (result.validatorResults?.some(row => row.safetyBlocked === true) || /(?:PROHIBITED_CONTENT|BLOCKLIST|finishReason=SAFETY|blockReason=SAFETY)/i.test(details)) return 'provider_safety_block';
  if (result.judgeStatus === 'error' || result.finalStatus === 'error') return 'pipeline_error';
  if (result.judgeStatus === 'abstained') return 'abstention';
  const evidenceRejected = /(?:evidence|quote|claim|unsupported|unverified|validator_reject|coverage|coarse)/i.test(details)
    || (result.finalStatus === 'rejected' && validatorResults.some(row =>
      /rejected/i.test(String(row.status || '')) && /(?:evidence|quote|claim|unsupported|unverified|negacj|sprzeczn|liczb|source.?id)/i.test(String(row.reason || '') + ' ' + JSON.stringify(row.localRejectReasons || []))
    ));
  if (evidenceRejected) return 'evidence_rejection';
  return 'semantic_rejection';
}

function formatBenchmarkFailureDiagnostics(results, limit = 20) {
  const failures = (Array.isArray(results) ? results : []).filter(result =>
    result.judgeStatus !== 'accepted' || result.factualPassed === false
  );
  if (failures.length === 0) return ['Brak niezaliczonych przypadków.'];

  const lines = [];
  for (const result of failures.slice(0, Math.max(1, limit))) {
    const reasons = [];
    const outcome = classifyBenchmarkOutcome(result);
    if (result.judgeStatus !== 'accepted') reasons.push(`judge=${result.judgeStatus || 'unknown'}`);
    if (result.finalStatus) reasons.push(`pipeline=${result.finalStatus}`);
    if (result.rejectionReason) reasons.push(String(result.rejectionReason));
    if (Array.isArray(result.missing) && result.missing.length) reasons.push(`braki: ${result.missing.join(', ')}`);
    if (Array.isArray(result.factualMissing) && result.factualMissing.length) reasons.push(`brakujące fakty: ${result.factualMissing.join(', ')}`);
    if (Array.isArray(result.factualForbidden) && result.factualForbidden.length) reasons.push(`niedozwolone fakty: ${result.factualForbidden.join(', ')}`);
    if (Array.isArray(result.fallbackReasons) && result.fallbackReasons.length) reasons.push(`fallback: ${result.fallbackReasons.join(', ')}`);
    for (const attempt of (result.generationAttempts || [])) {
      if (attempt.skipped === true || !['error', 'unavailable'].includes(String(attempt.status || '').toLowerCase())) continue;
      const detail = [attempt.failure, attempt.reason, attempt.message, attempt.statusCode, attempt.code]
        .filter(value => value !== undefined && value !== null && value !== '')
        .join(': ');
      reasons.push(`generator ${attempt.provider || 'unknown'}=${detail || attempt.status}`);
    }
    for (const row of (result.validatorResults || [])) {
      if (row.skipped === true) continue;
      const status = String(row.status || '').toLowerCase();
      const diagnostics = row.validationDiagnostics || row.diagnostics || {};
      if (['error', 'unavailable'].includes(status)) {
        const detail = [row.reason, row.error, row.statusCode, row.code]
          .filter(value => value !== undefined && value !== null && value !== '')
          .join(': ');
        reasons.push(`walidator ${row.provider || 'unknown'}=${detail || row.status}`);
      }

      // Rejected validators are the most useful part of a benchmark failure:
      // expose deterministic local gates and claim-level evidence problems,
      // not only transport failures. Keep each item short for Actions logs.
      if (status === 'rejected' || status === 'soft_accepted') {
        const localReasons = Array.isArray(diagnostics.localRejectReasons)
          ? diagnostics.localRejectReasons.filter(Boolean).slice(0, 4)
          : [];
        if (localReasons.length) {
          reasons.push(`walidator ${row.provider || 'unknown'} lokalne=${localReasons.join(', ')}`);
        }
        const unsupported = Array.isArray(diagnostics.unsupportedEvidenceClaims)
          ? diagnostics.unsupportedEvidenceClaims.slice(0, 3).map(item => {
            const ids = Array.isArray(item.sourceIds) ? item.sourceIds.join('/') : '';
            const why = Array.isArray(item.reasons) ? item.reasons.join(', ') : '';
            return `claim#${item.claimIndex ?? '?'}${ids ? ` [${ids}]` : ''}: ${why || 'dowód odrzucony'}`;
          })
          : [];
        for (const item of unsupported) reasons.push(`dowód ${item}`);

        const records = Array.isArray(diagnostics.claimSupport?.records)
          ? diagnostics.claimSupport.records
          : [];
        const problematic = records.filter(record =>
          record && !['entailed', 'supported'].includes(String(record.verdict || '').toLowerCase())
        ).slice(0, 2);
        for (const record of problematic) {
          const claim = String(record.claim || '').replace(/\s+/g, ' ').slice(0, 90);
          const why = String(record.reason || record.claimSourceVerdict || record.verdict || 'brak szczegółów').slice(0, 140);
          reasons.push(`claim#${record.claimIndex ?? '?'} ${record.verdict || 'unknown'}: ${why}${claim ? ` — ${claim}` : ''}`);
        }
      }
    }
    if (result.factualPassed === false) reasons.push(`gold facts ${result.factualScore ?? 0}`);
    const unique = [...new Set(reasons)];
    // Provider failures are actionable and must not be truncated behind
    // semantic/gold-fact details when a case has many diagnostics.
    const providerReasons = unique.filter(reason => /^(?:generator|walidator) /.test(reason));
    const otherReasons = unique.filter(reason => !/^(?:generator|walidator) /.test(reason));
    const uniqueReasons = [...otherReasons.slice(0, Math.max(0, 8 - providerReasons.length)), ...providerReasons].slice(0, 8);
    const detail = (uniqueReasons.length ? uniqueReasons : ['brak szczegółowej przyczyny w śladzie diagnostycznym']).join(' | ');
    lines.push(`- [${result.id || 'unknown'}] ${outcome}: ${detail}`.slice(0, 1200));
  }
  if (failures.length > limit) lines.push(`... oraz ${failures.length - limit} kolejnych niezaliczonych przypadków; pełne dane są w raporcie JSON.`);
  return lines;
}

function buildBenchmarkDiagnostics(results, allCases = benchmark.cases, selectedCases = cases, options = {}) {
  // Etap 4: kryteria ważności względem WYBRANEGO primary walidatora
  // (AI_VALIDATOR_PRIMARY / AI_VALIDATOR_XKIRO=0), domyślnie xKiro.
  const primaryValidator = options.primaryValidator || resolvePrimaryValidator(process.env);
  const validatorRows = results.flatMap(result => result.validatorResults || []);
  const validatorProviderCalls = {};
  const validatorStatusCounts = {};
  for (const row of validatorRows) {
    const provider = String(row.provider || 'unknown');
    const status = row.skipped === true ? 'skipped' : (row.safetyBlocked === true ? 'safety_blocked' : String(row.status || 'unknown'));
    if (row.skipped !== true) validatorProviderCalls[provider] = (validatorProviderCalls[provider] || 0) + 1;
    validatorStatusCounts[status] = (validatorStatusCounts[status] || 0) + 1;
  }
  const classifyGenerationFailure = attempt => {
    if (attempt.failure && String(attempt.failure).toLowerCase() !== 'unknown') return String(attempt.failure).slice(0, 80);
    const detail = [attempt.error, attempt.reason, attempt.message, attempt.code, attempt.statusCode]
      .filter(value => value !== undefined && value !== null)
      .join(' ');
    if (/429|rate.?limit|quota|resource.?exhausted/i.test(detail)) return 'rate_limit';
    if (/timeout|timed out|deadline/i.test(detail) || attempt.timeoutAbort === true) return 'timeout';
    if (/abort|cancelled|canceled/i.test(detail)) return 'abort';
    if (/5\d\d/.test(detail)) return 'http_5xx';
    if (/empty_response|no answer text|reasoning_only/i.test(detail)) return 'empty_response';
    if (/truncated_response|finish_reason.{0,24}(?:length|max_tokens)/i.test(detail)) return 'truncated_response';
    if (/invalid_json|invalid json|malformed json|json parse/i.test(detail)) return 'invalid_json';
    if (/invalid_response|invalid schema|schema_reject/i.test(detail)) return 'invalid_response';
    return 'unknown';
  };
  const generationProviderFailures = [...new Set(results.flatMap(result =>
    (result.generationAttempts || [])
      .filter(attempt => attempt.status === 'error')
      .map(attempt => `${attempt.provider}:${attempt.model}:${classifyGenerationFailure(attempt)}`)
  ))];
  const tavilyHttpEvents = results.flatMap(result =>
    (result.timingTrace || []).filter(event => event.stage === 'tavily_http_end')
  );
  const tavilyHttpFailuresByStatus = {};
  for (const event of tavilyHttpEvents.filter(item => item.ok !== true)) {
    const rawStatus = Number(event.httpStatus);
    const status = Number.isInteger(rawStatus) && rawStatus > 0 ? String(rawStatus) : 'unknown';
    tavilyHttpFailuresByStatus[status] = (tavilyHttpFailuresByStatus[status] || 0) + 1;
  }
  const tavilyHttpFailureRate = tavilyHttpEvents.length
    ? tavilyHttpEvents.filter(event => event.ok !== true).length / tavilyHttpEvents.length
    : 0;
  const generationCycleStarts = results.flatMap(result =>
    (result.timingTrace || []).filter(event => event.stage === 'generation_cycle_start')
  );
  const goldCases = allCases.filter(item => item.expected?.factual?.independentGold === true);
  const selectedGoldCases = selectedCases.filter(item => item.expected?.factual?.independentGold === true);
  // Only primary roles make the run invalid: Groq generates and the selected
  // primary validator validates (xKiro by default). Other validators are fallbacks.
  const generationAttempts = results.flatMap(result =>
    (result.generationAttempts || [])
      .filter(attempt => attempt.skipped !== true && attempt.provider)
      .map(attempt => ({ provider: String(attempt.provider), status: attempt.status }))
  );
  const validatorAttempts = results.flatMap(result =>
    (result.validatorResults || [])
      .filter(row => row.skipped !== true && row.provider)
      .map(row => ({ provider: String(row.provider), status: row.safetyBlocked === true ? 'blocked' : row.status }))
  );
  const failedProvidersInRole = attempts => {
    const providers = [...new Set(attempts.map(attempt => attempt.provider))];
    return providers.filter(provider => {
      const providerRows = attempts.filter(attempt => attempt.provider === provider);
      return providerRows.length > 0 && providerRows.every(attempt =>
        attempt.status === 'error' || attempt.status === 'unavailable'
      );
    });
  };
  const failedGenerationProviders = failedProvidersInRole(generationAttempts);
  const failedValidatorProviders = failedProvidersInRole(validatorAttempts);
  const failedOutageProviders = [...new Set([
    ...failedGenerationProviders.filter(provider => provider === 'groq'),
    ...failedValidatorProviders.filter(provider => provider === primaryValidator),
  ])].sort();
  const degradedProviders = [...new Set([
    ...failedGenerationProviders.filter(provider => provider !== 'groq').map(provider => `${provider}:generation`),
    ...failedValidatorProviders.filter(provider => provider !== primaryValidator).map(provider => `${provider}:validator`),
  ])].sort();
  const validatorCalls = validatorRows.filter(row => row.skipped !== true).length;
  const xkiroValidatorRows = validatorRows.filter(row => String(row.provider || '').toLowerCase() === 'xkiro');
  const xkiroValidatorCalls = xkiroValidatorRows.filter(row => row.skipped !== true).length;
  const xkiroValidatorVerdictCalls = xkiroValidatorRows.filter(row => row.skipped !== true && row.safetyBlocked !== true
    && row.status !== 'unavailable' && row.status !== 'error').length;
  const primaryValidatorRows = validatorRows.filter(row => String(row.provider || '').toLowerCase() === primaryValidator);
  const primaryValidatorCalls = primaryValidatorRows.filter(row => row.skipped !== true).length;
  const primaryValidatorVerdictCalls = primaryValidatorRows.filter(row => row.skipped !== true && row.safetyBlocked !== true
    && row.status !== 'unavailable' && row.status !== 'error').length;
  const validatorSafetyBlocks = validatorRows.filter(row => row.safetyBlocked === true && row.skipped !== true).length;
  const validatorVerdictCalls = validatorRows.filter(row => row.skipped !== true && row.safetyBlocked !== true
    && row.status !== 'unavailable' && row.status !== 'error').length;
  const validatorUnavailable = validatorRows.filter(row => row.status === 'unavailable' && row.safetyBlocked !== true && row.skipped !== true).length;
  const validatorAvailabilityChecks = validatorRows.filter(row => row.skipped !== true && row.safetyBlocked !== true).length;
  const validatorUnavailableRate = validatorAvailabilityChecks ? validatorUnavailable / validatorAvailabilityChecks : 0;
  const qualityDegradationReasons = [];
  if (failedOutageProviders.length > 0) qualityDegradationReasons.push('primary_provider_outage');
  if (validatorCalls === 0) qualityDegradationReasons.push('no_validator_calls');
  else if (validatorSafetyBlocks > 0 && validatorVerdictCalls === 0) qualityDegradationReasons.push('all_validator_calls_safety_blocked');
  else if (validatorCalls < results.length) qualityDegradationReasons.push('validator_calls_below_case_count');
  if (primaryValidatorCalls === 0) qualityDegradationReasons.push('no_primary_validator_calls');
  else if (primaryValidatorCalls < results.length) qualityDegradationReasons.push('primary_validator_calls_below_case_count');
  if (primaryValidatorVerdictCalls < results.length) qualityDegradationReasons.push('primary_validator_verdicts_below_case_count');
  if (validatorUnavailableRate > 0.25) qualityDegradationReasons.push('validator_unavailable_rate_above_25_percent');
  if (degradedProviders.length > 0) qualityDegradationReasons.push('fallback_provider_degradation');
  if (generationProviderFailures.length > 0) qualityDegradationReasons.push('generation_provider_errors');
  if (tavilyHttpFailureRate > 0.25) qualityDegradationReasons.push('tavily_http_failures_above_25_percent');
  const qualityComparable = qualityDegradationReasons.length === 0;
  const categories = [...new Set(allCases.map(item => item.category || 'uncategorized'))].sort();
  const goldCoverageByCategory = Object.fromEntries(categories.map(category => [
    category,
    {
      total: allCases.filter(item => (item.category || 'uncategorized') === category).length,
      independentGold: allCases.filter(item => (item.category || 'uncategorized') === category && item.expected?.factual?.independentGold === true).length,
    },
  ]));
  const outcomeCounts = {};
  for (const result of results) {
    const outcome = classifyBenchmarkOutcome(result);
    outcomeCounts[outcome] = (outcomeCounts[outcome] || 0) + 1;
  }
  return {
    validatorRejected: results.filter(result => result.finalStatus === 'rejected').length,
    validatorInconclusive: results.filter(result => result.finalStatus === 'inconclusive').length,
    // Licznik dotyczył końca REQUESTU, a nie wywołań walidatora: przy 5
    // odrzuconych przypadkach raportował 0, mimo że 7 z 12 wywołań walidatora
    // zakończyło się statusem 'unavailable'.
    validatorUnavailable,
    validatorSkipped: validatorRows.filter(row => row.skipped === true).length,
    requestsUnavailable: results.filter(result => result.finalStatus === 'unavailable').length,
    validatorCalls,
    validatorVerdictCalls,
    primaryValidator,
    primaryValidatorCalls,
    primaryValidatorVerdictCalls,
    xkiroValidatorCalls,
    xkiroValidatorVerdictCalls,
    validatorUnavailableRate: Number(validatorUnavailableRate.toFixed(3)),
    qualityComparable,
    qualityDegradationReasons,
    validatorProviderCalls,
    validatorStatusCounts,
    validatorSafetyBlocks,
    validatorSafetyBlockDetails: validatorRows
      .filter(row => row.safetyBlocked === true && row.skipped !== true)
      .map(row => ({ provider: row.provider || 'unknown', model: row.model || null, reason: row.reason || null, blockReason: row.blockReason || null, finishReason: row.finishReason || null })),
    validatorTransportFailures: validatorRows
      .filter(row => row.skipped !== true && row.safetyBlocked !== true && (row.status === 'unavailable' || row.status === 'error' || row.technicalError === true))
      .map(row => ({
        provider: row.provider || 'unknown', model: row.model || null, status: row.status || 'unknown',
        reason: row.reason || null, technicalError: row.technicalError === true,
        timeoutAbort: row.timeoutAbort === true, quota: row.quota === true,
        statusCode: Number.isInteger(Number(row.statusCode)) && row.statusCode != null ? Number(row.statusCode) : null,
      })),
    providerOutage: failedOutageProviders.length > 0,
    outageProviders: failedOutageProviders,
    degradedProviders,
    validatorSecondOpinions: results.reduce((sum, result) =>
      sum + (result.timingTrace || []).filter(event => event.stage === 'validator_second_opinion').length, 0),
    tavilyHttpCalls: tavilyHttpEvents.length,
    tavilyHttpFailures: tavilyHttpEvents.filter(event => event.ok !== true).length,
    tavilyHttpFailureRate: Number(tavilyHttpFailureRate.toFixed(3)),
    tavilyHttpFailuresByStatus,
    avgTavilyHttpMs: tavilyHttpEvents.length
      ? Math.round(tavilyHttpEvents.reduce((sum, event) => sum + Math.max(0, Number(event.durationMs) || 0), 0) / tavilyHttpEvents.length)
      : null,
    avgElapsedToGenerationCycleMs: generationCycleStarts.length
      ? Math.round(generationCycleStarts.reduce((sum, event) => sum + Math.max(0, Number(event.elapsedMs) || 0), 0) / generationCycleStarts.length)
      : null,
    repairUsed: results.filter(result => Number(result.generationBudget?.repairUsed || 0) > 0).length,
    repairSkipped: results.filter(result => Number(result.generationBudget?.repairUsed || 0) === 0 && result.finalStatus === 'rejected').length,
    avgModelCalls: results.filter(result => Number.isFinite(result.modelCalls)).length
      ? Number((results.filter(result => Number.isFinite(result.modelCalls)).reduce((sum, result) => sum + result.modelCalls, 0) / results.filter(result => Number.isFinite(result.modelCalls)).length).toFixed(2))
      : null,
    // Zachowujemy nazwę historyczną dla kompatybilności raportów; to są błędy generatora.
    providerFailures: generationProviderFailures,
    generationProviderFailures,
    outcomeCounts,
    goldCoverageByCategory,
    independentGoldCasesInBenchmark: goldCases.length,
    independentGoldCasesInSample: selectedGoldCases.map(item => item.id),
  };
}

// Częściowe wyniki bieżącego runu — przy crashu artefakt i tak powstaje.
let activeBenchmarkRun = null;

async function run() {
  const { zapytajAI } = require('../czituch_bot');
  resetProviderQuotaCooldowns();
  const started = Date.now();
  const results = [];
  activeBenchmarkRun = { results, started };
  const validatorMetricsRaw = [];
  for (let i = 0; i < cases.length; i++) {
    const item = cases[i];
    let answer = '';
    let summary = null;
    try {
      await zapytajAI(
        'benchmark',
        buildQuestionForBot(item),
        [],
        'Odpowiadaj rzeczowo po polsku. Korzystaj wyłącznie z potwierdzonych danych referencyjnych i nie zgaduj.',
        async text => { answer = String(text || ''); },
        {
          aiProfile: 'generic',
          memoryUserId: 'ai-benchmark',
          temperature: 0.2,
          max_tokens: (() => {
            const configured = Number(process.env.AI_BENCHMARK_MAX_TOKENS);
            return Number.isInteger(configured) && configured >= 128 && configured <= 2000 ? configured : 500;
          })(),
          __testDeps: {
            onSummary: value => { summary = value; },
          },
        },
      );

      const evaluation = evaluateBenchmarkAnswer(answer, item);
      const { judge } = evaluation;
      const factual = scoreGoldenFacts(answer, item.expected?.factual);
      // Odrzucona treść: jeśli pipeline wyrzucił odpowiedź w zamian za odmowę,
      // odpowiedź tę nadal mamy w diagnostyce walidatora. Oceniamy ją tym samym
      // sędzią — to jedyna podstawa, żeby policzyć FALSSZYWE odrzucenia
      // (wcześniej licznik był martwy, bo nic go nie wypełniało).
      const discardedAnswer = wybierzOdrzuconaOdpowiedz(summary, evaluation.answered);
      const discardedEvaluation = discardedAnswer
        ? evaluateBenchmarkAnswer(discardedAnswer, item)
        : null;
      const discardedFactual = discardedAnswer
        ? scoreGoldenFacts(discardedAnswer, item.expected?.factual)
        : null;
      const falseReject = isFalseReject(discardedEvaluation, discardedFactual, evaluation, item);
      results.push({
        id: item.id,
        category: item.category,
        answer,
        answered: evaluation.answered,
        abstained: evaluation.abstained,
        completeness: evaluation.completeness,
        judgeStatus: evaluation.judgeStatus,
        discardedAnswer,
        discardedJudgeStatus: discardedEvaluation ? discardedEvaluation.judgeStatus : null,
        discardedFactualScore: discardedFactual?.score ?? null,
        discardedFactualPassed: discardedFactual?.passed ?? null,
        falseReject,
        rejectionReason: [
          evaluation.judgeStatus !== 'accepted' ? evaluation.judgeReason : null,
          ...(summary?.validatorResults || [])
            .filter(result => result.status === 'rejected')
            .map(result => [result.reason, ...(result.validationDiagnostics?.localRejectReasons || [])].filter(Boolean).join(': ')),
          ...(summary?.fallbackReasons || []),
        ].filter(Boolean).join(' | ') || null,
        missing: evaluation.missing,
        factualScore: factual.score,
        factualPassed: factual.passed,
        factualRequiredFacts: factual.requiredFacts,
        factualPassedFacts: factual.passedFacts,
        factualFactAccuracy: factual.factAccuracy,
        factualMissing: factual.missing,
        factualForbidden: factual.forbidden,
        finalStatus: summary?.finalStatus || null,
        modelCalls: summary?.modelCalls ?? null,
        generationAttempts: summary?.generationAttempts || [],
        generationBudget: summary?.generationBudget || null,
        validatorResults: summary?.validatorResults || [],
        validatorMetrics: summary?.validatorMetrics || {},
        claimSupport: extractClaimSupportAudit(summary),
        timingTrace: summary?.timingTrace || [],
        fallbackReasons: summary?.fallbackReasons || [],
        tavilySearches: summary?.tavilySearches ?? null,
        sourceCount: summary?.sourceCount ?? null,
        semanticSearches: Number(summary?.semanticSearches) || 0,
        retrievalTrace: extractRetrievalTrace(summary),
      });
    } catch (error) {
      results.push({
        id: item.id,
        category: item.category,
        answer,
        answered: false,
        abstained: false,
        completeness: 0,
        judgeStatus: 'error',
        rejectionReason: String(error?.message || error),
        missing: [],
        factualScore: item.expected?.factual?.independentGold ? 0 : null,
        factualPassed: item.expected?.factual?.independentGold ? false : null,
        factualRequiredFacts: item.expected?.factual?.independentGold ? ((item.expected.factual.mustInclude || []).length + (item.expected.factual.mustIncludeAny || []).length + (item.expected.factual.mustNot || []).length) : 0,
        factualPassedFacts: 0,
        factualFactAccuracy: item.expected?.factual?.independentGold ? 0 : null,
        factualMissing: [],
        factualForbidden: [],
        finalStatus: summary?.finalStatus || 'error',
        modelCalls: summary?.modelCalls ?? null,
        generationAttempts: summary?.generationAttempts || [],
        generationBudget: summary?.generationBudget || null,
        validatorResults: summary?.validatorResults || [],
        validatorMetrics: summary?.validatorMetrics || {},
        claimSupport: extractClaimSupportAudit(summary),
        timingTrace: summary?.timingTrace || [],
        fallbackReasons: summary?.fallbackReasons || [],
        tavilySearches: summary?.tavilySearches ?? null,
        sourceCount: summary?.sourceCount ?? null,
        semanticSearches: Number(summary?.semanticSearches) || 0,
        retrievalTrace: extractRetrievalTrace(summary),
        error: String(error?.message || error),
      });
    }

    validatorMetricsRaw.push(...(summary?.validatorMetricsRaw || []));

    if ((i + 1) % 10 === 0 || i + 1 === cases.length) {
      const answeredCount = results.filter(x => x.answered).length;
      const completeCount = results.filter(x => x.judgeStatus === 'accepted').length;
      const answered = answeredCount / results.length;
      const complete = completeCount / results.length;
      console.error(`[LIVE BENCHMARK] ${i + 1}/${cases.length} answered=${answeredCount}/${results.length} (${(answered * 100).toFixed(1)}%) complete=${completeCount}/${results.length} (${(complete * 100).toFixed(1)}%)`);
    }
    if (i + 1 < cases.length) await sleep(delayMs);
  }

  const answered = results.filter(x => x.answered).length;
  const complete = results.filter(x => x.judgeStatus === 'accepted').length;
  const factualCases = results.filter(x => x.factualPassed !== null);
  const factualPassed = factualCases.filter(x => x.factualPassed).length;
  const factualAverage = factualCases.length ? factualCases.reduce((sum, x) => sum + x.factualScore, 0) / factualCases.length : null;
  const factualRequiredFacts = factualCases.reduce((sum, x) => sum + (Number(x.factualRequiredFacts) || 0), 0);
  const factualPassedFacts = factualCases.reduce((sum, x) => sum + (Number(x.factualPassedFacts) || 0), 0);
  const factualFactAccuracy = factualRequiredFacts ? factualPassedFacts / factualRequiredFacts : null;
  const factualByCategory = Object.fromEntries([...new Set(factualCases.map(x => x.category))].sort().map(category => {
    const rows = factualCases.filter(x => x.category === category);
    const requiredFacts = rows.reduce((sum, x) => sum + (Number(x.factualRequiredFacts) || 0), 0);
    const passedFacts = rows.reduce((sum, x) => sum + (Number(x.factualPassedFacts) || 0), 0);
    const passedCases = rows.filter(x => x.factualPassed === true).length;
    return [category, {
      goldCases: rows.length, passedCases,
      caseAccuracy: rows.length ? Number((passedCases / rows.length).toFixed(4)) : null,
      requiredFacts, passedFacts,
      factAccuracy: requiredFacts ? Number((passedFacts / requiredFacts).toFixed(4)) : null,
    }];
  }));
  const selectedGoldCategories = [...new Set(factualCases.map(x => x.category))].sort();
  const sampledCategories = [...new Set(results.map(x => x.category))].sort();
  const diagnostic = buildBenchmarkDiagnostics(results, benchmark.cases, cases);
  const providerOutage = Boolean(diagnostic.providerOutage);
  const claimSupport = summarizeClaimSupportAudits(results.map(result => result.claimSupport).filter(Boolean));
  // Fałszywe odrzucenia policzone tu, a nie w pipeline: to benchmark zna złoty
  // plan i sędziego, więc tylko on może orzec, że odrzucona odpowiedź była
  // poprawna. Pipeline tego nie wie i nie może wiedzieć.
  const falseRejects = results.filter(result => result.falseReject);
  const falseRejectMetrics = summarizeFalseRejectMetrics(results);
  const discardedAnswers = results.filter(result => result.discardedAnswer);
  // Keep semantic candidate acceptance visible even when independent gold facts
  // are incomplete. This is not counted as a false reject unless the strict
  // false-reject criteria (including independent gold facts) also pass.
  const discardedJudgeAccepted = discardedAnswers.filter(result => result.discardedJudgeStatus === 'accepted');
  const report = {
    benchmark: benchmark.name,
    mode: 'live',
    seed: benchmarkSeed,
    valid: isBenchmarkRunValid(diagnostic),
    total: results.length,
    datasetQuality: {
      uniqueQuestions: benchmarkValidation.uniqueQuestions,
      independentGoldCases: benchmarkValidation.independentGoldCases,
      goldCategories: benchmarkValidation.goldCategories,
      goldByCategory: benchmarkValidation.goldByCategory,
      categoryCounts: benchmarkValidation.categories,
    },
    sampleQuality: {
      sampledCategories, sampledCategoryCount: sampledCategories.length,
      requiredCategoryCount: REQUIRED_BENCHMARK_CATEGORIES.size,
      selectedGoldCategories, selectedGoldCategoryCount: selectedGoldCategories.length,
      selectedGoldCases: factualCases.length,
    },
    answeredAccuracy: Number((answered / results.length).toFixed(4)),
    completenessAccuracy: Number((complete / results.length).toFixed(4)),
    // Semantic lane: judge accepted the discarded answer, even when the case
    // has no independent gold facts. Strict lane remains a subset requiring
    // manually curated factual gold; keep `falseRejects` for compatibility.
    semanticFalseRejects: falseRejectMetrics.semanticFalseRejects,
    semanticFalseRejectCaseIds: falseRejectMetrics.semanticFalseRejectCaseIds,
    strictFactFalseRejects: falseRejectMetrics.strictFactFalseRejects,
    falseRejects: falseRejects.length,
    falseRejectCaseIds: falseRejects.map(result => result.id),
    discardedAnswers: discardedAnswers.length,
    discardedAnswerCaseIds: discardedAnswers.map(result => result.id),
    discardedJudgeAcceptedCount: discardedJudgeAccepted.length,
    discardedJudgeAcceptedCaseIds: discardedJudgeAccepted.map(result => result.id),
    discardedJudgeAcceptedFactualPassedCount: discardedJudgeAccepted.filter(result => result.discardedFactualPassed === true).length,
    factualGoldCases: factualCases.length,
    factualAccuracy: factualCases.length ? Number((factualPassed / factualCases.length).toFixed(4)) : null,
    factualFactAccuracy: factualFactAccuracy === null ? null : Number(factualFactAccuracy.toFixed(4)),
    factualRequiredFacts,
    factualPassedFacts,
    factualByCategory,
    factualAverageScore: factualAverage === null ? null : Number(factualAverage.toFixed(4)),
    claimSupportPassRate: claimSupport.claimSupportPassRate,
    claimSupportUsableRate: claimSupport.claimSupportUsableRate,
    claimSupport,
    retrievalTraceSummary: (() => {
      const traces = results.map(result => result.retrievalTrace).filter(Boolean);
      const average = key => traces.length
        ? Number((traces.reduce((sum, trace) => sum + (Number(trace[key]) || 0), 0) / traces.length).toFixed(3))
        : null;
      const providerCounts = {};
      for (const trace of traces) {
        for (const [provider, count] of Object.entries(trace.providerCounts || {})) {
          providerCounts[provider] = (providerCounts[provider] || 0) + Math.max(0, Number(count) || 0);
        }
      }
      return {
        casesWithTrace: traces.length,
        averageSearchCount: average('searchCount'),
        averageRankingQueryCount: average('rankingQueryCount') ?? average('queryCount'),
        averageCandidateCount: average('candidateCount'),
        averageSelectedHostCount: average('selectedHostCount'),
        providerCounts,
        semanticRerankingCases: traces.filter(trace => trace.semanticRerankingApplied).length,
        semanticSearchCases: results.filter(result => result.semanticSearches > 0).length,
      };
    })(),
    validatorMetrics: agregujMetrykiWalidatorow(validatorMetricsRaw),
    validatorMetricsRaw,
    durationMs: Date.now() - started,
    note: 'FactualAccuracy to odsetek zaliczonych przypadków gold; factualFactAccuracy to odsetek zaliczonych wymagań faktograficznych. Gold facts są ręcznie kuratorowane i nie dowodzą automatycznie, że źródło cytowane przez bota rzeczywiście wspiera każdy claim. Wynik nie jest absolutnym pomiarem prawdziwości.',
    categories: [...new Set(results.map(x => x.category))].sort(),
    diagnostics: diagnostic,
    failures: results.filter(x => !x.answered || x.judgeStatus !== 'accepted' || x.factualPassed === false).slice(0, 100),
  };
  // Etap 4: bramki etapowe + jawna klasyfikacja wyniku w artefakcie.
  const factualRate = factualCases.length > 0 ? factualPassed / factualCases.length : 1;
  report.primaryValidator = diagnostic.primaryValidator;
  report.gates = evaluateBenchmarkGates(
    { answered, complete, total: results.length, factualRate },
    resolveBenchmarkGates(process.env),
  );
  const targetConfigured = report.gates.target.thresholds.minAnswered > 0
    || report.gates.target.thresholds.minComplete > 0
    || report.gates.target.thresholds.minFactual > 0;
  const qualityFailed = (targetConfigured && !report.gates.target.passed)
    || (report.gates.stageRequired && !report.gates.stage.passed);
  report.outcome = !report.valid
    ? 'invalid_provider_degradation'
    : (qualityFailed ? 'valid_quality_fail' : 'valid_pass');
  report.exitCode = !report.valid ? 3 : (qualityFailed ? 1 : 0);
  // Artefakty zapisywane zawsze — też przy nieważnym runie (exit 3).
  const serializedReport = writeBenchmarkArtifacts(report);
  if (!process.env.AI_BENCHMARK_JSON_PATH) await writeStdoutAndWait(serializedReport);
  const stageGate = report.gates.stage;
  console.error(`[LIVE BENCHMARK] Bramka etapowa ${stageGate.thresholds.minAnswered}/${stageGate.thresholds.minComplete}/${stageGate.thresholds.minFactual}: ${stageGate.passed ? 'PRZESZŁA' : 'NIE PRZESZŁA'}${stageGate.reasons.length ? ' (' + stageGate.reasons.join('; ') + ')' : ''}.`);
  if (targetConfigured) {
    const targetGate = report.gates.target;
    console.error(`[LIVE BENCHMARK] Bramka docelowa ${targetGate.thresholds.minAnswered}/${targetGate.thresholds.minComplete}/${targetGate.thresholds.minFactual}: ${targetGate.passed ? 'PRZESZŁA' : 'NIE PRZESZŁA'}${targetGate.reasons.length ? ' (' + targetGate.reasons.join('; ') + ')' : ''}.`);
  }
  if (!report.valid) {
    const reasons = [
      ...(diagnostic.outageProviders || []).map(provider => `provider outage: ${provider}`),
      ...(diagnostic.qualityDegradationReasons || []),
    ];
    console.error(`[LIVE BENCHMARK] WYNIK NIEWAŻNY / NIEPORÓWNYWALNY (exit 3, degradacja providerów — NIE porażka jakościowa): ${reasons.join('; ') || 'niewystarczająca dostępność providerów'}.`);
    console.error('[LIVE BENCHMARK] Nie oceniaj jakości kodu po tym runie; sprawdź providerów i uruchom ponownie.');
    console.error('[LIVE BENCHMARK] Szczegóły niezaliczonych przypadków:');
    for (const line of formatBenchmarkFailureDiagnostics(results)) console.error(line);
    process.exitCode = 3;
    return;
  }
  if (qualityFailed) {
    const gateReasons = [
      ...(targetConfigured && !report.gates.target.passed ? report.gates.target.reasons : []),
      ...(report.gates.stageRequired && !report.gates.stage.passed ? report.gates.stage.reasons.map(reason => `bramka etapowa: ${reason}`) : []),
    ];
    console.error(`[LIVE BENCHMARK] PORAŻKA JAKOŚCIOWA (exit 1, pomiar ważny): ${gateReasons.join('; ')}`);
    for (const line of formatBenchmarkFailureDiagnostics(results)) console.error(line);
    process.exitCode = 1;
  }
  if (process.env.AI_BENCHMARK_REQUIRE_PERFECT === '1') {
    // Tylko wybrane przypadki mają gold facts. Przy rotacji ziarnem może ich nie być w próbce.
    const factualOk = factualCases.length > 0 && factualPassed === factualCases.length;
    if (answered !== results.length || complete !== results.length || !factualOk) {
      console.error(`[LIVE BENCHMARK] wymagane ${results.length}/${results.length}; odpowiedzi=${answered}/${results.length}, kompletność=${complete}/${results.length}, factual=${factualPassed}/${factualCases.length}`);
      const gateReasons = [];
      if (answered !== results.length) gateReasons.push(`nieudzielone odpowiedzi ${answered}/${results.length}`);
      if (complete !== results.length) gateReasons.push(`niekompletne odpowiedzi ${complete}/${results.length}`);
      if (!factualOk) gateReasons.push(`gold facts niezaliczone lub brak gold case (${factualPassed}/${factualCases.length}; fakty ${factualPassedFacts}/${factualRequiredFacts})`);
      console.error(`[LIVE BENCHMARK] PRZYCZYNY NIEPOWODZENIA: ${gateReasons.join('; ')}`);
      console.error('[LIVE BENCHMARK] Szczegóły per przypadek:');
      for (const line of formatBenchmarkFailureDiagnostics(results)) console.error(line);
      process.exitCode = 1;
    }
  }
}

module.exports = { validateBenchmarkDataset, normalizeBenchmarkQuestion, isBenchmarkRunValid, resolveDelayMs,
  wybierzOdrzuconaOdpowiedz, summarizeFalseRejectMetrics, normalizeFactText, scoreGoldenFacts, stratifiedCases, buildQuestionForBot, isFailureText, evaluateBenchmarkAnswer, isFalseReject, extractClaimSupportAudit, classifyBenchmarkOutcome, buildBenchmarkDiagnostics, formatBenchmarkFailureDiagnostics, writeBenchmarkReport, writeBenchmarkArtifacts, buildBenchmarkSummaryMarkdown, resolveBenchmarkSummaryPath, resolveBenchmarkGates, evaluateBenchmarkGates, writeStdoutAndWait, run };

if (require.main === module) {
  run().catch(error => {
    console.error(error?.stack || error);
    // Crash benchmarku to nieważny pomiar (exit 3), nie porażka jakościowa;
    // artefakt z częściowymi wynikami zapisujemy mimo błędu.
    try {
      const partial = activeBenchmarkRun?.results || [];
      writeBenchmarkArtifacts({
        benchmark: benchmark.name,
        mode: 'live',
        seed: benchmarkSeed,
        valid: false,
        outcome: 'invalid_run_error',
        exitCode: 3,
        total: partial.length,
        primaryValidator: resolvePrimaryValidator(process.env),
        error: String(error?.message || error),
        durationMs: activeBenchmarkRun ? Date.now() - activeBenchmarkRun.started : null,
        diagnostics: partial.length ? buildBenchmarkDiagnostics(partial, benchmark.cases, cases) : { qualityDegradationReasons: ['benchmark_run_error'] },
        failures: partial.filter(x => !x.answered || x.judgeStatus !== 'accepted' || x.factualPassed === false).slice(0, 100),
      });
    } catch (artifactError) {
      console.error('[LIVE BENCHMARK] Nie udało się zapisać artefaktu po błędzie:', artifactError?.message || artifactError);
    }
    process.exitCode = 3;
  });
}