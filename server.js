// server.js
// Единый back-end сервер для AvtoFizika чат-бота.
// Принимает сообщения из Telegram и с сайта (веб-виджет),
// пересылает их в Anthropic API вместе с общим системным промптом,
// и возвращает ответ обратно клиенту.

const express = require("express");
const fs = require("fs");
const path = require("path");
require("dotenv").config();

const app = express();
app.use(express.json());

// ---------------------------------------------------------------------------
// CORS — дозволяємо браузеру на вашому сайті (avtofizika.com.ua) звертатися
// до цього сервера. Без цього браузер заблокує запити від чат-віджета.
// ---------------------------------------------------------------------------
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    return res.sendStatus(200);
  }
  next();
});

const PORT = process.env.PORT || 3000;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-4-6";
// Легка/дешева модель для швидкої класифікації теми повідомлення
// (не для відповіді клієнту, лише щоб зрозуміти "фари" це чи "детейлінг").
const CLASSIFIER_MODEL =
  process.env.CLASSIFIER_MODEL || "claude-haiku-4-5-20251001";
// Адреса webhook у Make.com, куди відправляються заявки для створення
// ліда в РемОнлайн. Отримати цю адресу — див. README (розділ CRM).
const MAKE_WEBHOOK_URL = process.env.MAKE_WEBHOOK_URL || "";

if (!MAKE_WEBHOOK_URL) {
  console.warn("ВНИМАНИЕ: переменная MAKE_WEBHOOK_URL не задана. Заявки в CRM отправляться не будут.");
}

if (!ANTHROPIC_API_KEY) {
  console.warn("ВНИМАНИЕ: переменная ANTHROPIC_API_KEY не задана. Задайте её в .env файле.");
}

// ---------------------------------------------------------------------------
// Базу знань розбито на три файли:
//  - systemPrompt-common.md    — спільне для обох тем (роль, тон, контакти, правила)
//  - systemPrompt-fary.md      — все про фари/оптику/світло
//  - systemPrompt-detailing.md — все про детейлінг/мийку/кузов
// Сервер сам визначає тему повідомлення клієнта і підвантажує common +
// потрібний спеціалізований розділ. Щоб відредагувати базу знань — правте
// відповідний .md файл і перезапустіть сервер. Код трогать не нужно.
// ---------------------------------------------------------------------------
const PROMPT_COMMON = fs.readFileSync(
  path.join(__dirname, "systemPrompt-common.md"),
  "utf-8"
);
const PROMPT_FARY = fs.readFileSync(
  path.join(__dirname, "systemPrompt-fary.md"),
  "utf-8"
);
const PROMPT_DETAILING = fs.readFileSync(
  path.join(__dirname, "systemPrompt-detailing.md"),
  "utf-8"
);

// ---------------------------------------------------------------------------
// Простое хранилище истории диалога в памяти процесса: userId -> [ {role, content}, ... ]
// Для продакшена лучше заменить на Redis/базу данных (история пропадёт при
// перезапуске сервера), но для старта этого достаточно.
// ---------------------------------------------------------------------------

// Запит до Anthropic API з повторними спробами: тимчасові збої (429, 5xx, 529 «перевантажено»,
// 503 «credential validation failed», обрив мережі) повторюємо до 3 разів, щоб клієнт не лишився без відповіді.
async function anthropicFetch(options) {
  const delays = [0, 1500, 4000];
  let last;
  for (let i = 0; i < delays.length; i++) {
    if (delays[i]) await new Promise((r) => setTimeout(r, delays[i]));
    try {
      const r = await fetch("https://api.anthropic.com/v1/messages", options);
      if (![429, 500, 502, 503, 504, 529].includes(r.status)) return r;
      last = r;
      console.warn(`Anthropic API тимчасова помилка ${r.status} — спроба ${i + 1}/${delays.length}`);
    } catch (e) {
      last = e;
      console.warn(`Anthropic API недоступний (${e}) — спроба ${i + 1}/${delays.length}`);
    }
  }
  if (last instanceof Error) throw last;
  return last;
}

const conversations = new Map();
// Пауза відповідей бота в УСІХ каналах — Telegram, Instagram, чат на сайті
// (команди адміна /pause, /resume або змінна BOT_PAUSED=true у Render)
let tgPausedUntil = 0;
function telegramPaused() {
  if (["BOT_PAUSED", "TELEGRAM_PAUSED"].some((k) => String(process.env[k] || "").toLowerCase() === "true")) return true;
  if (tgPausedUntil && Date.now() > tgPausedUntil) tgPausedUntil = 0;
  return tgPausedUntil > 0;
}
const MAX_HISTORY_MESSAGES = 30; // сколько последних сообщений держим в контексте

function getHistory(userId) {
  if (!conversations.has(userId)) {
    conversations.set(userId, []);
  }
  return conversations.get(userId);
}

function pushToHistory(userId, role, content) {
  const history = getHistory(userId);
  const last = history[history.length - 1];
  // Два повідомлення поспіль від однієї сторони (напр. клієнт написав двічі) — об'єднуємо,
  // бо Anthropic API очікує чергування user/assistant
  if (last && last.role === role && typeof last.content === "string" && typeof content === "string") {
    last.content += "\n" + content;
    return;
  }
  history.push({ role, content });
  while (history.length > MAX_HISTORY_MESSAGES) {
    history.shift();
  }
}

// ---------------------------------------------------------------------------
// Множина userId, для яких лід вже був відправлений в CRM — щоб не
// відправляти повторно на кожне наступне повідомлення того ж клієнта.
// ---------------------------------------------------------------------------
const leadAlreadySent = new Set();

// ---------------------------------------------------------------------------
// Звернення АБО Замовлення, але не обидва.
// Якщо бот уже запропонував клієнту вікна для онлайн-запису — Звернення
// відкладаємо: якщо клієнт запишеться (створиться Замовлення) — Звернення
// не створюємо взагалі; якщо за LEAD_DELAY_MIN хвилин після останнього
// повідомлення запис не відбувся — відправляємо Звернення (заявку на дзвінок).
// Якщо вікна не пропонувались — Звернення відправляється одразу, як і раніше.
// ---------------------------------------------------------------------------
const LEAD_DELAY_MIN = Number(process.env.LEAD_DELAY_MIN || 10);
const pendingLeads = new Map(); // userId -> { lead, source, timer }

// Звернення не відправляємо миттєво: чекаємо LEAD_HOLD_MIN хв після останнього повідомлення клієнта
// (або LEAD_DELAY_MIN, якщо він обирає вікно для онлайн-запису). Перед відправкою ще раз
// перечитуємо всю переписку: якщо клієнт за цей час відмовився від послуги — заявку в CRM не шлемо.
const LEAD_HOLD_MIN = Number(process.env.LEAD_HOLD_MIN || 5);
function handleLead(userId, lead, source) {
  if (leadAlreadySent.has(userId)) return;
  const offered = typeof offeredSlots !== "undefined" && offeredSlots.get(userId);
  const inBookingFlow = offered && Object.keys(offered).length > 0;
  const delayMin = inBookingFlow ? LEAD_DELAY_MIN : LEAD_HOLD_MIN;
  const prev = pendingLeads.get(userId);
  if (prev) clearTimeout(prev.timer);
  const timer = setTimeout(() => finalizeLead(userId).catch((e) => console.error("finalizeLead:", e)), delayMin * 60 * 1000);
  pendingLeads.set(userId, { lead, source, timer });
  console.log(`[${userId}] Звернення буде відправлено через ${delayMin} хв (якщо клієнт не відмовиться${inBookingFlow ? " і не запишеться онлайн" : ""})`);
}
async function finalizeLead(userId) {
  const p = pendingLeads.get(userId);
  pendingLeads.delete(userId);
  if (!p || leadAlreadySent.has(userId)) return; // уже записався онлайн або вже відправлено
  // Остаточна перевірка всієї переписки
  const fresh = await extractLeadFromConversation(userId);
  if (fresh && fresh.declined) {
    console.log(`[${userId}] клієнт відмовився від послуги — Звернення в CRM НЕ відправляю`);
    logEvent("lead_declined", userId, `${p.lead.name}, ${p.lead.phone}`);
    leadAlreadySent.add(userId); // щоб не відправити пізніше випадково
    return;
  }
  let lead = p.lead;
  if (fresh && fresh.phone && isValidPhone(fresh.phone)) {
    // свіжіша виписка (могли з'явитися нові деталі); зберігаємо позначку «повторне звернення»
    const prefix = ((p.lead.topic || "").match(/^🔁[^)]*\)\.\s*/) || [""])[0];
    lead = { ...fresh, topic: prefix + (fresh.topic || "") };
  }
  leadAlreadySent.add(userId);
  sendLeadToCRM(lead, p.source);
}
function cancelPendingLead(userId) {
  const p = pendingLeads.get(userId);
  if (p) {
    clearTimeout(p.timer);
    pendingLeads.delete(userId);
    console.log(`[${userId}] Звернення скасовано — створено Замовлення`);
  }
}

// ---------------------------------------------------------------------------
// Журнал за день для агента-контролера: хто писав, які були заявки/записи/помилки.
// Зберігається в пам'яті (обнуляється при перезапуску сервера).
// ---------------------------------------------------------------------------
const dayLog = { date: "", users: new Map(), events: [] };
function kyivDateStr(d = new Date()) {
  return d.toLocaleDateString("uk-UA", { timeZone: "Europe/Kyiv" });
}
function ensureDay() {
  const today = kyivDateStr();
  if (dayLog.date !== today) {
    dayLog.date = today;
    dayLog.users = new Map();
    dayLog.events = [];
  }
}
function logActivity(userId) {
  ensureDay();
  if (!dayLog.users.has(userId)) dayLog.users.set(userId, { first: new Date() });
}
function logEvent(type, userId, detail) {
  ensureDay();
  dayLog.events.push({ time: new Date(), type, userId, detail: String(detail || "").slice(0, 300) });
}

// ---------------------------------------------------------------------------
// Витягає звичайний текст з "content" повідомлення (яке може бути або
// простим рядком, або масивом блоків текст+зображення) — потрібно для
// класифікації теми.
// ---------------------------------------------------------------------------
function extractPlainText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const textBlock = content.find((b) => b.type === "text");
    return textBlock ? textBlock.text : "[фото]";
  }
  return "";
}

// ---------------------------------------------------------------------------
// Визначає тему звернення клієнта: FARY, DETAILING або GENERAL.
// Використовує легку/дешеву модель окремим (коротким) запитом — це не
// відповідь клієнту, а лише внутрішня класифікація для вибору бази знань.
// ---------------------------------------------------------------------------
async function classifyTopic(userId, latestUserText) {
  const history = getHistory(userId);
  const recentContext = history
    .slice(-6)
    .map((m) => `${m.role}: ${extractPlainText(m.content)}`)
    .join("\n");

  try {
    const response = await anthropicFetch({
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: CLASSIFIER_MODEL,
        max_tokens: 10,
        system:
          "Ти класифікатор тем звернень клієнтів автосервісу AvtoFizika. " +
          "Категорії:\n" +
          "FARY — все про фари, оптику, світло, скло фар, ліхтарі, полірування/шліфування фар, Бі-LED, переробку задніх ліхтарів.\n" +
          "DETAILING — мийка, полірування кузова, хімчистка салону, шумоізоляція, захисна плівка на кузов, тонування, кераміка.\n" +
          "GENERAL — привітання, контакти, графік роботи, подяка, або якщо неможливо однозначно визначити.\n" +
          "Відповідай РІВНО ОДНИМ словом великими літерами: FARY, DETAILING або GENERAL. Без пояснень і жодних інших символів.",
        messages: [
          {
            role: "user",
            content: `Історія розмови:\n${recentContext}\n\nОстаннє повідомлення клієнта: "${latestUserText}"\n\nЯка тема?`,
          },
        ],
      }),
    });

    if (!response.ok) {
      console.error("Помилка класифікації теми:", response.status);
      return "GENERAL";
    }

    const data = await response.json();
    const raw = (data.content[0] && data.content[0].text ? data.content[0].text : "")
      .trim()
      .toUpperCase();

    if (raw.includes("FARY")) return "FARY";
    if (raw.includes("DETAILING")) return "DETAILING";
    return "GENERAL";
  } catch (err) {
    console.error("Помилка класифікації теми:", err);
    return "GENERAL";
  }
}

// ---------------------------------------------------------------------------
// Вызов Anthropic API. Общая функция для всех платформ.
// content может быть либо просто строкой (обычный текст), либо массивом
// блоків вида [{type:"text", text:"..."}, {type:"image", source:{...}}]
// — так бот может "видеть" присланные клиентом фото.
// ---------------------------------------------------------------------------
// Приводить історію до формату, який приймає Anthropic API:
// перше і останнє повідомлення — від клієнта (user), ролі чергуються, порожніх немає.
function sanitizeMessages(history, latestContent) {
  const out = [];
  for (const m of history) {
    if (!m || !m.role) continue;
    const empty = typeof m.content === "string" ? !m.content.trim() : !(Array.isArray(m.content) && m.content.length);
    if (empty) continue;
    if (!out.length && m.role !== "user") continue; // має починатися з клієнта
    const last = out[out.length - 1];
    if (last && last.role === m.role) {
      // дві репліки поспіль від однієї сторони — об'єднуємо
      const toArr = (c) => (typeof c === "string" ? [{ type: "text", text: c }] : c);
      last.content = typeof last.content === "string" && typeof m.content === "string"
        ? last.content + "\n" + m.content
        : [...toArr(last.content), ...toArr(m.content)];
      continue;
    }
    out.push({ role: m.role, content: m.content });
  }
  // має закінчуватися повідомленням клієнта. Буває, що клієнт пише нове повідомлення,
  // поки бот ще відповідає на попереднє, — тоді відповідь бота стає в кінець історії.
  // У такому разі повторюємо в кінці поточне повідомлення клієнта.
  if (!out.length || out[out.length - 1].role !== "user") {
    out.push({ role: "user", content: latestContent });
  }
  return out;
}

async function askClaude(userId, content, source = "chat") {
  pushToHistory(userId, "user", content);
  logActivity(userId);

  const latestUserText = extractPlainText(content);
  const topic = await classifyTopic(userId, latestUserText);
  console.log(`[${userId}] тема повідомлення визначена як: ${topic}`);

  let systemPrompt = PROMPT_COMMON;
  if (topic === "FARY") {
    systemPrompt += "\n\n" + PROMPT_FARY;
  } else if (topic === "DETAILING") {
    // Детейлінг / шумоізоляція / плівка на кузов / тонування зараз не надаємо
    if (String(process.env.DETAILING_ENABLED || "").toLowerCase() === "true") {
      systemPrompt += "\n\n" + PROMPT_DETAILING;
    } else {
      systemPrompt += "\n\n## Детейлінг зараз не робимо\nКлієнт питає про детейлінг, мийку, полірування/кераміку кузова, хімчистку, шумоізоляцію, тонування чи плівку на кузов. Ці послуги компанія ЗАРАЗ НЕ НАДАЄ. Ввічливо скажи про це, не називай цін і не записуй. Коротко нагадай, що ми спеціалізуємося на передніх фарах і задніх ліхтарях, і запитай, чи можемо допомогти з оптикою.";
    }
  }

  // Контроль номера телефону: якщо клієнт написав некоректний номер — просимо виправити
  const phoneCandidates = (latestUserText.match(/\+?\d[\d\s\-()]{6,}\d/g) || [])
    .filter((x) => x.replace(/\D/g, "").length >= 7);
  const badPhones = phoneCandidates.filter((x) => !isValidPhone(x));
  if (badPhones.length) {
    systemPrompt += `\n\n## УВАГА: некоректний номер телефону\nКлієнт щойно написав номер «${badPhones[0].trim()}», але він некоректний (неповний або неіснуючий код оператора). НЕ пиши, що заявку передано, і не створюй запис. Ввічливо попроси клієнта перевірити номер і написати його повністю, наприклад 067 123 45 67.`;
  }

  // Онлайн-запис: інструменти пошуку вільних вікон і створення запису в RO App
  const tools = BOOKING_ENABLED ? BOOKING_TOOLS : undefined;
  if (BOOKING_ENABLED) {
    const today = new Date().toLocaleDateString("uk-UA", {
      timeZone: "Europe/Kyiv", weekday: "long", day: "numeric", month: "long", year: "numeric",
    });
    systemPrompt += `\n\n## Онлайн-запис увімкнено\nСьогодні: ${today}. Для запису використовуй інструменти find_free_slots і book_slot. Ніколи не вигадуй дати чи час — пропонуй лише ті вікна, які повернув find_free_slots.`;
    const done = typeof completedBookings !== "undefined" && completedBookings.get(userId);
    if (done) {
      systemPrompt += `\n\n## ⚠️ Клієнт УЖЕ записаний\nУ цьому діалозі клієнта вже записано: ${done.service}, ${done.day}${done.order_number ? ", замовлення " + done.order_number : ""}. Запис дійсний. НЕ викликай повторно book_slot для цієї ж послуги, НЕ кажи, що вільних вікон немає, і не скасовуй запис. Якщо клієнт хоче перенести або скасувати — скажи, що менеджер зв'яжеться і все змінить.`;
    }
  } else {
    systemPrompt += "\n\n## Онлайн-запис вимкнено\nНе пропонуй обрати дату й час у чаті — лише зворотний дзвінок менеджера.";
  }

  // Робоча копія розмови для цього запиту (з проміжними викликами інструментів).
  // Нові моделі Anthropic вимагають: розмова починається і ЗАКІНЧУЄТЬСЯ повідомленням клієнта (user),
  // ролі чергуються. Очищаємо копію, щоб жоден збій в історії не ламав відповідь.
  const messages = sanitizeMessages(getHistory(userId), content);
  // Фото потрібні лише для цієї відповіді: в історії замінюємо їх на текстову позначку,
  // щоб старі (або пошкоджені) фото не надсилались повторно і не ламали наступні відповіді
  const stripImages = () => {
    for (const m of getHistory(userId)) {
      if (Array.isArray(m.content) && m.content.some((b) => b && b.type === "image")) {
        const n = m.content.filter((b) => b && b.type === "image").length;
        const txt = m.content.filter((b) => b && b.type === "text").map((b) => b.text).join("\n");
        m.content = `[Клієнт надіслав фото (${n} шт.)] ${txt}`.trim();
      }
    }
  };
  try {
    return await askClaudeInner(userId, systemPrompt, messages, tools, source);
  } finally {
    stripImages();
  }
}

async function askClaudeInner(userId, systemPrompt, messages, tools, source) {
  let replyText = "";

  for (let step = 0; step < 5; step++) {
    const requestBody = {
      model: ANTHROPIC_MODEL,
      max_tokens: 1024,
      system: systemPrompt,
      messages,
    };
    if (tools) requestBody.tools = tools;

    const response = await anthropicFetch({
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error("Anthropic API error:", response.status, errText);
      logEvent("error", userId, `Anthropic API ${response.status}`);
      alertAdmin(`Anthropic API повернув помилку ${response.status}. Бот не може відповідати клієнтам!\n${errText.slice(0, 300)}`, "anthropic");
      throw new Error(`Anthropic API вернул ошибку ${response.status}: ${(() => { try { return JSON.parse(errText).error.message; } catch (e) { return errText.slice(0, 200); } })()}`);
    }

    const data = await response.json();
    replyText = data.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n")
      .trim();

    const toolUses = data.content.filter((block) => block.type === "tool_use");
    if (data.stop_reason !== "tool_use" || toolUses.length === 0) break;

    messages.push({ role: "assistant", content: data.content });
    const toolResults = [];
    for (const tu of toolUses) {
      const result = await runBookingTool(userId, tu.name, tu.input || {}, source);
      console.log(`[${userId}] інструмент ${tu.name}:`, JSON.stringify(tu.input), "->", JSON.stringify(result).slice(0, 500));
      toolResults.push({ type: "tool_result", tool_use_id: tu.id, content: JSON.stringify(result) });
    }
    messages.push({ role: "user", content: toolResults });
  }

  if (!replyText) {
    replyText = "Вибачте, зараз не вдалося перевірити розклад. Залиште, будь ласка, ім'я та номер телефону — менеджер передзвонить і підбере зручний час.";
  }
  pushToHistory(userId, "assistant", replyText);
  return replyText;
}

// ---------------------------------------------------------------------------
// Окремим (легким) запитом перевіряє ВСЮ переписку з клієнтом — чи десь у
// ній він назвав і ім'я, і номер телефону. Це надійніше, ніж просити
// основну розмовну модель самій додавати службову позначку в кожній
// відповіді (вона не завжди про це пам'ятає) — тут це окреме, просте і
// цілеспрямоване завдання для моделі.
// Повертає {name, phone, topic} або null, якщо контактів ще нема.
// ---------------------------------------------------------------------------
async function extractLeadFromConversation(userId) {
  const history = getHistory(userId);
  const transcript = history
    .map((m) => `${m.role}: ${extractPlainText(m.content)}`)
    .join("\n");

  try {
    const response = await anthropicFetch({
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: CLASSIFIER_MODEL,
        max_tokens: 400,
        system:
          "Ти уважно читаєш переписку клієнта з чат-ботом автосервісу AvtoFizika. " +
          "Твоє завдання: перевірити, чи клієнт десь у переписці назвав " +
          "І своє ім'я, І номер телефону (обидва одразу, в будь-якому повідомленні). " +
          "Якщо так — зроби докладну виписку з усієї переписки і поверни РІВНО такий JSON, нічого більше: " +
          '{"found":true,"name":"ім\'я клієнта","phone":"номер телефону як написав клієнт","contact_method":"як клієнт хоче, щоб з ним звʼязались: Дзвінок / Viber / Telegram / Instagram (якщо клієнт не казав — порожній рядок)","topic":"розгорнутий опис запиту: марка, модель і рік авто (якщо клієнт їх називав — обов\'язково включи; якщо не називав, напиши \'марка/модель не вказані\'), суть проблеми чи бажана послуга, і будь-які інші важливі деталі з розмови (наприклад, орієнтовна ціна, яку вже озвучили, чи домовленості про час)"} ' +
          "Якщо клієнт НЕ називав одночасно і ім'я, і телефон — поверни РІВНО: " +
          '{"found":false} ' +
          "ВАЖЛИВО: якщо клієнт залишив контакти, але ПІЗНІШЕ в переписці явно відмовився від послуги " +
          "(наприклад: «не треба», «передумав», «дорого, не буду», «відмовляюсь», «вже зробив в іншому місці», «не телефонуйте») " +
          "і після цього НЕ змінив думку — поверни РІВНО: " +
          '{"found":false,"declined":true} ' +
          "Сумнів чи питання («подумаю», «дорогувато», «а дешевше можна?») — це НЕ відмова. " +
          "Поле topic має бути змістовним (2-4 речення), щоб менеджер, прочитавши лише його, одразу розумів ситуацію клієнта без потреби передзвонювати для уточнення базових деталей. " +
          "Відповідай лише цим JSON, без жодного іншого тексту, пояснень чи форматування.",
        messages: [
          {
            role: "user",
            content: `Переписка:\n${transcript}`,
          },
        ],
      }),
    });

    if (!response.ok) {
      console.error("Помилка перевірки ліда:", response.status);
      return null;
    }

    const data = await response.json();
    let raw = (data.content[0] && data.content[0].text) || "{}";
    // Модель іноді обгортає відповідь в markdown-розмітку (```json ... ```) —
    // знімаємо цю обгортку перед парсингом, інакше JSON.parse впаде з помилкою.
    raw = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
    const parsed = JSON.parse(raw);

    if (parsed.declined) return { declined: true };
    if (parsed.found && parsed.name && parsed.phone) {
      return {
        name: parsed.name,
        phone: parsed.phone,
        topic: parsed.topic || "",
        contact_method: parsed.contact_method || "",
      };
    }
    return null;
  } catch (err) {
    console.error("Помилка перевірки ліда:", err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Відправляє дані ліда у Make.com, який далі створює звернення в РемОнлайн.
// ---------------------------------------------------------------------------
async function sendLeadToCRM(lead, source) {
  if (!isValidPhone(lead.phone)) {
    console.warn("Лід НЕ відправлено — некоректний номер телефону:", lead.phone);
    logEvent("bad_phone", "", `${lead.name}: ${lead.phone}`);
    return false;
  }
  lead = { ...lead, phone: "+" + normalizePhone(lead.phone) };
  if (!MAKE_WEBHOOK_URL) {
    console.warn("MAKE_WEBHOOK_URL не задано, лід не відправлено:", lead);
    return;
  }

  // Дата і час у момент надходження заявки, за київським часом.
  const now = new Date();
  const timestamp = now.toLocaleString("uk-UA", {
    timeZone: "Europe/Kyiv",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

  // Додаємо дату/час прямо в текст опису — так вона гарантовано буде
  // видна менеджеру в РемОнлайн, незалежно від того, чи є там окреме
  // поле "термін"/"дедлайн".
  const contactLine = lead.contact_method ? `📞 Зв'язатися: ${lead.contact_method}. ` : "";
  const topicWithTimestamp = `[Заявка від ${timestamp}] ${contactLine}${lead.topic || ""}`.trim();

  // ISO-формат (наприклад, 2026-09-15T15:16:00+03:00) — саме такий формат
  // очікують поля типу "дата/час" у більшості CRM, включно з полем
  // "Кінцевий термін" у РемОнлайн.
  const deadlineIso = now.toISOString();

  try {
    const makeResp = await fetch(MAKE_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: lead.name || "",
        phone: lead.phone || "",
        topic: topicWithTimestamp,
        timestamp, // людський формат — для відображення в тексті
        deadline: deadlineIso, // ISO-формат — для поля "Кінцевий термін"
        source, // "telegram" або "website"
        contact_method: lead.contact_method || "",
        ad_campaign_id: (await campaignIdForSource(source).catch(() => null)) || "", // для поля "Рекламна кампанія" у Зверненні (Make)
        source_label: { instagram: "Instagram", telegram: "Telegram", website: "Сайт заявки" }[source] || source, // для поля "Рекламна кампанія" в Make
      }),
    });
    if (!makeResp.ok) {
      throw new Error(`Make відповів ${makeResp.status}`);
    }
    console.log("Лід відправлено в CRM:", lead.name, lead.phone, timestamp);
    logEvent("lead", "", `${lead.name}, ${lead.phone} (${source})`);
  } catch (err) {
    console.error("Помилка відправки ліда в CRM:", err);
    logEvent("error", "", "Звернення не відправлено в Make: " + err);
    alertAdmin(`Звернення НЕ потрапило в CRM (Make).\nКлієнт: ${lead.name}, ${lead.phone}\nДжерело: ${source}\nПомилка: ${err}\n\nЗателефонуйте клієнту вручну!`, "lead-" + lead.phone);
  }
}

// ---------------------------------------------------------------------------
// Скачивает файл (фото), присланный клиентом в Telegram, и возвращает его
// в виде base64-строки вместе с media_type — в таком формате Anthropic API
// принимает изображения.
// ---------------------------------------------------------------------------
async function downloadTelegramPhotoAsBase64(fileId) {
  // Шаг 1: узнаём, где именно лежит файл на серверах Telegram
  const fileInfoResp = await fetch(
    `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getFile?file_id=${fileId}`
  );
  const fileInfo = await fileInfoResp.json();
  const filePath = fileInfo.result.file_path;

  // Шаг 2: скачиваем сам файл
  const fileResp = await fetch(
    `https://api.telegram.org/file/bot${TELEGRAM_BOT_TOKEN}/${filePath}`
  );
  const buf = Buffer.from(await fileResp.arrayBuffer());
  const base64Data = buf.toString("base64");
  // Формат визначаємо за вмістом файлу (не за розширенням)
  const mediaType = detectImageType(buf) || (filePath.endsWith(".png") ? "image/png" : "image/jpeg");

  return { base64Data, mediaType };
}

// ---------------------------------------------------------------------------
// Health check — чтобы хостинг (Render/Railway) видел, что сервис жив.
// ---------------------------------------------------------------------------
app.get("/", (req, res) => {
  res.send("AvtoFizika bot server is running.");
});

// ---------------------------------------------------------------------------
// TELEGRAM WEBHOOK
// Настраивается один раз командой (см. README.md):
// curl "https://api.telegram.org/bot<ТОКЕН>/setWebhook?url=https://ваш-домен/webhook/telegram"
// ---------------------------------------------------------------------------
app.post("/webhook/telegram", async (req, res) => {
  // Telegram ждёт быстрый ответ 200 OK, поэтому отвечаем сразу,
  // а обработку делаем асинхронно.
  res.sendStatus(200);

  try {
    const message = req.body.message;
    if (!message) return;

    const chatId = message.chat.id;

    // Службові команди
    const cmd = (message.text || "").trim().toLowerCase().split(/\s+/)[0].replace(/@\w+$/, "");
    if (cmd === "/myid") {
      await sendTelegram(chatId, `Ваш chat ID: ${chatId}\nВставте його в Render → Environment як ADMIN_CHAT_ID.`);
      return;
    }
    // Пауза відповідей у Telegram: /pause (або /pause 3 — на 3 години), /resume — увімкнути назад
    if (ADMIN_CHAT_ID && String(chatId) === String(ADMIN_CHAT_ID) && ["/pause", "/resume"].includes(cmd)) {
      if (cmd === "/pause") {
        const hours = Number(String(message.text || "").trim().split(/\s+/)[1]) || 0;
        tgPausedUntil = hours > 0 ? Date.now() + hours * 3600 * 1000 : Infinity;
        await sendTelegram(chatId, hours > 0
          ? `⏸ Бот не відповідає клієнтам ${hours} год (Telegram, Instagram, сайт). Увімкнути раніше: /resume`
          : "⏸ Бот не відповідає клієнтам до команди /resume (Telegram, Instagram, чат на сайті).");
      } else {
        tgPausedUntil = 0;
        await sendTelegram(chatId, "▶️ Бот знову відповідає клієнтам у всіх каналах.");
      }
      return;
    }
    if (ADMIN_CHAT_ID && String(chatId) === String(ADMIN_CHAT_ID) && ["/status", "/report"].includes(cmd)) {
      if (cmd === "/status") await sendTelegram(chatId, formatHealth(await runHealthChecks()));
      if (cmd === "/report") await sendDailyReport(true);
      return;
    }
    // Пауза: бот мовчить для клієнтів (адмін-команди вище працюють і під час паузи)
    if (telegramPaused() && String(chatId) !== String(ADMIN_CHAT_ID)) {
      console.log(`[telegram:${chatId}] пауза — бот не відповідає`);
      if (message.text) pushToHistory(`telegram:${chatId}`, "user", message.text);
      return;
    }
    let contentForClaude;

    if (message.photo && message.photo.length > 0) {
      // message.photo — массив размеров одного и того же фото.
      // Берём последний элемент — это версия с наибольшим разрешением.
      const largestPhoto = message.photo[message.photo.length - 1];
      const { base64Data, mediaType } = await downloadTelegramPhotoAsBase64(
        largestPhoto.file_id
      );

      contentForClaude = [
        {
          type: "image",
          source: {
            type: "base64",
            media_type: mediaType,
            data: base64Data,
          },
        },
        {
          type: "text",
          text:
            message.caption && message.caption.trim().length > 0
              ? message.caption
              : "Клієнт надіслав фото фари без підпису. Подивись на фото і прокоментуй стан фари, запропонуй релевантну послугу.",
        },
      ];
    } else if (message.text) {
      contentForClaude = message.text;
    } else {
      // Другие типы сообщений (стикеры, голосовые и т.д.) пока не обрабатываем
      return;
    }

    const telegramUserId = `telegram:${chatId}`;
    const replyText = await askClaude(telegramUserId, contentForClaude, "telegram");

    if (!leadAlreadySent.has(telegramUserId)) {
      const lead = await extractLeadFromConversation(telegramUserId);
      if (lead && isValidPhone(lead.phone)) {
        handleLead(telegramUserId, lead, "telegram");
      }
    }

    await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: replyText,
        }),
      }
    );
  } catch (err) {
    console.error("Ошибка обработки Telegram сообщения:", err);
    alertAdmin(`Помилка обробки повідомлення в Telegram: ${err}`, "tg-error");
    try {
      const cid = req.body && req.body.message && req.body.message.chat && req.body.message.chat.id;
      if (cid) await sendTelegram(cid, "Вибачте, у нас коротка технічна пауза. Напишіть, будь ласка, ще раз за хвилину або зателефонуйте: +38 (067) 802-33-22.");
    } catch (e) {}
  }
});

// ---------------------------------------------------------------------------
// ВЕБ-ЧАТ (виджет на сайте)
// Виджет на сайте должен слать POST-запрос сюда с телом:
// { "userId": "какой-то уникальный id посетителя (например, id сессии)", "message": "текст" }
// и получит в ответ { "reply": "текст ответа" }
// ---------------------------------------------------------------------------
app.post("/api/chat", async (req, res) => {
  try {
    const { userId, message } = req.body;
    if (!userId || !message) {
      return res.status(400).json({ error: "Нужны поля userId и message" });
    }

    const siteUserId = `site:${userId}`;
    // Загальна пауза бота (/pause): консультант на сайті тимчасово не відповідає
    if (telegramPaused()) {
      pushToHistory(siteUserId, "user", String(message));
      return res.json({ reply: "Зараз онлайн-консультант тимчасово недоступний. Зателефонуйте нам, будь ласка: +38 (067) 802-33-22 (Пн–Пт, 9:00–19:00)." });
    }
    const replyText = await askClaude(siteUserId, message, "website");

    if (!leadAlreadySent.has(siteUserId)) {
      const lead = await extractLeadFromConversation(siteUserId);
      if (lead && isValidPhone(lead.phone)) {
        handleLead(siteUserId, lead, "website");
      }
    }

    res.json({ reply: replyText });
  } catch (err) {
    console.error("Ошибка обработки веб-чата:", err);
    alertAdmin(`Помилка обробки повідомлення в чаті на сайті: ${err}`, "web-error");
    res.status(500).json({ error: "Внутренняя ошибка сервера" });
  }
});

// ---------------------------------------------------------------------------
// INSTAGRAM DIRECT
// Instagram Messaging API через Meta Graph API присилає вебхуки в схожому
// форматі на Messenger. Логіка та ж сама, що й для Telegram/сайту: дістати
// текст повідомлення та id відправника, викликати askClaude, перевірити
// лід, відправити відповідь через Graph API (POST /me/messages).
// ---------------------------------------------------------------------------
app.get("/webhook/instagram", (req, res) => {
  // Meta вимагає верифікацію webhook при підключенні (hub.challenge)
  const VERIFY_TOKEN = process.env.INSTAGRAM_VERIFY_TOKEN;
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token === VERIFY_TOKEN) {
    res.status(200).send(challenge);
  } else {
    res.sendStatus(403);
  }
});

// Надсилання відповіді в Instagram Direct.
// Instagram не показує **жирний** markdown і обмежує повідомлення 1000 символами — ділимо на частини.
// ---------------------------------------------------------------------------
// ПЕРЕДАЧА ДІАЛОГУ МЕНЕДЖЕРУ (Instagram)
// Якщо менеджер сам написав клієнту в Instagram — бот замовкає в цьому діалозі
// на MANAGER_PAUSE_HOURS годин (за замовчуванням 24), щоб не заважати.
// Свої повідомлення бот запам'ятовує (id і текст), щоб не сплутати їх із менеджерськими.
// ---------------------------------------------------------------------------
const MANAGER_PAUSE_HOURS = Number(process.env.MANAGER_PAUSE_HOURS || 24);
const botSentIgMids = new Set();
const botSentIgTexts = new Map(); // clientId -> [нормалізовані тексти, надіслані ботом]
const igManagerPause = new Map(); // clientId -> timestamp, до якого бот мовчить
const normTxt = (t) => String(t || "").replace(/\s+/g, " ").trim().slice(0, 300);
function rememberBotIgText(clientId, text) {
  const arr = botSentIgTexts.get(clientId) || [];
  arr.push(normTxt(text));
  while (arr.length > 30) arr.shift();
  botSentIgTexts.set(clientId, arr);
}
function isBotIgEcho(clientId, mid, text) {
  if (mid && botSentIgMids.has(mid)) return true;
  const t = normTxt(text);
  return !!t && (botSentIgTexts.get(clientId) || []).includes(t);
}
function igPausedFor(clientId) {
  const until = igManagerPause.get(clientId);
  if (!until) return false;
  if (Date.now() > until) { igManagerPause.delete(clientId); return false; }
  return true;
}

// Справжній формат фото за першими байтами (заголовок сервера буває неправильним)
function detectImageType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf.slice(0, 3).toString() === "GIF") return "image/gif";
  if (buf.slice(0, 4).toString() === "RIFF" && buf.slice(8, 12).toString() === "WEBP") return "image/webp";
  return null;
}

async function sendInstagram(recipientId, text) {
  const token = process.env.INSTAGRAM_PAGE_ACCESS_TOKEN;
  if (!token) {
    alertAdmin("Instagram: не задано INSTAGRAM_PAGE_ACCESS_TOKEN у Render — бот не може відповідати в Direct.", "ig-token");
    return;
  }
  const clean = String(text || "").replace(/\*\*/g, "").replace(/(^|\s)\*(\S)/g, "$1$2");
  const parts = [];
  let rest = clean.trim();
  while (rest.length > 0) {
    let cut = rest.length > 950 ? rest.lastIndexOf("\n", 950) : rest.length;
    if (cut < 300) cut = Math.min(950, rest.length);
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  for (const part of parts) {
    rememberBotIgText(recipientId, part); // ДО відправки — echo може прийти раніше за відповідь API
    const r = await fetch(`https://graph.facebook.com/v19.0/me/messages?access_token=${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipient: { id: recipientId }, message: { text: part } }),
    });
    if (!r.ok) {
      const body = await r.text();
      console.error("Instagram: помилка надсилання", r.status, body);
      const expired = /"code":\s*190/.test(body);
      alertAdmin(
        expired
          ? "Instagram: токен сторінки недійсний або протермінований (помилка 190). Потрібно створити новий постійний токен і замінити INSTAGRAM_PAGE_ACCESS_TOKEN у Render."
          : `Instagram: не вдалося надіслати відповідь клієнту (помилка ${r.status}): ${body.slice(0, 200)}`,
        "ig-send"
      );
      return;
    }
    try {
      const j = await r.json();
      if (j && j.message_id) botSentIgMids.add(j.message_id);
    } catch (e) {}
  }
}

// ---------------------------------------------------------------------------
// ПАМ'ЯТЬ ПЕРЕПИСКИ В INSTAGRAM
// Сервер на Render засинає й перезапускається, тому історія в пам'яті губиться.
// Для Instagram відновлюємо її з самого Instagram (Graph API, остання переписка
// з клієнтом), щоб бот пам'ятав марку/модель авто, ім'я, телефон і не перепитував.
// Відповіді менеджера, написані вручну в Instagram, теж потрапляють в історію.
// ---------------------------------------------------------------------------
const igHistoryLoaded = new Set();
const REPEAT_LEAD_DAYS = Number(process.env.REPEAT_LEAD_DAYS || 3);
const igReturningClients = new Map(); // userId -> дата попередньої переписки
async function loadInstagramHistory(senderId, currentMids) {
  const skipMids = new Set([].concat(currentMids || []).filter(Boolean));
  const userId = `instagram:${senderId}`;
  if (igHistoryLoaded.has(userId)) return;
  igHistoryLoaded.add(userId);
  if (getHistory(userId).length > 0) return; // уже є в пам'яті
  const token = process.env.INSTAGRAM_PAGE_ACCESS_TOKEN;
  if (!token) return;
  try {
    const url =
      `https://graph.facebook.com/v19.0/me/conversations?platform=instagram&user_id=${encodeURIComponent(senderId)}` +
      `&fields=messages.limit(${MAX_HISTORY_MESSAGES}){id,message,from,created_time}&access_token=${token}`;
    const r = await fetch(url);
    const j = await r.json();
    if (!r.ok) {
      console.warn("Instagram: не вдалося завантажити історію:", r.status, JSON.stringify(j).slice(0, 300));
      return;
    }
    const msgs = (j.data?.[0]?.messages?.data || [])
      .filter((m) => !skipMids.has(m.id) && m.message && m.message.trim())
      .reverse(); // API віддає від нових до старих
    let count = 0;
    for (const m of msgs) {
      const role = m.from && String(m.from.id) === String(senderId) ? "user" : "assistant";
      if (count === 0 && role === "assistant") continue; // історія має починатися з клієнта
      pushToHistory(userId, role, m.message);
      count++;
    }
    // Якщо остання репліка від клієнта — нове повідомлення просто доклеїться до неї (pushToHistory)
    // Телефон у переписці за останні REPEAT_LEAD_DAYS днів — це та сама розмова, заявку вже
    // відправлено, тож після перезапуску сервера не дублюємо Звернення.
    // Якщо клієнт повертається пізніше — це НОВЕ звернення: воно піде в CRM з позначкою
    // «Повторне звернення» і датою попередньої переписки, щоб менеджер одразу це бачив.
    const now = Date.now();
    const hasPhone = (m) => String(m.from?.id) === String(senderId) && (m.message.match(/\+?\d[\d\s\-()]{8,}\d/g) || []).some(isValidPhone);
    const recent = msgs.filter((m) => now - new Date(m.created_time).getTime() < REPEAT_LEAD_DAYS * 86400000);
    if (recent.some(hasPhone)) {
      leadAlreadySent.add(userId);
    } else if (msgs.length) {
      const lastOld = msgs[msgs.length - 1].created_time;
      igReturningClients.set(userId, new Date(lastOld).toLocaleDateString("uk-UA", { timeZone: "Europe/Kyiv" }));
    }
    console.log(`Instagram: відновлено ${count} попередніх повідомлень для ${userId}`);
  } catch (e) {
    console.warn("Instagram: помилка завантаження історії:", e);
  }
}

app.post("/webhook/instagram", async (req, res) => {
  console.log("INSTAGRAM WEBHOOK ПОЛУЧЕНО:", JSON.stringify(req.body));
  res.sendStatus(200);
  try {
    const entry = req.body.entry?.[0];
    const messaging = entry?.messaging?.[0];
    const senderId = messaging?.sender?.id;
    const userText = messaging?.message?.text;
    // Фото від клієнта (Instagram присилає посилання на зображення у attachments)
    const imageUrls = (messaging?.message?.attachments || [])
      .filter((a) => a && a.type === "image" && a.payload && a.payload.url)
      .map((a) => a.payload.url)
      .slice(0, 3);
    if (!senderId) return;
    // "echo" — повідомлення, надіслане ВІД нашого акаунта. Якщо його надіслав не бот,
    // значить менеджер сам відповів клієнту → бот виходить з цього діалогу.
    if (messaging?.message?.is_echo) {
      const clientId = messaging?.recipient?.id;
      if (clientId && !isBotIgEcho(clientId, messaging.message.mid, userText)) {
        const already = igPausedFor(clientId);
        igManagerPause.set(clientId, Date.now() + MANAGER_PAUSE_HOURS * 3600 * 1000);
        if (userText) pushToHistory(`instagram:${clientId}`, "assistant", userText); // бот знатиме, що відповів менеджер
        if (!already) {
          console.log(`[instagram:${clientId}] менеджер відповів сам — бот мовчить ${MANAGER_PAUSE_HOURS} год`);
        }
      }
      return;
    }
    if (!userText && imageUrls.length === 0) return;
    // Загальна пауза бота (/pause) — не відповідаємо, лише запам'ятовуємо
    if (telegramPaused()) {
      if (userText) pushToHistory(`instagram:${senderId}`, "user", userText);
      console.log(`[instagram:${senderId}] пауза — бот не відповідає`);
      return;
    }
    // Менеджер веде цей діалог — бот не відповідає, лише запам'ятовує повідомлення клієнта
    if (igPausedFor(senderId)) {
      if (userText) pushToHistory(`instagram:${senderId}`, "user", userText);
      console.log(`[instagram:${senderId}] діалог веде менеджер — бот не відповідає`);
      return;
    }

    // Фото завантажуємо одразу (посилання Instagram тимчасові) і передаємо Claude так само, як у Telegram
    let contentForClaude = userText;
    if (imageUrls.length) {
      const images = [];
      for (const url of imageUrls) {
        try {
          const r = await fetch(url);
          if (!r.ok) continue;
          const buf = Buffer.from(await r.arrayBuffer());
          const mediaType = detectImageType(buf);
          if (!mediaType) { console.warn("Instagram: вкладення не є фото (формат не підтримується)"); continue; }
          if (buf.length > 4.5 * 1024 * 1024) { console.warn("Instagram: фото завелике для аналізу:", buf.length); continue; }
          images.push({ type: "image", source: { type: "base64", media_type: mediaType, data: buf.toString("base64") } });
        } catch (e) {
          console.warn("Instagram: не вдалося завантажити фото:", e);
        }
      }
      if (images.length) {
        contentForClaude = [
          ...images,
          { type: "text", text: userText && userText.trim() ? userText : "Клієнт надіслав фото без підпису. Подивись на фото (фара, ліхтар чи кузов), прокоментуй стан і запропонуй релевантну послугу." },
        ];
      } else if (!userText) {
        contentForClaude = "Клієнт надіслав фото, але його не вдалося відкрити. Попроси надіслати фото ще раз або коротко описати проблему.";
      }
    }

    // Клієнти часто пишуть кількома повідомленнями підряд («Вітаю» / «Скільки коштує…» / «Audi Q5 2015»).
    // Чекаємо кілька секунд і відповідаємо ОДИН раз на всі повідомлення разом.
    enqueueIg(senderId, contentForClaude, messaging?.message?.mid);
  } catch (err) {
    console.error("Ошибка обработки Instagram сообщения:", err);
    alertAdmin(`Помилка обробки повідомлення в Instagram: ${err}`, "ig-error");
  }
});

// ---------- Об'єднання кількох повідомлень клієнта в одне (Instagram) ----------
const IG_DEBOUNCE_MS = Number(process.env.IG_DEBOUNCE_MS || 6000);
const igQueues = new Map(); // senderId -> { items: [], mids: [], timer, busy }
function enqueueIg(senderId, content, mid) {
  const q = igQueues.get(senderId) || { items: [], mids: [], timer: null, busy: false };
  q.items.push(content);
  if (mid) q.mids.push(mid);
  clearTimeout(q.timer);
  q.timer = setTimeout(() => flushIg(senderId), IG_DEBOUNCE_MS);
  igQueues.set(senderId, q);
}
function combineContents(items) {
  if (items.every((c) => typeof c === "string")) return items.join("\n");
  const images = [];
  const texts = [];
  for (const c of items) {
    if (typeof c === "string") texts.push(c);
    else for (const b of c) (b.type === "image" ? images : texts).push(b.type === "image" ? b : b.text);
  }
  return [...images, { type: "text", text: texts.filter(Boolean).join("\n") || "Клієнт надіслав фото." }];
}
async function flushIg(senderId) {
  const q = igQueues.get(senderId);
  if (!q || !q.items.length) return;
  if (q.busy) { q.timer = setTimeout(() => flushIg(senderId), 1500); return; } // ще відповідаємо на попередні
  const items = q.items.splice(0);
  const mids = q.mids.splice(0);
  q.busy = true;
  try {
    await processInstagramMessage(senderId, combineContents(items), mids);
  } catch (err) {
    console.error("Ошибка обработки Instagram сообщения:", err);
    alertAdmin(`Помилка обробки повідомлення в Instagram: ${err}`, "ig-error");
  } finally {
    q.busy = false;
    if (!q.items.length) igQueues.delete(senderId);
  }
}
async function processInstagramMessage(senderId, contentForClaude, mids) {
  const instagramUserId = `instagram:${senderId}`;
  await loadInstagramHistory(senderId, mids);
  if (igPausedFor(senderId)) return; // поки чекали — відповів менеджер
  const replyText = await askClaude(instagramUserId, contentForClaude, "instagram");

  if (!leadAlreadySent.has(instagramUserId)) {
    const lead = await extractLeadFromConversation(instagramUserId);
    if (lead && isValidPhone(lead.phone)) {
      if (igReturningClients.has(instagramUserId)) {
        lead.topic = `🔁 ПОВТОРНЕ ЗВЕРНЕННЯ (клієнт уже писав в Instagram ${igReturningClients.get(instagramUserId)}). ${lead.topic || ""}`;
      }
      handleLead(instagramUserId, lead, "instagram");
    }
  }

  await sendInstagram(senderId, replyText);
}

// ---------------------------------------------------------------------------
// RO APP (RemOnline) API v2 — діагностика перед підключенням онлайн-запису.
// Тимчасовий маршрут: показує локації, співробітників, ресурси (пости) і
// записи на найближчі 14 днів, щоб правильно налаштувати пошук вільних слотів.
// Відкривати в браузері: /api/roapp-check?secret=ЗНАЧЕННЯ_ROAPP_DEBUG_SECRET
// Після налаштування онлайн-запису цей маршрут можна видалити.
// ---------------------------------------------------------------------------
const ROAPP_API_KEY = process.env.ROAPP_API_KEY || "";
const ROAPP_BASE = "https://api.roapp.io/v2";

async function roappGet(pathAndQuery) {
  const resp = await fetch(ROAPP_BASE + pathAndQuery, {
    headers: {
      Authorization: `Bearer ${ROAPP_API_KEY}`,
      Accept: "application/json",
    },
  });
  const text = await resp.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch (e) {
    body = text.slice(0, 2000);
  }
  return { status: resp.status, body };
}

app.get("/api/roapp-check", async (req, res) => {
  if (!process.env.ROAPP_DEBUG_SECRET || req.query.secret !== process.env.ROAPP_DEBUG_SECRET) {
    return res.sendStatus(403);
  }
  if (!ROAPP_API_KEY) {
    return res.json({ error: "ROAPP_API_KEY не задано в Render Environment" });
  }
  try {
    const from = new Date();
    const to = new Date(from.getTime() + 14 * 24 * 60 * 60 * 1000);
    // API RO App приймає дату лише у форматі 2026-09-25T10:00:00Z (без мілісекунд)
    const iso = (d) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
    const f = encodeURIComponent(iso(from));
    const t = encodeURIComponent(iso(to));

    const result = {};
    result.locations = await roappGet("/company/locations?is_archived=false");
    result.employees = await roappGet("/company/employees");

    const locList =
      (result.locations.body && (result.locations.body.data || result.locations.body.items)) ||
      (Array.isArray(result.locations.body) ? result.locations.body : []);
    result.resources = {};
    for (const loc of (locList || []).slice(0, 5)) {
      if (loc && loc.id) {
        result.resources[loc.id] = await roappGet(`/company/locations/${loc.id}/resources`);
      }
    }

    // Два варіанти запису масиву в URL — щоб побачити, який розуміє API.
    result.bookings_brackets = await roappGet(
      `/bookings?sort=scheduled_for&scheduled_for[]=${f}&scheduled_for[]=${t}`
    );
    result.bookings_plain = await roappGet(
      `/bookings?sort=scheduled_for&scheduled_for=${f}&scheduled_for=${t}`
    );

    result.ad_campaigns = await getAdCampaigns();
    result.order_types = await roappGet("/orders/types");
    result.order_custom_fields = await roappGet("/orders/custom-fields");
    result.orders_scheduled = await roappGet(
      `/orders?branch_ids=${ROAPP_BRANCH_ID}&scheduled_for=${f}&scheduled_for=${t}`
    );
    result.orders_due = await roappGet(
      `/orders?branch_ids=${ROAPP_BRANCH_ID}&due_date=${f}&due_date=${t}`
    );
    // Як бот бачить зайнятість майстрів (після розбору записів і замовлень)
    try {
      const busy = await fetchBusy(new Date(from.getTime() - 7 * 24 * 3600 * 1000), to);
      result.busy_as_bot_sees = busy.map((b) => ({
        source: b.source || "booking",
        id: b.id,
        start: b.start && b.start.toISOString(),
        end: b.end && b.end.toISOString(),
        masters: b.assignees.map((id) => MASTERS[id] || id),
      }));
    } catch (e) {
      result.busy_error = String(e);
    }
    // Щоб відповідь не була завеликою — обрізаємо списки до 5 елементів
    for (const k of ["bookings_brackets", "bookings_plain", "orders_scheduled", "orders_due"]) {
      const b = result[k] && result[k].body;
      if (b && Array.isArray(b.data)) b.data = b.data.slice(0, 5);
    }
    res.json(result);
  } catch (err) {
    console.error("roapp-check error:", err);
    res.status(500).json({ error: String(err) });
  }
});

// ===========================================================================
// ОНЛАЙН-ЗАПИС через RO App API v2
// Бот шукає вільні вікна у потрібного майстра (за існуючими записами в
// RO App), пропонує клієнту 2–3 варіанти і створює Запис у RO App.
// Налаштування послуг / майстрів / боксів — в об'єкті BOOKING_SERVICES нижче.
// Вимкнути онлайн-запис: змінна BOOKING_ENABLED=false у Render Environment.
// ===========================================================================
const ROAPP_BRANCH_ID = Number(process.env.ROAPP_BRANCH_ID || 58845);
const BOOKING_ENABLED = !!ROAPP_API_KEY && process.env.BOOKING_ENABLED !== "false";
const BOOKING_DAYS_AHEAD = Number(process.env.BOOKING_DAYS_AHEAD || 14);
const WORK_DAYS = [1, 2, 3, 4, 5]; // Пн–Пт
const WORK_START = "09:00";
const WORK_END = "19:00";

// Майстри (ID з RO App)
const MASTERS = {
  106873: "Вадос",
  302319: "Максім Федоров",
  321357: "Ника Хоптинець-Сабурова",
  149533: "Олексій Годованець",
  277961: "Олексій Козлов",
  300541: "Ярослав Стьоганцев",
};
// Бокси (ресурси локації в RO App)
const BOX_MOKRYI = 106819; // Мокрий Бокс
const BOX_SVITLYI = 106818; // Світлий Бокс
const BOX_TYKHYI = 106585; // Тихий Бокс
// Менеджери
const MANAGER_ANASTASIA = 302312; // Анастасія Бонка
const MANAGER_ANDRII = 182452; // Андрей П

// slots — вікна протягом дня [початок, кінець]. Повний день = одне вікно 09:00–19:00.
const FULL_DAY = [[WORK_START, WORK_END]];
// Приводимо опис роботи до стандартних назв для CRM (за правилами послуги)
function crmComment(svc, comment) {
  let c = String(comment || "").trim();
  for (const [re, repl] of svc.commentRules || []) c = c.replace(re, repl);
  return c.replace(/\s+/g, " ").trim();
}

const BOOKING_SERVICES = {
  tail_lights: {
    title: "Задні ліхтарі — переробка поворотників (РЕМОНТ задніх ліхтарів зараз не робимо; НЕ світловоди)",
    crmName: "Задні ліхтарі", // коротка назва для CRM
    // Як називати роботу в CRM: будь-який опис про заміну червоних поворотників на жовті
    // замінюємо на стандартну назву "Переробка задніх ліхтарів"
    commentRules: [[/(замін\w*|переробк\w*|переделк\w*|замен\w*)?[^.;]*червон\w*[^.;]*жовт\w*[^.;]*|[^.;]*поворотник\w*[^.;]*/i, "Переробка задніх ліхтарів"]],
    masters: [106873],
    slots: [["09:00", "10:00"]], // клієнт приїжджає зранку 9:00–10:00
    capacity: 2, // до 2 авто на день, незалежно від часу
    arrivalNote: "приїхати зранку з 9:00 до 10:00, щоб майстер встиг усе зробити за день; авто залишається на день",
    box: BOX_SVITLYI,
    orderTypeId: 322214, // Ліхтарі Автофізика
    manager: MANAGER_ANASTASIA, // з 24.11.2026 усі онлайн-записи — на Анастасію
  },
  headlight_repair: {
    title: "Ремонт / переупаковка фар, заміна скла, заміна/ремонт світловоду (світловод — це завжди передні фари)",
    crmName: "Ремонт фари", // коротка назва для CRM
    masters: [300541], // Козлов (277961) з 26.10.2026 в онлайн-запис не потрапляє
    slots: FULL_DAY,
    box: BOX_SVITLYI,
    orderTypeId: 96639, // Платный ремонт
    manager: MANAGER_ANASTASIA,
  },
  bi_led: {
    title: "Встановлення Bi-LED / покращення світла",
    crmName: "Встановлення Bi-LED", // коротка назва для CRM
    masters: [149533],
    slots: FULL_DAY,
    box: BOX_SVITLYI,
    orderTypeId: 96639, // Платный ремонт
    manager: MANAGER_ANASTASIA,
  },
};

// ---------- час по Києву ----------
function kyivOffsetMinutes(utcMs) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Kyiv",
    hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(utcMs));
  const g = (t) => Number(parts.find((p) => p.type === t).value);
  const asUtc = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second"));
  return Math.round((asUtc - utcMs) / 60000);
}
// Київська дата (y, m, d) + "HH:MM" -> Date (UTC)
function kyivToDate(y, m, d, hhmm) {
  const [hh, mm] = hhmm.split(":").map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const off = kyivOffsetMinutes(guess);
  return new Date(guess - off * 60000);
}
function kyivParts(date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit", weekday: "short",
  }).formatToParts(date);
  const g = (t) => parts.find((p) => p.type === t).value;
  const wd = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[g("weekday")];
  return { y: Number(g("year")), m: Number(g("month")), d: Number(g("day")), wd };
}
const isoZ = (d) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
function dayLabel(date) {
  return date.toLocaleDateString("uk-UA", { timeZone: "Europe/Kyiv", weekday: "long", day: "numeric", month: "long" });
}

// ---------- записи з RO App ----------
function pickDate(v) {
  if (Array.isArray(v)) v = v[0];
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d) ? null : d;
}
function bookingAssigneeIds(b) {
  const ids = [];
  if (b.assignee_id) ids.push(Number(b.assignee_id));
  if (b.assignee && b.assignee.id) ids.push(Number(b.assignee.id));
  if (Array.isArray(b.assignees)) b.assignees.forEach((a) => ids.push(Number(a && a.id ? a.id : a)));
  if (b.employee && b.employee.id) ids.push(Number(b.employee.id));
  return ids;
}
// Вихідний / відпустка майстра: менеджер ставить у RO App Запис (або Замовлення)
// на майстра з коментарем "Вихідний", "Відпустка", "Лікарняний" тощо.
// Такий день (або кілька днів) бот вважає повністю зайнятим.
const DAY_OFF_RE = /вихідн|выходн|відпуст|отпуск|лікарнян|больничн|day\s*off|vacation/i;
function isDayOffRecord(b) {
  const text = [b.comment, b.title, b.name, b.description, b.malfunction, b.manager_notes, b.engineer_notes]
    .filter(Boolean)
    .map((x) => (typeof x === "string" ? x : JSON.stringify(x)))
    .join(" ");
  return DAY_OFF_RE.test(text);
}
function bookingIsCancelled(b) {
  const s = JSON.stringify(b.status || "").toLowerCase();
  return s.includes("скас") || s.includes("отмен") || s.includes("cancel") || s.includes("відмов") || s.includes("отказ");
}

async function fetchBookings(from, to) {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const q =
      `/bookings?page=${page}&branches=${ROAPP_BRANCH_ID}` +
      `&scheduled_for=${encodeURIComponent(isoZ(from))}&scheduled_for=${encodeURIComponent(isoZ(to))}`;
    const r = await roappGet(q);
    if (r.status !== 200) {
      throw new Error(`RO App bookings ${r.status}: ${JSON.stringify(r.body).slice(0, 300)}`);
    }
    const list = Array.isArray(r.body) ? r.body : r.body.data || [];
    all.push(...list);
    const totalPages = (r.body.paging && r.body.paging.total_pages) || 1;
    if (page >= totalPages || list.length === 0) break;
  }
  return all
    .filter((b) => !bookingIsCancelled(b))
    .map((b) => {
      const dayOff = isDayOffRecord(b);
      let start = pickDate(b.scheduled_for || b.start || b.starts_at);
      let end = pickDate(b.scheduled_to || b.end || b.ends_at);
      if (start && dayOff) {
        // вихідний займає цілий день (або всі дні до дати закінчення)
        start = startOfWorkday(start);
        end = endOfWorkday(end && end > start ? end : start);
      }
      return { start, end, assignees: bookingAssigneeIds(b), source: dayOff ? "day_off" : "booking", dayOff, id: b.id };
    })
    .filter((b) => b.start);
}

// Замовлення (роботи) майстра теж займають його час.
// Інтервал замовлення: від scheduled_for до due_date; якщо due_date немає —
// до кінця робочого дня; якщо немає scheduled_for — весь день due_date.
function orderAssigneeIds(o) {
  const ids = [];
  const add = (v) => { if (v && (v.id || typeof v === "number" || typeof v === "string")) ids.push(Number(v.id || v)); };
  add(o.engineer_id); add(o.engineer); add(o.assignee_id); add(o.assignee);
  add(o.employee_id); add(o.employee);
  ["engineers", "assignees", "employees"].forEach((k) => { if (Array.isArray(o[k])) o[k].forEach(add); });
  return ids.filter((x) => !isNaN(x));
}
function endOfWorkday(date) {
  const p = kyivParts(date);
  return kyivToDate(p.y, p.m, p.d, WORK_END);
}
function startOfWorkday(date) {
  const p = kyivParts(date);
  return kyivToDate(p.y, p.m, p.d, WORK_START);
}
async function fetchOrdersRange(field, from, to) {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const q =
      `/orders?page=${page}&branch_ids=${ROAPP_BRANCH_ID}` +
      `&${field}=${encodeURIComponent(isoZ(from))}&${field}=${encodeURIComponent(isoZ(to))}`;
    const r = await roappGet(q);
    if (r.status !== 200) {
      throw new Error(`RO App orders ${r.status}: ${JSON.stringify(r.body).slice(0, 300)}`);
    }
    const list = Array.isArray(r.body) ? r.body : r.body.data || [];
    all.push(...list);
    const totalPages = (r.body.paging && r.body.paging.total_pages) || 1;
    if (page >= totalPages || list.length === 0) break;
  }
  return all;
}
async function fetchOrders(from, to) {
  const byId = new Map();
  for (const field of ["scheduled_for", "due_date"]) {
    for (const o of await fetchOrdersRange(field, from, to)) byId.set(o.id, o);
  }
  const res = [];
  for (const o of byId.values()) {
    if (o.closed_at) continue; // закриті замовлення не займають майстра
    if (bookingIsCancelled(o)) continue; // "Відмова" / скасовані
    let start = pickDate(o.scheduled_for);
    let end = pickDate(o.scheduled_to) || pickDate(o.due_date);
    if (!start && !end) continue;
    if (!start) { start = startOfWorkday(end); end = endOfWorkday(end); }
    if (!end || end <= start) end = endOfWorkday(start);
    const dayOff = isDayOffRecord(o);
    if (dayOff) { start = startOfWorkday(start); end = endOfWorkday(end > start ? end : start); }
    res.push({ start, end, assignees: orderAssigneeIds(o), source: dayOff ? "day_off" : "order", dayOff, id: o.id });
  }
  return res;
}
// Уся зайнятість: записи + замовлення
async function fetchBusy(from, to) {
  const [bookings, orders] = await Promise.all([fetchBookings(from, to), fetchOrders(from, to)]);
  return bookings.concat(orders);
}

function masterBusy(bookings, masterId, start, end) {
  return bookings.some((b) => {
    if (!b.assignees.includes(Number(masterId))) return false;
    const bEnd = b.end || new Date(b.start.getTime() + 60 * 60000);
    return b.start < end && bEnd > start;
  });
}

// Кеш запропонованих слотів: userId -> { slotId: {...} }
const offeredSlots = new Map();

// Онлайн-запис лише на повністю вільні дні майстра (без жодного замовлення/запису).
// Щоб повернути кілька авто на день (напр. Вадос — 2), поставте в Render ONLY_FREE_DAYS=false.
// Неробочі дні (свята) — на них онлайн-запис не пропонуємо.
// Формат: YYYY-MM-DD або діапазон YYYY-MM-DD..YYYY-MM-DD через кому. Можна змінити змінною CLOSED_DATES у Render.
const CLOSED_DATES = String(process.env.CLOSED_DATES || "2026-12-25..2027-01-03");
function isClosedDay(y, m, d) {
  const key = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return CLOSED_DATES.split(",").map((x) => x.trim()).filter(Boolean).some((part) => {
    const [a, b] = part.split("..");
    return b ? key >= a && key <= b : key === a;
  });
}
const ONLY_FREE_DAYS = String(process.env.ONLY_FREE_DAYS || "true").toLowerCase() !== "false";
async function findFreeSlots(userId, serviceKey, maxResults = 4) {
  const svc = BOOKING_SERVICES[serviceKey];
  if (!svc) return { error: "Невідома послуга. Доступні: " + Object.keys(BOOKING_SERVICES).join(", ") };

  const now = new Date();
  const until = new Date(now.getTime() + BOOKING_DAYS_AHEAD * 24 * 3600 * 1000);
  const bookings = await fetchBusy(new Date(now.getTime() - 31 * 24 * 3600 * 1000), until);

  const result = [];
  const cache = {};
  // Починаємо з завтрашнього дня
  for (let i = 1; i <= BOOKING_DAYS_AHEAD && result.length < maxResults; i++) {
    const p = kyivParts(new Date(now.getTime() + i * 24 * 3600 * 1000));
    if (!WORK_DAYS.includes(p.wd)) continue;
    if (isClosedDay(p.y, p.m, p.d)) continue; // свята / неробочі дні
    // Місткість майстра на день = кількість вікон послуги (напр. 2 авто на день).
    // День зайнятий, якщо в майстра вже стільки робіт (замовлень/записів), скільки вікон.
    const dayStart = kyivToDate(p.y, p.m, p.d, WORK_START);
    const dayEnd = kyivToDate(p.y, p.m, p.d, WORK_END);
    let chosen = null;
    for (const mId of svc.masters) {
      const jobs = bookings.filter(
        (b) => b.assignees.includes(Number(mId)) && b.start < dayEnd && (b.end || b.start) > dayStart
      );
      if (jobs.some((b) => b.dayOff)) continue; // у майстра вихідний цього дня
      // Пропонуємо лише повністю вільні дні майстра: якщо в нього вже є хоч одна робота — день не пропонуємо
      if (ONLY_FREE_DAYS && jobs.length > 0) continue;
      const cap = svc.capacity || svc.slots.length;
      if (jobs.length >= cap) continue; // день у майстра заповнений
      if (svc.capacity) { chosen = { mId, idx: 0 }; break; } // лише ліміт авто на день, час не важливий
      // Перше вікно, яке не перетинається з наявними роботами; інакше — наступне по черзі
      let idx = svc.slots.findIndex(([s, e]) => {
        const st = kyivToDate(p.y, p.m, p.d, s);
        const en = kyivToDate(p.y, p.m, p.d, e);
        return !masterBusy(jobs, mId, st, en);
      });
      if (idx < 0) idx = jobs.length;
      chosen = { mId, idx };
      break;
    }
    if (chosen) {
      const [s, e] = svc.slots[chosen.idx];
      const start = kyivToDate(p.y, p.m, p.d, s);
      const end = kyivToDate(p.y, p.m, p.d, e);
      const master = chosen.mId;
      const slotId = `S${Object.keys(cache).length + 1}`;
      cache[slotId] = { serviceKey, masterId: master, start: isoZ(start), end: isoZ(end) };
      result.push({
        slot_id: slotId,
        day: dayLabel(start),
        time: svc.arrivalNote
          ? `${s}–${e} (${svc.arrivalNote})`
          : svc.slots.length === 1 ? `з ${s} (машину залишають на день)` : `${s}–${e}`,
      });
    }
  }
  offeredSlots.set(userId, cache);
  if (result.length === 0) return { service: svc.title, slots: [], note: "Вільних вікон найближчим часом немає — запропонуй зворотний дзвінок менеджера. АЛЕ якщо раніше в цьому діалозі клієнта вже записано (ти підтвердив дату/номер замовлення) — НЕ кажи про відсутність вікон, а підтвердь існуючий запис." };
  return { service: svc.title, slots: result };
}

async function roappPost(path, body) {
  const resp = await fetch(ROAPP_BASE + path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ROAPP_API_KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  return { status: resp.status, text };
}

// ---------------------------------------------------------------------------
// РЕКЛАМНА КАМПАНІЯ (джерело клієнта) у замовленні RO App
// Instagram → кампанія з "Instagram/Інстаграм" у назві, Telegram → "Telegram/Телеграм",
// сайт → "Сайт заявки". Можна задати ID вручну змінними Render:
// ROAPP_CAMPAIGN_INSTAGRAM, ROAPP_CAMPAIGN_TELEGRAM, ROAPP_CAMPAIGN_WEBSITE
// ---------------------------------------------------------------------------
const CAMPAIGN_ENDPOINTS = ["/marketing/campaigns", "/marketing/ad-campaigns", "/ad-campaigns", "/settings/ad-campaigns", "/orders/ad-campaigns"];
let cachedCampaigns = null;
let campaignsCachedAt = 0;
// Шукає в об'єкті (замовлення/клієнт) поля з "campaign" у назві → {id, name}
function campaignsFromObject(obj, out, samples) {
  if (!obj || typeof obj !== "object") return;
  const id = obj.ad_campaign_id ?? (obj.ad_campaign && typeof obj.ad_campaign === "object" ? obj.ad_campaign.id : null);
  const raw = obj.ad_campaign;
  const name = raw && typeof raw === "object" ? raw.name || raw.title || "" : typeof raw === "string" ? raw : "";
  if (samples && samples.length < 5 && (id || raw)) samples.push({ ad_campaign_id: obj.ad_campaign_id ?? null, ad_campaign: raw ?? null });
  if (id) out.set(String(id), { id, name: name || (out.get(String(id)) || {}).name || "" });
}
async function getAdCampaigns() {
  if (cachedCampaigns && (cachedCampaigns.list.length || Date.now() - campaignsCachedAt < 60 * 60 * 1000)) return cachedCampaigns;
  campaignsCachedAt = Date.now();
  const tried = [];
  for (const ep of CAMPAIGN_ENDPOINTS) {
    try {
      const r = await roappGet(ep);
      tried.push(`${ep} → ${r.status}`);
      if (r.status !== 200) continue;
      const list = listFrom(r.body).filter((c) => c && c.id);
      if (list.length) {
        console.log(`RO App рекламні кампанії (${ep}):`, JSON.stringify(list.map((c) => ({ id: c.id, name: c.name || c.title }))).slice(0, 800));
        cachedCampaigns = { endpoint: ep, list, tried };
        return cachedCampaigns;
      }
    } catch (e) {
      tried.push(`${ep} → ${e}`);
    }
  }
  // Запасний варіант: збираємо кампанії з останніх замовлень і клієнтів (у них є поле рекламної кампанії)
  const found = new Map();
  const sampleKeys = new Set();
  const samples = [];
  const eps = [];
  for (let page = 1; page <= 10; page++) eps.push(`/orders?branch_ids=${ROAPP_BRANCH_ID}&page=${page}`);
  eps.push("/contacts/people", "/contacts/people?page=2");
  for (const ep of eps) {
    try {
      const r = await roappGet(ep);
      tried.push(`${ep} → ${r.status}`);
      const items = listFrom(r.body);
      for (const o of items) {
        Object.keys(o || {}).filter((k) => /campaign|source|channel/i.test(k)).forEach((k) => sampleKeys.add(k));
        campaignsFromObject(o, found, samples);
        if (o && o.client) campaignsFromObject(o.client, found, samples);
      }
      if (!items.length) continue;
    } catch (e) {}
  }
  const list = [...found.values()];
  console.log("RO App: кампанії з замовлень/клієнтів:", JSON.stringify(list), "поля:", [...sampleKeys].join(","), "спроби:", tried.join("; "));
  cachedCampaigns = { endpoint: list.length ? "orders" : null, list, tried, fields_seen: [...sampleKeys], samples };
  return cachedCampaigns;
}
// Перевірка: /api/fields?secret=ROAPP_DEBUG_SECRET — поля замовлення (марка/модель/рік), які бачить бот
app.get("/api/fields", async (req, res) => {
  if (!process.env.ROAPP_DEBUG_SECRET || req.query.secret !== process.env.ROAPP_DEBUG_SECRET) return res.sendStatus(403);
  cachedCarFields = null;
  const f = await getCarFieldIds();
  res.json({ chosen: { brand: f.brand, model: f.model, year: f.year, yearType: f.yearType }, fields: f.list });
});

// Перевірка: /api/campaigns?secret=ROAPP_DEBUG_SECRET — які рекламні кампанії бачить бот
app.get("/api/campaigns", async (req, res) => {
  if (!process.env.ROAPP_DEBUG_SECRET || req.query.secret !== process.env.ROAPP_DEBUG_SECRET) return res.sendStatus(403);
  cachedCampaigns = null;
  const c = await getAdCampaigns();
  const pick = {};
  for (const src of ["instagram", "telegram", "website"]) {
    const rule = CAMPAIGN_RULES[src];
    pick[src] = process.env[rule.env] ? `ID з Render: ${process.env[rule.env]}` :
      (c.list.find((x) => rule.re.test(String(x.name || x.title || ""))) || "не знайдено");
  }
  res.json({ chosen: pick, campaigns: c.list.map((x) => ({ id: x.id, name: x.name || x.title })), endpoint: c.endpoint, samples: c.samples, tried: c.tried, fields_seen: c.fields_seen });
});

const campaignAlerted = new Set();
const CAMPAIGN_RULES = {
  instagram: { env: "ROAPP_CAMPAIGN_INSTAGRAM", re: /insta|інста|инста/i },
  telegram: { env: "ROAPP_CAMPAIGN_TELEGRAM", re: /telegram|телеграм|тг\b/i },
  website: { env: "ROAPP_CAMPAIGN_WEBSITE", re: /сайт/i },
};
async function campaignIdForSource(source) {
  const rule = CAMPAIGN_RULES[String(source || "").toLowerCase()];
  if (!rule) return null;
  if (process.env[rule.env]) return Number(process.env[rule.env]);
  const { list } = await getAdCampaigns();
  const found = list.find((c) => rule.re.test(String(c.name || c.title || "")));
  if (!found) {
    if ((source === "instagram" || source === "telegram") && !campaignAlerted.has(source)) {
      campaignAlerted.add(source); // попереджаємо один раз, а не на кожне замовлення
      alertAdmin(`У RO App не знайдено рекламну кампанію для джерела "${source}".\nКампанії, які бачить бот: ${list.map((c) => `${c.name} (id ${c.id})`).join(", ") || "жодної"}.\nСтворіть кампанію з назвою "${source === "instagram" ? "Instagram" : "Telegram"}" у RO App або задайте її ID у змінній ${rule.env} у Render.`, "campaign-" + source);
    }
    return null;
  }
  return Number(found.id);
}

// Записи, вже створені ботом у цьому діалозі (userId -> {order_number, day, service, serviceKey})
const completedBookings = new Map();

async function bookSlot(userId, input, source) {
  // Захист від повторного запису: якщо клієнт уже записаний — не створюємо нове замовлення
  // і не перевіряємо «зайнятість» (день зайнятий саме його замовленням).
  const done = completedBookings.get(userId);
  if (done) {
    return {
      ok: true,
      already_booked: true,
      day: done.day,
      service: done.service,
      order_number: done.order_number,
      note: "Клієнт УЖЕ записаний (див. day/order_number). НЕ створюй новий запис і НЕ кажи, що вільних вікон немає. Просто підтвердь існуючий запис. Якщо клієнт хоче перенести дату — запропонуй, щоб менеджер передзвонив і переніс запис.",
    };
  }
  const cache = offeredSlots.get(userId) || {};
  const slot = cache[input.slot_id];
  if (!slot) return { ok: false, error: "Слот не знайдено. Якщо раніше в цьому діалозі ти вже підтвердив клієнту запис (з датою/номером замовлення) — запис ДІЙСНИЙ, повторно не записуй і просто підтвердь його. Інакше — спочатку виклич find_free_slots і запропонуй вікна клієнту." };
  if (!input.name || !input.phone) return { ok: false, error: "Потрібні ім'я і телефон клієнта." };
  if (!isValidPhone(input.phone)) return { ok: false, error: "Номер телефону некоректний. Запис ще НЕ створено. Попроси клієнта перевірити номер і написати його повністю (наприклад, 067 123 45 67), потім знову виклич book_slot." };
  if (!input.brand || !input.model || !input.year) return { ok: false, error: "Потрібні марка, модель і рік випуску авто — запитай у клієнта." };

  // Перевіряємо ще раз, чи вікно досі вільне
  const start = new Date(slot.start);
  const end = new Date(slot.end);
  const bookings = await fetchBusy(new Date(start.getTime() - 31 * 24 * 3600 * 1000), new Date(end.getTime() + 3600 * 1000));
  const svcDef = BOOKING_SERVICES[slot.serviceKey];
  const svcCap = ONLY_FREE_DAYS ? 1 : svcDef.capacity || svcDef.slots.length;
  const sp = kyivParts(start);
  if (isClosedDay(sp.y, sp.m, sp.d)) {
    return { ok: false, error: "Цей день неробочий (свята). Виклич find_free_slots ще раз і запропонуй інші дні." };
  }
  const dS = kyivToDate(sp.y, sp.m, sp.d, WORK_START);
  const dE = kyivToDate(sp.y, sp.m, sp.d, WORK_END);
  const dayJobs = bookings.filter(
    (b) => b.assignees.includes(Number(slot.masterId)) && b.start < dE && (b.end || b.start) > dS
  );
  if (dayJobs.some((b) => b.dayOff)) {
    return { ok: false, error: "У майстра цього дня вихідний. Виклич find_free_slots ще раз і запропонуй інші варіанти." };
  }
  if (dayJobs.length >= svcCap || (!svcDef.capacity && masterBusy(dayJobs, slot.masterId, start, end))) {
    return { ok: false, error: "Це вікно вже зайняли. Виклич find_free_slots ще раз і запропонуй інші варіанти." };
  }

  const svc = BOOKING_SERVICES[slot.serviceKey];

  // 1) Клієнт: шукаємо за телефоном, якщо немає — створюємо
  // Рекламна кампанія = джерело заявки (Instagram / Telegram / Сайт)
  const campaignId = await campaignIdForSource(source);
  const clientId = await findOrCreateClient(input.name, input.phone, campaignId);
  if (clientId === "INVALID_PHONE") {
    return { ok: false, error: "CRM не прийняла номер телефону як некоректний. Запис ще НЕ створено. Попроси клієнта перевірити номер і написати його ще раз повністю (наприклад, 067 123 45 67), потім знову виклич book_slot з тим самим slot_id." };
  }
  if (!clientId) {
    return { ok: false, error: "Запис НЕ створено: не вдалося знайти/створити клієнта в CRM. Не називай клієнту дату як підтверджену. Скажи, що заявку передано менеджеру і він зателефонує, щоб узгодити час." };
  }

  // 2) Тип замовлення
  const orderTypeId = svc.orderTypeId || (await getOrderTypeId(""));
  if (!orderTypeId) {
    return { ok: false, error: "Запис НЕ створено: не знайдено тип замовлення в CRM. Не підтверджуй дату, запропонуй дзвінок менеджера." };
  }

  // 3) Створюємо Замовлення на майстра (як у вашому розкладі: 1 година від початку вікна)
  const orderStart = new Date(slot.start);
  const orderEnd = new Date(orderStart.getTime() + 60 * 60000);
  const body = {
    branch_id: ROAPP_BRANCH_ID,
    order_type_id: orderTypeId,
    client_id: clientId,
    manager_id: svc.manager || ROAPP_MANAGER_ID,
    assignee_id: slot.masterId,
    scheduled_for: isoZ(orderStart),
    scheduled_to: isoZ(orderEnd),
    resource_id: svc.box,
    malfunction: `${svc.crmName || svc.title}. Авто: ${carText(input)}${input.comment ? ". " + crmComment(svc, input.comment) : ""}`.slice(0, 500),
    manager_notes: `Онлайн-запис з чат-бота (${source}). Клієнт: ${input.name}, тел: ${input.phone}.` +
      (input.contact_method ? ` 📞 Зв'язатися: ${input.contact_method}.` : "") +
      (typeof igReturningClients !== "undefined" && igReturningClients.has(userId) ? ` 🔁 Повторне звернення — клієнт уже писав в Instagram ${igReturningClients.get(userId)}.` : ""),
  };
  const cf = await getCarFieldIds();
  const customFields = {};
  customFields[cf.brand] = String(input.brand || "");
  customFields[cf.model] = String(input.model || "");
  if (cf.year && input.year) {
    const y = String(input.year).match(/\d{4}/) ? String(input.year).match(/\d{4}/)[0] : String(input.year);
    customFields[cf.year] = /num|int|float|digit/i.test(cf.yearType || "") ? Number(y) : y;
  }
  body.custom_fields = JSON.stringify(customFields);

  if (campaignId) body.ad_campaign_id = campaignId;

  let r = await roappPost("/orders", body);
  if (r.status >= 400 && body.ad_campaign_id && /campaign/i.test(r.text)) {
    console.warn("RO App не прийняв ad_campaign_id — створюю замовлення без нього");
    delete body.ad_campaign_id;
    r = await roappPost("/orders", body);
  }
  if (r.status >= 400 && /custom_fields/.test(r.text)) {
    // запасний варіант — поля як об'єкт, а не рядок
    r = await roappPost("/orders", { ...body, custom_fields: customFields });
  }
  console.log("RO App створення замовлення:", r.status, r.text.slice(0, 1000), JSON.stringify(body));
  if (r.status >= 400) {
    logEvent("error", userId, "Замовлення не створено: " + r.text.slice(0, 200));
    alertAdmin(`Онлайн-запис НЕ створився в RO App.\nКлієнт: ${input.name}, ${input.phone}\nПослуга: ${svc.crmName || svc.title}\nВідповідь RO App: ${r.text.slice(0, 400)}`, "order-" + input.phone);
  } else {
    logEvent("order", userId, `${input.name}, ${input.phone} — ${svc.crmName || svc.title}, ${slot.start}`);
  }
  if (r.status >= 400) {
    return { ok: false, error: "Запис НЕ створено через помилку CRM. Не називай клієнту дату як підтверджену. Скажи, що заявку передано менеджеру і він зателефонує, щоб узгодити зручний час." };
  }
  delete cache[input.slot_id];

  // Клієнт уже записаний у Замовлення — окреме Звернення не створюємо (щоб не дублювати)
  leadAlreadySent.add(userId);
  cancelPendingLead(userId);

  // Нагадування менеджеру (завдання в RO App через Make)
  let order = {};
  try { order = JSON.parse(r.text); } catch (e) {}
  sendOrderReminder({
    order_id: order.id || null,
    order_number: order.number || "",
    manager_id: body.manager_id,
    manager_name: body.manager_id === MANAGER_ANDRII ? "Андрей П" : "Анастасія Бонка",
    master: MASTERS[slot.masterId],
    service: svc.crmName || svc.title,
    scheduled_for_text: `${dayLabel(orderStart)}, ${orderStart.toLocaleTimeString("uk-UA", { timeZone: "Europe/Kyiv", hour: "2-digit", minute: "2-digit" })}`,
    client_name: input.name,
    client_phone: "+" + normalizePhone(input.phone),
    car: carText(input),
    contact_method: input.contact_method || "",
    source,
  });

  completedBookings.set(userId, { order_number: order.number || "", day: dayLabel(start), service: svc.title, serviceKey: slot.serviceKey });
  return { ok: true, day: dayLabel(start), service: svc.title, order_number: order.number || "" };
}

// Відправляє дані нового онлайн-замовлення в Make (окремий сценарій),
// який створює в RO App завдання-нагадування для менеджера.
const MAKE_ORDER_WEBHOOK_URL = process.env.MAKE_ORDER_WEBHOOK_URL || "";
async function sendOrderReminder(data) {
  // Готові тексти для Завдання в Make — щоб нічого не склеювати формулами
  data.task_title = [data.order_number, data.service].filter(Boolean).join(" · ");
  data.task_description = [
    `Клієнт: ${data.client_name || "—"}`,
    `Телефон: ${data.client_phone || "—"}`,
    data.contact_method ? `Зв'язатися: ${data.contact_method}` : null,
    `Авто: ${data.car || "—"}`,
    `Послуга: ${data.service || "—"}`,
    `Дата: ${data.scheduled_for_text || "—"}`,
    `Майстер: ${data.master || "—"}`,
    `Джерело: ${{ instagram: "Instagram", telegram: "Telegram", website: "Сайт" }[data.source] || data.source || "—"}`,
    data.order_number ? `Замовлення: ${data.order_number}` : null,
  ].filter(Boolean).join("\n");
  if (!MAKE_ORDER_WEBHOOK_URL) {
    console.warn("MAKE_ORDER_WEBHOOK_URL не задано — нагадування менеджеру не відправлено:", data.order_number);
    return;
  }
  try {
    await fetch(MAKE_ORDER_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    console.log("Нагадування менеджеру відправлено в Make:", data.order_number, data.manager_name);
  } catch (err) {
    console.error("Помилка відправки нагадування в Make:", err);
    alertAdmin(`Нагадування менеджеру по замовленню ${data.order_number} не відправлено в Make: ${err}`, "reminder");
  }
}

// ---------- клієнт і тип замовлення для онлайн-запису ----------
const ROAPP_MANAGER_ID = Number(process.env.ROAPP_MANAGER_ID || 302312); // Анастасія Бонка
let cachedOrderTypeId = process.env.ROAPP_ORDER_TYPE_ID ? Number(process.env.ROAPP_ORDER_TYPE_ID) : null;

// Перевірка українського номера (мобільні оператори + міські коди)
const UA_MOBILE_CODES = ["39","50","63","66","67","68","73","77","89","91","92","93","94","95","96","97","98","99"];
function isValidPhone(raw) {
  const d = normalizePhone(raw);
  if (/^(\d)\1+$/.test(d.slice(3))) return false; // 0000000, 1111111...
  if (d.startsWith("380")) {
    if (d.length !== 12) return false;
    const code = d.slice(3, 5);
    return UA_MOBILE_CODES.includes(code) || /^[3-6]/.test(code); // мобільні або міські
  }
  return d.length >= 10 && d.length <= 15; // іноземні номери
}
function normalizePhone(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.length === 10 && d.startsWith("0")) d = "38" + d; // 0671234567 -> 380671234567
  if (d.length === 9) d = "380" + d;
  return d;
}
function listFrom(body) {
  return Array.isArray(body) ? body : (body && (body.data || body.items)) || [];
}
async function findClientByPhone(digits) {
  const r = await roappGet(`/contacts/people?phones=${encodeURIComponent(digits)}`);
  if (r.status !== 200) {
    console.error("RO App пошук клієнта:", r.status, JSON.stringify(r.body).slice(0, 300));
    return null;
  }
  const p = listFrom(r.body)[0];
  return p && p.id ? Number(p.id) : null;
}
async function findOrCreateClient(name, phone, campaignId = null) {
  const digits = normalizePhone(phone);
  let id = await findClientByPhone(digits);
  if (id) return id;
  const parts = String(name || "Клієнт").trim().split(/\s+/);
  const body = {
    first_name: parts[0] || "Клієнт",
    last_name: parts.slice(1).join(" ") || undefined,
    phones: [{ title: "Мобільний", phone: "+" + digits, notify: true, has_viber: false, has_whatsapp: false }],
    notes: "Створено чат-ботом (онлайн-запис)",
  };
  if (campaignId) body.ad_campaign_id = campaignId;
  const r = await roappPost("/contacts/people", body);
  console.log("RO App створення клієнта:", r.status, r.text.slice(0, 500));
  if (r.status === 400 && /phone/i.test(r.text)) return "INVALID_PHONE";
  try {
    const j = JSON.parse(r.text);
    const newId = (j && (j.id || (j.data && j.data.id))) || null;
    if (newId) return Number(newId);
  } catch (e) {}
  // Якщо API не повернуло id — шукаємо ще раз за телефоном
  return await findClientByPhone(digits);
}
// Користувацькі поля замовлення (марка, модель, рік) — ID беремо з RO App
let cachedCarFields = null;
async function getCarFieldIds() {
  if (cachedCarFields) return cachedCarFields;
  // Перевірено на реальному замовленні: f1492402 = Марка, f1492401 = Модель
  const ids = { brand: "f1492402", model: "f1492401", year: null, yearType: "", list: [] };
  if (process.env.ROAPP_FIELD_YEAR) ids.year = String(process.env.ROAPP_FIELD_YEAR).replace(/^f?/, "f");
  try {
    const r = await roappGet("/orders/custom-fields");
    const list = listFrom(r.body);
    console.log("RO App поля замовлення:", JSON.stringify(list.map((f) => ({ id: f.id, name: f.name || f.title }))).slice(0, 800));
    const find = (re) => list.find((f) => re.test(String(f.name || f.title || "").toLowerCase()));
    ids.list = list.map((f) => ({ id: f.id, name: f.name || f.title, type: f.type || f.field_type || "" }));
    const y = list.find((f) => /рік|рiк|год вып|год$|year/i.test(String(f.name || f.title || "")));
    if (y && !ids.year) ids.year = "f" + String(y.id).replace(/^f/, "");
    if (y) ids.yearType = String(y.type || y.field_type || "");
    if (!ids.year) {
      console.warn("RO App: поле «Рік випуску» не знайдено. Поля:", JSON.stringify(ids.list).slice(0, 800));
      alertAdmin("RO App: бот не знайшов поле «Рік випуску» в замовленні — рік не записується. Відкрийте /api/fields?secret=… і надішліть розробнику список полів (або задайте ROAPP_FIELD_YEAR у Render).", "year-field");
    }
  } catch (e) {
    console.error("Не вдалося отримати поля замовлення:", e);
  }
  cachedCarFields = ids;
  return ids;
}

function carText(input) {
  const parts = [input.brand, input.model, input.year].filter(Boolean).join(" ");
  return parts || input.car || "не вказано";
}
let cachedOrderTypes = null;
const normName = (x) => String(x || "").toLowerCase().replace(/[ʼ'`’]/g, "").replace(/\s+/g, " ").trim();
async function getOrderTypeId(typeName) {
  if (!cachedOrderTypes) {
    const r = await roappGet("/orders/types");
    const list = listFrom(r.body);
    console.log("RO App типи замовлень:", JSON.stringify(list.map((t) => ({ id: t.id, name: t.name || t.title }))).slice(0, 800));
    if (list.length) cachedOrderTypes = list;
  }
  const list = cachedOrderTypes || [];
  const want = normName(typeName);
  // Точний збіг назви, потім — часткові збіги (напр. "поклейка плівки" / "плівка")
  let t = list.find((x) => normName(x.name || x.title) === want);
  if (!t) t = list.find((x) => normName(x.name || x.title).includes(want) || want.includes(normName(x.name || x.title)));
  if (!t && want.includes("плів")) t = list.find((x) => normName(x.name || x.title).includes("плів"));
  if (!t) {
    console.warn(`Тип замовлення "${typeName}" не знайдено, використовую запасний`);
    if (cachedOrderTypeId) return cachedOrderTypeId;
    t = list[0];
  }
  return t && t.id ? Number(t.id) : null;
}

const BOOKING_TOOLS = [
  {
    name: "find_free_slots",
    description:
      "Знаходить вільні вікна для запису в AvtoFizika на найближчі 2 тижні за графіком записів у CRM. " +
      "Викликай, коли клієнт хоче записатися онлайн. Повертає до 4 варіантів (slot_id, день, час, майстер).",
    input_schema: {
      type: "object",
      properties: {
        service: {
          type: "string",
          enum: Object.keys(BOOKING_SERVICES),
          description: Object.entries(BOOKING_SERVICES).map(([k, v]) => `${k} — ${v.title}`).join("; "),
        },
      },
      required: ["service"],
    },
  },
  {
    name: "book_slot",
    description:
      "Створює замовлення в CRM на обране клієнтом вікно. Викликай ЛИШЕ після того, як клієнт обрав один із запропонованих варіантів і відомі: ім'я, телефон, марка, модель і рік випуску авто (якщо чогось бракує — спершу запитай у клієнта).",
    input_schema: {
      type: "object",
      properties: {
        slot_id: { type: "string", description: "slot_id з результату find_free_slots" },
        name: { type: "string" },
        phone: { type: "string" },
        brand: { type: "string", description: "Марка авто (напр. BMW)" },
        model: { type: "string", description: "Модель авто (напр. X3)" },
        year: { type: "string", description: "Рік випуску авто (напр. 2022)" },
        comment: { type: "string", description: "Коротко суть запиту клієнта" },
        contact_method: { type: "string", description: "Як клієнт хоче, щоб менеджер з ним зв'язався: Дзвінок, Viber, Telegram або Instagram" },
      },
      required: ["slot_id", "name", "phone", "brand", "model", "year"],
    },
  },
];

async function runBookingTool(userId, name, input, source) {
  try {
    if (name === "find_free_slots") {
      const done = completedBookings.get(userId);
      if (done) {
        return {
          already_booked: true,
          booking: done,
          note: "Клієнт УЖЕ записаний у цьому діалозі. Не шукай нові вікна і НЕ кажи, що вільних вікон немає. Нагадай клієнту про його запис. Якщо він хоче перенести дату або записатися ще на іншу послугу — запропонуй, щоб менеджер передзвонив і все узгодив.",
        };
      }
      return await findFreeSlots(userId, input.service);
    }
    if (name === "book_slot") return await bookSlot(userId, input, source);
    return { error: "Невідомий інструмент" };
  } catch (err) {
    console.error(`Помилка інструмента ${name}:`, err);
    logEvent("error", userId, `Інструмент ${name}: ${err}`);
    alertAdmin(`Помилка онлайн-запису (${name}): ${err}`, "tool-" + name);
    return { error: "Система запису тимчасово недоступна, запис НЕ створено. Не підтверджуй клієнту жодну дату — запропонуй зворотний дзвінок менеджера для узгодження часу." };
  }
}

// ===========================================================================
// АГЕНТ-КОНТРОЛЕР
// 1) Миттєві сигнали в Telegram адміністратору при помилках (заявки, записи, API).
// 2) Перевірка техніки щогодини (Anthropic, RO App, Telegram webhook, змінні).
// 3) Щоденний звіт о 19:30 (Київ): статистика + ШІ-розбір якості діалогів.
// Команди адміністратору в Telegram: /status — перевірка зараз, /report — звіт зараз.
// Потрібна змінна ADMIN_CHAT_ID (дізнатися: написати боту /myid).
// ===========================================================================
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID || "";
const REPORT_TIME = process.env.REPORT_TIME || "19:30"; // за Києвом
const REVIEW_MODEL = process.env.REVIEW_MODEL || ANTHROPIC_MODEL;

async function sendTelegram(chatId, text) {
  if (!TELEGRAM_BOT_TOKEN || !chatId) return;
  // Telegram обмежує повідомлення ~4096 символами — ділимо на частини
  const parts = [];
  let rest = String(text || "");
  while (rest.length > 0) {
    parts.push(rest.slice(0, 3900));
    rest = rest.slice(3900);
  }
  for (const part of parts) {
    try {
      await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: part, disable_web_page_preview: true }),
      });
    } catch (err) {
      console.error("Помилка надсилання в Telegram:", err);
    }
  }
}

// Не спамимо: однаковий сигнал не частіше ніж раз на 30 хв
const lastAlerts = new Map();
function alertAdmin(text, key = text) {
  const now = Date.now();
  if (lastAlerts.has(key) && now - lastAlerts.get(key) < 30 * 60 * 1000) return;
  lastAlerts.set(key, now);
  console.warn("[ALERT]", text);
  if (ADMIN_CHAT_ID) sendTelegram(ADMIN_CHAT_ID, "⚠️ AvtoFizika бот\n" + text);
}

// ---------- Перевірка техніки ----------
async function runHealthChecks() {
  const checks = [];
  const add = (name, ok, info = "") => checks.push({ name, ok, info });

  // 1. Змінні оточення
  const envs = ["ANTHROPIC_API_KEY", "TELEGRAM_BOT_TOKEN", "MAKE_WEBHOOK_URL", "ROAPP_API_KEY", "MAKE_ORDER_WEBHOOK_URL", "ADMIN_CHAT_ID"];
  const missing = envs.filter((e) => !process.env[e]);
  add("Змінні Render Environment", missing.length === 0, missing.length ? "не задано: " + missing.join(", ") : "усі на місці");

  // 2. Anthropic API (мінімальний запит)
  try {
    const r = await anthropicFetch({
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: CLASSIFIER_MODEL, max_tokens: 5, messages: [{ role: "user", content: "ok" }] }),
    });
    add("Anthropic API (мозок бота)", r.ok, r.ok ? "працює" : `помилка ${r.status}: ${(await r.text()).slice(0, 150)}`);
  } catch (e) {
    add("Anthropic API (мозок бота)", false, String(e));
  }

  // 3. Telegram webhook
  try {
    const r = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getWebhookInfo`);
    const j = await r.json();
    const w = j.result || {};
    const urlOk = (w.url || "").includes("/webhook/telegram");
    const recentErr = w.last_error_date && Date.now() / 1000 - w.last_error_date < 3600;
    add(
      "Telegram webhook",
      urlOk && !recentErr,
      !urlOk ? "webhook не встановлено!" :
      recentErr ? `остання помилка: ${w.last_error_message}` :
      `ok, у черзі: ${w.pending_update_count || 0}`
    );
  } catch (e) {
    add("Telegram webhook", false, String(e));
  }

  // 3b. Instagram (токен сторінки) — перевіряємо, лише якщо Instagram підключено
  if (process.env.INSTAGRAM_PAGE_ACCESS_TOKEN) {
    try {
      const r = await fetch(`https://graph.facebook.com/v19.0/me?fields=id,name&access_token=${process.env.INSTAGRAM_PAGE_ACCESS_TOKEN}`);
      const j = await r.json();
      add(
        "Instagram (токен сторінки)",
        r.ok && !!j.id,
        r.ok ? `працює (${j.name || j.id})` :
        j.error?.code === 190 ? "токен протермінований — потрібен новий постійний токен" :
        `помилка ${r.status}: ${(j.error?.message || "").slice(0, 120)}`
      );
    } catch (e) {
      add("Instagram (токен сторінки)", false, String(e));
    }
  }

  // 4. RO App API
  if (ROAPP_API_KEY) {
    try {
      const r = await roappGet("/company/locations");
      add("RO App API (CRM)", r.status === 200, r.status === 200 ? "працює" : `помилка ${r.status}`);
    } catch (e) {
      add("RO App API (CRM)", false, String(e));
    }
    // 5. Пошук вільних вікон
    if (BOOKING_ENABLED) {
      try {
        const res = await findFreeSlots("healthcheck", "tail_lights", 1);
        add("Онлайн-запис (пошук вікон)", !res.error, res.error ? res.error : `знайдено вікон: ${res.slots.length}`);
      } catch (e) {
        add("Онлайн-запис (пошук вікон)", false, String(e));
      }
    }
  }
  return checks;
}

function formatHealth(checks) {
  const allOk = checks.every((c) => c.ok);
  return (
    (allOk ? "✅ Усе працює" : "❌ Є проблеми") + "\n\n" +
    checks.map((c) => `${c.ok ? "✅" : "❌"} ${c.name} — ${c.info}`).join("\n")
  );
}

// Самовідновлення: якщо Telegram webhook злетів — встановлюємо його заново
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "https://avtofizika-bot.onrender.com").replace(/\/$/, "");
async function ensureTelegramWebhook() {
  if (!TELEGRAM_BOT_TOKEN) return;
  const want = `${PUBLIC_URL}/webhook/telegram`;
  try {
    const info = await (await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getWebhookInfo`)).json();
    if (!info.ok) {
      console.error("Telegram getWebhookInfo помилка:", JSON.stringify(info));
      alertAdmin("Telegram не приймає токен бота (TELEGRAM_BOT_TOKEN). Можливо, токен змінили в BotFather — оновіть його в Render.", "tg-token");
      return;
    }
    const cur = (info.result && info.result.url) || "";
    if (cur !== want) {
      const r = await (await fetch(
        `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook?url=${encodeURIComponent(want)}`
      )).json();
      console.log("Telegram webhook було:", cur || "(порожньо)", "→ встановлено:", want, JSON.stringify(r));
      alertAdmin(`Telegram webhook був ${cur ? "неправильний" : "не встановлений"} — бот відновив його автоматично (${r.ok ? "успішно" : "помилка: " + r.description}).`, "tg-webhook");
    }
  } catch (err) {
    console.error("Помилка перевірки Telegram webhook:", err);
  }
}
setTimeout(ensureTelegramWebhook, 5000); // при старті сервера

async function periodicHealthCheck() {
  await ensureTelegramWebhook();
  try {
    const checks = await runHealthChecks();
    const bad = checks.filter((c) => !c.ok && c.name !== "Змінні Render Environment");
    if (bad.length) alertAdmin("Перевірка техніки виявила проблеми:\n" + formatHealth(checks), "health");
  } catch (e) {
    console.error("Помилка перевірки техніки:", e);
  }
}

// ---------- Щоденний звіт ----------
let lastReportDate = "";

async function reviewDialogsWithAI(transcripts) {
  if (!transcripts.length) return "Діалогів сьогодні не було.";
  const text = transcripts.join("\n\n=====\n\n").slice(0, 60000);
  try {
    const r = await anthropicFetch({
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: REVIEW_MODEL,
        max_tokens: 1500,
        system:
          "Ти — контролер якості чат-бота автосервісу AvtoFizika (ремонт і тюнінг передніх фар, переробка задніх ліхтарів, Київ; детейлінг зараз НЕ надаємо). " +
          "Прочитай діалоги бота з клієнтами за день і склади короткий звіт для власника українською мовою (без markdown-зірочок). Перевір:\n" +
          "1) Помилки бота: неправильні або вигадані ціни/дати, обіцянки, яких бот не може виконати, дивні чи грубі відповіді.\n" +
          "2) Втрачені клієнти: клієнт цікавився, але не залишив контакт / не записався — чому і що можна покращити.\n" +
          "3) Чи пропонував бот захисну плівку на фари після ремонту фар; чи НЕ пропонував послуги, яких зараз немає (детейлінг, мийка, шумоізоляція, тонування, плівка на кузов).\n" +
          "4) Чи збирав ім'я, телефон, марку/модель/рік перед записом.\n" +
          "5) 1–3 конкретні рекомендації, що змінити в інструкціях бота.\n" +
          "Для кожної проблеми вкажи номер діалогу. Якщо все добре — так і напиши коротко. Максимум 25 рядків.",
        messages: [{ role: "user", content: text }],
      }),
    });
    if (!r.ok) return `Не вдалося зробити ШІ-розбір (помилка ${r.status}).`;
    const j = await r.json();
    return j.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
  } catch (e) {
    return "Не вдалося зробити ШІ-розбір: " + e;
  }
}

async function sendDailyReport(manual = false) {
  ensureDay();
  if (!ADMIN_CHAT_ID) return;
  const users = [...dayLog.users.keys()].filter((u) => u !== "healthcheck");
  const count = (t) => dayLog.events.filter((e) => e.type === t).length;
  const bySource = {};
  users.forEach((u) => {
    const src = u.split(":")[0];
    bySource[src] = (bySource[src] || 0) + 1;
  });

  const transcripts = users.map((u, i) => {
    const hist = getHistory(u)
      .map((m) => `${m.role === "user" ? "Клієнт" : "Бот"}: ${extractPlainText(m.content)}`)
      .join("\n");
    return `Діалог №${i + 1} (${u.split(":")[0]}):\n${hist}`;
  });

  const errors = dayLog.events.filter((e) => e.type === "error");
  const checks = await runHealthChecks();
  const review = await reviewDialogsWithAI(transcripts);

  const report =
    `📊 Звіт AvtoFizika бота за ${dayLog.date}${manual ? " (на запит)" : ""}\n\n` +
    `Діалогів: ${users.length} (${Object.entries(bySource).map(([k, v]) => `${k}: ${v}`).join(", ") || "—"})\n` +
    `Звернень у CRM: ${count("lead")}\n` +
    `Онлайн-записів (замовлень): ${count("order")}\n` +
    `Некоректних номерів: ${count("bad_phone")}\n` +
    `Відмовились після контактів (не відправлено в CRM): ${count("lead_declined")}\n` +
    `Помилок: ${errors.length}` +
    (errors.length ? "\n" + errors.slice(-5).map((e) => "• " + e.detail).join("\n") : "") +
    `\n\n🔧 Техніка:\n${formatHealth(checks)}` +
    `\n\n🧠 Розбір діалогів:\n${review}`;

  await sendTelegram(ADMIN_CHAT_ID, report);
}

// Планувальник: щогодини — перевірка техніки; щодня у REPORT_TIME — звіт.
setInterval(() => {
  const now = new Date();
  const hhmm = now.toLocaleTimeString("uk-UA", { timeZone: "Europe/Kyiv", hour: "2-digit", minute: "2-digit" });
  const today = kyivDateStr(now);
  if (hhmm >= REPORT_TIME && lastReportDate !== today) {
    lastReportDate = today;
    sendDailyReport(false);
  }
}, 5 * 60 * 1000);
setInterval(periodicHealthCheck, 60 * 60 * 1000);

// Сторінка перевірки для "будильника" (UptimeRobot): показує статус техніки
app.get("/api/health", async (req, res) => {
  if (!process.env.ROAPP_DEBUG_SECRET || req.query.secret !== process.env.ROAPP_DEBUG_SECRET) {
    return res.send("ok"); // без пароля — просто "живий"
  }
  const checks = await runHealthChecks();
  res.status(checks.every((c) => c.ok) ? 200 : 500).json(checks);
});

// Якщо сервер перезапустився ввечері після часу звіту — не шлемо порожній звіт одразу
(() => {
  const now = new Date();
  const hhmm = now.toLocaleTimeString("uk-UA", { timeZone: "Europe/Kyiv", hour: "2-digit", minute: "2-digit" });
  if (hhmm >= REPORT_TIME) lastReportDate = kyivDateStr(now);
})();

// ---------------------------------------------------------------------------
// ЮРИДИЧНІ СТОРІНКИ ДЛЯ META (Instagram / Facebook App Review)
// /privacy        — Політика конфіденційності (UA + EN)
// /data-deletion  — Інструкція з видалення даних (UA + EN)
// /terms          — Умови використання (UA + EN)
// Ці посилання вставляються в Meta → Налаштування додатка → Основне.
// ---------------------------------------------------------------------------
const LEGAL_UPDATED = "15.10.2026";
function legalPage(title, body) {
  return `<!doctype html><html lang="uk"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} — AvtoFizika</title>
<style>
body{font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:820px;margin:0 auto;padding:24px 16px 64px;line-height:1.6;color:#1d1d1f;background:#fff}
h1{font-size:28px;margin-bottom:4px}h2{font-size:20px;margin-top:32px}h3{font-size:17px;margin-top:22px}
.muted{color:#6e6e73;font-size:14px}hr{border:0;border-top:1px solid #e5e5ea;margin:40px 0}
a{color:#0a66c2}ul{padding-left:22px}
</style></head><body>${body}</body></html>`;
}
const CONTACTS_UA = `AvtoFizika, м. Київ, проспект Відрадний, 107. Телефон: +38 (067) 802-33-22. Email: <a href="mailto:service@avtofizika.com.ua">service@avtofizika.com.ua</a>. Сайт: <a href="https://avtofizika.com.ua">avtofizika.com.ua</a>`;
const CONTACTS_EN = `AvtoFizika, 107 Vidradnyi Ave, Kyiv, Ukraine. Phone: +38 (067) 802-33-22. Email: <a href="mailto:service@avtofizika.com.ua">service@avtofizika.com.ua</a>. Website: <a href="https://avtofizika.com.ua">avtofizika.com.ua</a>`;

app.get("/privacy", (req, res) => {
  res.send(legalPage("Політика конфіденційності / Privacy Policy", `
<h1>Політика конфіденційності</h1>
<p class="muted">Оновлено: ${LEGAL_UPDATED}</p>
<p>Ця політика пояснює, як AvtoFizika (автосервіс з ремонту та тюнінгу автомобільної оптики й детейлінгу, Київ) обробляє дані, коли ви пишете нам у Instagram Direct, Telegram або в чат на сайті avtofizika.com.ua. На ваші повідомлення відповідає автоматизований чат-асистент на основі штучного інтелекту; за потреби до розмови підключається менеджер.</p>
<h2>Які дані ми отримуємо</h2>
<ul>
<li>Ідентифікатор вашого акаунта в Instagram / Telegram (технічний ID, який надає платформа) та текст повідомлень, які ви нам надсилаєте.</li>
<li>Дані, які ви самі повідомляєте в розмові: ім'я, номер телефону, марка, модель і рік авто, опис проблеми чи бажаної послуги.</li>
</ul>
<p>Ми не запитуємо і не обробляємо паролі, платіжні дані чи інші чутливі дані.</p>
<h2>Для чого ми використовуємо дані</h2>
<ul>
<li>щоб відповісти на ваше запитання, проконсультувати щодо послуг і цін;</li>
<li>щоб записати вас на сервіс або передати заявку менеджеру для зворотного дзвінка;</li>
<li>щоб контролювати якість роботи чат-асистента.</li>
</ul>
<p>Ми не продаємо ваші дані, не використовуємо їх для реклами і не передаємо третім особам для їхнього маркетингу.</p>
<h2>Кому передаються дані (обробники)</h2>
<ul>
<li>Meta Platforms (Instagram) і Telegram — доставка повідомлень;</li>
<li>Anthropic — генерація відповідей чат-асистента (текст розмови обробляється для формування відповіді);</li>
<li>RO App (RemOnline) та Make.com — облік заявок і записів у нашій CRM;</li>
<li>Render — хостинг сервера чат-асистента.</li>
</ul>
<h2>Як довго зберігаються дані</h2>
<p>Історія розмови зберігається на сервері чат-асистента тимчасово (до перезапуску сервера, зазвичай не довше кількох діб). Заявки й записи (ім'я, телефон, авто, суть звернення) зберігаються в CRM стільки, скільки потрібно для надання послуг і гарантійного обслуговування, або до вашого запиту на видалення.</p>
<h2>Ваші права</h2>
<p>Ви можете в будь-який момент попросити надати, виправити або видалити ваші дані. Як це зробити — на сторінці <a href="/data-deletion">Видалення даних</a>.</p>
<h2>Контакти</h2>
<p>${CONTACTS_UA}</p>
<hr>
<h1>Privacy Policy</h1>
<p class="muted">Last updated: ${LEGAL_UPDATED}</p>
<p>This policy explains how AvtoFizika (a car headlight repair, tuning and detailing service in Kyiv, Ukraine) processes data when you message us via Instagram Direct, Telegram or the chat on avtofizika.com.ua. Your messages are answered by an automated AI chat assistant; a human manager joins when needed.</p>
<h2>Data we receive</h2>
<ul>
<li>Your Instagram / Telegram account identifier (the technical ID provided by the platform) and the text of the messages you send us.</li>
<li>Information you choose to share in the conversation: name, phone number, car make, model and year, and a description of the issue or requested service.</li>
</ul>
<p>We do not request or process passwords, payment details or other sensitive data.</p>
<h2>How we use the data</h2>
<ul>
<li>to answer your questions and advise on services and prices;</li>
<li>to book you an appointment or pass your request to a manager for a call back;</li>
<li>to monitor the quality of the chat assistant.</li>
</ul>
<p>We do not sell your data, use it for advertising, or share it with third parties for their marketing.</p>
<h2>Service providers (processors)</h2>
<ul>
<li>Meta Platforms (Instagram) and Telegram — message delivery;</li>
<li>Anthropic — generating the assistant's replies (conversation text is processed to produce a response);</li>
<li>RO App (RemOnline) and Make.com — managing requests and appointments in our CRM;</li>
<li>Render — hosting of the chat assistant server.</li>
</ul>
<h2>Retention</h2>
<p>Conversation history is kept on the assistant server temporarily (until the server restarts, usually no longer than a few days). Requests and appointments (name, phone, car, request details) are kept in our CRM as long as needed to provide the service and warranty support, or until you ask us to delete them.</p>
<h2>Your rights</h2>
<p>You can ask us at any time to access, correct or delete your data. See <a href="/data-deletion">Data Deletion</a> for instructions.</p>
<h2>Contact</h2>
<p>${CONTACTS_EN}</p>
`));
});

app.get("/data-deletion", (req, res) => {
  res.send(legalPage("Видалення даних / Data Deletion", `
<h1>Видалення даних</h1>
<p class="muted">Оновлено: ${LEGAL_UPDATED}</p>
<p>Щоб видалити дані, які ви надали AvtoFizika через Instagram, Telegram або чат на сайті:</p>
<ol>
<li>Напишіть нам на <a href="mailto:service@avtofizika.com.ua">service@avtofizika.com.ua</a> або в Instagram Direct повідомлення «Видаліть мої дані».</li>
<li>Вкажіть ваше ім'я в Instagram (або номер телефону, який ви залишали), щоб ми знайшли ваші записи.</li>
<li>Ми видалимо історію розмови та ваші контактні дані з нашої CRM протягом 30 днів і підтвердимо видалення у відповідь.</li>
</ol>
<p>Також ви можете в будь-який момент видалити переписку зі свого боку в Instagram і відключити доступ додатків у налаштуваннях Instagram / Facebook (Налаштування → Безпека → Додатки та сайти).</p>
<p>${CONTACTS_UA}</p>
<hr>
<h1>Data Deletion Instructions</h1>
<p class="muted">Last updated: ${LEGAL_UPDATED}</p>
<p>To delete the data you provided to AvtoFizika via Instagram, Telegram or our website chat:</p>
<ol>
<li>Email <a href="mailto:service@avtofizika.com.ua">service@avtofizika.com.ua</a> or send us an Instagram Direct message saying "Delete my data".</li>
<li>Include your Instagram username (or the phone number you shared) so we can find your records.</li>
<li>We will delete the conversation history and your contact details from our CRM within 30 days and confirm the deletion in reply.</li>
</ol>
<p>You can also delete the conversation on your side in Instagram at any time and remove app access in your Instagram / Facebook settings (Settings → Security → Apps and websites).</p>
<p>${CONTACTS_EN}</p>
`));
});

app.get("/terms", (req, res) => {
  res.send(legalPage("Умови використання / Terms of Service", `
<h1>Умови використання чат-асистента</h1>
<p class="muted">Оновлено: ${LEGAL_UPDATED}</p>
<p>Чат-асистент AvtoFizika у Instagram, Telegram і на сайті надає довідкову інформацію про послуги та орієнтовні ціни і допомагає записатися на сервіс. Остаточна вартість і терміни робіт визначаються після огляду авто майстром. Відповіді генеруються штучним інтелектом і можуть містити неточності — у разі сумнівів уточнюйте у менеджера за телефоном +38 (067) 802-33-22. Обробка даних — згідно з <a href="/privacy">Політикою конфіденційності</a>.</p>
<hr>
<h1>Chat Assistant Terms of Service</h1>
<p class="muted">Last updated: ${LEGAL_UPDATED}</p>
<p>The AvtoFizika chat assistant on Instagram, Telegram and our website provides general information about our services and estimated prices and helps you book an appointment. Final price and timing are determined after a technician inspects the car. Replies are generated by AI and may contain inaccuracies — if in doubt, please contact a manager at +38 (067) 802-33-22. Data is processed according to our <a href="/privacy">Privacy Policy</a>.</p>
`));
});

app.listen(PORT, () => {
  console.log(`AvtoFizika bot server запущен на порту ${PORT}`);
});
