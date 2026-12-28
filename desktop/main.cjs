// Szyfr Desktop — lekka powłoka Electron ładująca chat.kingops.eu/app.
// Pełne WebRTC (głos + udostępnianie ekranu). Zdalny URL ładujemy bezpiecznie:
// nodeIntegration wyłączone, contextIsolation włączone, sandbox — brak dostępu do Node ze strony.
const { app, BrowserWindow, session, desktopCapturer, shell, Menu } = require("electron");

const START = "https://chat.kingops.eu/app";
const HOST = "chat.kingops.eu";

// Zdalne audio (druga strona) ma grać bez gestu użytkownika.
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

let win;

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 380,
    minHeight: 560,
    backgroundColor: "#0b1020",
    title: "Szyfr",
    autoHideMenuBar: true,
    icon: require("path").join(__dirname, "build", process.platform === "win32" ? "icon.ico" : "icon.png"),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false, // rozmowa działa dalej, gdy okno jest w tle/zminimalizowane
    },
  });
  Menu.setApplicationMenu(null);

  const ses = win.webContents.session;

  // Zgody: mikrofon (getUserMedia) i udostępnianie ekranu (getDisplayMedia) oraz powiadomienia.
  const ALLOW = new Set(["media", "mediaKeySystem", "display-capture", "notifications", "clipboard-read", "clipboard-sanitized-write"]);
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(ALLOW.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => ALLOW.has(permission));

  // getDisplayMedia: podaj źródło ekranu (bez systemowego okna wyboru — bierzemy główny ekran).
  ses.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer.getSources({ types: ["screen", "window"] }).then((sources) => {
      const screen = sources.find((s) => s.id.startsWith("screen:")) || sources[0];
      if (screen) callback({ video: screen });
      else callback({});
    }).catch(() => callback({}));
  }, { useSystemPicker: true });

  // Spójny User-Agent (apka desktop).
  const ua = win.webContents.getUserAgent() + " SzyfrDesktop/1.0";
  win.webContents.setUserAgent(ua);

  // Linki do innych hostów otwieraj w domyślnej przeglądarce, zostań w apce dla chat.kingops.eu.
  win.webContents.setWindowOpenHandler(({ url }) => {
    try { if (new URL(url).host !== HOST) { shell.openExternal(url); return { action: "deny" }; } } catch { /* ignore */ }
    return { action: "allow" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    try { if (new URL(url).host !== HOST) { e.preventDefault(); shell.openExternal(url); } } catch { /* ignore */ }
  });

  win.loadURL(START, { userAgent: ua });
  win.on("closed", () => { win = null; });
}

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });

// Jedno uruchomienie naraz.
if (!app.requestSingleInstanceLock()) app.quit();
else app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
