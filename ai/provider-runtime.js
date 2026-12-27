'use strict';

const { czyZadanieWalidatora, salvageGroqJsonSchemaFailure } = require('./groq-salvage');
// Modele gpt-oss liczą tokeny rozumowania do max_completion_tokens. Bez zapasu
// reasoning potrafi zjeść cały budżet i zostaje pusta odpowiedź (finish_reason=length).
function normalizeGroqBaseUrl(value) {
  const fallback = 'https://api.groq.com/openai/v1';
  let base = String(value || fallback).trim().replace(/\/+$/, '');
  if (!base) base = fallback;
  return base.replace(/(?:\/openai\/v1){2,}$/i, '/openai/v1');
}

const REASONING_HEADROOM_TOKENS = { 'openai/gpt-oss-120b': 1500, default: 800 };
const REASONING_MIN_ANSWER_TOKENS = 300;
const REASONING_TOKEN_CEILING = 4000;
// Pierwszy przebieg walidacji musi zostawić czas na generację naprawczą
// (min. 13.5 s: próba providera + rezerwa generacji) oraz rewalidację
// naprawionej odpowiedzi (min. 6.5 s: timeout walidatora + jego rezerwa),
// inaczej odrzucenie walidatora zjada budżet naprawy i pipeline kończy
// abstynencją mimo czasu na odpowiedź. Rezerwa jest skalowana w
// computeValidatorReserveMs: przy małym pozostałym czasie wraca do 10.5 s,
// bo 24 s rezerwy przy ~15 s pozostałego czasu pomijało cały łańcuch
// walidatorów w 40 s benchmarku (regresja 2026-10).
const INITIAL_VALIDATOR_REPAIR_RESERVE_MS = 20000;
const REPAIR_AND_REVALIDATION_RESERVE_MS = 20000;
const REPAIR_GENERATION_MIN_BUDGET_MS = 13500;
const UNAVAILABLE_REPAIR_MIN_REMAINING_MS = 18000;
const boostedPayloads = new WeakSet();

// --- Lokalny licznik TPM dla Groq -------------------------------------------
// Walidator i generator naprawczy współdzielą model gpt-oss-20b, a jego limit
// on_demand to 8000 tokenów/min. Pojedyncze żądanie to ~4-5k tokenów (prompt +
// max_completion_tokens), więc drugie żądanie w tej samej minucie dostawało 429
// i otwierało circuit breaker. Groq odświeża limit na bieżąco (kubełek, np.
// "try again in 240ms"), więc zużycie każdego żądania wygasa liniowo w ciągu 60 s.
// Liczymy tylko FAKTYCZNE zużycie z `usage` (żądania w locie liczymy z szacunku)
// i pozwalamy wołającym pominąć model z góry, zamiast wysyłać żądanie skazane na 429.
// Limity innych modeli są wyłączone, dopóki nie podasz ich w AI_GROQ_TPM_LIMITS
// (JSON, np. {"openai/gpt-oss-120b":8000}). AI_GROQ_TPM_GUARD=0 wyłącza licznik.
const GROQ_TPM_WINDOW_MS = 60_000;
const GROQ_TPM_DEFAULT_LIMITS = {
  'openai/gpt-oss-120b': 8000,
  'openai/gpt-oss-20b': 8000,
};
const GROQ_TPM_SAFETY = 0.95;
const GROQ_TPM_DEFAULT_ESTIMATE = 4500;
const groqTpmEvents = new Map();

function groqTpmLimitFor(model) {
  if (process.env.AI_GROQ_TPM_GUARD === '0') return null;
  let overrides = {};
  try { overrides = JSON.parse(process.env.AI_GROQ_TPM_LIMITS || '{}') || {}; } catch (_) { overrides = {}; }
  const limit = Number(overrides[model] ?? GROQ_TPM_DEFAULT_LIMITS[model]);
  return Number.isFinite(limit) && limit > 0 ? limit : null;
}

/** Konserwatywne oszacowanie tokenów żądania: znaki promptu / 3 + max_completion_tokens. */
function estimateGroqRequestTokens(payload) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  const chars = messages.reduce((sum, message) => {
    const content = message?.content;
    if (typeof content === 'string') return sum + content.length;
    if (Array.isArray(content)) {
      return sum + content.reduce((inner, part) => inner + String(typeof part === 'string' ? part : (part?.text || '')).length, 0);
    }
    return sum;
  }, 0);
  const completion = Number(payload?.max_completion_tokens ?? payload?.max_tokens) || 0;
  return Math.ceil(chars / 3) + completion;
}

/** Faktyczne zużycie z odpowiedzi; 0, gdy dostawca/mocki nie podały usage. */
function actualGroqTokens(data) {
  const usage = data?.usage;
  const total = Number(usage?.total_tokens);
  if (Number.isFinite(total) && total > 0) return total;
  const prompt = Number(usage?.prompt_tokens);
  const completion = Number(usage?.completion_tokens);
  if (Number.isFinite(prompt) && Number.isFinite(completion) && prompt + completion > 0) return prompt + completion;
  return null;
}

// Odczyt nie mutuje stanu (wołający mogą podać `now` z przyszłości); czyszczenie
// starych zdarzeń robi dopiero zapis w trackGroqRequest.
function activeGroqTpmEvents(model, now) {
  return (groqTpmEvents.get(model) || []).filter(event => (
    now - event.at < (event.pending ? GROQ_TPM_WINDOW_MS * 2 : GROQ_TPM_WINDOW_MS)
  ));
}

function decayedGroqUsage(events, at) {
  return events.reduce((sum, event) => {
    if (event.pending) return sum + event.tokens;
    const remaining = 1 - (at - event.at) / GROQ_TPM_WINDOW_MS;
    return remaining > 0 ? sum + event.tokens * remaining : sum;
  }, 0);
}

/**
 * Ile ms trzeba odczekać, aby żądanie o danym rozmiarze zmieściło się w limicie TPM modelu.
 * 0 = zmieści się teraz albo model nie ma lokalnego limitu.
 */
function groqTpmRetryAfterMs(model, estimatedTokens, now = Date.now()) {
  const limit = groqTpmLimitFor(String(model || ''));
  if (!limit) return 0;
  const budget = limit * GROQ_TPM_SAFETY;
  const estimate = Number(estimatedTokens) > 0 ? Number(estimatedTokens) : GROQ_TPM_DEFAULT_ESTIMATE;
  // Pojedyncze żądanie większe niż budżet TPM (np. >7600 przy limicie 8000) na pewno
  // dostanie 429 — nie wysyłaj go w ciemno, tylko pozwól fallbackowi przejść na innego dostawcę.
  if (estimate > budget) return GROQ_TPM_WINDOW_MS;
  const events = activeGroqTpmEvents(String(model), now);
  if (decayedGroqUsage(events, now) + estimate <= budget) return 0;
  // Żądania w locie nie wygasają; jeśli same blokują, nie ma sensu liczyć dalej.
  if (decayedGroqUsage(events, now + GROQ_TPM_WINDOW_MS) + estimate > budget) return GROQ_TPM_WINDOW_MS;
  let lo = 0;
  let hi = GROQ_TPM_WINDOW_MS;
  for (let i = 0; i < 20; i++) {
    const mid = (lo + hi) / 2;
    if (decayedGroqUsage(events, now + mid) + estimate <= budget) hi = mid;
    else lo = mid;
  }
  return Math.ceil(hi);
}

function resetGroqTpmWindow() {
  groqTpmEvents.clear();
}

function trackGroqRequest(payload, result) {
  const model = String(payload?.model || '');
  if (!groqTpmLimitFor(model)) return;
  const now = Date.now();
  const entry = { at: now, tokens: estimateGroqRequestTokens(payload), pending: true };
  const events = activeGroqTpmEvents(model, now);
  events.push(entry);
  groqTpmEvents.set(model, events);
  const settleOk = (data) => {
    entry.pending = false;
    entry.at = Date.now();
    const actual = actualGroqTokens(data);
    // Brak usage nie oznacza zerowego zużycia. Zachowujemy konserwatywny szacunek,
    // aby nie przepuszczać kolejnych zapytań ponad lokalny limit TPM.
    if (actual !== null) entry.tokens = actual;
  };
  // Przy błędzie również nie znamy faktycznego zużycia (timeout nie dowodzi,
  // że serwer nie przetworzył żądania). Zachowujemy szacunek do końca okna TPM.
  const settleError = () => {
    entry.pending = false;
    entry.at = Date.now();
  };
  if (result && typeof result.then === 'function') result.then(settleOk, settleError);
  else settleOk(result);
}

/**
 * Normalizuje bazowy URL dla oficjalnego groq-sdk.
 * Surowe fetch musi osobno dodać /openai/v1/chat/completions.
 */
function normalizujGroqBaseUrl(value) {
  return String(value || 'https://api.groq.com')
    .replace(/\/+$/, '')
    .replace(/\/openai\/v1$/i, '')
    .replace(/\/+$/, '');
}

/**
 * Add reasoning headroom to max_completion_tokens for gpt-oss models.
 * Mutates the payload in place (callers/tests rely on object identity) and is
 * idempotent per payload object. Other models and payloads without
 * reasoning_effort are left untouched.
 */
function withReasoningHeadroom(payload) {
  if (!payload || typeof payload !== 'object' || boostedPayloads.has(payload)) return payload;
  const model = String(payload.model || '');
  if (!model.startsWith('openai/gpt-oss') || !payload.reasoning_effort) return payload;
  // Budżet tokenów bywa podawany jako max_tokens (starsza nazwa) albo
  // max_completion_tokens. Helper czytał wyłącznie tę drugą, więc zapytania
  // z max_tokens (np. przepisywanie zapytania do wyszukiwarki) po cichu nie
  // dostawały zapasu na reasoning i wracały z pustą treścią. Używamy pola,
  // które podał wywołujący, i nie zmieniamy jego nazwy.
  // Number(null) === 0, więc pole ustawione na null nie może wygrywać wyboru.
  const maTokeny = value => value != null && value !== '' && Number.isFinite(Number(value));
  const field = maTokeny(payload.max_completion_tokens)
    ? 'max_completion_tokens'
    : (maTokeny(payload.max_tokens) ? 'max_tokens' : null);
  if (!field) return payload;
  const base = Number(payload[field]);
  if (!Number.isFinite(base) || base <= 0) return payload;
  const headroom = REASONING_HEADROOM_TOKENS[model] ?? REASONING_HEADROOM_TOKENS.default;
  const answerBudget = Math.max(base, REASONING_MIN_ANSWER_TOKENS);
  payload[field] = Math.min(answerBudget + headroom, Math.max(base, REASONING_TOKEN_CEILING));
  boostedPayloads.add(payload);
  return payload;
}

/**
 * groq-sdk 1.6+ includes /openai/v1 in its endpoint path. The SDK base URL
 * must therefore be the host root, not the REST base path used by raw fetch
 * preflight requests.
 */
function normalizeGroqSdkBaseUrl(baseUrl) {
  return String(baseUrl || 'https://api.groq.com')
    .replace(/\/+$/, '')
    .replace(/\/openai\/v1$/i, '');
}

/** Call the Groq SDK with transport options separate from the JSON request body. */
function createGroqCompletion(groqClient, payload, { signal } = {}) {
  if (!groqClient?.chat?.completions?.create) {
    throw new TypeError('Groq chat.completions.create is unavailable');
  }
  withReasoningHeadroom(payload);
  // The request budget and fallback chain own retries. SDK-level retries would
  // make one reserved model-call slot issue multiple hidden HTTP requests.
  const requestOptions = { maxRetries: 0, ...(signal ? { signal } : {}) };
  const result = groqClient.chat.completions.create(payload, requestOptions);
  try { trackGroqRequest(payload, result); } catch (_) { /* TPM accounting is best-effort */ }
  if (result && typeof result.then === 'function' && czyZadanieWalidatora(payload)) {
    return result.then(undefined, (error) => {
      const salvaged = salvageGroqJsonSchemaFailure(error, payload);
      if (!salvaged) throw error;
      console.warn(`[Groq] json_validate_failed for ${payload.model}: using failed_generation for local validation`);
      return salvaged;
    });
  }
  return result;
}

/**
 * Enforce a caller-owned wall-clock deadline even if an SDK/provider does not
 * promptly settle its promise after AbortSignal.abort(). The signal still asks
 * the transport to stop; the race ensures the pipeline can move on regardless.
 */
function awaitWithAbortTimeout(promise, timeoutMs, controller, label = 'provider request') {
  const timeout = Number(timeoutMs);
  if (!Number.isFinite(timeout) || timeout <= 0) {
    const error = new Error(`${label} has no remaining timeout budget`);
    error.name = 'TimeoutError';
    return Promise.reject(error);
  }
  let timer;
  let onAbort;
  const signal = controller?.signal;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${label} timed out after ${Math.floor(timeout)}ms`);
      error.name = 'TimeoutError';
      // Najpierw rozstrzygnij timeout, potem przerwij transport.
      reject(error);
      try { controller?.abort(); } catch (_) {}
    }, Math.max(1, Math.floor(timeout)));
  });
  const aborted = new Promise((_, reject) => {
    if (!signal) return;
    onAbort = () => {
      const error = new Error(`${label} aborted`);
      error.name = 'AbortError';
      if (signal.reason !== undefined) error.cause = signal.reason;
      reject(error);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([Promise.resolve(promise), deadline, aborted]).finally(() => {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  });
}

/**
 * Choose a reserve for later validator/fallback slots from the remaining deadline.
 * Keep at least 2.5s for a final response; callers may request a larger minimum
 * reserve when a bounded repair plus a final validation pass must still fit.
 */

function shouldAttemptUnavailableRepair({ remainingMs, hasEvidence, alreadyAttempted } = {}) {
  const remaining = Number(remainingMs);
  return hasEvidence === true
    && alreadyAttempted !== true
    && Number.isFinite(remaining)
    && remaining >= UNAVAILABLE_REPAIR_MIN_REMAINING_MS;
}

function computeValidatorReserveMs(remainingMs, currentSlot = 1, maxValidators = 3, minimumReserveMs = 0) {
  const remaining = Number(remainingMs);
  // Rezerwa naprawcza skaluje się z pozostałym czasem: pełne 20 s (naprawa
  // + rewalidacja) tylko gdy budżet żądania na to pozwala; przy małym
  // pozostałym czasie schodzimy do 10.5 s, żeby walidator w ogóle wystartował.
  const requestedReserve = Math.max(0, Number(minimumReserveMs) || 0);
  const repairReserve = requestedReserve === 0
    ? 0
    : remaining >= 45000
      ? requestedReserve
      : remaining >= 30000
        ? Math.min(requestedReserve, 16000)
        : Math.min(requestedReserve, 10500);
  const withRepairReserve = base => Math.max(base, repairReserve);
  if (!Number.isFinite(remaining) || remaining <= 0) return 0;

  const slot = Math.max(1, Math.floor(Number(currentSlot) || 1));
  const maxSlots = Math.max(slot, Math.floor(Number(maxValidators) || 3));
  const futureSlots = maxSlots - slot;
  if (futureSlots >= 2) {
    if (remaining >= 14500) return withRepairReserve(10500);
    if (remaining >= 10500) return withRepairReserve(6500);
    if (remaining >= 6500) return withRepairReserve(2500);
    return withRepairReserve(2500);
  }
  if (futureSlots === 1) {
    if (remaining >= 10500) return withRepairReserve(6500);
    if (remaining >= 6500) return withRepairReserve(2500);
    return withRepairReserve(2500);
  }
  return withRepairReserve(2500);
}

/**
 * Allocate a validator timeout from the request's remaining wall-clock budget.
 * Return null when starting the validator would leave too little time for the
 * next validator/fallback to run.
 */
function computeValidatorTimeout(remainingMs, {
  maxTimeoutMs = 9000,
  reserveMs = 6500,
  minTimeoutMs = 4000,
} = {}) {
  const remaining = Number(remainingMs);
  if (!Number.isFinite(remaining) || remaining <= 0) return null;
  if (remaining < minTimeoutMs + reserveMs) return null;
  const timeoutMs = Math.min(maxTimeoutMs, remaining - reserveMs);
  return timeoutMs >= minTimeoutMs ? Math.floor(timeoutMs) : null;
}

/**
 * Bound a generation attempt while preserving a minimum reserve for validation
 * or another provider. Do not start a request that can only run for a tiny
 * fraction of a second; those attempts create timeout noise without real fallback.
 */
function computeGenerationTimeout(remainingMs, {
  maxTimeoutMs = 12000,
  // Keep enough time for the final validator: 4 s minimum plus its 2.5 s reserve.
  reserveMs = 6500,
  minTimeoutMs = 4000,
} = {}) {
  const remaining = Number(remainingMs);
  if (!Number.isFinite(remaining) || remaining <= reserveMs) return null;
  const timeoutMs = Math.min(maxTimeoutMs, remaining - reserveMs);
  return timeoutMs >= minTimeoutMs ? Math.floor(timeoutMs) : null;
}

function isGroqSchemaValidationError(error) {
  const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status ?? 0);
  const message = String(error?.message || error || '');
  return status === 400 && /json_validate_failed|generated json does not match the expected schema|does not validate with \/properties\//i.test(message);
}

/**
 * Groq may occasionally return a schema-validation HTTP 400 for a GPT-OSS
 * validator request even when the strict schema is valid. Retry that specific
 * provider-contract failure once in JSON Object Mode; the caller still parses
 * the result and applies the full local evidence/claim contract before use.
 * Never retry quota, transport, timeout, or semantic-validation failures.
 */
async function createGroqCompletionWithSchemaFallback(groqClient, payload, {
  signal,
  controller,
  timeoutMs = 3000,
  fallbackTimeoutMs = 1200,
} = {}) {
  const startedAt = Date.now();
  const originalPayload = { ...payload };
  // Zawsze używaj własnego kontrolera, aby timeout mógł przerwać transport,
  // także gdy wywołujący podał wyłącznie AbortSignal.
  const activeController = controller || new AbortController();
  const parentSignal = signal || controller?.signal;
  const abortFromParent = () => {
    try { activeController.abort(parentSignal?.reason); } catch (_) {}
  };
  if (parentSignal?.aborted) abortFromParent();
  else parentSignal?.addEventListener('abort', abortFromParent, { once: true });
  const activeSignal = activeController.signal;
  try {
    try {
      return await awaitWithAbortTimeout(
        createGroqCompletion(groqClient, { ...originalPayload }, { signal: activeSignal }),
        timeoutMs,
        activeController,
        'Groq validator',
      );
    } catch (error) {
      if (!isGroqSchemaValidationError(error) || activeSignal.aborted) throw error;
      const remaining = Math.max(0, Number(timeoutMs) - (Date.now() - startedAt));
      const retryTimeout = Math.min(Number(fallbackTimeoutMs) || 1200, remaining);
      if (retryTimeout < 250) throw error;
      return await awaitWithAbortTimeout(
        createGroqCompletion(groqClient, {
          ...originalPayload,
          response_format: { type: 'json_object' },
        }, { signal: activeSignal }),
        retryTimeout,
        activeController,
        'Groq validator JSON fallback',
      );
    }
  } finally {
    parentSignal?.removeEventListener('abort', abortFromParent);
  }
}

/**
 * Normalizuje odpowiedź z endpointu zgodnego z OpenAI Chat Completions.
 * Nie traktuje reasoning jako odpowiedzi użytkowej.
 */
function parseOpenAICompatibleCompletion(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('invalid_response: provider returned a non-object payload');
  }
  if (data.error && typeof data.error === 'object') {
    const message = String(data.error.message || 'provider returned an error').slice(0, 500);
    throw new Error('provider_error: ' + message);
  }
  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  if (!choice || typeof choice !== 'object') throw new Error('invalid_response: missing choices[0]');
  const message = choice.message && typeof choice.message === 'object' ? choice.message : {};
  const content = message.content;
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    text = content.filter(part => part && typeof part === 'object' && ['text', 'output_text'].includes(String(part.type || 'text')))
      .map(part => typeof part.text === 'string' ? part.text : '').join('');
  }
  if (!text.trim() && typeof message.refusal === 'string') text = message.refusal;
  const finishReason = String(choice.finish_reason || 'unknown').slice(0, 80);
  const reasoningPresent = Boolean((typeof message.reasoning === 'string' && message.reasoning.trim())
    || (typeof message.reasoning_content === 'string' && message.reasoning_content.trim()));
  const usage = data.usage && typeof data.usage === 'object' ? {
    promptTokens: Number.isFinite(Number(data.usage.prompt_tokens)) ? Number(data.usage.prompt_tokens) : null,
    completionTokens: Number.isFinite(Number(data.usage.completion_tokens)) ? Number(data.usage.completion_tokens) : null,
    totalTokens: Number.isFinite(Number(data.usage.total_tokens)) ? Number(data.usage.total_tokens) : null,
  } : null;
  return { text: text.trim(), finishReason, truncated: finishReason === 'length', reasoningPresent, usage,
    model: typeof data.model === 'string' ? data.model.slice(0, 160) : null,
    responseId: typeof data.id === 'string' ? data.id.slice(0, 160) : null };
}

module.exports = {
  normalizeGroqBaseUrl,
  parseOpenAICompatibleCompletion,
  createGroqCompletion,
  createGroqCompletionWithSchemaFallback,
  isGroqSchemaValidationError,
  awaitWithAbortTimeout,
  withReasoningHeadroom,
  normalizeGroqSdkBaseUrl,
  normalizujGroqBaseUrl,
  estimateGroqRequestTokens,
  groqTpmRetryAfterMs,
  resetGroqTpmWindow,
  computeValidatorTimeout,
  computeValidatorReserveMs,
  computeGenerationTimeout,
  INITIAL_VALIDATOR_REPAIR_RESERVE_MS,
  REPAIR_AND_REVALIDATION_RESERVE_MS,
  REPAIR_GENERATION_MIN_BUDGET_MS,
  UNAVAILABLE_REPAIR_MIN_REMAINING_MS,
  shouldAttemptUnavailableRepair,
};
