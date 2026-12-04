'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const APPROVED_SOURCE_SHA = '1b64273bbf767b55ea854ec3da54847d94f46712';
const BROWSERS = ['chrome', 'firefox'];
const FILES = ['background.js', 'control-center.html', 'control-center.js', 'core.js', 'icon.png', 'manifest.json', 'popup.html', 'popup.js', 'ui.css'];
const SECRET_MARKERS = [Buffer.from('BEGIN PRIVATE KEY'), Buffer.from('BEGIN RSA PRIVATE KEY'), Buffer.from('gho_'), Buffer.from('EASY_MCP_TOKEN'), Buffer.from('/root/'), Buffer.from('/home/')];
const APPROVED_BROWSER_PREFIXES = ['integrations/browser/src', 'integrations/browser/build.js', 'integrations/browser/contract-v1.json', 'integrations/browser/dist'];

function parseArgs(argv) {
  const args = { output: path.resolve('release/browser-manual-v1.3'), sourceSha: process.env.SOURCE_SHA || '' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--output') args.output = path.resolve(argv[++i] || '');
    else if (argv[i] === '--source-sha') args.sourceSha = argv[++i] || '';
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  if (!/^[0-9a-f]{40}$/i.test(args.sourceSha)) throw new Error('source SHA must be exactly 40 hexadecimal characters');
  if (args.sourceSha.toLowerCase() !== APPROVED_SOURCE_SHA) throw new Error(`source SHA is not approved: ${args.sourceSha}`);
  return args;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipStored(entries) {
  const dosDate = 33; // 1980-01-01, the minimum valid DOS date.
  const local = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0, 6);
    header.writeUInt16LE(0, 8); header.writeUInt16LE(0, 10); header.writeUInt16LE(dosDate, 12);
    header.writeUInt32LE(crc, 14); header.writeUInt32LE(entry.data.length, 18); header.writeUInt32LE(entry.data.length, 22);
    header.writeUInt16LE(name.length, 26); header.writeUInt16LE(0, 28);
    local.push(header, name, entry.data);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0); directory.writeUInt16LE(20, 4); directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0, 8); directory.writeUInt16LE(0, 10); directory.writeUInt16LE(0, 12); directory.writeUInt16LE(dosDate, 14);
    directory.writeUInt32LE(crc, 16); directory.writeUInt32LE(entry.data.length, 20); directory.writeUInt32LE(entry.data.length, 24);
    directory.writeUInt16LE(name.length, 28); directory.writeUInt16LE(0, 30); directory.writeUInt16LE(0, 32);
    directory.writeUInt16LE(0, 34); directory.writeUInt16LE(0, 36); directory.writeUInt32LE((0o100644 << 16) >>> 0, 38); directory.writeUInt32LE(offset, 42);
    central.push(directory, name);
    offset += header.length + name.length + entry.data.length;
  }
  const centralData = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(0, 4); end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(centralData.length, 12); end.writeUInt32LE(offset, 16); end.writeUInt16LE(0, 20);
  return Buffer.concat([...local, centralData, end]);
}

function assertSafeTree(directory, browser) {
  const names = fs.readdirSync(directory).sort();
  if (names.length !== FILES.length || names.some((name, index) => name !== FILES[index])) throw new Error(`unexpected browser distribution files in ${directory}`);
  for (const name of names) {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`non-regular browser artifact: ${file}`);
    const data = fs.readFileSync(file);
    if (SECRET_MARKERS.some(marker => data.includes(marker))) throw new Error(`sensitive marker found in ${file}`);
    if (name === 'manifest.json') {
      const manifest = JSON.parse(data.toString('utf8'));
      const expectedName = browser === 'chrome' ? 'Easy MCP Completion Notifications (Chrome MV3)' : 'Easy MCP Completion Notifications (Firefox)';
      const expectedBackground = browser === 'chrome' ? { service_worker: 'background.js' } : { scripts: ['core.js', 'background.js'] };
      if (manifest.manifest_version !== 3 || manifest.version !== '0.1.3' || manifest.name !== expectedName || JSON.stringify(manifest.background) !== JSON.stringify(expectedBackground)) throw new Error(`invalid ${browser} manifest identity or background in ${file}`);
      if (manifest.content_scripts || manifest.web_accessible_resources) throw new Error(`unexpected content injection in ${file}`);
    }
  }
}

function approvedTreeFiles(repoRoot, sourceSha) {
  const output = execFileSync('git', ['-C', repoRoot, 'ls-tree', '-r', '--name-only', sourceSha, '--', ...APPROVED_BROWSER_PREFIXES], { encoding: 'utf8' });
  return output.trim().split('\n').filter(Boolean).sort();
}

function assertApprovedTree(repoRoot, sourceSha) {
  const files = approvedTreeFiles(repoRoot, sourceSha);
  if (!files.length) throw new Error('approved Git tree has no browser files');
  for (const relative of files) {
    const current = path.join(repoRoot, relative);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) throw new Error(`browser input missing or non-regular: ${relative}`);
    const approved = execFileSync('git', ['-C', repoRoot, 'show', `${sourceSha}:${relative}`]);
    const actual = fs.readFileSync(current);
    if (!actual.equals(approved)) throw new Error(`browser input drift from approved source tree: ${relative}`);
  }
}

function notes(sourceSha) {
  return `# Easy MCP browser manual prerelease .3\n\nSource SHA: \`${sourceSha}\`\nExtension version: \`0.1.3\`\n\nThis is the reviewed exact-task/manual-only prerelease. The feed is disabled by default; browser draft insertion, automatic Send, production origins, and future-agent monitoring remain disabled.\n\nChrome: extract the Chrome ZIP, open chrome://extensions, enable Developer mode, and choose Load unpacked.\n\nFirefox: extract the Firefox ZIP, open about:debugging#/runtime/this-firefox, choose Load Temporary Add-on, and select manifest.json. A signed add-on is required for persistent Firefox installation outside temporary development loading.\n\nThe extension has no bundled credentials. Local server provisioning and an observer token are separate, explicit, local-admin-only steps.\n\nThe bounded regression gate writes its per-lane report to \`release/bounded-run/RESULTS.md\`; unavailable optional capabilities are named there rather than silently omitted. \`TEST-RESULTS.md\` in this release directory is the reviewed packaging evidence snapshot and running the gate never rewrites it.\n\nThis prerelease supersedes neither the existing .1 nor .2 release nor any live installation until separately reviewed and approved.\n`;
}

function main() {
  const { output, sourceSha } = parseArgs(process.argv.slice(2));
  const repoRoot = path.resolve('.');
  assertApprovedTree(repoRoot, sourceSha);
  fs.mkdirSync(output, { recursive: true });
  const generated = new Set(['RELEASE-NOTES.md', 'SHA256SUMS', 'TEST-RESULTS.md', ...BROWSERS.map(browser => `easy-mcp-browser-${browser}-manual-v1.3.zip`)]);
  const extras = fs.readdirSync(output).filter(name => !generated.has(name));
  if (extras.length) throw new Error(`unexpected files in output directory: ${extras.join(', ')}`);
  const archives = [];
  for (const browser of BROWSERS) {
    const directory = path.resolve('integrations/browser/dist', browser);
    assertSafeTree(directory, browser);
    const entries = FILES.map(name => ({ name, data: fs.readFileSync(path.join(directory, name)) }));
    const archive = path.join(output, `easy-mcp-browser-${browser}-manual-v1.3.zip`);
    fs.writeFileSync(archive, zipStored(entries));
    archives.push(archive);
  }
  fs.writeFileSync(path.join(output, 'RELEASE-NOTES.md'), notes(sourceSha));
  fs.writeFileSync(path.join(output, 'SHA256SUMS'), archives.map(file => `${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')}  ${path.basename(file)}`).join('\n') + '\n');
  console.log(JSON.stringify({ source_sha: sourceSha, output, archives: archives.map(file => path.basename(file)) }));
}

if (require.main === module) main();
module.exports = { APPROVED_SOURCE_SHA, assertApprovedTree, assertSafeTree, zipStored, parseArgs, notes };
