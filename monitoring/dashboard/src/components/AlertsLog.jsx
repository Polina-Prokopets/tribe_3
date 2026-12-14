import { useMemo, useState } from 'react'
import {
  ALERT_TYPES,
  alertTypeLabel,
  filterAlerts,
  formatAlertTime,
  prepareDownload,
  sortAlertsByImportance,
  targetLabel,
} from '../../alerts-logic.js'
import './log-tables.css'

// Фильтр по типу аварии: «Все» + три типа из контракта.
// Подписи берём из alerts-logic.js, чтобы не держать второй список строк.
const FILTERS = [
  { key: 'all', label: 'Все' },
  ...ALERT_TYPES.map((type) => ({ key: type, label: alertTypeLabel(type) })),
]

// Вкладка «Журнал аварий»: таблица тревог и кнопка «Скачать JSON».
// Данные приходят пропсом state — компонент свой fetch не делает:
// состояние грузит приложение (правило зафиксировано в карточке).
export default function AlertsLog({ state }) {
  const [filter, setFilter] = useState('all')

  // Список аварий из состояния. Пустой массив, если поля нет — таблица
  // тогда покажет «пока нет», а страница не упадёт.
  const alerts = state && Array.isArray(state.alerts) ? state.alerts : []

  // Сначала фильтр по типу, потом сортировка по важности (host_down → node_dead →
  // cpu_hot, внутри группы новые сверху) — обе функции из общего модуля.
  const rows = useMemo(
    () => sortAlertsByImportance(filterAlerts(alerts, filter)),
    [alerts, filter],
  )

  // Скачивание полного state.json (план Б из КОНТРАКТ.md).
  // Подготовку текста делает prepareDownload из модуля, здесь только
  // браузерная часть: текст → Blob → временная ссылка → клик.
  function downloadState() {
    const { fileName, text } = prepareDownload(state)
    const blob = new Blob([text], { type: 'application/json' })
    const url = URL.createObjectURL(blob)

    const link = document.createElement('a')
    link.href = url
    link.download = fileName
    link.click()

    // Освобождаем память: иначе данные висят, пока страница открыта.
    URL.revokeObjectURL(url)
  }

  // Данных ещё нет (приложение только загружается) — честная заглушка.
  if (!state) {
    return (
      <div className="empty-tab">
        <p className="empty-tab-title">Журнал аварий</p>
        <p className="empty-tab-text">данных пока нет</p>
      </div>
    )
  }

  return (
    <div className="table-wrap">
      <div className="table-toolbar">
        <div className="chips" role="group" aria-label="Фильтр по типу аварии">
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

        <div className="log-actions">
          <span className="table-count">
            аварий: {rows.length} из {alerts.length}
          </span>
          <button className="btn" type="button" onClick={downloadState}>
            Скачать JSON
          </button>
        </div>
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
              <td className="log-empty" colSpan={4}>пока нет</td>
            </tr>
          ) : (
            rows.map((alert, index) => (
              // Своего id у аварии нет — ключ собираем из полей и номера строки.
              <tr key={`${alert.target_id}-${alert.type}-${alert.created_at}-${index}`}>
                <td>{formatAlertTime(alert.created_at)}</td>
                <td>{targetLabel(alert)}</td>
                <td className={`log-type-${alert.type}`}>{alertTypeLabel(alert.type)}</td>
                <td>{alert.message}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  )
}
