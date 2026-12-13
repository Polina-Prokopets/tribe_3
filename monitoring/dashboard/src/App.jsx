import { useCallback, useEffect, useState } from 'react'
import Overview from './components/Overview.jsx'
import LoadTab from './components/LoadTab.jsx'
import { fetchState } from './state.js'
import { fmtLocalTime } from './loadSeries.js'

// Адрес состояния. Относительный путь /api/state проксируется на бэкенд
// (FastAPI, 127.0.0.1:8000) в режиме разработки — см. vite.config.js.
const API_URL = '/api/state'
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

export default function App() {
  const [state, setState] = useState({ loading: true, data: null, error: null })
  const [tab, setTab] = useState(readSavedTab)
  const [theme, setTheme] = useState(readSavedTheme)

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

  return (
    <div className="page">
      <header className="header">
        <div className="header-top">
          <h1>Мониторинг инфраструктуры</h1>
          <div className="header-actions">
            {data && (
              <span className="badge">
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
            <button className="btn" onClick={load}>Обновить</button>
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

      {data && tab === 'load' && <LoadTab hosts={data.hosts} />}

      {/* Журнал аварий — заглушка до готовности компонента Чернова.
          Вставка компонента — ровно одна строка вместо плейсхолдера ниже:
          <AlertsLog state={data} /> (и import в начале файла). */}
      {data && tab === 'alerts' && (
        <div className="empty-tab">
          <p className="empty-tab-title">Журнал аварий</p>
          <p className="empty-tab-text">Список тревог появится здесь.</p>
        </div>
      )}

      {/* «События» — вкладка заложена сразу, наполнение позже (срок 15.12). */}
      {data && tab === 'events' && (
        <div className="empty-tab">
          <p className="empty-tab-title">События</p>
          <p className="empty-tab-text">событий пока нет</p>
        </div>
      )}
    </div>
  )
}
