import { useEffect, useState } from 'react'
import ServerCard from './components/ServerCard.jsx'
import CpuChart from './components/CpuChart.jsx'

// Выдуманные серверы (совпадают с примерами из разбора кейса 4).
// status: 'active' — работает (зелёная), 'dead' — упала (красная).
const SERVERS = [
  { id: 'web-1', name: 'web-1', host: 'server-1', role: 'Веб-сервер', status: 'active', cpu: 42, mem: 61, uptime: '3 дн 14 ч' },
  { id: 'db-1', name: 'db-1', host: 'server-1', role: 'База данных', status: 'active', cpu: 77, mem: 58, uptime: '12 дн 02 ч' },
  { id: 'cache-1', name: 'cache-1', host: 'server-2', role: 'Кэш', status: 'dead', cpu: null, mem: null, uptime: '—' },
]

// Две линии тестового графика CPU.
const SERIES_DEFS = [
  { name: 'web-1', color: '#417DF7', baseline: 42 },
  { name: 'db-1', color: '#FF5A00', baseline: 77 },
]

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

// Строит начальную историю: 40 точек, по одной в минуту.
function makeSeries(def, n = 40) {
  let v = def.baseline
  const now = Date.now()
  const points = []
  for (let i = 0; i < n; i++) {
    const t = now - (n - 1 - i) * 60000
    v = clamp(v + (Math.random() - 0.5) * 14, 3, 97)
    points.push({ t, v: Math.round(v) })
  }
  return { name: def.name, color: def.color, points }
}

// Добавляет одну свежую точку (держим не больше 60).
function advanceSeries(seriesList) {
  const now = Date.now()
  return seriesList.map((s) => {
    const last = s.points[s.points.length - 1]
    const v = clamp(last.v + (Math.random() - 0.5) * 14, 3, 97)
    return { ...s, points: [...s.points.slice(-59), { t: now, v: Math.round(v) }] }
  })
}

const fmtClock = (d) => d.toLocaleTimeString('ru-RU')

export default function App() {
  const [series, setSeries] = useState(() => SERIES_DEFS.map((def) => makeSeries(def)))
  const [lastUpdate, setLastUpdate] = useState(() => new Date())

  // Имитация «перечитывания данных по таймеру» (как в финальной версии).
  useEffect(() => {
    const id = setInterval(() => {
      setSeries((s) => advanceSeries(s))
      setLastUpdate(new Date())
    }, 4000)
    return () => clearInterval(id)
  }, [])

  const upCount = SERVERS.filter((s) => s.status === 'active').length
  const downCount = SERVERS.length - upCount

  return (
    <div className="page">
      <header className="header">
        <div>
          <h1>Мониторинг инфраструктуры</h1>
          <div className="subtitle">Главный экран</div>
        </div>
        <span className="badge">
          <span className="live-dot" />
          Обновлено: {fmtClock(lastUpdate)}
        </span>
      </header>

      <div className="summary">
        <div className="stat">
          <div className="stat-value">{SERVERS.length}</div>
          <div className="stat-label">Серверов всего</div>
        </div>
        <div className="stat good">
          <div className="stat-value">{upCount}</div>
          <div className="stat-label">В сети</div>
        </div>
        <div className="stat bad">
          <div className="stat-value">{downCount}</div>
          <div className="stat-label">Не отвечает</div>
        </div>
      </div>

      <div className="section-title">Серверы</div>
      <div className="cards">
        {SERVERS.map((s) => (
          <ServerCard key={s.id} server={s} />
        ))}
      </div>

      <div className="section-title">Загрузка CPU — тестовый график</div>
      <CpuChart series={series} />

      <p className="note">
        Данные серверов и графика — тестовые, пока генерируются в браузере.
        После подключения бэкенда их заменят настоящие замеры сборщика из JSON-файла.
      </p>
    </div>
  )
}
