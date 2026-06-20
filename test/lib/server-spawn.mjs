// Spawn helper for the bombman-server C binary. Each test gets its own
// dedicated process for isolation; we kill the process group on exit so
// stragglers don't accumulate across tests.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const BIN = '/home/gb/git/bombman/server-c/build/bombman-server';

const REGISTRY = new Set();
let exitHooked = false;
function hookExitOnce() {
  if (exitHooked) return;
  exitHooked = true;
  const killAll = () => {
    for (const { kill } of REGISTRY) {
      try { kill(); } catch (_) { /* noop */ }
    }
    REGISTRY.clear();
  };
  process.on('exit', killAll);
  process.on('SIGINT', () => { killAll(); process.exit(130); });
  process.on('SIGTERM', () => { killAll(); process.exit(143); });
}

/**
 * Start a server.
 *
 * @param {object} opts
 * @param {number} [opts.mode=0]       — game mode 0..3
 * @param {number} [opts.port=8090]    — TCP listen port
 * @param {number|string} [opts.bots=0] — -b N or 'auto'
 * @param {number} [opts.difficulty=1] — -d 0..2
 * @param {number} [opts.seed]         — -s SEED (pin the map for reproducibility)
 * @param {number} [opts.bootTimeoutMs=2000]
 *
 * @returns {Promise<{proc, kill, port, stderrBuf}>}
 */
export function startServer({
  mode = 0,
  port = 8090,
  bots = 0,
  difficulty = 1,
  seed,
  bootTimeoutMs = 2000,
} = {}) {
  if (!existsSync(BIN)) {
    return Promise.reject(new Error(`bombman-server binary not found at ${BIN}`));
  }
  hookExitOnce();

  const args = ['-p', String(port), '-m', String(mode), '-d', String(difficulty)];
  if (bots !== 0 && bots !== '0') args.push('-b', String(bots));
  if (typeof seed === 'number' && seed > 0) args.push('-s', String(seed >>> 0));

  return new Promise((resolve, reject) => {
    const proc = spawn(BIN, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true, // own process group so kill(-pid) hits the group
    });

    let stdoutBuf = '';
    const stderrBuf = { text: '' };
    let resolved = false;

    const tryResolve = () => {
      if (resolved) return;
      if (stdoutBuf.includes('listening')) {
        resolved = true;
        clearTimeout(bootTimer);
        resolve({ proc, kill, port, stderrBuf });
      }
    };

    proc.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      tryResolve();
    });
    proc.stderr.on('data', (chunk) => {
      // Cap captured stderr at 16 KB so we don't balloon on a chatty crash.
      const s = chunk.toString('utf8');
      if (stderrBuf.text.length < 16384) {
        stderrBuf.text += s.slice(0, 16384 - stderrBuf.text.length);
      }
    });
    proc.on('error', (err) => {
      if (!resolved) {
        clearTimeout(bootTimer);
        reject(err);
      }
    });
    proc.on('exit', (code) => {
      if (!resolved) {
        clearTimeout(bootTimer);
        reject(new Error(`server exited before boot (code=${code}) stderr=${stderrBuf.text}`));
      }
    });

    function kill() {
      REGISTRY.delete(handle);
      if (proc.exitCode !== null || proc.signalCode) return;
      try {
        // Negative pid = whole process group (detached gave us our own).
        process.kill(-proc.pid, 'SIGTERM');
      } catch (_) {
        try { proc.kill('SIGTERM'); } catch (_) {}
      }
      // Hard-kill after 300ms in case it ignores SIGTERM.
      setTimeout(() => {
        try { process.kill(-proc.pid, 'SIGKILL'); } catch (_) {}
      }, 300).unref();
    }

    const handle = { proc, kill };
    REGISTRY.add(handle);

    const bootTimer = setTimeout(() => {
      if (resolved) return;
      // Treat as best-effort success if the process is still alive — the
      // server may not flush "listening" in some edge cases.
      if (proc.exitCode === null && proc.signalCode === null) {
        resolved = true;
        resolve({ proc, kill, port, stderrBuf });
      } else {
        reject(new Error(`server boot timeout after ${bootTimeoutMs}ms`));
      }
    }, bootTimeoutMs);
  });
}
