-- 03: индекс по времени замера для очистки старых строк measurements (db.py).
-- Нужен базам, созданным раньше: без него удаление старых замеров раз в час
-- (save_measurement -> _maybe_cleanup_measurements) читает всю таблицу целиком.
-- На пустой базе Postgres выполнит файл сам после 01 и 02; для старой базы
-- применить один раз вручную:
--   psql -h localhost -U monitoring -d monitoring -f monitoring/init/03_measurements_time_index.sql
CREATE INDEX IF NOT EXISTS idx_measurements_time ON measurements (measured_at);
