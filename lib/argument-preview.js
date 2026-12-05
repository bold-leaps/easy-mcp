'use strict';

const MAX_BYTES = 512;
const MAX_DISPLAY_CELLS = 256;
const MAX_INPUT_STRING_BYTES = 8192;
const MAX_ARRAY_ITEMS = 1000;
const MAX_UNKNOWN_KEYS = 128;
const SECRET_KEY = /(?:token|secret|password|passwd|authorization|cookie|credential|private.?key|pairing|proof|signature|prompt|instruction|content|command|message|old_text|new_text|data)/i;
const SECRET_PATH = /(?:^|[\\/])(?:\.env(?:\.|$)|.*(?:token|secret|password|credential|private.?key).*)/i;
const ANSI_OR_CONTROL = /(?:\x1b\][^\x07]*(?:\x07|$)|\x1b\[[0-?]*[ -/]*[@-~]|[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069])/g;
const UNSAFE_PATH_INPUT = /(?:\x1b\][^\x07]*(?:\x07|$)|\x1b\[[0-?]*[ -/]*[@-~]|[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069])/;

function safeText(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > MAX_INPUT_STRING_BYTES) return '';
  return value
    .replace(ANSI_OR_CONTROL, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function graphemes(value) {
  const text = String(value || '');
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    return [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].map(item => item.segment);
  }
  return Array.from(text);
}

// Width policy: Unicode grapheme clusters are never split. This models the
// common UTF-8 terminal behavior: combining/format-only clusters are zero,
// emoji clusters (including ZWJ sequences, flags, modifiers, and keycaps) are
// two cells, East Asian/fullwidth clusters are two, and other clusters are
// one. Exact widths can vary with terminal font/rendering, so previews remain
// bounded and are padded conservatively before being emitted.
function graphemeCellWidth(cluster) {
  const codePoints = [...String(cluster || '')].map(ch => ch.codePointAt(0));
  if (!codePoints.length || codePoints.every(cp => (cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f))) return 0;
  if (codePoints.some(cp => cp >= 0x1f000 && cp <= 0x1faff) || codePoints.includes(0x20e3) || codePoints.includes(0x200d)) return 2;
  const cp = codePoints[0];
  if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6)) return 2;
  return 1;
}

function cellWidth(value) {
  return graphemes(value).reduce((total, cluster) => total + graphemeCellWidth(cluster), 0);
}

function truncateGrapheme(value, maxCells, width = cellWidth) {
  const text = safeText(value);
  if (width(text) <= maxCells) return { text, truncated: false };
  let out = '';
  let used = 0;
  for (const part of graphemes(text)) {
    const partWidth = width(part);
    if (used + partWidth > maxCells) break;
    out += part;
    used += partWidth;
  }
  return { text: out, truncated: true };
}

function safePath(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > MAX_INPUT_STRING_BYTES) return null;
  if (UNSAFE_PATH_INPUT.test(value) || value.includes('%')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.includes('?') || value.includes('#') || value.includes('@')) return null;
  const text = safeText(value).replace(/\\/g, '/');
  const segments = text.toLowerCase().split('/');
  const protectedSegment = new Set(['.git', '.ssh', '.aws', '.netrc', '.npmrc', 'id_rsa', 'id_ed25519', 'credentials', 'credential', 'secrets', 'secret', 'tokens', 'token', 'passwords', 'private']);
  if (!text || text.startsWith('/') || text.startsWith('//') || /^[a-z]:\//i.test(text) || text.startsWith('~') || text.includes('..') || segments.some(segment => protectedSegment.has(segment) || /\.(?:pem|key|p12|pfx)$/i.test(segment)) || SECRET_PATH.test(text)) return null;
  return text;
}

function bytes(value) {
  return typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= MAX_INPUT_STRING_BYTES
    ? `[${Buffer.byteLength(value, 'utf8')} bytes]`
    : '[omitted]';
}

function number(value) {
  return (typeof value === 'number' || (typeof value === 'string' && value.length <= 32)) && Number.isFinite(Number(value)) ? String(Number(value)) : null;
}

function safeAgentId(value) {
  return typeof value === 'string' && /^tab:\d{1,9}\/pane:\d{1,9}$/.test(value) ? value : null;
}

function safeTaskId(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value) ? value : null;
}

function safeMode(value) {
  return ['auto', 'queue', 'steer', 'interrupt'].includes(value) ? value : null;
}

function buildRawPreview(toolName, args) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const pathValue = safePath(a.path);
  const parts = [];
  const addPath = () => { if (pathValue) parts.push(`path=${pathValue}`); else if (a.path != null) parts.push('path=[omitted]'); };
  switch (String(toolName || '')) {
    case 'read_file': addPath(); if (number(a.start_line)) parts.push(`lines=${number(a.start_line)}-${number(a.end_line) || 'end'}`); break;
    case 'read_file_binary': addPath(); if (number(a.max_bytes)) parts.push(`max=${number(a.max_bytes)}`); break;
    case 'read_files': {
      const files = Array.isArray(a.paths) && a.paths.length <= MAX_ARRAY_ITEMS ? a.paths : [];
      if (Array.isArray(a.paths)) parts.push(`files=${Math.min(a.paths.length, MAX_ARRAY_ITEMS)}${a.paths.length > MAX_ARRAY_ITEMS ? '+' : ''}`);
      const first = safePath(files[0]);
      if (first) parts.push(`first=${first}`);
      break;
    }
    case 'write_file': addPath(); if (a.content != null) parts.push(`content=${bytes(a.content)}`); break;
    case 'write_file_binary': addPath(); if (a.data != null) parts.push(`data=[base64 omitted]`); break;
    case 'write_files': {
      const files = Array.isArray(a.files) ? a.files : [];
      parts.push(`files=${Math.min(files.length, MAX_ARRAY_ITEMS)}${files.length > MAX_ARRAY_ITEMS ? '+' : ''}`);
      const first = safePath(files[0] && typeof files[0] === 'object' ? files[0].path : null);
      if (first) parts.push(`first=${first}`);
      break;
    }
    case 'edit_file': addPath(); if (a.old_text != null) parts.push(`old=${bytes(a.old_text)}`); if (a.new_text != null) parts.push(`new=${bytes(a.new_text)}`); break;
    case 'delete_file': addPath(); break;
    case 'list_directory': addPath(); break;
    case 'search_files': addPath(); parts.push('query=[redacted]'); break;
    case 'get_file_info': addPath(); break;
    case 'git_status': case 'git_diff': addPath(); break;
    case 'git_log': addPath(); if (number(a.limit)) parts.push(`limit=${number(a.limit)}`); break;
    case 'git_commit_preview': {
      const repo = safePath(a.repository); if (repo) parts.push(`repo=${repo}`);
      if (Array.isArray(a.paths)) parts.push(`files=${a.paths.length}`);
      parts.push('message=[omitted]'); break;
    }
    case 'git_commit': case 'git_commit_status': parts.push('operation=[bounded id]'); break;
    case 'agent_status': case 'list_agents': break;
    case 'send_agent_message': case 'agent_task': {
      const agentId = safeAgentId(a.agent_id); if (agentId) parts.push(`agent=${agentId}`);
      const mode = safeMode(a.submission_mode); if (mode) parts.push(`mode=${mode}`);
      if (a.text != null) parts.push(`text=${bytes(a.text)}`);
      break;
    }
    case 'agent_task_status': case 'agent_task_result': case 'agent_task_verify': { const taskId = safeTaskId(a.task_id); if (taskId) parts.push(`task=${taskId}`); break; }
    case 'read_agent_terminal': { const agentId = safeAgentId(a.agent_id); if (agentId) parts.push(`agent=${agentId}`); if (number(a.lines)) parts.push(`lines=${number(a.lines)}`); break; }
    case 'fetch_url': {
      // Host identity is only safe when supplied by the actual fetch_url
      // validator. This pure formatter performs no DNS/network validation.
      parts.push('host=[omitted]');
      break;
    }
    case 'execute_command': case 'start_job': {
      // Owner-facing management preview; persistent audit logs remain metadata-only.
      if (typeof a.command === 'string') parts.push(`command=${safeText(a.command.slice(0, MAX_INPUT_STRING_BYTES / 4))}`);
      break;
    }
    default: {
      let count = 0;
      let inspected = 0;
      for (const key in a) {
        if (++inspected > MAX_UNKNOWN_KEYS) break;
        if (Object.prototype.hasOwnProperty.call(a, key) && !SECRET_KEY.test(key)) {
          count++;
        }
      }
      if (count) parts.push(`args=${count}${count >= MAX_ARRAY_ITEMS ? '+' : ''}`);
      break;
    }
  }
  return parts.join(' ');
}

function buildToolArgumentPreview(toolName, args) {
  try {
    if (typeof toolName !== 'string' || Buffer.byteLength(toolName, 'utf8') > 128 || !args || typeof args !== 'object' || Array.isArray(args) || Object.getPrototypeOf(args) !== Object.prototype) return { preview: '', truncated: false };
    const raw = buildRawPreview(toolName, args);
    if (!raw) return { preview: '', truncated: false };
    const clipped = truncateGrapheme(raw, MAX_DISPLAY_CELLS);
    let preview = clipped.text;
    let truncated = clipped.truncated || (['execute_command', 'start_job'].includes(toolName) && typeof args.command === 'string' && args.command.length > MAX_INPUT_STRING_BYTES / 4);
    if (Buffer.byteLength(preview, 'utf8') > MAX_BYTES) {
      let bounded = '';
      let used = 0;
      for (const part of graphemes(preview)) {
        const size = Buffer.byteLength(part, 'utf8');
        if (used + size > MAX_BYTES) break;
        bounded += part;
        used += size;
      }
      preview = bounded;
      truncated = true;
    }
    return { preview, truncated };
  } catch {
    return { preview: '', truncated: false };
  }
}

module.exports = { MAX_BYTES, MAX_DISPLAY_CELLS, buildToolArgumentPreview, safeText, truncateGrapheme, cellWidth };
