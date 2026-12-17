import { useMemo, useState } from 'react'
import { fmtLocalTime } from '../loadSeries.js'

// Сколько строк на одной странице — чтобы 2–3 тыс. строк не вешали страницу.
const PAGE_SIZE = 100

const FILTERS = [
  { key: 'all', label: 'Все' },
  { key: 'active', label: 'Активны' },
  { key: 'dead', label: 'Мёртвые' },
  { key: 'unknown', label: 'Нет данных' },
]

const STATUS_TEXT = { active: 'активен', dead: 'мёртв', unknown: 'нет данных' }

// Процент с единицей измерения: null или не число — «—» (как в карточке сервера).
function fmtPercent(value) {
  return typeof value === 'number' ? `${value}%` : '—'
}

export default function NodesTable({ nodes }) {
  const [filter, setFilter] = useState('all')
  const [page, setPage] = useState(1)

  // Фильтр по статусу: пересчитываем только когда меняются узлы или фильтр.
  const filtered = useMemo(
    () => (filter === 'all' ? nodes : nodes.filter((n) => n.status === filter)),
    [nodes, filter],
  )

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const safePage = Math.min(page, pages)
  const start = (safePage - 1) * PAGE_SIZE
  const rows = filtered.slice(start, start + PAGE_SIZE)

  return (
    <div className="table-wrap">
      <div className="table-toolbar">
        <div className="chips">
          {FILTERS.map((f) => (
            <button
              key={f.key}
              className={`chip ${filter === f.key ? 'chip-active' : ''}`}
              onClick={() => { setFilter(f.key); setPage(1) }}
            >
              {f.label}
            </button>
          ))}
        </div>
        <span className="table-count">
          показано {rows.length} из {filtered.length}
        </span>
      </div>

      <table className="nodes-table">
        <thead>
          <tr>
            <th>Имя</th>
            <th>Сервер</th>
            <th>Группа</th>
            <th>Статус</th>
            <th>CPU</th>
            <th>RAM</th>
            <th>Активен</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((n) => (
            <tr key={n.id}>
              <td>{n.name}</td>
              <td>{n.host_id}</td>
              <td>{n.service_group ?? '—'}</td>
              <td><span className={`status-text text-${n.status}`}>{STATUS_TEXT[n.status]}</span></td>
              <td>{fmtPercent(n.cpu)}</td>
              <td>{fmtPercent(n.ram)}</td>
              <td>{n.last_active_at ? fmtLocalTime(n.last_active_at) : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="pager">
        <button className="btn" disabled={safePage <= 1} onClick={() => setPage(safePage - 1)}>Назад</button>
        <span className="pager-info">стр. {safePage} из {pages}</span>
        <button className="btn" disabled={safePage >= pages} onClick={() => setPage(safePage + 1)}>Вперёд</button>
      </div>
    </div>
  )
}
