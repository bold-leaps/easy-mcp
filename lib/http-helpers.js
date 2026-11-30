'use strict';

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req, maxBytes = 10_000_000) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', d => {
      body += d;
      if (body.length > maxBytes) req.destroy();
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

module.exports = {
  sendJson,
  readBody
};
