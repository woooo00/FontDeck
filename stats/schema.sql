-- FontDeck 匿名使用统计 D1 表结构
-- 部署前执行:  wrangler d1 execute fontdeck_stats --remote --file=./schema.sql
-- 本地开发:    wrangler d1 execute fontdeck_stats --local  --file=./schema.sql

CREATE TABLE IF NOT EXISTS devices (
  install_id TEXT PRIMARY KEY,   -- 客户端首次运行生成的匿名 UUID
  first_seen INTEGER NOT NULL,   -- 首次出现（unix 秒）
  last_seen  INTEGER NOT NULL,   -- 最近一次上报（unix 秒）
  version    TEXT,               -- 最近一次上报时的插件版本
  os         TEXT,               -- win32 / darwin
  arch       TEXT                -- x64 / arm64
);

CREATE TABLE IF NOT EXISTS events (
  id         TEXT PRIMARY KEY,   -- 客户端生成的事件 UUID，重发按主键忽略（幂等）
  install_id TEXT NOT NULL,
  name       TEXT NOT NULL,      -- app_open / apply_font / install_font / ...
  day        TEXT NOT NULL,      -- YYYY-MM-DD（北京时间，客户端算好）
  ts         INTEGER NOT NULL,   -- unix 秒
  version    TEXT
);

CREATE INDEX IF NOT EXISTS idx_events_day  ON events(day);
CREATE INDEX IF NOT EXISTS idx_events_name ON events(name, day);