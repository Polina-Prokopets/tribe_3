import { useCallback, useEffect, useState } from 'react'
import Overview from './components/Overview.jsx'
import LoadTab from './components/LoadTab.jsx'
import AlertsLog from './components/AlertsLog.jsx'
import EventsLog from './components/EventsLog.jsx'
import { fetchState } from './state.js'
import { fmtLocalTime } from './loadSeries.js'
import { prepareDownload } from '../alerts-logic.js'

// Адреса состояния и событий. Относительные пути /api/* проксируются на бэкенд
// (FastAPI, 127.0.0.1:8000) в режиме разработки — см. vite.config.js.
const API_URL = '/api/state'
const EVENTS_URL = '/api/events'
// Как часто перечитывать состояние (мс). Кнопка «Обновить» — всегда доступна.
const REFRESH_MS = 15000

// Четыре вкладки дашборда по ТЗ кейса 4: цифры, нагрузка, тревоги, события.
const TABS = [
  { id: 'overview', label: 'Обзор' },
  { id: 'load', label: 'Нагрузка' },
  { id: 'alerts', label: 'Журнал аварий' },
  { id: 'events', label: 'События' },
]

// Ключ в localStorage, где запоминаем выбранную вкладку.
const TAB_KEY = 'dashboard.activeTab'
// Ключ в localStorage, где храним выбранную тему ('light' | 'dark').
const THEME_KEY = 'dashboard.theme'

// Читаем сохранённую вкладку; незнакомое значение откатываем на «Обзор».
function readSavedTab() {
  try {
    const saved = localStorage.getItem(TAB_KEY)
    if (saved && TABS.some((t) => t.id === saved)) return saved
  } catch {
    // localStorage может быть недоступен (приватный режим) — не роняем приложение.
  }
  return TABS[0].id
}

// Читаем сохранённую тему: только 'dark' считается тёмной, остальное — светлая.
function readSavedTheme() {
  try {
    return localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light'
  } catch {
    // Недоступный localStorage — остаёмся на светлой теме (по брендбуку).
    return 'light'
  }
}

// Скачивает ленту событий GET /api/events → { generated_at, events: [...] }.
// Никогда не бросает исключение: нет сети / 500 / битый ответ — { ok: false, error }.
// Возвращает именно массив событий, чтобы App передал его в <EventsLog events={...} />.
async function fetchEvents(url) {
  try {
    const response = await fetch(url)
    if (!response.ok) {
      return { ok: false, error: `сервер ответил ${response.status}` }
    }
    const payload = await response.json()
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { ok: false, error: 'ответ не является JSON-объектом' }
    }
    if (!Array.isArray(payload.events)) {
      return { ok: false, error: 'в ответе нет списка events' }
    }
    return { ok: true, data: payload.events }
  } catch (err) {
    const message = err && err.message ? err.message : String(err)
    return { ok: false, error: `не удалось получить события: ${message}` }
  }
}

export default function App() {
  const [state, setState] = useState({ loading: true, data: null, error: null, stale: false })
  const [eventsState, setEventsState] = useState({ loading: true, data: null, error: null })
  const [tab, setTab] = useState(readSavedTab)
  const [theme, setTheme] = useState(readSavedTheme)

  // Перечитываем состояние по кнопке и по таймеру — как в контракте.
  const load = useCallback(async () => {
    const res = await fetchState(API_URL)
    setState(res.ok
      ? { loading: false, data: res.data, error: null, stale: Boolean(res.stale) }
      : { loading: false, data: null, error: res.error, stale: false })
  }, [])

  // Перечитываем ленту событий тем же циклом, что и состояние.
  const loadEvents = useCallback(async () => {
    const res = await fetchEvents(EVENTS_URL)
    setEventsState(res.ok
      ? { loading: false, data: res.data, error: null }
      : { loading: false, data: null, error: res.error })
  }, [])

  // Одно обновление — оба запроса (кнопка «Обновить» и таймер).
  const refresh = useCallback(() => {
    load()
    loadEvents()
  }, [load, loadEvents])

  // Номер ручного обновления из шапки: вкладка «Нагрузка» по нему перечитывает
  // свои графики (у них свой запрос к /api/hosts/{id}/metrics). Таймер это
  // число не меняет — у вкладки свой таймер на том же интервале.
  const [refreshTick, setRefreshTick] = useState(0)
  const refreshAll = () => {
    refresh()
    setRefreshTick((n) => n + 1)
  }

  useEffect(() => {
    refresh()
    const id = setInterval(refresh, REFRESH_MS)
    return () => clearInterval(id)
  }, [refresh])

  // Применяем тему к <html> (атрибут data-theme): CSS-переменные переключаются.
  // Эффект нужен, чтобы тема менялась при переключении без перезагрузки.
  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  // Переключение вкладки: без перезагрузки страницы, выбор запоминается.
  const selectTab = (id) => {
    setTab(id)
    try {
      localStorage.setItem(TAB_KEY, id)
    } catch {
      // Недоступный localStorage не должен ломать переключение вкладок.
    }
  }

  // Переключение светлой/тёмной темы: без перезагрузки, выбор запоминается.
  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark'
    setTheme(next)
    try {
      localStorage.setItem(THEME_KEY, next)
    } catch {
      // Недоступный localStorage не должен ломать переключение темы.
    }
  }

  const data = state.data
  const dark = theme === 'dark'

  // Скачивание state.json (план Б из КОНТРАКТ.md). Текст готовит
  // prepareDownload из alerts-logic.js, здесь — браузерная часть:
  // текст → Blob → временная ссылка → клик.
  const downloadState = () => {
    const { fileName, text } = prepareDownload(data)
    const blob = new Blob([text], { type: 'application/json' })
    const url = URL.createObjectURL(blob)

    const link = document.createElement('a')
    link.href = url
    link.download = fileName
    link.click()

    // Освобождаем память: иначе данные висят, пока страница открыта.
    URL.revokeObjectURL(url)
  }

  return (
    <div className="page">
      <header className="header">
        <div className="header-top">
          <h1>Мониторинг инфраструктуры</h1>
          <div className="header-actions">
            {data && (
              <span className={state.stale ? 'badge badge-stale' : 'badge'}>
                <span className="live-dot" />
                Обновлено: {fmtLocalTime(data.generated_at)}
              </span>
            )}
            <button
              type="button"
              className="theme-btn"
              onClick={toggleTheme}
              aria-label={dark ? 'Включить светлую тему' : 'Включить тёмную тему'}
              title={dark ? 'Светлая тема' : 'Тёмная тема'}
            >
              {dark ? (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
                </svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
                </svg>
              )}
            </button>
            {/* План Б из КОНТРАКТ.md: сохраняет полученный state.json файлом.
                В шапке — доступна с любой вкладки; без данных кнопки нет,
                иначе сохраняли бы пустоту. Вид контурный (btn-secondary),
                чтобы не спорить с главной кнопкой «Обновить». */}
            {data && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={downloadState}
                title="Сохранить файл состояния state.json — запасной путь для карты"
              >
                Скачать JSON
              </button>
            )}
            <button className="btn" onClick={refreshAll}>Обновить</button>
          </div>
        </div>

        <nav className="tab-bar" role="tablist" aria-label="Разделы дашборда">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              className={`tab ${tab === t.id ? 'tab-active' : ''}`}
              onClick={() => selectTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </nav>
      </header>

      {/* Пометка устаревших данных (расхождение 3 из docs/ТЕСТИРОВАНИЕ.md): база
          недоступна, API отдал последний сохранённый снапшот с заголовком
          X-State-Stale. Без неё выключенная база выглядела бы как «всё хорошо». */}
      {data && state.stale && (
        <div className="stale-box" role="status">
          <p className="stale-title">Данные устарели</p>
          <p className="stale-detail">
            База недоступна — показано последнее сохранённое состояние.
            Цифры и тревоги могут не совпадать с текущими.
          </p>
        </div>
      )}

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

      {data && tab === 'overview' && <Overview data={data} />}

      {data && tab === 'load' && <LoadTab hosts={data.hosts} refreshTick={refreshTick} />}

      {/* Журнал аварий: компонент Чернова получает готовое состояние пропсом —
          свой fetch не делает, данные грузит только приложение. */}
      {data && tab === 'alerts' && <AlertsLog state={data} />}

      {/* События: массив из GET /api/events. При ошибке API показываем ошибку,
          а не пустую вкладку — иначе недоступный бэкенд выглядел бы как «нет событий». */}
      {tab === 'events' && (eventsState.loading
        ? <p className="note">Загружаю события с {EVENTS_URL}…</p>
        : eventsState.error
          ? (
            <div className="error-box">
              <p className="error-title">Не удалось загрузить события</p>
              <p className="error-detail">{eventsState.error}</p>
            </div>
          )
          : <EventsLog events={eventsState.data} />
      )}
    </div>
  )
}
