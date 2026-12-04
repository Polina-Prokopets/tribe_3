export default function ServerCard({ server }) {
  const isUp = server.status === 'active'
  return (
    <div className={`card ${isUp ? 'card-up' : 'card-down'}`}>
      <div className="card-head">
        <span className={`status-dot ${isUp ? 'dot-up' : 'dot-down'}`} />
        <div>
          <div className="card-name">{server.name}</div>
          <div className="card-host">
            {server.host} · {server.role}
          </div>
        </div>
      </div>

      <div className={`card-status ${isUp ? 'text-up' : 'text-down'}`}>
        {isUp ? 'В сети' : 'Нет ответа'}
      </div>

      <div className="card-metrics">
        <div className="metric">
          <span className="metric-label">CPU</span>
          <span className="metric-value">{isUp ? `${server.cpu}%` : '—'}</span>
        </div>
        <div className="metric">
          <span className="metric-label">RAM</span>
          <span className="metric-value">{isUp ? `${server.mem}%` : '—'}</span>
        </div>
        <div className="metric">
          <span className="metric-label">Аптайм</span>
          <span className="metric-value">{isUp ? server.uptime : '—'}</span>
        </div>
      </div>
    </div>
  )
}
