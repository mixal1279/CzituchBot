'use strict';

const SLOT_PATTERNS = Object.freeze({
  why: /\b(dlaczego|czemu|z jakiego powodu|why|how come)\b/i,
  // „Jak” samo w sobie nie oznacza instrukcji: rozróżniamy mechanizm działania od pytań o czas i procedurę.
  how: /\b(jak działa|jak funkcjonuje|w jaki sposób działa|na czym polega|how does .{1,80} work|how do .{1,80} work)\b/i,
  when: /\b(kiedy|w którym roku|w jakim roku|when)\b/i,
  where: /\b(gdzie|dokąd|skąd|where)\b/i,
  who: /\b(kto|kim|czyj|who|whose)\b/i,
  quantity: /\b(ile|jak długo|jak dlugo|jak dużo|jak wiele|how long|how many|how much)\b/i,
  comparison: /\b(czym\s+(?:się\s+)?różni|czym\s+różni\s+się|różnica|porównaj|lepszy|gorszy|vs\.?|versus|difference|compare)\b/i,
  steps: /\b(jak zrobić|jak wykonać|jak zdobyć|jak przejść|jak ukończyć|jak ukonczyc|jak pokonać|jak znaleźć|jak znalezc|jak odblokować|jak odblokowac|jak aktywować|jak aktywowac|jak naprawić|jak naprawic|jak użyć|jak uzyc|instrukcja|krok po kroku|how to|walkthrough)\b/i,
  outcome: /\b(co\s+(?:się\s+)?stało(?:\s+się)?|co dalej|jaki był skutek|konsekw\p{L}*|what happened|what happened next)\b/iu,
  relationship: /(?<![\p{L}\p{N}_])(?:relacj\p{L}*|związk\p{L}*|przyjaź\p{L}*|wróg\p{L}*|wrog\p{L}*|sojusz\p{L}*|relationship\p{L}*|friend(?:s|ship)?|enem(?:y|ies)|alliance\p{L}*)(?![\p{L}\p{N}_])/iu,
});
const INTENT_REQUIREMENTS = Object.freeze({
  lore: ['entity_context'],
  gameplay: ['steps'],
  hltb: ['quantity'],
  weather: ['location'],
  web_fact: ['entity_context'],
});

// Etap 3 naprawy AI (gold facts): każdy slot pytania rozkładamy na konkretne
// elementy pokrycia, które generator dostaje jako jawną checklistę, a bramka
// kompletności i prompt naprawczy nazywają po imieniu. Luki z live benchmarków
// (brak nazwanej lokacji, liczby, tożsamości definiującej, przyczyny) brały się
// stąd, że plan mówił tylko „pokryj: where, entity_context”, bez wskazania,
// jaki typ faktu ma się znaleźć w odpowiedzi.
const FACT_CHECKLIST_TEMPLATES = Object.freeze({
  entity_context: [
    { id: 'entity_named', label: 'nazwij wprost encję/grę, o którą pyta użytkownik', factTypes: ['proper_noun'] },
  ],
  who: [
    { id: 'who_identity', label: 'podaj definiującą tożsamość/status postaci (np. wampirzy pomiot), nie tylko rasę lub klasę', factTypes: ['identity'] },
    { id: 'who_role', label: 'podaj rolę lub relację postaci (np. towarzysz, antagonista)', factTypes: ['role', 'relationship'] },
  ],
  where: [
    { id: 'where_place', label: 'podaj nazwane miejsce docelowe (nazwa własna lokacji)', factTypes: ['proper_noun', 'location'] },
    { id: 'where_landmark', label: 'podaj precyzyjny punkt orientacyjny (ruiny, budowla, obiekt), jeśli źródła go potwierdzają', factTypes: ['proper_noun', 'landmark'] },
  ],
  location: [
    { id: 'where_place', label: 'podaj nazwane miejsce docelowe (nazwa własna lokacji)', factTypes: ['proper_noun', 'location'] },
  ],
  when: [
    { id: 'when_moment', label: 'podaj datę/moment albo potwierdzony zakres czasu (np. po jakim wydarzeniu), bez zdań o braku danych w źródłach', factTypes: ['date', 'number_range'] },
  ],
  quantity: [
    { id: 'quantity_value', label: 'podaj konkretną liczbę z jednostką; przy wartości zmiennej podaj zakres z liczbami', factTypes: ['number', 'unit', 'number_range'] },
  ],
  comparison: [
    { id: 'comparison_both', label: 'nazwij obie porównywane rzeczy i opisz każdą z osobna', factTypes: ['proper_noun'] },
    { id: 'comparison_difference', label: 'podaj konkretną różnicę; jeśli źródła podają liczby (np. piksele), przytocz je dla obu stron', factTypes: ['difference', 'number'] },
  ],
  steps: [
    { id: 'steps_tool', label: 'nazwij wymaganą zdolność/narzędzie/przedmiot po nazwie własnej, jeśli źródła ją podają', factTypes: ['proper_noun', 'ability'] },
    { id: 'steps_sequence', label: 'podaj kolejność kroków wprost (najpierw/potem), wyłącznie ze źródeł', factTypes: ['sequence'] },
  ],
  how: [
    { id: 'how_mechanism', label: 'wyjaśnij mechanizm działania, nie tylko sam fakt', factTypes: ['mechanism'] },
  ],
  outcome: [
    { id: 'outcome_event', label: 'podaj, co się stało, nazywając podmiot zdarzenia po nazwie własnej', factTypes: ['event', 'proper_noun'] },
  ],
  relationship: [
    { id: 'relationship_type', label: 'nazwij typ relacji wprost (np. przybrany ojciec, towarzysz, wróg)', factTypes: ['relationship'] },
    { id: 'relationship_both', label: 'nazwij obie osoby relacji po nazwach własnych', factTypes: ['proper_noun'] },
  ],
  why: [
    { id: 'why_event', label: 'nazwij wydarzenie/decyzję, o której przyczynę pyta użytkownik, wraz z osobami po nazwach własnych', factTypes: ['event', 'proper_noun'] },
    { id: 'why_cause', label: 'podaj przyczynę lub motyw wyłącznie z dowodu, który wprost łączy przyczynę ze skutkiem', factTypes: ['cause', 'motive'] },
  ],
  causal_explanation: [
    { id: 'why_cause', label: 'podaj przyczynę lub motyw wyłącznie z dowodu, który wprost łączy przyczynę ze skutkiem', factTypes: ['cause', 'motive'] },
  ],
  clause_coverage: [
    { id: 'clause_each', label: 'odpowiedz na każdą część pytania z osobna', factTypes: ['clause'] },
  ],
});

function buildFactChecklist(slots) {
  const items = [];
  const byId = new Map();
  for (const slot of slots || []) {
    for (const template of FACT_CHECKLIST_TEMPLATES[slot] || []) {
      const existing = byId.get(template.id);
      if (existing) {
        // Ten sam element pokrycia może należeć do dwóch slotów (np. przyczyna
        // dla why i causal_explanation) — bramka braków ma go nazwać raz.
        if (!existing.slots.includes(slot)) existing.slots.push(slot);
        continue;
      }
      const item = { ...template, slot, slots: [slot], factTypes: [...template.factTypes] };
      byId.set(template.id, item);
      items.push(item);
    }
  }
  return items;
}

function describeMissingCoverage(plan, missingIds) {
  const missing = new Set(Array.isArray(missingIds) ? missingIds : []);
  if (!missing.size) return [];
  const checklist = Array.isArray(plan?.factChecklist) ? plan.factChecklist : [];
  const itemSlots = item => (Array.isArray(item.slots) && item.slots.length ? item.slots : [item.slot]);
  const labels = checklist
    .filter(item => itemSlots(item).some(slot => missing.has(slot)))
    .map(item => item.label);
  // Sloty bez szablonu checklisty nazywamy wprost, żeby prompt naprawczy
  // nigdy nie wracał do generycznego „popraw odpowiedź”.
  for (const id of missing) {
    if (!checklist.some(item => itemSlots(item).includes(id))) labels.push(`pokryj element pytania: ${id}`);
  }
  return [...new Set(labels)];
}

// Prompt naprawczy celowany w konkretne braki pokrycia (etap 3): wymienia
// brakujące elementy checklisty i wymaga uzupełnienia wyłącznie ze źródeł,
// a przy częściowym sygnale w źródłach — odpowiedzi częściowej zamiast odmowy.
function buildCoverageRepairFeedback(plan, missingIds) {
  const labels = describeMissingCoverage(plan, missingIds);
  if (!labels.length) return '';
  return [
    'BRAKUJĄCE ELEMENTY POKRYCIA PYTANIA — uzupełnij dokładnie te punkty:',
    ...labels.map((label, index) => `${index + 1}. ${label}.`),
    'Każdy brakujący element uzupełnij wyłącznie na podstawie DANYCH REFERENCYJNYCH i zweryfikowanych candidate evidence; nie zgaduj brakujących nazw, liczb ani przyczyn.',
    'Jeśli źródła potwierdzają tylko część brakujących elementów, odpowiedz częściowo: podaj wyłącznie potwierdzone fakty, bez zdań o braku danych w źródłach (niepotwierdzone punkty pomiń). Nie odmawiaj odpowiedzi w całości, gdy źródła zawierają choćby częściowy sygnał; odmowa jest dozwolona tylko przy faktycznie pustych źródłach.',
  ].join('\n');
}

function normalize(value) {
  return String(value || '')
    .toLocaleLowerCase('pl-PL')
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}%]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildAnswerPlan(question, routing = {}) {
  // Twardy limit chroni regexy planera, ale zachowuje kontrakt obiektu planu.
  const q = String(question || '').slice(0, 4000).replace(/\s+/g, ' ').trim();
  const slots = new Set(INTENT_REQUIREMENTS[routing.intent] || []);
  const matched = [];
  for (const [slot, re] of Object.entries(SLOT_PATTERNS)) {
    if (re.test(q)) {
      slots.add(slot);
      matched.push(slot);
    }
  }
  if (routing.is_lore) slots.add('entity_context');
  // Pytanie o gameplay nie zawsze wymaga kroków: czysto lokalizacyjne pytania
  // typu „gdzie znaleźć X”, „gdzie jest X” wymagają tylko lokalizacji (where),
  // a nie procedury. Wymaganie steps/how dla nich powoduje, że poprawna
  // odpowiedź „znajduje się w Y” zostaje odrzucona przez answer-judge
  // jako „brakujące kroki” (np. Elden Ring Wielki Miecz).
  const isGameplay = routing.is_gameplay === true || routing.intent === 'gameplay';
  const isLocationOnlyGameplay = isGameplay && slots.has('where')
    && !slots.has('why') && !/jak\s+(?:przej|zrobi|pokona|zdoby|odblokowa|rozwiąza|ukoncz|uzyc|użyc|aktywow|napraw)/i.test(q)
    && !/(?<![\p{L}\p{N}_])(?:walkthrough\p{L}*|solucj\p{L}*|poradnik\p{L}*|boss\p{L}*|quest\p{L}*|misj\p{L}*)(?![\p{L}\p{N}_])/iu.test(q);
  if (isGameplay && !isLocationOnlyGameplay) slots.add('steps');
  // Procedural questions satisfy the broad how-intent as well as the steps slot.
  if (slots.has('steps')) slots.add('how');
  if (slots.has('why')) {
    slots.add('causal_explanation');
    // Dowód przyczyny jest wymaganiem wewnętrznego kontraktu, nie osobnym sygnałem odpowiedzi.
  }
  // Pytania przyczynowe wymagają osobnego dowodu dla faktu i dla przyczyny.
  // Sam fakt, że wydarzenie A poprzedza B, nie jest dowodem relacji A -> B.
  const causalQuestion = slots.has('why');
  // \b cannot match after the non-ASCII character ć, so we use (?!\w) instead
  // of a trailing \b to correctly handle the trwać alternative as well as the
  // ASCII-terminated ones.
  const minecraftElytraContext = /\b(?:elytra|elytr\p{L}*)\b/iu.test(q)
    && /\bminecraft\b/iu.test([q, routing.game, routing.entity].filter(Boolean).join(' '));
  const quantityMayBeVariable = slots.has('quantity')
    && /\b(?:ile|jak\s+d[łl]ugo|how\s+long)\b/i.test(q)
    && /\b(?:trwa|trwać|trwac|duration|lasts?|takes?)(?!\w)/i.test(q);

  const clauses = q.split(
    /(?<=[?;])\s+|\s+(?=(?:i|oraz|a także|natomiast)\s+(?:jak|dlaczego|czemu|kiedy|gdzie|ile|czy|kto|kim|co|czym|jaki|jaka|jakie)\b)/iu,
  ).map(x => x.trim()).filter(Boolean).slice(0, 4);
  if (clauses.length > 1) slots.add('clause_coverage');

  const requirements = [...slots].map(slot => ({
    id: slot,
    required: true,
    reason: slot === 'clause_coverage' ? 'multiple_question_clauses' : (matched.includes(slot) ? 'question_signal' : 'intent_contract'),
  }));
  const factChecklist = buildFactChecklist([...slots]);
  const factChecklistInstruction = factChecklist.length
    ? ' CHECKLISTA FAKTÓW — odpowiedź ma pokryć każdy punkt, o ile źródła go potwierdzają: '
      + factChecklist.map((item, index) => `${index + 1}) ${item.label}`).join('; ')
      + '. Punktu bez pokrycia w źródłach nie zgaduj: pomiń go i krótko zaznacz brak potwierdzenia, zamiast odmawiać całej odpowiedzi.'
    : '';
  const loreEvidenceGuidance = routing.is_lore
    ? 'W odpowiedzi o lore bezwzględnie rozdzielaj status epistemiczny informacji. Fakt kanoniczny przedstawiaj jako kanon tylko wtedy, gdy dostępny materiał wyraźnie potwierdza go jako oficjalną treść świata gry; GameLore i inne wiki społecznościowe traktuj jako źródła wtórne, a nie automatyczny dowód kanoniczności; samo zdanie wiki „official canon” nie zastępuje potwierdzenia na oficjalnej domenie wydawcy lub twórców. Status kanoniczny lub niekanoniczny przypisuj tylko na podstawie źródła pierwotnego, a jeśli go brak, zaznacz, że status nie został niezależnie potwierdzony. Interpretację oznaczaj wprost jako interpretację. Teorię fanowską nazywaj teorią fanowską i nigdy nie przedstawiaj jej jako wydarzenia kanonicznego. Informację niepotwierdzoną oznacz jako niepotwierdzoną. Jeśli materiał nie zawiera odpowiedzi, powiedz, że brakuje danych. Jeśli źródła opisują sprzeczne wersje, wskaż rozbieżność i nie wybieraj arbitralnie; preferuj źródła oficjalne tylko wtedy, gdy ich status i treść są jednoznaczne. Nie wyprowadzaj kanonu z popularności teorii ani z samego faktu, że wiki zawiera daną informację.'
    : '';
  const responseShapeGuidance = [
    slots.has('who')
      ? 'Dla pytań „kto/kim jest” zacznij od głównej tożsamości lub definiującego statusu postaci, który źródło wyraźnie podaje (np. wampirzy pomiot, nieumarły, bóstwo); następnie podaj istotną rolę lub relację (np. towarzysz lub antagonista). Rasa, klasa i profesja są dodatkowymi atrybutami — nie mogą zastąpić definiującej tożsamości. Nie dopisuj etykiety, której źródło nie potwierdza.'
      : '',
    slots.has('where')
      ? 'Dla pytań „gdzie” podaj nazwane miejsce docelowe oraz precyzyjny punkt orientacyjny, taki jak ruiny, budowla lub konkretny obiekt, jeśli źródła potwierdzają te szczegóły; nie zastępuj ich samym kierunkiem geograficznym.'
      : '',
    slots.has('when')
      ? 'Dla pytań „kiedy” nie zgaduj daty ani kolejności wydarzeń. Jeśli źródła nie podają dokładnego momentu, zaznacz to wprost i podaj tylko potwierdzony kontekst.'
      : '',
    slots.has('why')
      ? 'Zachowuj modalność i etap zdarzenia opisany w źródle: „zaprojektowano/przeznaczono do”, „miało nastąpić” i „może” nie znaczą, że zdarzenie faktycznie nastąpiło. Na przykład „designed to be attached” nie dowodzi, że obiekt rzeczywiście podłączono. Nie przedstawiaj celu projektu jako dokonanego faktu. Motyw lub przyczynę przypisuj tylko wtedy, gdy pojedynczy dosłowny fragment źródła bezpośrednio łączy wskazaną postać z tym motywem lub skutkiem; nie wywódź go z samej kolejności zdarzeń, ogólnego tła ani prawdopodobnej interpretacji. Jeżeli żaden kandydat nie potwierdza przyczyny, nie dopisuj jej i jawnie ogranicz odpowiedź do potwierdzonych faktów.'
      : '',
    slots.has('steps')
      ? 'Dla instrukcji i poradnika używaj wyłącznie kroków, które są bezpośrednio potwierdzone w pobranych źródłach. Nie dopisuj typowych porad z własnej wiedzy o grze, nawet jeśli brzmią wiarygodnie. Jeśli źródła potwierdzają tylko część procedury, podaj tę część i jasno zaznacz, że dostępne źródła nie potwierdzają dalszych kroków; nie wymyślaj brakujących działań. Jeśli źródło opisuje konkretnego bossa, postać, zadanie lub wersję gry, nazwij ten przypadek i nie uogólniaj jego mechaniki na wszystkich przeciwników.'
      : '',
    minecraftElytraContext
      ? 'W pytaniach o elytrę w Minecraft rozróżniaj End City (miasto Endu) i End Ship (statek Endu) — to różne struktury, nie synonimy. Nie zamieniaj jednego terminu na drugi, nie pisz, że trzeba „otworzyć” statek; podaj wyłącznie potwierdzoną przez źródło sekwencję dotarcia do statku i zdobycia elytry. Nie twierdź, że każdy End City ma statek ani że każda skrzynia lub każdy shulker zawiera elytrę. W odpowiedzi nazwij Minecraft, aby zachować kontekst gry.'
      : '',
    (routing.game || routing.resolved_entity?.game || routing.entity)
      ? `Jeśli kontekst tego pytania wymaga wskazania gry lub encji, nazwij ją wprost (np. ${routing.game || routing.resolved_entity?.game || routing.entity}); zachowuj dokładny zakres faktu i nie przenoś szczegółów z jednej postaci lub zadania na inne.`
      : '',
  ].filter(Boolean).join(' ');

  return {
    version: 29,
    question: q,
    intent: routing.intent || 'conversation',
    entity: routing.entity || routing.resolved_entity?.name || null,
    game: routing.game || routing.resolved_entity?.game || null,
    requirements,
    factChecklist,
    clauses,
    complexity: requirements.length >= 4 || clauses.length >= 2
      ? 'high'
      : requirements.length >= 2 ? 'medium' : 'low',
    causalQuestion,
    quantityMayBeVariable,
    instruction: requirements.length
      ? 'Odpowiedź musi pokryć: ' + requirements.map(r => r.id).join(', ') + '.' + factChecklistInstruction + ' Każde zdanie faktograficzne ma być atomowym claimem opartym na jednym zweryfikowanym fragmencie evidence. Dla pytania „dlaczego/czemu” oddziel fakt od przyczyny: podaj przyczynę tylko wtedy, gdy konkretny evidence quote wyraźnie łączy przyczynę ze skutkiem. Nie traktuj kolejności wydarzeń jako przyczynowości. Jeśli źródło jawnie podaje motyw lub cel działania (np. próbę upokorzenia), podaj ten motyw wprost i nie zastępuj go domniemaną przyczyną z sąsiednich zdań. Nie zamieniaj celu działania na przyczynę zdarzenia. Jeśli brak takiego dowodu, powiedz wprost, że źródła nie potwierdzają przyczyny.' + (responseShapeGuidance ? ' ' + responseShapeGuidance : '') + (loreEvidenceGuidance ? ' ' + loreEvidenceGuidance : '')
      : 'Odpowiedz bezpośrednio i nie dodawaj niepotwierdzonych faktów.' + (responseShapeGuidance ? ' ' + responseShapeGuidance : '') + (loreEvidenceGuidance ? ' ' + loreEvidenceGuidance : ''),
  };
}

function hasMeaningfulTail(text, marker) {
  const index = text.indexOf(marker);
  if (index < 0) return false;
  const tail = text.slice(index + marker.length).trim();
  return tail.split(/\s+/).filter(Boolean).length >= 2;
}

function extractAnswerSignals(answer) {
  const text = normalize(answer);
  const where = /\b(?:w(?!\s+(?:wyniku|rezultacie|celu|zamian|zwiazku|odpowiedni\w*|okreslon\w*|miejsc\w*))|we(?!\s+wzgledu)|na(?!\s+(?:skutek|podstawie|poczatku|koncu))|do(?!\s+tego)|z(?!\s+(?:powodu|przyczyny|uwagi|tego))|ze(?!\s+wzgledu))\s+(?!\d)[a-z0-9-]+/.test(text);
  // Przyczyna i motyw to odrębne sygnały: „aby/w celu” opisuje intencję, a nie dowodzi, że skutek nastąpił.
  const causalMarker = /\b(dlaczego|czemu|powod|z powodu|z przyczyny|ze wzgledu na|z uwagi na|poniewaz|dlatego|gdyz|bo|w zamian|w wyniku|w rezultacie|dzieki|because|because of|due to|caused by|led to|resulted in)\b/.exec(text)?.[0] || '';
  const motiveMarker = /\b(?:aby|zeby|w celu|na celu|po to(?:,)? zeby|z zamiarem|w zamiarze|w intencji|so that|in order to|so as to)\b/.exec(text)?.[0] || '';
  // Instrukcja planu każe napisać „źródła nie potwierdzają przyczyny”, gdy materiał
  // jej nie podaje. Taka uczciwa odpowiedź spełnia wymaganie „dlaczego”.
  const causeUnconfirmed = /\b(?:zrodla|zrodlo|materialy|dane)\b.{0,60}\bnie\s+(?:potwierdza\w*|wskazuja|podaja|precyzuja|wyjasniaja)\b|\bbrak\s+potwierdzon\w*\s+(?:przyczyn|powod)\w*|\bnie\s+wynika\b.{0,40}\b(?:przyczyn|powod|dlaczego)\w*/.test(text);
  const motiveExplanation = Boolean(motiveMarker) && hasMeaningfulTail(text, motiveMarker);
  const causalExplanation = (Boolean(causalMarker) && hasMeaningfulTail(text, causalMarker)) || causeUnconfirmed;
  const whyExplanation = causalExplanation || motiveExplanation;
  const procedural = /\b(nalezy|trzeba|mozna|sposob|krok|najpierw|potem|nastepnie|first|then|step|wystarczy|uzyj|uzywaj|wykorzystaj|skorzystaj|wybierz|zdobadz|znajdz|idz|wejdz|pokonaj|unikaj|zabij|atakuj|zbuduj|stworz|wez|kup|otworz|podejdz|poczekaj|wyposaz|rzuc|cast|use|attack|avoid|equip)\b/.exec(text)?.[0] || '';
  const mechanism = /\b(dziala|funkcjonuje|polega|mechanizm|umozliw\w*|pozwala)\b/.exec(text)?.[0] || '';
  const relationshipMarker = /(?<![\p{L}])(?:relacj\p{L}*|zwiazk\p{L}*|przyjac\p{L}*|przyjazn\p{L}*|towarzysz\p{L}*|romans\p{L}*|wrog\p{L}*|sojusz\p{L}*|zdrad\p{L}*|partner\p{L}*|cork\p{L}*|ojc\p{L}*|ojczym\p{L}*|matk\p{L}*|syn\p{L}*|rodzin\p{L}*|adopt\p{L}*|mentor\p{L}*|podopieczn\p{L}*|wiez\p{L}*|blisk\p{L}*|relationship\p{L}*|friends?|friendship|enem(?:y|ies)|alliances?|daughter\p{L}*|father\p{L}*|family)(?![\p{L}])/u.exec(text)?.[0] || '';

  const whenUnconfirmed = /\b(?:zrodla?\w*|materialy|dane|sources?|evidence)\b.{0,120}\bnie\s+(?:podaj\w*|precyzuj\w*|okresl\w*|wskazuj\w*|potwierdz\w*|zawier\w*)\b.{0,80}\b(?:dat\w*|moment\w*|czas\w*|rok\w*)\b/.test(text);

  return {
    why: whyExplanation,
    motive_explanation: motiveExplanation,
    how: Boolean(mechanism || procedural) && hasMeaningfulTail(text, mechanism || procedural),
    // A bounded statement that the retrieved sources omit a date is a valid
    // epistemic answer to a temporal query; it must not be mistaken for silence.
    when: /\b(?:1\d{3}|20\d{2})\b|\b(?:po|przed|podczas|w trakcie|pod koniec|na poczatku)\s+\w+|\b(?:w|od|do)\s+(?:styczniu|lutym|marcu|kwietniu|maju|czerwcu|lipcu|sierpniu|wrzesniu|pazdzierniku|listopadzie|grudniu)\b|\b(?:wtedy|nastepnie|pozniej|wcześniej|wczesniej)\b/.test(text) || whenUnconfirmed,
    where,
    location: where,
    // Po polsku typowa definicja to „X to Y” („Astarion to wampirzy łotrzyk”), nie tylko „X jest Y”.
    who: (/\b(?:jest|sa|byl|byla|byli|jako|osoba|postac|gracz|autor|tworca|bohater)\b/.test(text)
      || /\b\w{3,}\s+to\s+\w{4,}/.test(text)
      || /\b(?:jeden|jedna|jedno)\s+z\b/.test(text)
      || /\b(?:towarzysz\w*|czlonek|czlonkini|przywodc\w*|dowodc\w*|zalozyciel\w*|wlasciciel\w*|antagonist\w*|protagonist\w*|zloczyn\w*|sojusznik\w*)\b/.test(text))
      && !/^\s*(?:to|jest)\s+(?:posta[cć]|osoba)\b/.test(text),
    quantity: /\b\d+(?:[.,]\d+)?\s*(?:godzin|godz|h|min|sekund|dni|lat|%|gb|mb|tb|zl|pln|usd|eur)?\b/.test(text),
    quantityVariable: /\b(?:nie ma (?:jednego|stalego|okreslonego)|nie da sie (?:tego )?okreslic|zalezy od|moze trwac roznie|czas jest rozny|to zalezy|depends on|varies|no fixed|not fixed)\b/.test(text),
    comparison: /\b(roznic\w*|rozni\w*|wiecej|mniej|leps\w*|gors\w*|natomiast|podobn\w*|vs|versus|z kolei|w przeciwienstwie|podczas gdy|tymczasem|zas|odmienn\w*|bardziej)\b/.test(text)
      || /\b\w{3,}iejsz\w*\b|\b\w{3,}sz[aeyi]\b/.test(text)
      || /,?\s+a\s+\w+\s+(?:ma|jest|posiada|wask\w*|smukl\w*|szerok\w*)/.test(text)
      || /\b(?:szerok\w*\b.*\b(?:wask|smukl)\w*|(?:wask|smukl)\w*\b.*\bszerok\w*)\b/.test(text),
    steps: Boolean(procedural) && hasMeaningfulTail(text, procedural),
    outcome: /\b(wynik\w*|skutek|skutk\w*|konsekwenc\w*|ostatecznie|pozniej|potem|nastepnie|umar\w*|zgin\w*|gin\w*|zabij\w*|smier\w*|zostal\w*|zostaj\w*)\b/.test(text)
      && text.split(/\s+/).length >= 4,
    relationship: Boolean(relationshipMarker)
      && /(?<![\p{L}])(?:wspolprac\p{L}*|konflikt\p{L}*|przyjazn\p{L}*|zauf\p{L}*|zdrad\p{L}*|sojusz\p{L}*|wrog\p{L}*|partner\p{L}*|towarzysz\p{L}*|romans\p{L}*|lacz\p{L}*|dziel\p{L}*|traktuj\p{L}*|jak\s+cork\p{L}*|cork\p{L}*|ojc\p{L}*|ojczym\p{L}*|matk\p{L}*|syn\p{L}*|rodzin\p{L}*|adopt\p{L}*|mentor\p{L}*|podopieczn\p{L}*|wiez\p{L}*|blisk\p{L}*|relationship\p{L}*|friends?|friendship|enem(?:y|ies)|alliances?|daughter\p{L}*|father\p{L}*|family)(?![\p{L}])/u.test(text),
    entity_context: text.length > 0,
    // Dla slotu „dlaczego” jawnie podany motyw jest wyjaśnieniem, ale pozostaje oznaczony osobno.
    causal_explanation: causalExplanation,
  };
}

const CONTEXT_QUESTION_STOPWORDS = new Set([
  'dlaczego', 'czemu', 'co', 'ile', 'jak', 'jaka', 'jaki', 'jakie', 'kim', 'kto', 'kiedy', 'gdzie', 'czy', 'czym',
  'why', 'what', 'when', 'where', 'who', 'whom', 'which', 'how', 'the', 'this', 'that', 'these', 'those', 'does', 'did', 'can', 'could', 'would', 'should', 'will', 'is', 'are', 'was', 'were', 'do', 'in', 'on', 'at', 'to', 'for', 'from', 'with', 'of', 'and', 'or',
]);

function extractQuestionContextTerms(question) {
  const matches = String(question || '').match(/(?<![\p{L}\p{N}_])[A-ZĄĆĘŁŃÓŚŹŻ][\p{L}\p{N}'’.-]*(?:\s+[A-ZĄĆĘŁŃÓŚŹŻ][\p{L}\p{N}''.-]*)*/gu) || [];
  return matches.map(normalize).filter(term => term.length >= 3 && !CONTEXT_QUESTION_STOPWORDS.has(term));
}

function contextTermMatches(answerText, term) {
  if (!term || term.length < 3) return false;
  if (answerText.includes(term)) return true;
  const answerWords = answerText.split(/\s+/).filter(Boolean);
  const candidateWords = term.split(/\s+/).filter(word => word.length >= 5 && !CONTEXT_QUESTION_STOPWORDS.has(word));
  return candidateWords.some(candidate => answerWords.some(word => word.length >= 5 && (word.startsWith(candidate.slice(0, 5)) || candidate.startsWith(word.slice(0, 5)))));
}

function containsRequiredEntityContext(answer, plan) {
  const answerText = normalize(answer);
  const candidates = [plan?.entity, plan?.game, ...extractQuestionContextTerms(plan?.question)]
    .map(normalize)
    .filter(term => term.length >= 3 && !CONTEXT_QUESTION_STOPWORDS.has(term));
  if (!candidates.length) return Boolean(String(answer || '').trim());
  return candidates.some(term => contextTermMatches(answerText, term));
}

const CLAUSE_STOPWORDS = new Set([
  ...CONTEXT_QUESTION_STOPWORDS,
  'i', 'oraz', 'a', 'ale', 'do', 'nad', 'jego', 'jej', 'ich', 'w', 'z', 'na', 'po', 'przez', 'czy', 'sie',
  'jest', 'sa', 'byl', 'byla', 'byli', 'bylo', 'to', 'ktory', 'ktora', 'ktore', 'dlaczego', 'czemu', 'jaki', 'jaka', 'jakie',
]);

function coversQuestionClauses(answer, clauses) {
  if (!Array.isArray(clauses) || clauses.length < 2) return true;
  const answerWords = normalize(answer).split(/\s+/).filter(Boolean);
  const tokenLists = clauses.map(clause => [...new Set(normalize(clause).split(/\s+/)
    .filter(word => word.length >= 4 && !CLAUSE_STOPWORDS.has(word)))]);
  return tokenLists.every((tokens, index) => {
    const distinctive = tokens.filter(token => !tokenLists.some((other, otherIndex) =>
      otherIndex !== index && other.some(otherToken => otherToken === token))); // njsscan-ignore: node_timing_attack — public query tokens, not secrets
    const candidates = distinctive.length ? distinctive : tokens;
    if (!candidates.length) return true;
    return candidates.some(token => answerWords.some(word => {
      if (word === token) return true; // njsscan-ignore: node_timing_attack — public lexical tokens
      const prefixLength = Math.min(5, word.length, token.length);
      return prefixLength >= 4 && word.slice(0, prefixLength) === token.slice(0, prefixLength);
    }));
  });
}

function assessAnswerCompleteness(answer, plan) {
  if (!plan || !Array.isArray(plan.requirements) || !plan.requirements.length) {
    return { ok: true, score: 1, missing: [], missingDetails: [], checked: [] };
  }
  const signals = extractAnswerSignals(answer);
  const checked = [];
  const missing = [];

  for (const requirement of plan.requirements) {
    const id = requirement?.id;
    if (!id) continue;
    const ok = id === 'entity_context'
      ? containsRequiredEntityContext(answer, plan)
      : id === 'clause_coverage'
        ? coversQuestionClauses(answer, plan.clauses)
        : id === 'causal_explanation'
          // Jawnie podany motyw może odpowiedzieć na „dlaczego?”, ale nie zmienia go
          // w twierdzenie o faktycznie zrealizowanym łańcuchu przyczynowym.
          ? Boolean(signals.causal_explanation || (signals.motive_explanation && plan.requirements.some(item => item?.id === 'why')))
          : id === 'quantity' && plan.quantityMayBeVariable
            ? Boolean(signals.quantity || signals.quantityVariable)
            : Boolean(signals[id]);
    checked.push({ id, ok });
    if (!ok) missing.push(id);
  }

  const score = checked.length ? (checked.length - missing.length) / checked.length : 1;
  return {
    ok: missing.length === 0,
    score: Number(score.toFixed(3)),
    missing,
    // Konkretne etykiety braków z checklisty faktów — prompt naprawczy ma
    // nazywać brakujący element, a nie tylko slot (etap 3).
    missingDetails: missing.map(id => ({
      id,
      labels: describeMissingCoverage(plan, [id]),
    })),
    checked,
  };
}

module.exports = {
  buildAnswerPlan,
  buildFactChecklist,
  describeMissingCoverage,
  buildCoverageRepairFeedback,
  extractAnswerSignals,
  assessAnswerCompleteness,
};
