-- 02: переименование типа тревоги cpu_load (КОНТРАКТ.md v0.5, 17.12).
-- Нужен для баз, созданных до 17.12: там в CHECK-ограничении alerts.type ещё
-- старое имя типа. Таблица alerts бэкендом сейчас не заполняется, но для
-- чистоты примените файл один раз вручную:
--   psql -h localhost -U monitoring -d monitoring -f monitoring/init/02_cpu_load.sql
-- На пустой базе Postgres выполнит его сам сразу после 01_schema.sql.
ALTER TABLE alerts DROP CONSTRAINT IF EXISTS alerts_type_check;
ALTER TABLE alerts ADD CONSTRAINT alerts_type_check
    CHECK (type IN ('host_down', 'node_dead', 'cpu_load'));
