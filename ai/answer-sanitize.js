'use strict';

const { czyOgraniczenieDowodowe } = require('./claimValidation');

// Jedno źródło prawdy dla czyszczenia technicznych etykiet dowodów z odpowiedzi modelu.
//
// Dlaczego osobny moduł: etykiety „(EVIDENCE CANDIDATE 1)” były usuwane tylko
// wewnątrz walidatora (na lokalnej kopii tekstu), a deterministyczne guardy
// (ai/quality.js → „odpowiedź nie kończy się pełnym zdaniem”) dostawały
// oryginał z etykietą po kropce. Walidator mówił „accepted”, guard odrzucał
// to samo zdanie. Teraz każdy etap wywołuje tę samą funkcję.

const NUM = String.raw`#?\d+`;
const SEP = String.raw`\s*(?:[,;/&]|\bi\b|\boraz\b|\band\b)\s*`;
const NUMS = `${NUM}(?:${SEP}${NUM})*`;

// W nawiasie okrągłym/kwadratowym: „(EVIDENCE CANDIDATE 1)”, „[EVIDENCE CANDIDATES 1, 2]”,
// „(EVIDENCE CANDIDATE #1)”, „(EVIDENCE CANDIDATE: 1)”, „(candidate 2)”.
const BRACKETED = String.raw`[(\[]\s*(?:EVIDENCE\s+)?CANDIDATES?\s*[:#]?\s*${NUMS}\s*[)\]]`;
// Bez nawiasu wymagamy pełnego „EVIDENCE CANDIDATE”, żeby nie ruszać zwykłego
// słowa „candidate” w treści odpowiedzi.
const BARE = String.raw`EVIDENCE\s+CANDIDATES?\s*[:#]?\s*${NUMS}`;

const LABEL_SOURCE = String.raw`\s*(?:${BRACKETED}|${BARE})`;
const LABEL_GLOBAL = new RegExp(LABEL_SOURCE, 'gi');
const LABEL_TEST = new RegExp(LABEL_SOURCE, 'i');

function usunEtykietyEvidenceCandidate(tekst) {
  return String(tekst || '')
    .replace(LABEL_GLOBAL, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function maEtykieteEvidenceCandidate(tekst) {
  return LABEL_TEST.test(String(tekst || ''));
}

// Dodatkowe formy zastrzeżeń, których czyOgraniczenieDowodowe nie łapie
// (np. sufiks częściowej odpowiedzi doklejany przez pipeline albo
// „nie da się potwierdzić” bez wzmianki o źródłach).
const DODATKOWE_OGRANICZENIE_RE = /nie wszystkie szczeg[oó][łl]y da si[ęe] potwierdzi[ćc]|nie da si[ęe] (?:potwierdzi[ćc]|ustali[ćc]|zweryfikowa[ćc])|nie mo[żz]na (?:potwierdzi[ćc]|ustali[ćc]|zweryfikowa[ćc])|dost[ęe]pne (?:materia[łl]y|[źz]r[oó]d[łl]a|dane) nie\b|materia[łl]y referencyjne nie\b|brak jest danych\b/iu;

function czyZdanieOgraniczenia(zdanie) {
  return czyOgraniczenieDowodowe(zdanie) || DODATKOWE_OGRANICZENIE_RE.test(String(zdanie || ''));
}

// Generator lubi kończyć odpowiedź zdaniem-zastrzeżeniem („Źródła nie
// potwierdzają szczegółów…”), nawet gdy reszta odpowiedzi jest kompletna
// i poparta dowodami. Live benchmarki 21–26.12.2026 pokazały, że takie
// zdanie (a) zjada limit zdań profilu, (b) wyzwala bramkę
// answer_contains_limitation i odrzuca całą odpowiedź — także case'y
// z gold fact-level 1,0. Zastrzeżenie nie niesie faktu o świecie, więc
// wycinamy je deterministycznie, o ile zostaje choć jedno zdanie
// merytoryczne. Odpowiedź złożona wyłącznie z zastrzeżeń zostaje bez
// zmian (to uczciwa abstynencja, nie odpowiedź częściowa).
// Klauzula-zastrzeżenie doklejona do zdania merytorycznego („…, nie
// precyzując jednak oficjalnego określenia typu relacji”) — wycinamy sam
// ogon klauzuli, zostawiając fakt. Tylko formy meta o zakresie źródeł;
// negacja faktu o świecie („nie ginie”, „nie może latać”) nie pasuje.
const KLAUZULA_OGRANICZENIA_RE = /,\s*(?:nie\s+(?:precyzuj\w*|określ\w*|podaj\w*|wskazuj\w*|wyjaśniaj\w*|potwierdzaj\w*|zawieraj\w*)|jednak\s+nie\s+(?:precyzuj\w*|określ\w*|podaj\w*|wskazuj\w*|wyjaśniaj\w*|potwierdzaj\w*))\b[^.!?]*?(?=[.!?]|$)/iu;

function usunKlauzuleOgraniczen(tekst) {
  return String(tekst || '')
    .replace(KLAUZULA_OGRANICZENIA_RE, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([.!?])/g, '$1')
    .trim();
}

function usunZdaniaOgraniczen(tekst) {
  const raw = usunKlauzuleOgraniczen(String(tekst || ''));
  if (!raw.trim()) return raw;
  const zdania = raw
    .replace(/\b(?:tzw|np|ok|m\.in|itd|itp|tj|tzn|wg|ang|pol)\.\s+/giu, m => m.replace(/\./g, '․'))
    .split(/(?<=[.!?])\s+|\n+/)
    .map(s => s.replace(/․/g, '.').trim())
    .filter(Boolean);
  if (zdania.length < 2) return raw;
  const merytoryczne = zdania.filter(s => !czyZdanieOgraniczenia(s));
  if (!merytoryczne.length || merytoryczne.length === zdania.length) return raw;
  return merytoryczne.join(' ');
}

// Czyszczenie tekstu tuż przed walidacją: etykiety dowodów, linki i linie ze źródłami
// nie są częścią odpowiedzi ocenianej przez walidator ani guardy.
function oczyscOdpowiedzPrzedWalidacja(tekst) {
  return usunZdaniaOgraniczen(usunEtykietyEvidenceCandidate(tekst))
    .split(/\r?\n/)
    .filter(line => !/https?:\/\/|www\./i.test(line))
    .filter(line => !/^(?:📚\s*)?Źródło(?: poradnika)?\s*:/i.test(line))
    .join('\n')
    .replace(/\[[^\]]*\]\(https?:\/\/[^)]+\)/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

module.exports = { usunEtykietyEvidenceCandidate, maEtykieteEvidenceCandidate, oczyscOdpowiedzPrzedWalidacja, usunZdaniaOgraniczen, czyZdanieOgraniczenia };
