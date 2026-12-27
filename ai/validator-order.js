'use strict';

// Etap 4: konfiguracja głównego walidatora.
//
// Domyślnie głównym walidatorem jest xKiro (zachowanie produkcyjne bez zmian).
// AI_VALIDATOR_PRIMARY=groq|gemini|openrouter|xkiro przesuwa wybranego
// providera na początek łańcucha; pozostali zachowują domyślną kolejność
// jako fallback / druga opinia. AI_VALIDATOR_XKIRO=0 wyłącza walidator xKiro
// (przełącznik z eksperymentalnego runu 5) i — bez jawnego PRIMARY — czyni
// Groqa głównym walidatorem. Kryteria ważności benchmarku liczą się względem
// wybranego primary, więc run z Groqiem jako głównym może być formalnie ważny;
// brak wywołań wybranego primary nadal unieważnia pomiar.

const VALIDATOR_PROVIDERS = ['xkiro', 'groq', 'gemini', 'openrouter'];
const DEFAULT_PRIMARY_VALIDATOR = 'xkiro';

function normalizeValidatorProvider(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return VALIDATOR_PROVIDERS.includes(normalized) ? normalized : null;
}

function resolvePrimaryValidator(env = process.env) {
  const configured = normalizeValidatorProvider(env?.AI_VALIDATOR_PRIMARY);
  if (configured) return configured;
  if (String(env?.AI_VALIDATOR_XKIRO || '').trim() === '0') return 'groq';
  return DEFAULT_PRIMARY_VALIDATOR;
}

function isValidatorDisabled(provider, env = process.env) {
  if (provider === 'xkiro') return String(env?.AI_VALIDATOR_XKIRO || '').trim() === '0';
  if (provider === 'groq') return String(env?.AI_VALIDATOR_GROQ || '').trim() === '0';
  if (provider === 'gemini') return String(env?.AI_VALIDATOR_GEMINI || '').trim() === '0';
  if (provider === 'openrouter') return String(env?.AI_VALIDATOR_OPENROUTER || '').trim() === '0';
  return false;
}

// Kolejność prób: primary pierwszy, reszta w domyślnej kolejności.
// Wyłączony provider zostaje w kolejności — jego blok zapisuje pominięcie
// (skipped) w diagnostyce zamiast znikać bez śladu.
function validatorOrder(env = process.env) {
  const primary = resolvePrimaryValidator(env);
  return [primary, ...VALIDATOR_PROVIDERS.filter(provider => provider !== primary)];
}

module.exports = {
  VALIDATOR_PROVIDERS,
  DEFAULT_PRIMARY_VALIDATOR,
  normalizeValidatorProvider,
  resolvePrimaryValidator,
  isValidatorDisabled,
  validatorOrder,
};
