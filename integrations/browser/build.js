'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = __dirname; const source = path.join(root, 'src'); const dist = path.join(root, 'dist');
for (const browser of ['chrome', 'firefox']) {
  const target = path.join(dist, browser); fs.rmSync(target, { recursive: true, force: true }); fs.mkdirSync(target, { recursive: true });
  for (const file of fs.readdirSync(source)) {
    if (file === 'manifest-chrome.json' || file === 'manifest-firefox.json' || file === 'content.js' || file === 'icon.png.b64' || file === 'icon.svg') continue;
    fs.copyFileSync(path.join(source, file), path.join(target, file));
  }
  fs.writeFileSync(path.join(target, 'icon.png'), Buffer.from(fs.readFileSync(path.join(source, 'icon.png.b64'), 'utf8').trim(), 'base64'));
  fs.copyFileSync(path.join(source, `manifest-${browser}.json`), path.join(target, 'manifest.json'));
}
console.log('Built integrations/browser/dist/chrome and integrations/browser/dist/firefox');
