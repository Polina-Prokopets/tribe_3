// Тест подготовки точек для графиков вкладки «Нагрузка».
// Запуск: node test-load-series.js
import {
  axisTicks, buildSeries, validateMetrics, fmtLocalTime, parseContractTime,
  METRICS_LIMIT, lastMeasurementAgeSec, fmtAge, pluralMeasurements, windowBounds,
} from './src/loadSeries.js'

let failed = 0
function check(name, ok) {
  console.log(`${ok ? 'ok   ' : 'FAIL '} - ${name}`)
  if (!ok) failed += 1
}

// 1. null и не-числа пропускаются, значения остаются в порядке времени.
const points = [
  { measured_at: '2026-12-13T10:00:00', cpu: 38, ram: 55 },
  { measured_at: '2026-12-13T10:00:05', cpu: null, ram: 56 },
  { measured_at: '2026-12-13T10:00:10', cpu: 40, ram: 57 },
  { measured_at: '2026-12-13T10:00:15', cpu: 'x', ram: 58 },
]
const cpu = buildSeries(points, 'cpu')
check('cpu: null и не-число пропущены', cpu.length === 2)
check('cpu: значения в хронологическом порядке', cpu[0].y === 38 && cpu[1].y === 40)

const ram = buildSeries(points, 'ram')
check('ram: все числовые точки на месте', ram.length === 4)

// 2. Перепутанный порядок точек сортируется от старых к новым.
const mixed = buildSeries([
  { measured_at: '2026-12-13T10:00:10', cpu: 40 },
  { measured_at: '2026-12-13T10:00:00', cpu: 38 },
], 'cpu')
check('точки сортируются по времени', mixed[0].y === 38 && mixed[1].y === 40)

// 3. Пустой список и отсутствующее поле дают пустую серию, а не падение.
check('пустой список → пустая серия', buildSeries([], 'cpu').length === 0)
check('битое время точки пропускается',
  buildSeries([{ measured_at: 'не время', cpu: 10 }], 'cpu').length === 0)

// 4. Проверка ответа API: валидный проходит, битый даёт ошибку, а не падает.
check('валидный ответ проходит проверку', validateMetrics({ host_id: 's1', points: [] }).ok)
check('null → ошибка', !validateMetrics(null).ok)
check('нет points → ошибка', !validateMetrics({ host_id: 's1' }).ok)
check('host_id не строка → ошибка', !validateMetrics({ host_id: 1, points: [] }).ok)

// 5. measured_at без 'Z' разбирается как UTC, а не как местное время зрителя.
//    По контракту строка «2026-12-13T10:00:00» — это UTC, поэтому её значение
//    в мс должно совпадать с разбором той же строки с суффиксом 'Z'. Иначе
//    подписи времени на оси сместятся на часовой пояс зрителя.
const utcSeries = buildSeries([{ measured_at: '2026-12-13T10:00:00', cpu: 38 }], 'cpu')
check('measured_at разбирается как UTC (без смещения зоны)',
  utcSeries.length === 1 && utcSeries[0].x === Date.parse('2026-12-13T10:00:00Z'))

// 6. Шапка «Обновлено»: битое время не роняет приложение, показывается как есть.
check('fmtLocalTime: битое время возвращается как есть', fmtLocalTime('не время') === 'не время')

// 7. Строка со зоной разбирается без добавленного второго суффикса: «…Z» и «…+03:00»
//    дают то же местное время, что и та же метка без зоны, а не NaN и не сырую строку.
check('строка с суффиксом Z не ломает fmtLocalTime',
  fmtLocalTime('2026-12-13T10:00:00Z') === fmtLocalTime('2026-12-13T10:00:00'))
check('строка со смещением +03:00 не ломает fmtLocalTime',
  !Number.isNaN(parseContractTime('2026-12-13T13:00:00+03:00')))
check('точка со смещением в строке не выпадает из графика',
  buildSeries([{ measured_at: '2026-12-13T13:00:00+03:00', cpu: 20 }], 'cpu').length === 1)
check('не-строка и пустая строка → NaN, без падения',
  Number.isNaN(parseContractTime(123)) && Number.isNaN(parseContractTime('')))

// 8. Подписи оси времени (axisTicks): без дублей на одной-двух точках.
//    Раньше середина бралась по номеру точки, и при двух замерах совпадала с
//    началом: React ругался на одинаковые ключи, а подписи накладывались.
const two = buildSeries([
  { measured_at: '2026-12-13T10:00:00', cpu: 38 },
  { measured_at: '2026-12-13T10:00:05', cpu: 40 },
], 'cpu')
const twoTicks = axisTicks(two)
check('две точки: подписи не повторяются', twoTicks.length === 2 && twoTicks[0] < twoTicks[1])
const oneTicks = axisTicks(utcSeries)
check('одна точка: одна подпись', oneTicks.length === 1 && oneTicks[0] === utcSeries[0].x)
const threeTicks = axisTicks(ram)
check('середина — по времени, а не по номеру точки',
  threeTicks.length === 3 && threeTicks[1] === (threeTicks[0] + threeTicks[2]) / 2)
check('пустая серия → нет подписей', axisTicks([]).length === 0)

// 9. Окно графика и свежесть последнего замера (вкладка «Нагрузка»).
//    Вкладка просит 2000 точек — потолок API; при цикле 8 с это ~4,5 ч.
check('METRICS_LIMIT совпадает с потолком API (2000 точек)', METRICS_LIMIT === 2000)

const windowPoints = [
  { measured_at: '2026-12-13T10:00:00', cpu: 1 },
  { measured_at: '2026-12-13T10:20:00', cpu: 2 },
]
check('возраст последнего замера считается от самой свежей точки',
  lastMeasurementAgeSec(windowPoints, parseContractTime('2026-12-13T10:20:45')) === 45)
check('нет замеров → возраст NaN', Number.isNaN(lastMeasurementAgeSec([], Date.now())))
check('возраст замера словами: секунды, минуты, часы',
  fmtAge(3) === '3 с назад' &&
  fmtAge(60) === '1 мин назад' &&
  fmtAge(3900) === '1 ч 5 мин назад' &&
  fmtAge(7200) === '2 ч назад')
check('fmtAge: мусор и отрицательное → «—»', fmtAge(NaN) === '—' && fmtAge(-5) === '—')
check('склонение: 1 замер, 2 замера, 5 замеров, 11 замеров, 21 замер',
  pluralMeasurements(1) === 'замер' &&
  pluralMeasurements(2) === 'замера' &&
  pluralMeasurements(5) === 'замеров' &&
  pluralMeasurements(11) === 'замеров' &&
  pluralMeasurements(21) === 'замер')

const wb = windowBounds(windowPoints)
check('окно графика: границы и число точек',
  wb !== null &&
  wb.first === parseContractTime('2026-12-13T10:00:00') &&
  wb.last === parseContractTime('2026-12-13T10:20:00') &&
  wb.count === 2)
check('окно пустой истории → null', windowBounds([]) === null)
check('битые точки в окно не считаются',
  windowBounds([{ measured_at: 'не время', cpu: 1 }, { measured_at: '2026-12-13T10:00:00', cpu: 2 }]).count === 1)

if (failed > 0) {
  console.log(`\n${failed} проверок не прошло`)
  process.exit(1)
}
console.log('\nвсе проверки прошли')
