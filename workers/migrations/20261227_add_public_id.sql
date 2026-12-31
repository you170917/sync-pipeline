-- 反爬：对外文章 ID 改为随机 public_id（16 位十六进制），不再暴露连续自增 id
ALTER TABLE items ADD COLUMN public_id TEXT;

-- 回填历史数据（randomblob 每行独立随机；64 bit 空间，碰撞概率可忽略）
UPDATE items
SET public_id = lower(hex(randomblob(8)))
WHERE public_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_items_public_id ON items(public_id);
