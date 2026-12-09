'use strict';
// Renders build/icon.png (1024×1024) from an inline SVG using Electron.
// Run: npx electron build/make-icon.js
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#1c1c1f"/><stop offset="1" stop-color="#0b0b0c"/>
    </linearGradient>
  </defs>
  <rect x="80" y="80" width="864" height="864" rx="196" fill="url(#bg)"/>
  <rect x="81" y="81" width="862" height="862" rx="195" fill="none" stroke="#ffffff1f" stroke-width="2"/>
  <!-- three sessions on one perch; the active one is solid -->
  <rect x="268" y="452" width="138" height="196" rx="28" fill="none" stroke="#5c5c63" stroke-width="14"/>
  <rect x="443" y="332" width="138" height="316" rx="28" fill="#f2f2f3"/>
  <rect x="618" y="412" width="138" height="236" rx="28" fill="none" stroke="#5c5c63" stroke-width="14"/>
  <path d="M478 404 l38 28 l-38 28" fill="none" stroke="#0b0b0c" stroke-width="18" stroke-linecap="round" stroke-linejoin="round"/>
  <line x1="256" y1="704" x2="768" y2="704" stroke="#3a3a40" stroke-width="18" stroke-linecap="round"/>
</svg>`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1024, height: 1024, show: false, frame: false, transparent: true, webPreferences: { offscreen: true } });
  await win.loadURL('data:text/html,' + encodeURIComponent(`<html><body style="margin:0;background:transparent">${svg}</body></html>`));
  await new Promise((r) => setTimeout(r, 400));
  const img = await win.webContents.capturePage({ x: 0, y: 0, width: 1024, height: 1024 });
  fs.writeFileSync(path.join(__dirname, 'icon.png'), img.resize({ width: 1024, height: 1024 }).toPNG());
  app.quit();
});
