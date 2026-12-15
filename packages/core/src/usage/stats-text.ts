import { formatNumber, makeT, type Lang, type Message, type Vars } from '../i18n/index.js'
import type { Badge, FunFact, UsageStats } from './stats.js'

/**
 * Words for the stats views, shared by the CLI's /stats and the desktop's Settings > Stats so both
 * say the same thing in all four languages. Terms follow apps/desktop/src/shared/i18n/GLOSSARY.md.
 */
const en = {
  'stats.title': 'Stats',
  'stats.empty': 'No stats yet. Send a message and come back.',
  'stats.less': 'Less',
  'stats.more': 'More',
  'stats.year': 'Your year',
  'stats.since': 'With Xarı since {date}',
  'stats.streak': 'Current streak',
  'stats.longest': 'Longest streak',
  'stats.days': { one: '{count} day', other: '{count} days' },
  'stats.activeDays': { one: '{count} active day', other: '{count} active days' },
  'stats.keepGoing': 'Keep it going',
  'stats.startOne': 'Use Xarı today to start one',
  'stats.tokens': 'Tokens',
  'stats.tokensValue': '{total} ({input} in · {output} out)',
  'stats.chats': 'Chats',
  'stats.requests': { one: '{count} request', other: '{count} requests' },
  'stats.models': 'Model by model',
  'stats.modelsCount': { one: '{count} model', other: '{count} models' },
  'stats.hours': 'When you work',
  'stats.hoursDesc': 'Requests by hour of day · busiest around {hour}',
  'stats.weekdays': 'Busiest days',
  'stats.weekdaysDesc': 'Requests by weekday · mostly on {day}',
  'stats.busiest': 'Busiest',
  'stats.busiestValue': 'around {hour}, mostly on {day}',
  'stats.badges': 'Badges',
  'stats.funFact': 'Fun fact',
  'stats.funFactOf': 'Fun fact {n} of {count}',
  'stats.another': 'Another one',
  'stats.records': 'Records',
  'stats.bestDay': 'Biggest day',
  'stats.topChat': 'Busiest chat',
  'stats.spent': 'Spent',

  'stats.fact.book': 'Models have written you about {times}× {book}.',
  'stats.fact.bookShare': 'Models have written you {percent}% of {book}.',
  'stats.fact.readingMinutes': { one: 'Reading every reply you got would take about {count} minute.', other: 'Reading every reply you got would take about {count} minutes.' },
  'stats.fact.readingHours': { one: 'Reading every reply you got would take about {count} hour.', other: 'Reading every reply you got would take about {count} hours.' },
  'stats.fact.readRatio': 'For every token a model writes, it reads {ratio}: your code and files going in.',
  'stats.fact.cache': '{percent}% of what models read came from cache, which is cheaper and faster.',
  'stats.fact.steps': "If every token were a step, you'd have walked {km} km.",
  'stats.fact.bestDay': 'Your biggest day was {date}: {tokens} tokens.',
  'stats.fact.favoriteModel': '{model} is your favorite: {percent}% of your requests.',
  'stats.fact.topChat': { one: 'Your busiest chat made {count} request.', other: 'Your busiest chat made {count} requests.' },
  'stats.fact.coffee': { one: "You've spent about {count} cup of coffee on models (at $4 a cup).", other: "You've spent about {count} cups of coffee on models (at $4 a cup)." },

  'stats.badge.nightOwl': 'Night owl',
  'stats.badge.nightOwl.why': '{n}% of requests after midnight',
  'stats.badge.earlyBird': 'Early bird',
  'stats.badge.earlyBird.why': '{n}% of requests before 9 am',
  'stats.badge.nineToFive': '9-to-5',
  'stats.badge.nineToFive.why': '{n}% of requests in working hours',
  'stats.badge.evening': 'Evening coder',
  'stats.badge.evening.why': '{n}% of requests after 6 pm',
  'stats.badge.weekend': 'Weekend warrior',
  'stats.badge.weekend.why': '{n}% of requests on weekends',
  'stats.badge.onFire': 'On fire',
  'stats.badge.onFire.why': 'A {n}-day streak',
  'stats.badge.modelHopper': 'Model hopper',
  'stats.badge.modelHopper.why': '{n} models tried',
  'stats.badge.loyal': 'Loyal',
  'stats.badge.loyal.why': '{n}% of requests on one model',
} satisfies Record<string, Message>

export type StatsKey = keyof typeof en
type Catalog = Record<StatsKey, Message>

const tr: Catalog = {
  'stats.title': 'İstatistikler',
  'stats.empty': 'Henüz istatistik yok. Bir mesaj gönderip tekrar bakın.',
  'stats.less': 'Az',
  'stats.more': 'Çok',
  'stats.year': 'Yılınız',
  'stats.since': '{date} tarihinden beri Xarı ile',
  'stats.streak': 'Güncel seri',
  'stats.longest': 'En uzun seri',
  'stats.days': { one: '{count} gün', other: '{count} gün' },
  'stats.activeDays': { one: '{count} aktif gün', other: '{count} aktif gün' },
  'stats.keepGoing': 'Böyle devam',
  'stats.startOne': 'Başlatmak için bugün Xarı’yı kullanın',
  'stats.tokens': 'Token',
  'stats.tokensValue': '{total} ({input} giriş · {output} çıkış)',
  'stats.chats': 'Sohbetler',
  'stats.requests': { one: '{count} istek', other: '{count} istek' },
  'stats.models': 'Modeller',
  'stats.modelsCount': { one: '{count} model', other: '{count} model' },
  'stats.hours': 'Ne zaman çalışıyorsunuz',
  'stats.hoursDesc': 'Saatlere göre istekler · en yoğun saat {hour} civarı',
  'stats.weekdays': 'En yoğun günler',
  'stats.weekdaysDesc': 'Günlere göre istekler · en çok {day}',
  'stats.busiest': 'En yoğun',
  'stats.busiestValue': '{hour} civarı, en çok {day}',
  'stats.badges': 'Rozetler',
  'stats.funFact': 'İlginç bilgi',
  'stats.funFactOf': 'İlginç bilgi {n} / {count}',
  'stats.another': 'Bir tane daha',
  'stats.records': 'Rekorlar',
  'stats.bestDay': 'En yoğun gün',
  'stats.topChat': 'En yoğun sohbet',
  'stats.spent': 'Harcanan',

  'stats.fact.book': 'Modeller size yaklaşık {times}× {book} kadar yazdı.',
  'stats.fact.bookShare': 'Modeller size {book} kitabının %{percent} kadarını yazdı.',
  'stats.fact.readingMinutes': { one: 'Aldığınız tüm yanıtları okumak yaklaşık {count} dakika sürer.', other: 'Aldığınız tüm yanıtları okumak yaklaşık {count} dakika sürer.' },
  'stats.fact.readingHours': { one: 'Aldığınız tüm yanıtları okumak yaklaşık {count} saat sürer.', other: 'Aldığınız tüm yanıtları okumak yaklaşık {count} saat sürer.' },
  'stats.fact.readRatio': 'Bir model yazdığı her token için {ratio} token okuyor: kodunuz ve dosyalarınız.',
  'stats.fact.cache': 'Modellerin okuduklarının %{percent} kadarı önbellekten geldi; bu daha ucuz ve hızlı.',
  'stats.fact.steps': 'Her token bir adım olsaydı {km} km yürümüş olurdunuz.',
  'stats.fact.bestDay': 'En yoğun gününüz {date}: {tokens} token.',
  'stats.fact.favoriteModel': 'En sevdiğiniz model {model}: isteklerinizin %{percent} kadarı.',
  'stats.fact.topChat': { one: 'En yoğun sohbetiniz {count} istek yaptı.', other: 'En yoğun sohbetiniz {count} istek yaptı.' },
  'stats.fact.coffee': { one: 'Modellere yaklaşık {count} fincan kahve parası harcadınız (fincanı 4 $).', other: 'Modellere yaklaşık {count} fincan kahve parası harcadınız (fincanı 4 $).' },

  'stats.badge.nightOwl': 'Gece kuşu',
  'stats.badge.nightOwl.why': 'İsteklerin %{n} kadarı gece yarısından sonra',
  'stats.badge.earlyBird': 'Erkenci',
  'stats.badge.earlyBird.why': 'İsteklerin %{n} kadarı sabah 9’dan önce',
  'stats.badge.nineToFive': 'Mesai insanı',
  'stats.badge.nineToFive.why': 'İsteklerin %{n} kadarı mesai saatlerinde',
  'stats.badge.evening': 'Akşam kodlayıcısı',
  'stats.badge.evening.why': 'İsteklerin %{n} kadarı akşam 6’dan sonra',
  'stats.badge.weekend': 'Hafta sonu savaşçısı',
  'stats.badge.weekend.why': 'İsteklerin %{n} kadarı hafta sonu',
  'stats.badge.onFire': 'Alev aldı',
  'stats.badge.onFire.why': '{n} günlük seri',
  'stats.badge.modelHopper': 'Model gezgini',
  'stats.badge.modelHopper.why': '{n} model denendi',
  'stats.badge.loyal': 'Sadık',
  'stats.badge.loyal.why': 'İsteklerin %{n} kadarı tek modelde',
}

const az: Catalog = {
  'stats.title': 'Statistika',
  'stats.empty': 'Hələ statistika yoxdur. Mesaj göndərib yenidən baxın.',
  'stats.less': 'Az',
  'stats.more': 'Çox',
  'stats.year': 'Sizin iliniz',
  'stats.since': '{date} tarixindən Xarı ilə',
  'stats.streak': 'Cari seriya',
  'stats.longest': 'Ən uzun seriya',
  'stats.days': { one: '{count} gün', other: '{count} gün' },
  'stats.activeDays': { one: '{count} aktiv gün', other: '{count} aktiv gün' },
  'stats.keepGoing': 'Belə davam edin',
  'stats.startOne': 'Başlamaq üçün bu gün Xarı-dan istifadə edin',
  'stats.tokens': 'Token',
  'stats.tokensValue': '{total} ({input} giriş · {output} çıxış)',
  'stats.chats': 'Söhbətlər',
  'stats.requests': { one: '{count} sorğu', other: '{count} sorğu' },
  'stats.models': 'Modellər',
  'stats.modelsCount': { one: '{count} model', other: '{count} model' },
  'stats.hours': 'Nə vaxt işləyirsiniz',
  'stats.hoursDesc': 'Saatlara görə sorğular · ən çox {hour} radələrində',
  'stats.weekdays': 'Ən sıx günlər',
  'stats.weekdaysDesc': 'Həftənin günlərinə görə sorğular · ən çox {day}',
  'stats.busiest': 'Ən sıx',
  'stats.busiestValue': '{hour} radələrində, ən çox {day}',
  'stats.badges': 'Nişanlar',
  'stats.funFact': 'Maraqlı fakt',
  'stats.funFactOf': 'Maraqlı fakt {n} / {count}',
  'stats.another': 'Daha biri',
  'stats.records': 'Rekordlar',
  'stats.bestDay': 'Ən sıx gün',
  'stats.topChat': 'Ən sıx söhbət',
  'stats.spent': 'Xərclənib',

  'stats.fact.book': 'Modellər sizə təxminən {times}× {book} qədər yazıb.',
  'stats.fact.bookShare': 'Modellər sizə {book} kitabının {percent}%-i qədər yazıb.',
  'stats.fact.readingMinutes': { one: 'Aldığınız bütün cavabları oxumaq təxminən {count} dəqiqə çəkər.', other: 'Aldığınız bütün cavabları oxumaq təxminən {count} dəqiqə çəkər.' },
  'stats.fact.readingHours': { one: 'Aldığınız bütün cavabları oxumaq təxminən {count} saat çəkər.', other: 'Aldığınız bütün cavabları oxumaq təxminən {count} saat çəkər.' },
  'stats.fact.readRatio': 'Model yazdığı hər token üçün {ratio} token oxuyur: kodunuz və fayllarınız.',
  'stats.fact.cache': 'Modellərin oxuduqlarının {percent}%-i keşdən gəlib, bu daha ucuz və sürətlidir.',
  'stats.fact.steps': 'Hər token bir addım olsaydı, {km} km yol getmiş olardınız.',
  'stats.fact.bestDay': 'Ən sıx gününüz {date}: {tokens} token.',
  'stats.fact.favoriteModel': 'Sevimli modeliniz {model}: sorğularınızın {percent}%-i.',
  'stats.fact.topChat': { one: 'Ən sıx söhbətiniz {count} sorğu göndərib.', other: 'Ən sıx söhbətiniz {count} sorğu göndərib.' },
  'stats.fact.coffee': { one: 'Modellərə təxminən {count} fincan qəhvə pulu xərcləmisiniz (fincanı 4 $).', other: 'Modellərə təxminən {count} fincan qəhvə pulu xərcləmisiniz (fincanı 4 $).' },

  'stats.badge.nightOwl': 'Gecə bayquşu',
  'stats.badge.nightOwl.why': 'Sorğuların {n}%-i gecə yarısından sonra',
  'stats.badge.earlyBird': 'Tezdurən',
  'stats.badge.earlyBird.why': 'Sorğuların {n}%-i səhər 9-dan əvvəl',
  'stats.badge.nineToFive': 'İş saatı',
  'stats.badge.nineToFive.why': 'Sorğuların {n}%-i iş saatlarında',
  'stats.badge.evening': 'Axşam kodçusu',
  'stats.badge.evening.why': 'Sorğuların {n}%-i axşam 6-dan sonra',
  'stats.badge.weekend': 'Həftəsonu döyüşçüsü',
  'stats.badge.weekend.why': 'Sorğuların {n}%-i həftəsonu',
  'stats.badge.onFire': 'Alovlu',
  'stats.badge.onFire.why': '{n} günlük seriya',
  'stats.badge.modelHopper': 'Model səyyahı',
  'stats.badge.modelHopper.why': '{n} model sınanıb',
  'stats.badge.loyal': 'Sadiq',
  'stats.badge.loyal.why': 'Sorğuların {n}%-i bir modeldə',
}

const ru: Catalog = {
  'stats.title': 'Статистика',
  'stats.empty': 'Статистики пока нет. Отправьте сообщение и загляните снова.',
  'stats.less': 'Меньше',
  'stats.more': 'Больше',
  'stats.year': 'Ваш год',
  'stats.since': 'Пользуетесь Xarı с {date}',
  'stats.streak': 'Текущая серия',
  'stats.longest': 'Самая длинная серия',
  'stats.days': { one: '{count} день', few: '{count} дня', many: '{count} дней', other: '{count} дня' },
  'stats.activeDays': { one: '{count} активный день', few: '{count} активных дня', many: '{count} активных дней', other: '{count} активного дня' },
  'stats.keepGoing': 'Так держать',
  'stats.startOne': 'Воспользуйтесь Xarı сегодня, чтобы начать серию',
  'stats.tokens': 'Токены',
  'stats.tokensValue': '{total} ({input} на входе · {output} на выходе)',
  'stats.chats': 'Чаты',
  'stats.requests': { one: '{count} запрос', few: '{count} запроса', many: '{count} запросов', other: '{count} запроса' },
  'stats.models': 'По моделям',
  'stats.modelsCount': { one: '{count} модель', few: '{count} модели', many: '{count} моделей', other: '{count} модели' },
  'stats.hours': 'Когда вы работаете',
  'stats.hoursDesc': 'Запросы по часам · чаще всего около {hour}',
  'stats.weekdays': 'Самые активные дни',
  'stats.weekdaysDesc': 'Запросы по дням недели · чаще всего: {day}',
  'stats.busiest': 'Пик',
  'stats.busiestValue': 'около {hour}, чаще всего: {day}',
  'stats.badges': 'Значки',
  'stats.funFact': 'Интересный факт',
  'stats.funFactOf': 'Интересный факт {n} из {count}',
  'stats.another': 'Ещё один',
  'stats.records': 'Рекорды',
  'stats.bestDay': 'Самый активный день',
  'stats.topChat': 'Самый активный чат',
  'stats.spent': 'Потрачено',

  'stats.fact.book': 'Модели написали вам примерно {times}× «{book}».',
  'stats.fact.bookShare': 'Модели написали вам {percent}% книги «{book}».',
  'stats.fact.readingMinutes': { one: 'Чтобы прочитать все ответы, понадобится около {count} минуты.', few: 'Чтобы прочитать все ответы, понадобится около {count} минут.', many: 'Чтобы прочитать все ответы, понадобится около {count} минут.', other: 'Чтобы прочитать все ответы, понадобится около {count} минуты.' },
  'stats.fact.readingHours': { one: 'Чтобы прочитать все ответы, понадобится около {count} часа.', few: 'Чтобы прочитать все ответы, понадобится около {count} часов.', many: 'Чтобы прочитать все ответы, понадобится около {count} часов.', other: 'Чтобы прочитать все ответы, понадобится около {count} часа.' },
  'stats.fact.readRatio': 'На каждый токен, который пишет модель, она читает {ratio}: ваш код и файлы.',
  'stats.fact.cache': '{percent}% прочитанного моделями пришло из кеша: так дешевле и быстрее.',
  'stats.fact.steps': 'Если бы каждый токен был шагом, вы прошли бы {km} км.',
  'stats.fact.bestDay': 'Ваш самый активный день: {date}, {tokens} токенов.',
  'stats.fact.favoriteModel': 'Ваша любимая модель — {model}: {percent}% запросов.',
  'stats.fact.topChat': { one: 'Ваш самый активный чат сделал {count} запрос.', few: 'Ваш самый активный чат сделал {count} запроса.', many: 'Ваш самый активный чат сделал {count} запросов.', other: 'Ваш самый активный чат сделал {count} запроса.' },
  'stats.fact.coffee': { one: 'На модели вы потратили примерно {count} чашку кофе (по 4 $ за чашку).', few: 'На модели вы потратили примерно {count} чашки кофе (по 4 $ за чашку).', many: 'На модели вы потратили примерно {count} чашек кофе (по 4 $ за чашку).', other: 'На модели вы потратили примерно {count} чашки кофе (по 4 $ за чашку).' },

  'stats.badge.nightOwl': 'Сова',
  'stats.badge.nightOwl.why': '{n}% запросов после полуночи',
  'stats.badge.earlyBird': 'Жаворонок',
  'stats.badge.earlyBird.why': '{n}% запросов до 9 утра',
  'stats.badge.nineToFive': 'С девяти до шести',
  'stats.badge.nineToFive.why': '{n}% запросов в рабочее время',
  'stats.badge.evening': 'Вечерний кодер',
  'stats.badge.evening.why': '{n}% запросов после 18:00',
  'stats.badge.weekend': 'Воин выходного дня',
  'stats.badge.weekend.why': '{n}% запросов в выходные',
  'stats.badge.onFire': 'В ударе',
  'stats.badge.onFire.why': 'Серия из {n} дней',
  'stats.badge.modelHopper': 'Любитель моделей',
  'stats.badge.modelHopper.why': 'Опробовано моделей: {n}',
  'stats.badge.loyal': 'Верность',
  'stats.badge.loyal.why': '{n}% запросов к одной модели',
}

export const STATS_CATALOGS: Record<Lang, Catalog> = { en, tr, az, ru }

export type StatsT = (key: StatsKey, vars?: Vars) => string

export function statsT(lang: Lang): StatsT {
  return makeT<StatsKey>(lang, STATS_CATALOGS)
}

/** A day key (YYYY-MM-DD) as a local date: "15 Dec 2026" / "15 дек. 2026 г.". */
export function statsDate(lang: Lang, day: string, opts: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' }): string {
  return new Date(day + 'T12:00').toLocaleDateString(lang, opts)
}

export function hourName(lang: Lang, h: number): string {
  return new Date(2000, 0, 1, h).toLocaleTimeString(lang, { hour: 'numeric', minute: '2-digit' })
}

/** Monday = 0. Plural ("Tuesdays") isn't something Intl gives, so this is the plain day name. */
export function weekdayName(lang: Lang, i: number, width: 'long' | 'short' = 'long'): string {
  return new Date(2024, 0, 1 + i).toLocaleDateString(lang, { weekday: width }) // 2024-01-01 was a Monday
}

export function factText(lang: Lang, f: FunFact, t: StatsT = statsT(lang)): string {
  const n = (x: number) => formatNumber(lang, x)
  switch (f.id) {
    case 'book':
      return t('stats.fact.book', { times: n(f.times), book: f.book })
    case 'bookShare':
      return t('stats.fact.bookShare', { percent: f.percent, book: f.book })
    case 'reading':
      return f.minutes >= 120
        ? t('stats.fact.readingHours', { count: Math.round(f.minutes / 60) })
        : t('stats.fact.readingMinutes', { count: f.minutes })
    case 'readRatio':
      return t('stats.fact.readRatio', { ratio: n(f.ratio) })
    case 'cache':
      return t('stats.fact.cache', { percent: f.percent })
    case 'steps':
      return t('stats.fact.steps', { km: n(f.km) })
    case 'bestDay':
      return t('stats.fact.bestDay', { date: statsDate(lang, f.day, { day: 'numeric', month: 'long', year: 'numeric' }), tokens: n(f.tokens) })
    case 'favoriteModel':
      return t('stats.fact.favoriteModel', { model: f.model, percent: f.percent })
    case 'topChat':
      return t('stats.fact.topChat', { count: f.requests })
    case 'coffee':
      return t('stats.fact.coffee', { count: f.cups })
  }
}

export function badgeText(lang: Lang, b: Badge, t: StatsT = statsT(lang)): { emoji: string; name: string; why: string } {
  return { emoji: b.emoji, name: t(`stats.badge.${b.id}` as StatsKey), why: t(`stats.badge.${b.id}.why` as StatsKey, { n: b.n }) }
}

/** Busiest hour and weekday (Monday = 0), or null with no requests. */
export function busiest(s: UsageStats): { hour: number; weekday: number } | null {
  if (!s.totals.requests) return null
  return { hour: s.hours.indexOf(Math.max(...s.hours)), weekday: s.weekdays.indexOf(Math.max(...s.weekdays)) }
}
