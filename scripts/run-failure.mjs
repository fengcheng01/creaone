const infrastructureStep = /^(?:Set up job|Complete job|Post Run .*|Run actions\/(?:checkout|setup-node|upload-artifact|download-artifact)@.*|安装依赖|安装 renderer .*|平台依赖只安装一次|生成.*证据|保存.*证据|保存复用证据.*|为无新增证据的全复用运行保存下载标记|保存候选.*|整理候选安装包与报告|统一验收报告文件名|下载.*|读取本次运行的实际耗时|记录排队、.*耗时|上传.*|等待同一冻结 SHA 的全部门禁证据完成并通过|清理隔离 macOS 验收钥匙串|准备隔离 macOS 验收钥匙串|按 Release ID 幂等创建或续传 Draft、逐项验签并公开|记录.*耗时|生成发布说明)$/u;

export function classifyRunFailure(run) {
  const jobs = Array.isArray(run?.jobs) ? run.jobs : [];
  const failedJobs = jobs.filter(job => job?.conclusion
    && !['success', 'skipped', 'neutral'].includes(job.conclusion));
  if (!failedJobs.length) {
    return {
      kind: run?.conclusion === 'cancelled' ? 'infrastructure' : 'unknown',
      reason: `没有可归因的失败作业（${run?.conclusion || 'unknown'}）`,
      failedJobs: [],
      failedSteps: [],
    };
  }
  if (failedJobs.every(job => job.conclusion === 'cancelled')) {
    const unassigned = failedJobs.every(job =>
      (!job.runner_id || Number(job.runner_id) === 0 || !job.runner_name)
      && (!Array.isArray(job.steps) || job.steps.length === 0));
    if (unassigned) {
      return {
        kind: 'infrastructure',
        runnerUnassigned: true,
        reason: 'Runner 未获分配或容量不足（无 runner_id 且无执行步骤）',
        failedJobs: failedJobs.map(job => job.name),
        failedSteps: [],
      };
    }
    return {
      kind: 'infrastructure',
      reason: '作业被取消或 Runner 未获分配',
      failedJobs: failedJobs.map(job => job.name),
      failedSteps: [],
    };
  }
  const failedSteps = failedJobs.flatMap(job =>
    (Array.isArray(job.steps) ? job.steps : [])
      .filter(step => ['failure', 'timed_out', 'cancelled'].includes(step?.conclusion))
      .map(step => ({
        job: job.name,
        step: step.name,
        conclusion: step.conclusion,
      })));
  if (!failedSteps.length) {
    return {
      kind: 'unknown',
      reason: '失败作业没有可归因的失败步骤',
      failedJobs: failedJobs.map(job => job.name),
      failedSteps: [],
    };
  }
  const product = failedSteps.filter(step => !infrastructureStep.test(String(step.step || '')));
  if (product.length) {
    return {
      kind: 'product',
      reason: `真实产品验证失败：${product.map(step => `${step.job}/${step.step}`).join('、')}`,
      failedJobs: failedJobs.map(job => job.name),
      failedSteps,
    };
  }
  return {
    kind: 'infrastructure',
    reason: `仅基础设施步骤失败：${failedSteps.map(step => step.step).join('、')}`,
    failedJobs: failedJobs.map(job => job.name),
    failedSteps,
  };
}
