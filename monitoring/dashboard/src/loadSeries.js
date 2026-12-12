// Подготовка данных для вкладки «Нагрузка» (чистые функции, без React).
// Проверяет обычный `node test-load-series.js` — по образцу state.js / test-state.js.

// Точка из GET /api/hosts/{id}/metrics: { measured_at: 'YYYY-MM-DDTHH:MM:SS',
// cpu: число|null, ram: число|null }. cpu/ram бывают null — их на график не берём.

// Отбирает точки одного поля (cpu|ram): пропускает null и не-числа, сортирует
// по времени от старых к новым. Возвращает [{ x, y }], x — время в мс (Date.parse).
export function buildSeries(points, field) {
  const out = []
  for (const p of points || []) {
    if (!p) continue
    const y = p[field]
    if (typeof y !== 'number' || Number.isNaN(y)) continue
    const x = Date.parse(p.measured_at)
    if (Number.isNaN(x)) continue
    out.push({ x, y })
  }
  out.sort((a, b) => a.x - b.x)
  return out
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
