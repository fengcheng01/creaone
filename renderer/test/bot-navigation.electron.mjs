import { app, BrowserWindow } from "electron";
import { join } from "node:path";

const home = process.env.BOT_NAV_HOME;
app.setPath("userData", join(home, "profile"));
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1280, height: 800, webPreferences: { backgroundThrottling: false } });
  win.webContents.on("console-message", (_event, details) => {
    if (details.level === "error") console.error(details.message);
  });
  await win.loadFile(join(home, "index.html"));
  const id = await win.webContents.executeJavaScript(`window.verifyNavigation(${process.env.BOT_NAV_FIXTURE})`);
  win.webContents.session.flushStorageData();
  console.log("BOT_NAV_PASSED", id);
  app.quit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});
