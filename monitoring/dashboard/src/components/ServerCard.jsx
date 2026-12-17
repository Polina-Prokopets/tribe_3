// Карточка сервера (host) из файла состояния по КОНТРАКТ.md.
const STATUS_TEXT = {
  active: 'В сети',
  dead: 'Упал',
  unknown: 'Нет данных',
}

// Процент с единицей измерения: null или не число — «—» (правило контракта:
// «нет данных» — не 0). Раньше на «Обзоре» выводилось просто «38» без «%».
function fmtPercent(value) {
  return typeof value === 'number' ? `${value}%` : '—'
}

export default function ServerCard({ host }) {
  return (
    <div className={`card card-${host.status}`}>
      <div className="card-head">
        <span className={`status-dot dot-${host.status}`} />
        <div>
          <div className="card-name">{host.id}</div>
          <div className="card-host">{host.datacenter || 'ЦОД не указан'}</div>
        </div>
      </div>

      <div className={`card-status text-${host.status}`}>{STATUS_TEXT[host.status]}</div>

      <div className="card-metrics">
        <div className="metric">
          <span className="metric-label">CPU</span>
          <span className="metric-value">{fmtPercent(host.cpu)}</span>
        </div>
        <div className="metric">
          <span className="metric-label">RAM</span>
          <span className="metric-value">{fmtPercent(host.ram)}</span>
        </div>
      </div>
    </div>
  )
}
