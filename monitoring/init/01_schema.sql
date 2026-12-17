-- Схема БД мониторинга по КОНТРАКТ.md v0.5.
-- Этот файл выполняется сам при первом запуске контейнера Postgres
-- (папка init смонтирована в /docker-entrypoint-initdb.d).
-- Правим только добавлением новых файлов init/02_..., не переписывая этот:
-- Postgres выполняет init-скрипты один раз, на пустой базе.

-- Серверы (виртуалки с агентами) - массив hosts из файла состояния.
CREATE TABLE hosts (
    id          text PRIMARY KEY,                       -- уникальное имя сервера
    datacenter  text,                                   -- ярлык ЦОДа, может быть NULL
    status      text NOT NULL CHECK (status IN ('active', 'dead', 'unknown')),
    cpu         integer CHECK (cpu BETWEEN 0 AND 100),  -- NULL = данных нет, а не 0
    ram         integer CHECK (ram BETWEEN 0 AND 100),
    updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Контейнеры - массив nodes. На защите их 2-3 тыс.
CREATE TABLE nodes (
    id              text PRIMARY KEY,
    name            text NOT NULL,
    host_id         text REFERENCES hosts (id) ON DELETE CASCADE, -- на каком сервере живёт
    vm_id           text,                                          -- виртуалка для подсветки группы
    service_group   text,                                          -- 'web', 'auth', 'db' или NULL
    status          text NOT NULL CHECK (status IN ('active', 'dead', 'unknown')),
    cpu             integer CHECK (cpu BETWEEN 0 AND 100),
    ram             integer CHECK (ram BETWEEN 0 AND 100),
    last_active_at  timestamptz,                                   -- когда узел последний раз отвечал
    updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Связи "кто с кем" - массив edges (может быть пустым).
CREATE TABLE edges (
    source   text NOT NULL REFERENCES nodes (id) ON DELETE CASCADE,
    target   text NOT NULL REFERENCES nodes (id) ON DELETE CASCADE,
    traffic  bigint NOT NULL CHECK (traffic >= 0),  -- байт/сек, целое число
    PRIMARY KEY (source, target)
);

-- Тревоги - готовый список от бэкенда (массив alerts).
CREATE TABLE alerts (
    id           bigserial PRIMARY KEY,
    target_type  text NOT NULL CHECK (target_type IN ('host', 'node')),
    target_id    text NOT NULL,
    type         text NOT NULL CHECK (type IN ('host_down', 'node_dead', 'cpu_load')),
    created_at   timestamptz NOT NULL DEFAULT now(),
    message      text NOT NULL
);

-- Замеры: история CPU/память со временем. Текущие значения живут в hosts/nodes,
-- а здесь копятся точки для графиков.
CREATE TABLE measurements (
    id           bigserial PRIMARY KEY,
    target_type  text NOT NULL CHECK (target_type IN ('host', 'node')),
    target_id    text NOT NULL,
    cpu          integer CHECK (cpu BETWEEN 0 AND 100),
    ram          integer CHECK (ram BETWEEN 0 AND 100),
    measured_at  timestamptz NOT NULL DEFAULT now()
);

-- Индексы под то, как данные читают: узлы по серверу, замеры и тревоги по цели и времени.
CREATE INDEX idx_nodes_host ON nodes (host_id);
CREATE INDEX idx_measurements_target ON measurements (target_type, target_id, measured_at DESC);
CREATE INDEX idx_alerts_target ON alerts (target_type, target_id, created_at DESC);
