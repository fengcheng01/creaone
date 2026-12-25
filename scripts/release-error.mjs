export function conciseError(error, { maxLength = 600 } = {}) {
  const name = String(error?.name || 'Error').split(/\s+/u)[0] || 'Error';
  const raw = String(error?.message || error || '未知错误').replace(/\s+/gu, ' ').trim();
  const message = raw.length > maxLength ? `${raw.slice(0, maxLength)}…` : raw;
  return `${name}: ${message}`;
}

export function runCli(main) {
  Promise.resolve().then(main).catch(error => {
    console.error(conciseError(error));
    process.exitCode = 1;
  });
}
