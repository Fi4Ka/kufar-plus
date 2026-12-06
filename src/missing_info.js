/* Kufar+ pure missing-info detector & chat question generator (Step 6.2, v2.9.0).
 * 100% deterministic pure logic: zero DOM, zero network, zero storage.
 * Analyzes listing text by category checklist and drafts a polite Russian chat message.
 * Exposes globalThis.KufarPlusMissingInfo and module.exports for Node.js tests. */
(() => {
  'use strict';

  const ACCESSORY_EXCLUDE_RE = /(?:^|[^а-яa-z0-9])(?:чехол|стекло\s+защитн|кабель|зарядк[ауи]\s+для|наушник[иов]|ремешок|сумк[ауи]\s+для|подставк[ауи]\s+для|клавиатур[ауы]\s+для|матриц[ауы]\s+для|блок\s+питания\s+для|коробк[ауи]\s+от)(?=$|[^а-яa-z0-9])/i;
  const SMARTPHONE_RE = /(?:^|[^а-яa-z0-9])(?:iphone|айфон|samsung\s+galaxy|xiaomi|redmi|poco|google\s+pixel|pixel\s+\d|huawei|honor|realme|oneplus|смартфон[а-я]*|мобильн[а-я]*\s+телефон[а-я]*)(?=$|[^а-яa-z0-9])/i;
  const LAPTOP_RE = /(?:^|[^а-яa-z0-9])(?:macbook|макбук|thinkpad|ideapad|zenbook|vivobook|ноутбук[а-я]*|ультрабук[а-я]*|laptop)(?=$|[^а-яa-z0-9])/i;
  const AUTO_RE = /(?:^|[^а-яa-z0-9])(?:автомобил[а-я]*|продам\s+авто|легков[а-я]*\s+авто|bmw|audi|mercedes|volkswagen|skoda|toyota|honda|mazda|ford|opel|renault|peugeot|citroen|kia|hyundai|nissan|geely|volvo|lexus)(?=$|[^а-яa-z0-9])/i;
  const RENT_RE = /(?:^|[^а-яa-z0-9])(?:сдам|аренд[ауые]|посуточн[а-я]*|на\s+длительн[а-я]*|сниму|на\s+сутки|залог|коммунальн[а-я]*)(?=$|[^а-яa-z0-9])/i;
  const REAL_ESTATE_RE = /(?:^|[^а-яa-z0-9])(?:квартир[а-я]*|[1-6]-?комн|комнат[ауые]|коттедж[а-я]*|таунхаус[а-я]*|новостройк[а-я]*|студи[яюи])(?=$|[^а-яa-z0-9])/i;

  const CHECKLISTS = Object.freeze({
    smartphone: Object.freeze({
      label: 'Смартфон',
      items: Object.freeze([
        Object.freeze({
          id: 'battery',
          label: 'Состояние АКБ',
          re: /(?:^|[^а-яa-z0-9])(?:акб|аккумулятор[а-я]*|батаре[яиюей]+|емкост[а-я]*|цикл[а-я]*\s+заряд|\d{2,3}\s*%)(?=$|[^а-яa-z0-9])/i,
          question: 'Какая сейчас ёмкость аккумулятора (в %)?'
        }),
        Object.freeze({
          id: 'repair',
          label: 'Ремонт / вскрытие',
          re: /(?:^|[^а-яa-z0-9])(?:ремонт[а-я]*|вскрыва[а-я]*|менял[а-я]*|замен[аеуы][а-я]*|родн(?:ой|ая|ое|ые)|не\s+вскрывался|оригинальн[а-я]*\s+(?:экран|дисплей))(?=$|[^а-яa-z0-9])/i,
          question: 'Вскрывался ли телефон, менялись ли экран или батарея?'
        }),
        Object.freeze({
          id: 'complect',
          label: 'Комплектация',
          re: /(?:^|[^а-яa-z0-9])(?:комплект[а-я]*|коробк[аиеуой]+|зарядк[аиеуой]+|кабел[ьяюе]+|чек[аом]*|гаранти[яиюей]+|только\s+телефон)(?=$|[^а-яa-z0-9])/i,
          question: 'Что идёт в комплекте (коробка, зарядка, чек)?'
        }),
        Object.freeze({
          id: 'defects',
          label: 'Экран и дефекты',
          re: /(?:^|[^а-яa-z0-9])(?:царапин[а-я]*|скол[а-я]*|трещин[а-я]*|выгоран[а-я]*|дефект[а-я]*|нюанс[а-я]*|идеал[а-я]*|без\s+дефект|face\s*id|true\s*tone|touch\s*id)(?=$|[^а-яa-z0-9])/i,
          question: 'Есть ли сколы, царапины или нюансы по экрану и функциям?'
        })
      ])
    }),
    laptop: Object.freeze({
      label: 'Ноутбук',
      items: Object.freeze([
        Object.freeze({
          id: 'battery',
          label: 'Износ батареи',
          re: /(?:^|[^а-яa-z0-9])(?:акб|аккумулятор[а-я]*|батаре[яиюей]+|износ[а-я]*|держит|цикл[а-я]*|автономн[а-я]*)(?=$|[^а-яa-z0-9])/i,
          question: 'Сколько держит батарея и какой процент износа?'
        }),
        Object.freeze({
          id: 'specs',
          label: 'Память и SSD',
          re: /(?:^|[^а-яa-z0-9])(?:озу|ram|ssd|ссд|hdd|nvme|\d{1,2}\s*(?:гб|gb)|\d{3,4}\s*(?:гб|gb)|[1-4]\s*(?:тб|tb))(?=$|[^а-яa-z0-9])/i,
          question: 'Уточните, пожалуйста, объём оперативной памяти и SSD?'
        }),
        Object.freeze({
          id: 'repair',
          label: 'Обслуживание и ремонт',
          re: /(?:^|[^а-яa-z0-9])(?:термопаст[а-я]*|чистк[а-я]*|ремонт[а-я]*|вскрыва[а-я]*|залит[а-я]*|обслужен[а-я]*|не\s+вскрывался)(?=$|[^а-яa-z0-9])/i,
          question: 'Обслуживался ли ноутбук, был ли в ремонте или залит?'
        }),
        Object.freeze({
          id: 'complect',
          label: 'Блок питания',
          re: /(?:^|[^а-яa-z0-9])(?:зарядк[аиеуой]+|зарядн[а-я]*|блок\s+питани[яе]|коробк[аиеуой]+|комплект[а-я]*)(?=$|[^а-яa-z0-9])/i,
          question: 'Оригинальный ли блок питания в комплекте?'
        })
      ])
    }),
    auto: Object.freeze({
      label: 'Автомобиль',
      items: Object.freeze([
        Object.freeze({
          id: 'vin',
          label: 'VIN-номер',
          re: /(?:^|[^а-яa-z0-9])(?:vin|вин[\s-]*код|вин\s+номер|[a-hj-npr-z0-9]{17})(?=$|[^а-яa-z0-9])/i,
          question: 'Подскажите, пожалуйста, VIN-номер для проверки истории?'
        }),
        Object.freeze({
          id: 'body',
          label: 'Кузов и ДТП',
          re: /(?:^|[^а-яa-z0-9])(?:дтп|крашен[а-я]*|окрас[а-я]*|шпакл[а-я]*|жук[а-я]*|ржавч[а-я]*|гнил[а-я]*|порог[а-я]*|арк[аи]|родн(?:ой|ая)\s+краск|толщиномер[а-я]*)(?=$|[^а-яa-z0-9])/i,
          question: 'Были ли ДТП или окрасы, как состояние порогов и арок?'
        }),
        Object.freeze({
          id: 'service',
          label: 'Обслуживание и ТО',
          re: /(?:^|[^а-яa-z0-9])(?:техосмотр[а-я]*|то\s+до|грм|масл[аое]|обслужен[а-я]*|подвеск[а-я]*|сцеплен[а-я]*|вложен[а-я]*)(?=$|[^а-яa-z0-9])/i,
          question: 'Когда менялись ГРМ и расходники, есть ли действующий техосмотр?'
        }),
        Object.freeze({
          id: 'owners',
          label: 'Учёт и владельцы',
          re: /(?:^|[^а-яa-z0-9])(?:владел[а-я]*|хозяин[а-я]*|учет[а-я]*|переоформ[а-я]*|дкп|пригнан[а-я]*|снять\s+с\s+учет)(?=$|[^а-яa-z0-9])/i,
          question: 'Сколько владельцев по документам и снимете ли с учёта при продаже?'
        })
      ])
    }),
    rent: Object.freeze({
      label: 'Аренда жилья',
      items: Object.freeze([
        Object.freeze({
          id: 'utilities',
          label: 'Коммунальные и прописанные',
          re: /(?:^|[^а-яa-z0-9])(?:коммунал[а-я]*|жку|прописан[а-я]*|счетчик[а-я]*|квартплат[а-я]*)(?=$|[^а-яa-z0-9])/i,
          question: 'Сколько примерно выходят коммунальные платежи и прописан ли кто-то в квартире?'
        }),
        Object.freeze({
          id: 'deposit',
          label: 'Залог',
          re: /(?:^|[^а-яa-z0-9])(?:залог[а-я]*|депозит[а-я]*|предоплат[а-я]*|без\s+залог)(?=$|[^а-яa-z0-9])/i,
          question: 'Нужен ли залог при заселении?'
        }),
        Object.freeze({
          id: 'contract',
          label: 'Договор',
          re: /(?:^|[^а-яa-z0-9])(?:договор[а-я]*|официальн[а-я]*|налог[а-я]*)(?=$|[^а-яa-z0-9])/i,
          question: 'Сдаётся ли квартира по официальному договору?'
        }),
        Object.freeze({
          id: 'rules',
          label: 'Условия и срок',
          re: /(?:^|[^а-яa-z0-9])(?:животн[а-я]*|питомц[а-я]*|дет[яьеми]+|длительн[а-я]*|студент[а-я]*|посуточн[а-я]*)(?=$|[^а-яa-z0-9])/i,
          question: 'На какой минимальный срок сдаёте и какие условия по проживанию?'
        })
      ])
    }),
    real_estate_sale: Object.freeze({
      label: 'Недвижимость',
      items: Object.freeze([
        Object.freeze({
          id: 'docs',
          label: 'Документы и продажа',
          re: /(?:^|[^а-яa-z0-9])(?:собственник[а-я]*|чист(?:ая|ой)\s+продаж|прям(?:ая|ой)\s+продаж|обременен[а-я]*|прописан[а-я]*|ключ[ией]+\s+в\s+день)(?=$|[^а-яa-z0-9])/i,
          question: 'Чистая ли продажа, сколько собственников и есть ли обременения?'
        }),
        Object.freeze({
          id: 'renovation',
          label: 'Капремонт и коммуникации',
          re: /(?:^|[^а-яa-z0-9])(?:капремонт[а-я]*|капитальн[а-я]*\s+ремонт|проводк[а-я]*|труб[аы]|сантехник[а-я]*|стеклопакет[а-я]*)(?=$|[^а-яa-z0-9])/i,
          question: 'Когда был капремонт дома и в каком состоянии проводка и трубы?'
        }),
        Object.freeze({
          id: 'furniture',
          label: 'Мебель и техника',
          re: /(?:^|[^а-яa-z0-9])(?:мебел[а-я]*|техник[а-я]*|остает[а-я]*|встроенн[а-я]*\s+кухн|шкаф[а-я]*)(?=$|[^а-яa-z0-9])/i,
          question: 'Что из мебели и техники остаётся при продаже?'
        })
      ])
    })
  });

  function normalizeText(value) {
    return String(value ?? '')
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function detectCategoryGroup(ad) {
    if (!ad || typeof ad !== 'object') return null;
    const sub = String(ad.subdomain || '').toLowerCase();
    const title = normalizeText(ad.title);
    const full = normalizeText(`${ad.title || ''} ${ad.description || ''} ${ad.paramsText || ''}`);

    if (sub === 'auto') return 'auto';
    if (sub === 're') {
      const urlStr = String(ad.url || '').toLowerCase();
      if (/\/snyat|\/rent|посуточн/.test(urlStr) || RENT_RE.test(title)) return 'rent';
      if (RENT_RE.test(full) && !/(?:^|[^а-яa-z0-9])(?:продам|продажа|чистая\s+продажа|прямая\s+продажа)(?=$|[^а-яa-z0-9])/i.test(full)) {
        return 'rent';
      }
      return 'real_estate_sale';
    }

    if (!title) return null;
    if (!ACCESSORY_EXCLUDE_RE.test(title)) {
      if (SMARTPHONE_RE.test(title)) return 'smartphone';
      if (LAPTOP_RE.test(title)) return 'laptop';
    }
    if (REAL_ESTATE_RE.test(title)) {
      return RENT_RE.test(full) ? 'rent' : 'real_estate_sale';
    }
    if (AUTO_RE.test(title) && /(?:пробег|кпп|акпп|мкпп|бензин|дизель|кузов|л\.с\.|г\.в\.)/i.test(full)) {
      return 'auto';
    }
    return null;
  }

  function formatPriceVal(n) {
    const r = Math.round(Math.abs(n) * 100) / 100;
    const s = Number.isInteger(r) ? String(r) : r.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
    return s.replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0');
  }

  function buildMissingInfoMessage(missingItems, options = {}) {
    const items = Array.isArray(missingItems) ? missingItems : [];
    const opts = options && typeof options === 'object' ? options : {};

    let selected;
    if (opts.selectedIds instanceof Set) {
      selected = items.filter(it => it && opts.selectedIds.has(it.id));
    } else if (Array.isArray(opts.selectedIds)) {
      const selSet = new Set(opts.selectedIds);
      selected = items.filter(it => it && selSet.has(it.id));
    } else {
      selected = items.slice(0, 4);
    }

    const bo = opts.bargainOffer && typeof opts.bargainOffer === 'object' ? opts.bargainOffer : null;
    const hasBargain = Boolean(bo && bo.include === true && typeof bo.price === 'number' && Number.isFinite(bo.price) && bo.price > 0);
    const unit = bo?.currency === 'USD' ? '$' : 'Б';
    const bargainLine = hasBargain
      ? `Если по состоянию без нюансов, готов рассмотреть покупку сегодня за ${formatPriceVal(bo.price)} ${unit}.`
      : '';

    if (!selected.length && !hasBargain) return '';
    if (!selected.length && hasBargain) {
      return `Здравствуйте! Заинтересовало ваше объявление. ${bargainLine} Спасибо!`;
    }

    const lines = ['Здравствуйте! Заинтересовало ваше объявление. Подскажите, пожалуйста:'];
    for (let i = 0; i < selected.length; i++) {
      lines.push(`${i + 1}. ${selected[i].question}`);
    }
    if (bargainLine) lines.push(bargainLine);
    lines.push('Спасибо!');
    return lines.join('\n');
  }

  function analyzeMissingInfo(ad) {
    if (!ad || typeof ad !== 'object') return null;
    if (ad.isCompany === true && ad.condition === 'new') return null;

    const category = detectCategoryGroup(ad);
    if (!category || !CHECKLISTS[category]) return null;

    const spec = CHECKLISTS[category];
    const haystack = normalizeText(`${ad.title || ''} ${ad.description || ''} ${ad.paramsText || ''}`);
    const missing = [];

    for (let i = 0; i < spec.items.length; i++) {
      const item = spec.items[i];
      if (!haystack || !item.re.test(haystack)) {
        missing.push({
          id: item.id,
          label: item.label,
          question: item.question
        });
      }
    }

    if (!missing.length) return null;

    return {
      category,
      categoryLabel: spec.label,
      missing,
      messageText: buildMissingInfoMessage(missing)
    };
  }

  const api = Object.freeze({
    detectCategoryGroup,
    buildMissingInfoMessage,
    analyzeMissingInfo
  });

  globalThis.KufarPlusMissingInfo = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
