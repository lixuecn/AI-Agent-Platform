-- 18 第 3 轮 R3-S01：补齐历史 Run 的取消来源。
-- 新规则只以 cancel_requested_at 判断“因用户取消转入结果不明”（核对后按取消收尾、不计费）。
-- 旧版有两处写 Run 错误码 CANCEL_OUTCOME_UNKNOWN 而可能没有 cancel_requested_at：
--   a) 编排器因失败/超时停止工作流（不是用户取消），错误信息以“工作流已停止”开头 → 改为独立错误码；
--   b) cancelRun 在排队/等待重试时直接取消（用户取消），错误信息以“已取消”开头 → 补记取消时刻。
-- 其余（来源无法判断）按取消处理：宁可少收，不可错收。

UPDATE "runs"
SET "error_code" = 'WORKFLOW_OUTCOME_UNKNOWN'
WHERE "error_code" = 'CANCEL_OUTCOME_UNKNOWN'
  AND "cancel_requested_at" IS NULL
  AND "error_message" LIKE '工作流已停止%';

UPDATE "runs"
SET "cancel_requested_at" = "updated_at"
WHERE "error_code" = 'CANCEL_OUTCOME_UNKNOWN'
  AND "cancel_requested_at" IS NULL;
