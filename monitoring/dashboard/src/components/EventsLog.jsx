import { useMemo, useState } from 'react'
import {
  EVENT_KINDS,
  eventKindLabel,
  eventTargetLabel,
  filterEvents,
  formatEventTime,
  sortEventsNewestFirst,
} from '../../events-logic.js'
import './log-tables.css'

// Фильтр по типу события: «Все» + два типа из формата GET /api/events.
const FILTERS = [
  { key: 'all', label: 'Все' },
  ...EVENT_KINDS.map((kind) => ({ key: kind, label: eventKindLabel(kind) })),
]

// Вкладка «События»: лента «что произошло» — когда тревога поднялась
// или снялась. Данные приходят пропсом events: свой fetch компонент
// не делает, массив грузит приложение (правило из карточки).
export default function EventsLog({ events }) {
  const [filter, setFilter] = useState('all')

  // Если приложение передало не массив (данных ещё нет) — работаем с пустым.
  const list = Array.isArray(events) ? events : []

  // Сортировка и фильтрация — из общего модуля, чтобы их проверял node-тест.
  const rows = useMemo(
    () => filterEvents(sortEventsNewestFirst(list), filter),
    [list, filter],
  )

  // Событий нет вовсе — заглушка как у остальных пустых вкладок дашборда.
  if (list.length === 0) {
    return (
      <div className="empty-tab">
        <p className="empty-tab-title">События</p>
        <p className="empty-tab-text">событий пока нет</p>
      </div>
    )
  }

  return (
    <div className="table-wrap">
      <div className="table-toolbar">
        <div className="chips" role="group" aria-label="Фильтр по типу события">
          {FILTERS.map((f) => (
            <button
              key={f.key}
              type="button"
              className={`chip ${filter === f.key ? 'chip-active' : ''}`}
              onClick={() => setFilter(f.key)}
            >
              {f.label}
            </button>
          ))}
        </div>

        <span className="table-count">
          событий: {rows.length} из {list.length}
        </span>
      </div>

      <table className="nodes-table">
        <thead>
          <tr>
            <th>Время</th>
            <th>Объект</th>
            <th>Тип</th>
            <th>Сообщение</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td className="log-empty" colSpan={4}>по этому фильтру событий нет</td>
            </tr>
          ) : (
            rows.map((event) => (
              // id события приходит с бэкенда — он и есть ключ строки.
              <tr key={event.id}>
                <td>{formatEventTime(event.at)}</td>
                {/* Порядок колонок тот же, что в «Журнале аварий»:
                    Время | Объект | Тип | Сообщение — чтобы таблицы читались одинаково. */}
                <td>{eventTargetLabel(event)}</td>
                <td className={`event-${event.kind}`}>{eventKindLabel(event.kind)}</td>
                <td>{event.message}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  )
}
