'use strict';

const { spawn, execFile } = require('child_process');

const jobs = new Map(); // id -> { id, command, pid, startedAt, status, exitCode, log }
let jobSeq = 0;

// Kill the whole process tree: on Windows a job often runs through cmd.exe
// (npm run dev -> node), and killing only the parent leaves the dev server
// alive holding its port.
function killJob(job) {
  if (!job || !job.pid) return;
  if (process.platform === 'win32') {
    try {
      execFile('taskkill', ['/PID', String(job.pid), '/T', '/F'], { windowsHide: true }, () => {});
      return;
    } catch {}
  }
  try {
    process.kill(job.pid);
  } catch {}
}

function shellCommand(command) {
  return process.platform === 'win32'
    ? { file: 'cmd.exe', args: ['/d', '/s', '/c', command] }
    : { file: '/bin/sh', args: ['-c', command] };
}

function startJob(command, projectRoot) {
  const id = `job-${++jobSeq}`;
  const { file, args: sargs } = shellCommand(command);
  const child = spawn(file, sargs, { cwd: projectRoot, windowsHide: true });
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
    job.status = 'exited';
    job.exitCode = code;
  });
  child.on('error', err => {
    job.status = 'error';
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
