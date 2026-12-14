# ZUNAMI 2026 - мониторинг + веб-карта

Два независимых продукта, связанных одним JSON-файлом состояния (`КОНТРАКТ.md` v0.4):

- **Кейс 4 — мониторинг (`monitoring/`):** сборщик снимает CPU, память и список docker-контейнеров и раз в несколько секунд шлёт замер на бэкенд FastAPI. Бэкенд пишет замеры в PostgreSQL, считает тревоги по порогам и атомарно пересобирает `web-map/state.json`. Дашборд на React показывает обзор серверов и контейнеров, графики нагрузки, журнал аварий и ленту событий.
- **Кейс 2 — веб-карта (`web-map/`):** локальная страница без сборки и без обязательного API. Читает `state.json` по таймеру и по кнопке, рисует 2D/3D-граф серверов и контейнеров, подсвечивает нагрузку и мёртвые узлы, умеет фильтры, поиск и карточку узла.

## Что нужно установить

- **Docker** с плагином `docker compose` — для стенда мониторинга (кейс 4). Проверка: `docker compose version`.
- **Python 3.12+** — бэкенд, сборщик, генератор моков и статичный сервер для карты. В CI закреплена версия 3.12.
- **Node.js 20+ и npm** — только для dev-режима и сборки дашборда. В CI закреплена версия 20. Карте (кейс 2) Node не нужен.
- Интернет нужен только чтобы поставить зависимости: библиотека графа и шрифты уже лежат в `web-map/` локально.

## Быстрый старт: мониторинг в Docker (кейс 4)

Нужен Docker с `docker compose`. Команды запускаем из корня репозитория.

```bash
# 1. Настройки: скопировать образец в .env (без .env работают значения по умолчанию)
cp monitoring/.env.example monitoring/.env

# 2. Поднять базу PostgreSQL и бэкенд одной командой (из папки monitoring/)
cd monitoring && docker compose up -d --build

# 3. Проверить, что оба контейнера healthy и API отвечает
docker compose ps
curl localhost:8000/api/state

# 4. Установить зависимости сборщика и запустить агента на хосте
cd .. && pip install -r monitoring/collector/requirements.txt
python3 monitoring/collector/agent.py

# 5. Сквозная проверка всей цепочки «база → замер → state.json → API» одной командой
python3 monitoring/mocks/pipeline_check.py
```

Если на машине нет Docker, агент напишет предупреждение и продолжит слать замеры сервера без списка контейнеров — это штатный режим, а не падение. Остановка агента — `Ctrl+C`. Данные контейнеров между перезапусками хранятся в `monitoring/collector/last_seen.json` (в git не попадает).

### Дашборд мониторинга

В режиме разработки запросы `/api/*` проксируются на бэкенд `127.0.0.1:8000` (настройка в `monitoring/dashboard/vite.config.js`):

```bash
cd monitoring/dashboard
npm ci
npm run dev        # открыть адрес, который напечатает Vite (обычно http://localhost:5173)
```

Сборка статичной версии в один самодостаточный файл: `npm run build` → `monitoring/dashboard/dist/index.html`. Важно: страница обращается к относительному пути `/api/state`, поэтому живые данные она получает только через сервер с прокси на бэкенд; для передачи состояния карте без прокси служит кнопка «Скачать JSON».

### Запуск бэкенда без Docker (локальная база)

```bash
# 0. Если базы ещё нет - создать её (роль monitoring должна уже существовать):
createdb -h localhost -U monitoring monitoring

# 1. Применить схему к базе monitoring:
psql -h localhost -U monitoring -d monitoring -f monitoring/init/01_schema.sql

# 2. Установить зависимости и запустить API (пишет состояние в ../../web-map/state.json)
cd monitoring/backend
pip install -r requirements.txt
uvicorn main:app --host 127.0.0.1 --port 8000
```

## Как открыть веб-карту (кейс 2)

Бэкенд по умолчанию пишет состояние прямо в `web-map/state.json` (и в Docker, и при локальном запуске). Поднимаем статичный сервер из папки `web-map/`:

```bash
cd web-map
python3 -m http.server 8080
```

Открыть `http://localhost:8080` в браузере. Карта сама подхватывает свежий `state.json` по таймеру.

**Если карта пишет, что состояние не загрузилось** — файла `web-map/state.json` ещё нет: в git он не хранится, это данные, а не код. Его создаёт бэкенд (кейс 4) или генератор моков: `python3 monitoring/mocks/generate_state.py --out web-map/state.json`.

- **Запасной вариант (план Б):** кнопка «Скачать JSON» на дашборде → загрузить скачанный файл на карте кнопкой «Загрузить JSON».
- **Демо без бэкенда:** готовые файлы в `web-map/mocks/`, генерация сценариев на 2–3 тыс. узлов и сквозная проверка описаны в [monitoring/mocks/README.md](monitoring/mocks/README.md).
- Внешний интернет не нужен: библиотека графа и шрифты лежат локально в `web-map/`.

## Где что настраивается

Все настройки — через переменные окружения или единый файл `monitoring/.env` (образец с комментариями — `monitoring/.env.example`). Порядок чтения: переменные окружения → `monitoring/.env` → значение по умолчанию в коде.

| Переменная | По умолчанию | Что настраивает |
|---|---|---|
| `HOST_ID` | `real-1` (в `.env.example`; без него — имя машины) | Имя сервера в замере; по нему сервер виден в базе и на дашборде. Для второго агента задать уникальный `HOST_ID=real-2` и `API_URL` машины с бэкендом |
| `API_URL` | `http://127.0.0.1:8000/api/metrics` | Адрес бэкенда, куда сборщик шлёт `POST` с замером |
| `INTERVAL_SEC` | `5` | Как часто сборщик снимает метрики и отправляет замер, сек |
| `EXPORT_INTERVAL_SEC` | `5` | Как часто бэкенд пересобирает `state.json` из базы, сек |
| `STATE_PATH` | `/state/state.json` в Docker; `../../web-map/state.json` локально | Куда бэкенд пишет файл состояния. В `.env.example` закомментирован: на ноутбуке абсолютный `/state/...` вызовет ошибку прав |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` | `db:5432` в Docker; `localhost:5432` локально; база/пользователь `monitoring` | Подключение к PostgreSQL. В `.env.example` закомментированы — раскомментировать, только если база на другом хосте |
| `DEAD_HOURS` | `24` | Порог молчания узла или сервера в часах, после которого статус становится `dead` и появляется тревога `node_dead` / `host_down` |
| `CPU_HOT` | `90` | Порог загрузки CPU сервера или узла (%) для тревоги `cpu_hot` |
| `TRAFFIC_WARN`, `TRAFFIC_CRIT` | `10000000`, `50000000` | Границы покраски связей по трафику, байт/сек |

Смена порога в `.env` требует перезапуска бэкенда (или `docker compose up -d --build`), правок кода не нужно.

## Проверка и тесты

- **Сквозная проверка на живом стенде:** `python3 monitoring/mocks/pipeline_check.py` — печатает «ок» или номер порванного шага.
- **Автотесты Python:** `pip install -r monitoring/requirements-dev.txt -r monitoring/backend/requirements.txt -r monitoring/collector/requirements.txt && pytest monitoring/tests monitoring/backend monitoring/collector`
- **Автотесты JS (без npm):** `node web-map/test-graph.js && node web-map/test-data-filters.js`, а также `node test-state.js`, `node test-alerts.js`, `node test-events.js`, `node test-load-series.js` в `monitoring/dashboard/`.
- **Сценарии ручного тестирования и найденные расхождения:** [docs/ТЕСТИРОВАНИЕ.md](docs/ТЕСТИРОВАНИЕ.md). В GitHub Actions тот же набор проверок запускается на каждый push с живым PostgreSQL.

## Документация

- [ЦЕЛЬ.md](ЦЕЛЬ.md) - постановка задачи и рамка проекта.
- [КОНТРАКТ.md](КОНТРАКТ.md) - формат файла состояния и замера `POST /api/metrics`.
- [monitoring/mocks/README.md](monitoring/mocks/README.md) - генератор моков и сквозная проверка.
- [docs/ТЕСТИРОВАНИЕ.md](docs/ТЕСТИРОВАНИЕ.md) - сценарии проверки продукта.
