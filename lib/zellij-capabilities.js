'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

const MAX_LINE_BYTES = 256 * 1024;
const MAX_BUFFER_BYTES = 2 * 1024 * 1024;

function versionOf(text) {
  const match = String(text || '').match(/zellij\s+(\d+)\.(\d+)\.(\d+)/i);
  return match ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), text: match[0] } : null;
}

function commandArgs(args, session = null) {
  return session ? ['--session', String(session), ...args] : [...args];
}

function resolveBinary(binary, pathValue = process.env.PATH) {
  if (String(binary).includes('/') || String(binary).includes('\\')) return fs.realpathSync(binary);
  for (const directory of String(pathValue || '').split(':')) {
    if (!directory) continue;
    const candidate = `${directory}/${binary}`;
    try {
      if (fs.statSync(candidate).isFile()) return fs.realpathSync(candidate);
    } catch {}
  }
  throw Object.assign(new Error('executable not found'), { code: 'ENOENT' });
}

function probe(binary = 'zellij', { env = process.env, execSync = execFileSync, session = null } = {}) {
  const result = {
    binary,
    resolved_binary: null,
    version: null,
    version_text: null,
    binary_sha256: null,
    session: session || null,
    available: false,
    capabilities: { targeted_paste: false, targeted_enter: false, pane_json: false, subscribe_json: false, lifecycle_events: false },
    errors: []
  };
  try {
    result.resolved_binary = resolveBinary(binary, env.PATH || process.env.PATH);
    result.binary_sha256 = crypto.createHash('sha256').update(fs.readFileSync(result.resolved_binary)).digest('hex');
  } catch (error) {
    result.errors.push(`binary:${error.code || 'unavailable'}`);
    return result;
  }
  try {
    result.version_text = String(execSync(binary, ['--version'], { env, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'pipe'] }));
    result.version = versionOf(result.version_text);
    result.available = Boolean(result.version);
  } catch (error) { result.errors.push(`version:${error.code || 'failed'}`); return result; }
  const help = (args, name) => {
    try { return String(execSync(binary, commandArgs(args, session), { env, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'pipe'] })); }
    catch (error) { result.errors.push(`${name}:${error.code || 'failed'}`); return ''; }
  };
  const paste = help(['action', 'paste', '--help'], 'paste_help');
  const enter = help(['action', 'write', '--help'], 'write_help');
  const panes = help(['action', 'list-panes', '--help'], 'list_panes_help');
  const subscribe = help(['subscribe', '--help'], 'subscribe_help');
  const events = help(['events', '--help'], 'events_help');
  result.capabilities.targeted_paste = /--pane-id/.test(paste);
  result.capabilities.targeted_enter = /write/.test(enter) || /--pane-id/.test(enter);
  result.capabilities.pane_json = /--json/.test(panes);
  result.capabilities.subscribe_json = /--format[^\n]*json|possible values[^\n]*json/i.test(subscribe);
  result.capabilities.lifecycle_events = !/unexpected|wasn't expected|invalid/i.test(events) && /event/i.test(events);
  return result;
}

function parseSubscribeLine(line, maxBytes = MAX_LINE_BYTES) {
  const text = Buffer.isBuffer(line) ? line.toString('utf8') : String(line || '');
  if (Buffer.byteLength(text) > maxBytes) return { ok: false, error: 'line_too_large' };
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'object_required' };
    return { ok: true, value };
  } catch { return { ok: false, error: 'invalid_json' }; }
}

class ZellijStreamObserver extends EventEmitter {
  constructor({ binary = 'zellij', session = null, paneId, env = process.env, spawnImpl = spawn, reconnect = true, maxBufferBytes = MAX_BUFFER_BYTES } = {}) {
    super();
    if (paneId == null) throw new Error('paneId is required');
    this.binary = binary; this.session = session; this.paneId = paneId; this.env = env; this.spawnImpl = spawnImpl;
    this.reconnect = reconnect === true; this.maxBufferBytes = maxBufferBytes; this.child = null; this.timer = null; this.stopped = true; this.epoch = 0; this.buffer = '';
  }

  start() {
    this.stopped = false; this.epoch += 1; this._spawn(this.epoch); return this.epoch;
  }

  stop() {
    this.stopped = true; this.epoch += 1; if (this.timer) clearTimeout(this.timer); this.timer = null;
    if (this.child) this.child.kill('SIGTERM'); this.child = null; this.buffer = '';
  }

  _spawn(epoch) {
    if (this.stopped || epoch !== this.epoch) return;
    const args = commandArgs(['subscribe', '--format', 'json', '--pane-id', String(this.paneId)], this.session);
    let child;
    try { child = this.spawnImpl(this.binary, args, { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { this.emit('error', { epoch, code: error.code || 'spawn_failed' }); return; }
    this.child = child; this.buffer = '';
    child.stdout?.on('data', chunk => this._data(epoch, chunk));
    child.stderr?.on('data', chunk => { if (Buffer.byteLength(String(chunk)) <= 4096) this.emit('diagnostic', { epoch, text: String(chunk).trim().slice(0, 4096) }); });
    child.once('error', error => this.emit('error', { epoch, code: error.code || 'stream_error' }));
    child.once('close', (code, signal) => {
      if (this.child === child) this.child = null;
      this.emit('close', { epoch, code, signal });
      if (!this.stopped && this.reconnect && epoch === this.epoch) {
        this.timer = setTimeout(() => {
          this.timer = null;
          if (this.stopped || epoch !== this.epoch) return;
          this.epoch = epoch + 1;
          this._spawn(this.epoch);
        }, 100);
      }
    });
  }

  _data(epoch, chunk) {
    this.buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    if (Buffer.byteLength(this.buffer) > this.maxBufferBytes) {
      this.emit('error', { epoch, code: 'stream_buffer_limit' });
      this.stop();
      return;
    }
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, ''); this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      const parsed = parseSubscribeLine(line);
      if (parsed.ok) this.emit('observation', { epoch, value: parsed.value });
      else this.emit('diagnostic', { epoch, code: parsed.error });
    }
  }
}

module.exports = { MAX_LINE_BYTES, MAX_BUFFER_BYTES, versionOf, commandArgs, probe, parseSubscribeLine, ZellijStreamObserver };
