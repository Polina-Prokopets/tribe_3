import { useCallback, useEffect, useRef, useState } from 'react'
import {
  axisTicks, fetchHostMetrics, buildSeries, fmtAxisTime,
  METRICS_LIMIT, STALE_AFTER_SEC,
  lastMeasurementAgeSec, fmtAge, pluralMeasurements, windowBounds,
} from '../loadSeries.js'

// Как часто перечитывать историю замеров (мс).
const REFRESH_MS = 15000

// Один график: линия по точкам серии, ось времени и текущее значение в %.
// series — [{ x, y }], x — время в мс, y — значение 0..100 (подготовлено buildSeries).
// color — строка вида 'var(--cpu)', чтобы цвет брался из переменной темы.
function LineChart({ title, series, color }) {
  const W = 640
  const H = 200
  const PAD = { top: 18, right: 14, bottom: 30, left: 40 }

  if (!series.length) {
    return (
      <div className="chart-card">
        <div className="chart-head">
          <span className="chart-title">{title}</span>
        </div>
        <p className="chart-empty">замеров пока нет</p>
      </div>
    )
  }

  const first = series[0]
  const last = series[series.length - 1]
  const span = last.x - first.x || 1
  const innerW = W - PAD.left - PAD.right
  const innerH = H - PAD.top - PAD.bottom

  // Перевод значения в координаты SVG: время — по X, проценты — по Y.
  const xPx = (x) => PAD.left + ((x - first.x) / span) * innerW
  const yPx = (y) => PAD.top + (1 - y / 100) * innerH

  const line = series
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${xPx(p.x).toFixed(1)},${yPx(p.y).toFixed(1)}`)
    .join(' ')

  // Подписи оси времени: начало, середина по времени и конец (axisTicks
  // не даёт дублей на одной-двух точках — см. loadSeries.js).
  const timeTicks = axisTicks(series)
  const yTicks = [0, 50, 100]

  return (
    <div className="chart-card">
      <div className="chart-head">
        <span className="chart-title">{title}</span>
        <span className="chart-current" style={{ color }}>{last.y}%</span>
      </div>
      <svg className="chart-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`График ${title}`}>
        {yTicks.map((t) => (
          <g key={`y${t}`}>
            <line className="chart-grid" x1={PAD.left} x2={W - PAD.right} y1={yPx(t)} y2={yPx(t)} />
            <text className="chart-axis" x={PAD.left - 6} y={yPx(t) + 4} textAnchor="end">{t}</text>
          </g>
        ))}
        {timeTicks.map((t, i) => (
          <text key={`x${i}`} className="chart-axis" x={xPx(t)} y={H - 8} textAnchor="middle">{fmtAxisTime(t)}</text>
        ))}
        {/* Линия — это path, а не polyline: строка собрана с командами M/L,
            а polyline понимает только пары координат и такой атрибут молча
            выбрасывает (линия не рисовалась, оставалась одна точка). */}
        <path className="chart-line" d={line} style={{ stroke: color }} />
        <circle cx={xPx(last.x)} cy={yPx(last.y)} r="3.5" style={{ fill: color }} />
      </svg>
    </div>
  )
}

// Вкладка «Нагрузка»: выбор сервера и два графика (CPU, RAM) по истории замеров.
// Список серверов приходит пропсом из общего состояния; замеры компонент тянет
// сам с /api/hosts/{id}/metrics по таймеру и кнопке «Обновить».
export default function LoadTab({ hosts, refreshTick = 0 }) {
  const [hostId, setHostId] = useState(hosts[0] ? hosts[0].id : '')
  const [metrics, setMetrics] = useState({ loading: true, data: null, error: null })
  // Идёт ли сейчас ручной запрос по кнопке «Обновить»: она показывает
  // «Обновляю…» и не принимает повторные клики. Автотаймер и кнопка в шапке
  // этот флаг не поднимают — иначе надпись мигала бы каждые 15 секунд и
  // кнопка «дёргалась» бы на каждом автообновлении.
  const [busy, setBusy] = useState(false)
  // Номер запроса: ответ, пришедший после переключения сервера или после более
  // свежего запроса, отбрасываем — иначе на графике остались бы чужие данные.
  const requestSeq = useRef(0)

  const load = useCallback(async () => {
    if (!hostId) return
    const seq = ++requestSeq.current
    // limit=2000 — просим столько замеров, сколько разрешает API (~4,5 ч при
    // цикле 8 с), а не умолчание 60 точек (~8 минут, как было раньше).
    const res = await fetchHostMetrics(
      `/api/hosts/${encodeURIComponent(hostId)}/metrics?limit=${METRICS_LIMIT}`
    )
    if (seq !== requestSeq.current) return
    setBusy(false)
    setMetrics(res.ok
      ? { loading: false, data: res.data, error: null }
      : { loading: false, data: null, error: res.error })
  }, [hostId])

  // Клик по локальной кнопке: «Обновляю…» показываем только на ручной запрос.
  const refreshByClick = () => {
    setBusy(true)
    load()
  }

  useEffect(() => {
    if (!hostId) {
      requestSeq.current += 1
      setBusy(false)
      setMetrics({ loading: false, data: null, error: null })
      return
    }
    // Ответы прошлого сервера больше не нужны: их номер станет старым.
    requestSeq.current += 1
    setBusy(false)
    setMetrics({ loading: true, data: null, error: null })
    load()
    const id = setInterval(load, REFRESH_MS)
    return () => clearInterval(id)
  }, [hostId, load])

  // Кнопка «Обновить» в шапке приложения: перечитать графики, не показывая
  // «Загружаю замеры…» и не сбрасывая выбранный сервер. Первый рендер
  // пропускаем — начальную загрузку уже сделал эффект выше.
  const seenTick = useRef(refreshTick)
  useEffect(() => {
    if (refreshTick === seenTick.current) return
    seenTick.current = refreshTick
    load()
  }, [refreshTick, load])

  // Выбранный сервер исчез из состояния — вернуться на первый из списка.
  useEffect(() => {
    if (hosts.length && !hosts.some((h) => h.id === hostId)) {
      setHostId(hosts[0].id)
    }
  }, [hosts, hostId])

  if (!hosts.length) {
    return (
      <div className="empty-tab">
        <p className="empty-tab-title">Нагрузка</p>
        <p className="empty-tab-text">серверов пока нет</p>
      </div>
    )
  }

  const points = metrics.data ? metrics.data.points : []
  // Окно графика и свежесть последнего замера. Возраст считаем от часов
  // браузера: если сборщик или туннель замолчали, это видно прямо на вкладке,
  // а не только по остановившейся линии.
  const bounds = windowBounds(points)
  const ageSec = lastMeasurementAgeSec(points)
  const stale = points.length > 0 && ageSec > STALE_AFTER_SEC
  const windowText = bounds
    ? `${fmtAxisTime(bounds.first)}–${fmtAxisTime(bounds.last)} · ` +
      `${bounds.count} ${pluralMeasurements(bounds.count)}`
    : ''

  return (
    <div className="load-tab">
      <div className="load-toolbar">
        <label className="load-label" htmlFor="load-host">Сервер</label>
        <select
          id="load-host"
          className="load-select"
          value={hostId}
          onChange={(e) => setHostId(e.target.value)}
        >
          {hosts.map((h) => <option key={h.id} value={h.id}>{h.id}</option>)}
        </select>
        <button className="btn" type="button" onClick={refreshByClick} disabled={busy} aria-busy={busy}>
          {busy ? 'Обновляю…' : 'Обновить'}
        </button>
      </div>

      {!metrics.loading && !metrics.error && points.length > 0 && (
        <p className={stale ? 'load-summary load-summary-stale' : 'load-summary'}>
          Окно графика: {windowText} · последний замер {fmtAge(ageSec)}
          {stale ? ' — данные устарели' : ''}
        </p>
      )}

      {metrics.loading && <p className="note">Загружаю замеры…</p>}

      {metrics.error && (
        <div className="error-box">
          <p className="error-title">Не удалось загрузить замеры</p>
          <p className="error-detail">{metrics.error}</p>
        </div>
      )}

      {!metrics.loading && !metrics.error && points.length === 0 && (
        <div className="empty-tab">
          <p className="empty-tab-text">замеров пока нет</p>
        </div>
      )}

      {!metrics.loading && !metrics.error && points.length > 0 && (
        <div className="load-charts">
          <LineChart title="CPU" series={buildSeries(points, 'cpu')} color="var(--cpu)" />
          <LineChart title="RAM" series={buildSeries(points, 'ram')} color="var(--ram)" />
        </div>
      )}
    </div>
  )
}
