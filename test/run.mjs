#!/usr/bin/env node
// bombman test-harness runner.
//
// Discovers test/cases/*.mjs, runs each in isolation (each test owns its
// own server process via test/lib/server-spawn.mjs), prints colored
// PASS/FAIL with elapsed time, and exits non-zero on any failure.

import { readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, basename } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CASES_DIR = join(__dirname, 'cases');

const PER_TEST_TIMEOUT_MS = 180_000;

// ANSI colours (skip if not a TTY so logs piped to tail/grep stay clean).
const tty = !!process.stdout.isTTY;
const c = (code, s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const green   = (s) => c('32', s);
const red     = (s) => c('31', s);
const yellow  = (s) => c('33', s);
const dim     = (s) => c('2',  s);

function discoverTests() {
  return readdirSync(CASES_DIR)
    .filter((f) => f.endsWith('.mjs'))
    .sort()
    .map((f) => ({ name: basename(f, '.mjs'), file: join(CASES_DIR, f) }));
}

async function runOne(test) {
  const url = pathToFileURL(test.file).href;
  const mod = await import(url);
  if (typeof mod.run !== 'function') {
    throw new Error(`${test.name}: missing exported run() function`);
  }
  return await Promise.race([
    mod.run(),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`timeout after ${PER_TEST_TIMEOUT_MS} ms`)), PER_TEST_TIMEOUT_MS)
    ),
  ]);
}

async function main() {
  const tests = discoverTests();
  if (tests.length === 0) {
    console.error(red('no tests found in test/cases/'));
    process.exit(2);
  }
  console.log(dim(`discovered ${tests.length} test(s):`));

  const t0 = Date.now();
  const results = [];
  for (const t of tests) {
    const ts = Date.now();
    process.stdout.write(`  ${yellow('RUN  ')} ${t.name} ... `);
    try {
      await runOne(t);
      const ms = Date.now() - ts;
      console.log(`\r  ${green('PASS ')} ${t.name} ${dim(`(${ms} ms)`)}`);
      results.push({ name: t.name, ok: true, ms });
    } catch (err) {
      const ms = Date.now() - ts;
      console.log(`\r  ${red('FAIL ')} ${t.name} ${dim(`(${ms} ms)`)}`);
      console.log(dim('       ') + red(String(err && err.message ? err.message : err)));
      if (err && err.stack && process.env.VERBOSE) {
        console.log(dim(err.stack));
      }
      results.push({ name: t.name, ok: false, ms, err: String(err && err.message ? err.message : err) });
    }
  }

  const total = Date.now() - t0;
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log('');
  console.log(`${failed === 0 ? green('SUMMARY') : red('SUMMARY')} PASSED ${passed}/${results.length} (${total} ms total)`);
  if (failed > 0) {
    for (const r of results.filter((x) => !x.ok)) {
      console.log(`  ${red('-')} ${r.name}: ${r.err}`);
    }
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(red('runner crashed:'), e);
  process.exit(2);
});
