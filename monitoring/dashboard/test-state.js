// Минимальный автотест дашборда: файл состояния валиден по КОНТРАКТ.md,
// битый файл даёт понятную ошибку, а не роняет программу.
// Запуск: node test-state.js
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { validateState, countByStatus, fetchState } from './src/state.js'

let failed = 0
function check(name, ok) {
  console.log(`${ok ? 'ok   ' : 'FAIL '} - ${name}`)
  if (!ok) failed += 1
}

// Путь к тестовому файлу считаем от расположения скрипта, а не от текущей папки.
const here = dirname(fileURLToPath(import.meta.url))
const mockPath = join(here, '..', 'mocks', 'mock_state.json')

// 1. Валидный мок проходит проверку по контракту.
const good = JSON.parse(readFileSync(mockPath, 'utf8'))
check('валидный mock_state.json проходит проверку', validateState(good).ok)

// 2. Статусы в моке считаются (есть и активные, и мёртвые узлы).
const counts = countByStatus(good.nodes)
check('в моке есть активные узлы', counts.active > 0)
check('в моке есть мёртвые узлы', counts.dead > 0)

// 3. Битый файл даёт понятную ошибку, а не падение.
check('null → ошибка', !validateState(null).ok)
check('строка вместо объекта → ошибка', !validateState('привет').ok)
check('нет hosts → ошибка', !validateState({
  schema_version: 1, generated_at: '', source: 'mocks',
  thresholds: { dead_hours: 24 }, nodes: [],
}).ok)
check('неверный статус узла → ошибка', !validateState({
  schema_version: 1, generated_at: '', source: 'mocks',
  thresholds: { dead_hours: 24 }, hosts: [],
  nodes: [{ id: 'x', status: 'broken' }],
}).ok)

// 4. fetchState читает пометку «данные устарели» из заголовка X-State-Stale
// (бэкенд ставит его, когда база недоступна и отдаётся последний снапшот).
function fakeResponse(headers) {
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => (Object.prototype.hasOwnProperty.call(headers, name) ? headers[name] : null) },
    json: async () => good,
  }
}
const realFetch = globalThis.fetch
try {
  globalThis.fetch = async () => fakeResponse({ 'X-State-Stale': '1' })
  const stale = await fetchState('/api/state')
  check('fetchState: X-State-Stale: 1 → stale=true и данные на месте',
    stale.ok && stale.stale === true && stale.data === good)

  globalThis.fetch = async () => fakeResponse({})
  const fresh = await fetchState('/api/state')
  check('fetchState: без заголовка → stale=false', fresh.ok && fresh.stale === false)
} finally {
  globalThis.fetch = realFetch
}

if (failed > 0) {
  console.log(`\n${failed} проверок не прошло`)
  process.exit(1)
}
console.log('\nвсе проверки прошли')
