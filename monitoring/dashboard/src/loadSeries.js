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
