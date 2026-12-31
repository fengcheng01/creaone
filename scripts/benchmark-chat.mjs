import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { join } from 'node:path';

const home = process.argv[2];
app.setPath('userData', home);
app.setPath('sessionData', home);
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1060, height: 800, show: false,
    webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true } });
  const web = win.webContents;
  web.on('console-message', event => console.log(event.message));
  await win.loadFile(join(home, 'index.html'));
  const metrics = () => app.getAppMetrics().find(row => row.pid === web.getOSProcessId());
  const start = metrics().cpu.cumulativeCPUUsage;
  let peak = 0;
  const timer = setInterval(() => { peak = Math.max(peak, metrics().memory.workingSetSize); }, 100);
  const result = await web.executeJavaScript('window.measureChat()');
  clearInterval(timer);
  const cpuSeconds = metrics().cpu.cumulativeCPUUsage - start;
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, electron: process.versions.electron,
    ...result, cpuSeconds: +cpuSeconds.toFixed(2), peakWorkingSetMiB: Math.round(peak / 1024) }));
  await web.executeJavaScript('window.verifyChat()');
  await web.executeJavaScript('window.verifyWorkerLog()');
  await web.executeJavaScript('window.verifyLiveActivity()');
  assert.equal(result.tables, result.expectedTables);
  assert.ok(result.mounted <= 40 && result.folded && result.activityExpanded);
}).then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
