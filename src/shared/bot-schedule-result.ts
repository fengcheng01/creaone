import { z } from 'zod';

/** 定时任务的业务结论必须由执行 Agent 明确报告；缺失时由运行时按未知结果通知。 */
export const botScheduleResultReportSchema = z.object({
  status: z.enum(['normal', 'anomaly', 'unknown']),
  summary: z.string().trim().min(1).max(16_000),
  evidenceRefs: z.array(z.string().trim().min(1).max(2_000)).max(32).default([]),
});

export type BotScheduleResultReport = z.infer<typeof botScheduleResultReportSchema>;
