'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { usunZdaniaOgraniczen, oczyscOdpowiedzPrzedWalidacja } = require('../ai/answer-sanitize');

// Jakość 26.12.2026: zdanie-zastrzeżenie generatora odrzucało całą
// odpowiedź (answer_contains_limitation), także case'y z gold 1,0.
test('wycina zdanie-zastrzeżenie, gdy zostaje treść merytoryczna', () => {
  const odp = 'Vesemir ginie podczas bitwy o Kaer Morhen. Zostaje zabity przez Imleritha. Źródła nie potwierdzają szczegółowych okoliczności tego wydarzenia.';
  assert.equal(
    usunZdaniaOgraniczen(odp),
    'Vesemir ginie podczas bitwy o Kaer Morhen. Zostaje zabity przez Imleritha.',
  );
});

test('wycina sufiks częściowej odpowiedzi i „nie da się potwierdzić”', () => {
  const odp = 'Astarion jest wampirem i łotrem. Nie wszystkie szczegóły da się potwierdzić w dostępnych źródłach.';
  assert.equal(usunZdaniaOgraniczen(odp), 'Astarion jest wampirem i łotrem.');
});

test('odpowiedź złożona wyłącznie z zastrzeżeń zostaje bez zmian', () => {
  const odp = 'Dostępne materiały nie zawierają informacji wyjaśniających przyczynę tej decyzji. Brak jest danych wskazujących na motywację bohatera.';
  assert.equal(usunZdaniaOgraniczen(odp), odp);
});

test('negacja faktograficzna nie jest wycinana', () => {
  const odp = 'Smok nie może pozostać w powietrzu po użyciu Smoczej Zguby. Ląduje wtedy na ziemi.';
  assert.equal(usunZdaniaOgraniczen(odp), odp);
});

test('pojedyncze zdanie zostaje bez zmian', () => {
  const odp = 'Źródła nie podają dokładnej daty tego wydarzenia.';
  assert.equal(usunZdaniaOgraniczen(odp), odp);
});

test('oczyscOdpowiedzPrzedWalidacja wycina zastrzeżenie', () => {
  const odp = 'Wielki Miecz leży w wozie ze skarbami w Caelid. Dostępne źródła nie precyzują dokładnej lokalizacji przedmiotu.';
  assert.equal(oczyscOdpowiedzPrzedWalidacja(odp), 'Wielki Miecz leży w wozie ze skarbami w Caelid.');
});

test('wycina klauzulę-zastrzeżenie z końca zdania merytorycznego', () => {
  const odp = 'Ciri powraca na stronę Geralta. Źródła potwierdzają fakt ponownego połączenia tych postaci, nie precyzując jednak oficjalnego określenia typu relacji, takiego jak przybrana córka.';
  assert.equal(
    usunZdaniaOgraniczen(odp),
    'Ciri powraca na stronę Geralta. Źródła potwierdzają fakt ponownego połączenia tych postaci.',
  );
});

test('klauzula z negacją faktu o świecie zostaje', () => {
  const odp = 'Geralt nie ginie w Kaer Morhen, nie tracąc przy tym miecza.';
  assert.equal(usunZdaniaOgraniczen(odp), odp);
});
