'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = __dirname; const source = path.join(root, 'src'); const dist = path.join(root, 'dist');
const productionFiles = new Set(['background.js', 'control-center.html', 'control-center.js', 'core.js', 'icon.png.b64', 'manifest-chrome.json', 'manifest-firefox.json', 'popup.html', 'popup.js', 'ui.css']);
const testOnlyFiles = new Set(['content.js']); const knownFiles = new Set([...productionFiles, ...testOnlyFiles]);
for (const file of fs.readdirSync(source)) { const absolute = path.join(source, file); const stat = fs.lstatSync(absolute); if (!stat.isFile() || stat.isSymbolicLink() || !knownFiles.has(file)) throw new Error(`Unexpected or unsafe browser source file: ${file}`); }
for (const file of productionFiles) { const absolute = path.join(source, file); if (!fs.existsSync(absolute) || !fs.lstatSync(absolute).isFile() || fs.lstatSync(absolute).isSymbolicLink()) throw new Error(`Missing or unsafe allowlisted browser source file: ${file}`); }
for (const browser of ['chrome', 'firefox']) {
  const target = path.join(dist, browser); fs.rmSync(target, { recursive: true, force: true }); fs.mkdirSync(target, { recursive: true });
  for (const file of productionFiles) {
    if (file === 'manifest-chrome.json' || file === 'manifest-firefox.json' || file === 'icon.png.b64') continue;
    fs.copyFileSync(path.join(source, file), path.join(target, file));
  }
  fs.writeFileSync(path.join(target, 'icon.png'), Buffer.from(fs.readFileSync(path.join(source, 'icon.png.b64'), 'utf8').trim(), 'base64'));
  fs.copyFileSync(path.join(source, `manifest-${browser}.json`), path.join(target, 'manifest.json'));
}
console.log('Built integrations/browser/dist/chrome and integrations/browser/dist/firefox');
