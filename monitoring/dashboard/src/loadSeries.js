// Подготовка данных для вкладки «Нагрузка» (чистые функции, без React).
// Проверяет обычный `node test-load-series.js` — по образцу state.js / test-state.js.

// Точка из GET /api/hosts/{id}/metrics: { measured_at: 'YYYY-MM-DDTHH:MM:SS',
// cpu: число|null, ram: число|null }. cpu/ram бывают null — их на график не берём.

// Читает метку времени из контракта в миллисекунды UTC.
// По КОНТРАКТу метка идёт без зоны: «2026-12-13T10:00:00» — это UTC, а Date.parse
// без суффикса разберёт её как местное время браузера. Поэтому 'Z' дописываем сами,
// но только если зоны в строке ещё нет: со строкой «…Z» или «…+03:00» добавленный
// второй суффикс даёт NaN — точка молча выпала бы из графика.
// Мусор и не-строки возвращают NaN, вызывающий код сам решает, что с этим делать.
export function parseContractTime(value) {
  if (typeof value !== 'string' || value === '') return NaN
  // Зона уже указана: буква Z или смещение вида +03:00 / -0300 в конце строки.
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(value)
  return Date.parse(hasZone ? value : value + 'Z')
}

// Отбирает точки одного поля (cpu|ram): пропускает null и не-числа, сортирует
// по времени от старых к новым. Возвращает [{ x, y }], x — время в мс (Date.parse).
export function buildSeries(points, field) {
  const out = []
  for (const p of points || []) {
    if (!p) continue
    const y = p[field]
    if (typeof y !== 'number' || Number.isNaN(y)) continue
    // Время из контракта — UTC без зоны; parseContractTime разбирает его верно
    // и не спотыкается, если зона в строке всё же появится.
    const x = parseContractTime(p.measured_at)
    if (Number.isNaN(x)) continue
    out.push({ x, y })
  }
  out.sort((a, b) => a.x - b.x)
  return out
}

// Подписи оси времени графика: начало, середина по времени и конец.
// Для одной точки — одна подпись, для двух — начало и конец: иначе середина
// совпала бы с началом и в разметке появились бы два одинаковых ключа (React
// ругался бы на duplicate keys, а подписи наложились бы друг на друга).
export function axisTicks(series) {
  if (!Array.isArray(series) || series.length === 0) return []
  const first = series[0].x
  const last = series[series.length - 1].x
  if (series.length === 1 || first === last) return [first]
  if (series.length === 2) return [first, last]
  return [first, (first + last) / 2, last]
}

// Проверяет ответ API: { host_id: string, points: array }. Никогда не бросает
// исключение — битый ответ возвращает { ok: false, error }, а не падает.
export function validateMetrics(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'ответ не является JSON-объектом' }
  }
  if (typeof data.host_id !== 'string') {
    return { ok: false, error: 'нет поля host_id (строка)' }
  }
  if (!Array.isArray(data.points)) {
    return { ok: false, error: 'нет списка points' }
  }
  return { ok: true }
}

// Скачивает историю замеров по URL. Никогда не бросает исключение — как
// fetchState в state.js: нет сети / 500 / битый JSON → { ok: false, error }.
export async function fetchHostMetrics(url) {
  try {
    const response = await fetch(url)
    if (!response.ok) {
      return { ok: false, error: `сервер ответил ${response.status}` }
    }
    const data = await response.json()
    const check = validateMetrics(data)
    return check.ok ? { ok: true, data } : check
  } catch (err) {
    const message = err && err.message ? err.message : String(err)
    return { ok: false, error: `не удалось получить замеры: ${message}` }
  }
}

// Короткое время для подписи на оси графика: «10:00» или «10:00:05».
export function fmtAxisTime(ms) {
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return ss === '00' ? `${hh}:${mm}` : `${hh}:${mm}:${ss}`
}

// Сколько последних замеров просит вкладка «Нагрузка». Совпадает с потолком
// API (METRICS_MAX_LIMIT в backend/main.py): при реальном цикле сборщика ~8 с
// это ~4,5 часа истории — вся смена/демо на одном графике. Раньше вкладка
// просила умолчание API (60 точек ≈ 8 минут), и график выглядел «замершим».
export const METRICS_LIMIT = 2000

// После скольких секунд тишины сборщика говорим «данные устарели». Цикл
// сборщика по умолчанию 5 с; минута — это уже десяток пропущенных циклов.
export const STALE_AFTER_SEC = 60

// Время самого свежего замера в points (мс UTC) или NaN, если точек нет.
export function lastMeasurementMs(points) {
  let last = NaN
  for (const p of points || []) {
    if (!p) continue
    const ms = parseContractTime(p.measured_at)
    if (Number.isNaN(ms)) continue
    if (Number.isNaN(last) || ms > last) last = ms
  }
  return last
}

// Возраст последнего замера в секундах (0 — только что); нет точек — NaN.
// nowMs передаётся в тестах, в приложении берётся текущее время.
export function lastMeasurementAgeSec(points, nowMs = Date.now()) {
  const last = lastMeasurementMs(points)
  if (Number.isNaN(last)) return NaN
  return Math.max(0, Math.round((nowMs - last) / 1000))
}

// Возраст замера словами: «5 с назад», «2 мин назад», «1 ч 5 мин назад».
export function fmtAge(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '—'
  if (sec < 60) return `${sec} с назад`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} мин назад`
  const hours = Math.floor(min / 60)
  const rest = min % 60
  return rest ? `${hours} ч ${rest} мин назад` : `${hours} ч назад`
}

// Склонение слова «замер» по числу: 1 замер, 2 замера, 5 замеров.
export function pluralMeasurements(n) {
  const mod10 = n % 10
  const mod100 = n % 100
  if (mod10 === 1 && mod100 !== 11) return 'замер'
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'замера'
  return 'замеров'
}

// Границы окна графика по точкам: { first, last, count } в мс UTC или null.
// Подпись «11:46–12:48 · 465 замеров» собирает компонент — он же форматирует
// время в пояс зрителя; здесь только числа, поэтому тест не зависит от пояса.
export function windowBounds(points) {
  let first = NaN
  let last = NaN
  let count = 0
  for (const p of points || []) {
    if (!p) continue
    const ms = parseContractTime(p.measured_at)
    if (Number.isNaN(ms)) continue
    count += 1
    if (Number.isNaN(first) || ms < first) first = ms
    if (Number.isNaN(last) || ms > last) last = ms
  }
  return count === 0 ? null : { first, last, count }
}

// Полное местное время для шапки «Обновлено»: та же разборка «UTC → местное
// время зрителя», что и у оси графика, но с датой («2026-12-13 15:00:00»).
// Битое время и не-строки возвращаем как есть — шапка не должна падать на мусоре.
export function fmtLocalTime(iso) {
  const ms = parseContractTime(iso)
  if (Number.isNaN(ms)) return iso
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
