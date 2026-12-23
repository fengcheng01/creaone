function safeValue(value) {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return value;
  }
  return undefined;
}

function describeHandle(handle) {
  if (!handle || typeof handle !== 'object') return { type: typeof handle };
  const description = { type: handle.constructor?.name || 'Object' };
  for (const key of [
    'pid', 'fd', 'path', 'spawnfile', 'localAddress', 'localPort', 'remoteAddress', 'remotePort',
    'destroyed', 'killed', 'exitCode', 'signalCode',
  ]) {
    try {
      const value = safeValue(handle[key]);
      if (value !== undefined) description[key] = value;
    } catch {}
  }
  try {
    if (Array.isArray(handle.spawnargs)) description.spawnargs = handle.spawnargs.map(String);
  } catch {}
  return description;
}

function collectDiagnostics() {
  const handles = typeof process._getActiveHandles === 'function'
    ? process._getActiveHandles().map(describeHandle)
    : [];
  const requests = typeof process._getActiveRequests === 'function'
    ? process._getActiveRequests().map(describeHandle)
    : [];
  return {
    pid: process.pid,
    uptimeSeconds: process.uptime(),
    memoryUsage: process.memoryUsage(),
    activeResources: typeof process.getActiveResourcesInfo === 'function'
      ? process.getActiveResourcesInfo()
      : [],
    activeHandles: handles,
    activeRequests: requests,
  };
}

process.channel?.unref();

process.on('message', message => {
  if (message?.type !== 'diagnose' || !process.connected) return;
  try {
    process.send({
      type: 'full-test-diagnostics',
      requestId: message.requestId,
      diagnostic: collectDiagnostics(),
    });
  } catch {}
});
