import { useCallback, useEffect, useState } from 'react'
import ServerCard from './components/ServerCard.jsx'
import NodesTable from './components/NodesTable.jsx'
import { fetchState, countByStatus } from './state.js'

// Адрес состояния. Относительный путь /api/state проксируется на бэкенд
// (FastAPI, 127.0.0.1:8000) в режиме разработки — см. vite.config.js.
const API_URL = '/api/state'
// Как часто перечитывать состояние (мс). Кнопка «Обновить» — всегда доступна.
const REFRESH_MS = 15000

export default function App() {
  const [state, setState] = useState({ loading: true, data: null, error: null })

  // Перечитываем состояние по кнопке и по таймеру — как в контракте.
  const load = useCallback(async () => {
    const res = await fetchState(API_URL)
    setState(res.ok
      ? { loading: false, data: res.data, error: null }
      : { loading: false, data: null, error: res.error })
  }, [])

  useEffect(() => {
    load()
    const id = setInterval(load, REFRESH_MS)
    return () => clearInterval(id)
  }, [load])

  const data = state.data
  const hostCounts = data ? countByStatus(data.hosts) : null
  const nodeCounts = data ? countByStatus(data.nodes) : null

  return (
    <div className="page">
      <header className="header">
        <div>
          <h1>Мониторинг инфраструктуры</h1>
          <div className="subtitle">Главный экран</div>
        </div>
        <div className="header-actions">
          {data && (
            <span className="badge">
              <span className="live-dot" />
              Обновлено: {data.generated_at.replace('T', ' ')}
            </span>
          )}
          <button className="btn" onClick={load}>Обновить</button>
        </div>
      </header>

      {state.loading && <p className="note">Загружаю данные с {API_URL}…</p>}

      {state.error && (
        <div className="error-box">
          <p className="error-title">Не удалось загрузить данные состояния</p>
          <p className="error-detail">{state.error}</p>
          <p className="note">
            Проверь, что бэкенд запущен (в monitoring/backend: uvicorn main:app --host 127.0.0.1 --port 8000).
          </p>
        </div>
      )}

      {data && (
        <>
          <div className="summary">
            <div className="stat">
              <div className="stat-value">{data.hosts.length}</div>
              <div className="stat-label">Серверов</div>
            </div>
            <div className="stat good">
              <div className="stat-value">{hostCounts.active}</div>
              <div className="stat-label">Активны</div>
            </div>
            <div className="stat bad">
              <div className="stat-value">{hostCounts.dead}</div>
              <div className="stat-label">Упали</div>
            </div>
            <div className="stat">
              <div className="stat-value">{data.nodes.length}</div>
              <div className="stat-label">Контейнеров</div>
            </div>
            <div className="stat bad">
              <div className="stat-value">{nodeCounts.dead}</div>
              <div className="stat-label">Мёртвых узлов</div>
            </div>
          </div>

          <div className="section-title">Серверы</div>
          <div className="cards">
            {data.hosts.map((host) => <ServerCard key={host.id} host={host} />)}
          </div>

          <div className="section-title">Контейнеры</div>
          <NodesTable nodes={data.nodes} />
        </>
      )}
    </div>
  )
}
