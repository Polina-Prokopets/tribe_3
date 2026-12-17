// Чтение и проверка файла состояния по КОНТРАКТ.md.
// Модуль без React — его проверяет обычный `node test-state.js`.

// Три статуса из контракта: active — жив, dead — мёртв, unknown — замера нет.
export const STATUSES = ['active', 'dead', 'unknown']

// Проверяет структуру state.json по контракту. Никогда не бросает исключение:
// битый файл возвращает { ok: false, error }, а не падает.
export function validateState(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'файл не является JSON-объектом' }
  }
  if (typeof data.schema_version !== 'number') {
    return { ok: false, error: 'нет поля schema_version (число)' }
  }
  if (typeof data.generated_at !== 'string') {
    return { ok: false, error: 'нет поля generated_at (строка времени)' }
  }
  if (data.source !== 'mocks' && data.source !== 'real') {
    return { ok: false, error: 'поле source должно быть "mocks" или "real"' }
  }
  if (!data.thresholds || typeof data.thresholds.dead_hours !== 'number') {
    return { ok: false, error: 'нет thresholds.dead_hours (число)' }
  }
  if (!Array.isArray(data.hosts)) {
    return { ok: false, error: 'нет списка hosts' }
  }
  if (!Array.isArray(data.nodes)) {
    return { ok: false, error: 'нет списка nodes' }
  }
  for (const host of data.hosts) {
    if (!STATUSES.includes(host.status)) {
      return { ok: false, error: `host "${host.id}": неверный статус "${host.status}"` }
    }
  }
  for (const node of data.nodes) {
    if (!STATUSES.includes(node.status)) {
      return { ok: false, error: `node "${node.id}": неверный статус "${node.status}"` }
    }
  }
  return { ok: true }
}

// Скачивает состояние по URL. Никогда не бросает исключение:
// нет сети / 500 / битый JSON — возвращает { ok: false, error }.
// stale = true — бэкенд пометил ответ заголовком X-State-Stale: база недоступна,
// это последний сохранённый снапшот (дашборд показывает пометку «Данные устарели»).
export async function fetchState(url) {
  try {
    const response = await fetch(url)
    if (!response.ok) {
      return { ok: false, error: `сервер ответил ${response.status}` }
    }
    // Заголовок читаем с оглядкой на заглушки в тестах: там headers может не быть.
    const stale = Boolean(
      response.headers
      && typeof response.headers.get === 'function'
      && response.headers.get('X-State-Stale') === '1'
    )
    const data = await response.json()
    const check = validateState(data)
    return check.ok ? { ok: true, data, stale } : check
  } catch (err) {
    const message = err && err.message ? err.message : String(err)
    return { ok: false, error: `не удалось получить данные: ${message}` }
  }
}

// Сколько элементов в каждом статусе — для сводки вверху экрана.
export function countByStatus(items) {
  const counts = { active: 0, dead: 0, unknown: 0 }
  for (const item of items) {
    if (item && counts[item.status] !== undefined) {
      counts[item.status] += 1
    }
  }
  return counts
}
