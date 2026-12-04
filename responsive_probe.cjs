const {spawn} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');

const [htmlPath, widthArg, screenshotPath, scrollYArg] = process.argv.slice(2);
const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-hynix-chrome-'));
const chrome = spawn(chromePath, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
  '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
], {stdio: ['ignore', 'ignore', 'pipe']});

function onceDevToolsUrl() {
  return new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`Chrome startup timed out: ${stderr}`)), 20000);
    chrome.stderr.on('data', chunk => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    chrome.once('error', reject);
    chrome.once('exit', code => { clearTimeout(timer); reject(new Error(`Chrome exited ${code}: ${stderr}`)); });
  });
}

const instrument = String.raw`
window.__clippedLabels = [];
const originalFillText = CanvasRenderingContext2D.prototype.fillText;
CanvasRenderingContext2D.prototype.fillText = function(text, x, y, ...rest) {
  const width = this.measureText(String(text)).width;
  const logicalWidth = this.canvas.width / (window.devicePixelRatio || 1);
  let left = x, right = x;
  if (this.textAlign === 'center') { left -= width / 2; right += width / 2; }
  else if (this.textAlign === 'right' || this.textAlign === 'end') left -= width;
  else right += width;
  if (left < -0.5 || right > logicalWidth + 0.5) {
    window.__clippedLabels.push({id: this.canvas.id, text: String(text), left, right, logicalWidth});
  }
  return originalFillText.call(this, text, x, y, ...rest);
};
`;

const measurement = `(() => {
  const canvases = [...document.querySelectorAll('.chart-card')].map(card => {
    const canvas = card.querySelector('canvas');
    const style = getComputedStyle(card);
    const contentRight = card.getBoundingClientRect().right
      - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight);
    return {id: canvas.id, overflow: canvas.getBoundingClientRect().right - contentRight,
      backingWidth: canvas.width, cssWidth: canvas.getBoundingClientRect().width};
  });
  return {
    viewport: innerWidth,
    pageOverflow: document.documentElement.scrollWidth - innerWidth,
    "canvasOverflow": canvases.reduce((max, c) => Math.max(max, c.overflow), -Infinity),
    sentimentBarWidth: document.querySelector('.sent-bar').getBoundingClientRect().width,
    hintOverlapsHeader: (() => {
      const hint = document.querySelector('.refresh-hint').getBoundingClientRect();
      const header = document.querySelector('header').getBoundingClientRect();
      return hint.left < header.right && hint.right > header.left
        && hint.top < header.bottom && hint.bottom > header.top;
    })(),
    clippedLabels: window.__clippedLabels || [],
  };
})()`;

(async () => {
  let ws, browserWsUrl;
  try {
    browserWsUrl = await onceDevToolsUrl();
    const port = new URL(browserWsUrl).port;
    const pages = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json());
    const page = pages.find(p => p.type === 'page');
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, {once: true});
      ws.addEventListener('error', reject, {once: true});
    });
    let nextId = 0;
    const pending = new Map();
    const loaded = new Promise(resolve => ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.method === 'Page.loadEventFired') resolve();
    }));
    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (!message.id) return;
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      if (message.error) request.reject(new Error(JSON.stringify(message.error)));
      else request.resolve(message.result);
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, {resolve, reject});
      ws.send(JSON.stringify({id, method, params}));
    });
    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width: Number(widthArg), height: 2200, deviceScaleFactor: 1, mobile: true,
    });
    await send('Page.addScriptToEvaluateOnNewDocument', {source: instrument});
    await send('Page.navigate', {url: pathToFileURL(path.resolve(htmlPath)).href});
    await loaded;
    const result = await send('Runtime.evaluate', {expression: measurement, returnByValue: true});
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    if (screenshotPath) {
      if (scrollYArg) {
        await send('Runtime.evaluate', {expression: `window.scrollTo(0, ${Number(scrollYArg)})`});
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      const shot = await send('Page.captureScreenshot', {format: 'png'});
      fs.writeFileSync(screenshotPath, Buffer.from(shot.data, 'base64'));
    }
    console.log(JSON.stringify(result.result.value));
  } finally {
    if (ws) ws.close();
    if (browserWsUrl) {
      const closed = chrome.exitCode !== null || chrome.signalCode !== null
        ? Promise.resolve()
        : new Promise(resolve => {
          const timer = setTimeout(() => { chrome.kill(); resolve(); }, 5000);
          chrome.once('exit', () => { clearTimeout(timer); resolve(); });
        });
      try {
        const browser = new WebSocket(browserWsUrl);
        await new Promise((resolve, reject) => {
          browser.addEventListener('open', resolve, {once: true});
          browser.addEventListener('error', reject, {once: true});
        });
        browser.send(JSON.stringify({id: 1, method: 'Browser.close'}));
      } catch {
        if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill();
      }
      await closed;
    }
    await new Promise(resolve => fs.rm(profile, {recursive: true, force: true}, error => {
      if (error) console.warn(`Chrome profile cleanup deferred: ${profile}`);
      resolve();
    }));
  }
})().catch(error => {
  console.error(error.stack || String(error));
  process.exitCode = 1;
});
