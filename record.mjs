import { chromium } from 'playwright-core';
import fs from 'fs';
import path from 'path';

const FPS = 30, DURATION = 36; // one full 3-stage loop
const W = 1350, H = 1080;
const OUT = process.env.FRAMES_DIR;

fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({
  executablePath: process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-linux64/chrome-headless-shell',
  args: ['--no-sandbox', '--use-angle=swiftshader-webgl'],
});
const page = await browser.newPage({ viewport: { width: W, height: H } });
page.on('console', (m) => console.log('[page]', m.text()));
await page.goto('http://localhost:8642/?record', { waitUntil: 'load' });
await page.waitForFunction('window.__ready === true', null, { timeout: 60000 });
console.log('page ready, rendering', FPS * DURATION, 'frames');

const total = FPS * DURATION;
for (let f = 0; f < total; f++) {
  const dataUrl = await page.evaluate((t) => window.__frame(t), f / FPS);
  fs.writeFileSync(
    path.join(OUT, String(f).padStart(4, '0') + '.png'),
    Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64')
  );
  if (f % 90 === 0) console.log(`frame ${f}/${total} (t=${(f / FPS).toFixed(1)}s)`);
}
await browser.close();
console.log('done');
