'use strict';

const { formatSupervisorStatus } = require('./supervisor-service');

async function runStatus(service, output = process.stdout) {
  if (!service || typeof service.status !== 'function') throw new Error('supervisor service is required');
  const result = await service.status();
  output.write(`${formatSupervisorStatus(result)}\n`);
  return result;
}

module.exports = { runStatus };
