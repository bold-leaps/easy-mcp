'use strict';

const { spawn, execFile } = require('child_process');

const jobs = new Map(); // id -> { id, command, pid, startedAt, status, exitCode, log }
let jobSeq = 0;

// Kill the whole process tree: on Windows a job often runs through cmd.exe
// (npm run dev -> node), and killing only the parent leaves the dev server
// alive holding its port.
function killJob(job) {
  if (!job || !job.pid || (job.status && !['running', 'stopping'].includes(job.status))) return false;
  job.status = 'stopping';
  if (process.platform === 'win32') {
    try {
      execFile('taskkill', ['/PID', String(job.pid), '/T', '/F'], { windowsHide: true }, () => {});
      return true;
    } catch {}
  }
  try { process.kill(-job.pid, 'SIGTERM'); return true; } catch {}
  try { process.kill(job.pid, 'SIGTERM'); return true; } catch {}
  return false;
}

function shellCommand(command) {
  return process.platform === 'win32'
    ? { file: 'cmd.exe', args: ['/d', '/s', '/c', command] }
    : { file: '/bin/sh', args: ['-c', command] };
}

function startJob(command, projectRoot) {
  const id = `job-${++jobSeq}`;
  const { file, args: sargs } = shellCommand(command);
  const child = spawn(file, sargs, { cwd: projectRoot, windowsHide: true, detached: process.platform !== 'win32' });
  const job = {
    id,
    command,
    pid: child.pid,
    startedAt: new Date().toISOString(),
    status: 'running',
    exitCode: null,
    log: ''
  };
  const push = d => {
    job.log += d.toString();
    if (job.log.length > 200000) job.log = job.log.slice(-200000);
  };
  child.stdout.on('data', push);
  child.stderr.on('data', push);
  child.on('close', code => {
    if (job.status !== 'stopping' && job.status !== 'stopped') job.status = 'exited';
    job.exitCode = code;
    job.finishedAt = new Date().toISOString();
  });
  child.on('error', err => {
    job.status = 'error';
    job.finishedAt = new Date().toISOString();
    job.log += `\n${err.message}`;
  });
  jobs.set(id, job);
  return job;
}

module.exports = {
  jobs,
  killJob,
  shellCommand,
  startJob
};
