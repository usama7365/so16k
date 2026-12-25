#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { blame, scan } from '../lib/so16k.js';

const HELP = `Usage: so16k <path...> [options]

Check Android native libraries for 16 KB page size support.

  path          .apk, .aab, .aar, .so, or a directory such as node_modules
  --blame DIR   search DIR (node_modules, ~/.gradle/caches, ~/.m2/repository) for
                the package that ships each bad library; repeatable
  --all         list compatible libraries too
  --json        print machine-readable output
  --version     print the version
  --help        print this help

Exit codes: 0 all compatible, 1 incompatible libraries found, 2 nothing to check.`;

function main() {
  const { values: options, positionals: paths } = parseArgs({
    allowPositionals: true,
    options: {
      blame: { type: 'string', multiple: true, default: [] },
      all: { type: 'boolean' },
      json: { type: 'boolean' },
      version: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (options.version) {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
    console.log(`so16k ${version}`);
    return 0;
  }
  if (options.help || !paths.length) {
    console.log(HELP);
    return options.help ? 0 : 2;
  }
  const absent = [...paths, ...options.blame].find((path) => !existsSync(path));
  if (absent) {
    console.error(`so16k: no such file or directory: ${absent}`);
    return 2;
  }
  let reports = paths.flatMap((path) => [...scan(path)]);
  if (options.blame.length) reports = blame(reports, options.blame);
  const count = { ok: 0, fail: 0, warn: 0, skip: 0 };
  for (const report of reports) count[report.status]++;
  if (options.json) {
    console.log(JSON.stringify({ summary: count, libraries: reports }, null, 2));
  } else {
    const shown = reports.filter((r) => options.all || r.status === 'fail' || r.status === 'warn');
    for (const owner of [...new Set(shown.map((r) => r.owner))].sort()) {
      console.log(owner || '(unknown package)');
      for (const r of shown.filter((item) => item.owner === owner)) {
        console.log(`  ${r.status.toUpperCase().padEnd(4)} ${r.abi.padEnd(11)} ${r.path}`);
        if (r.detail) console.log(`       ${r.detail}`);
      }
    }
    console.log(`${shown.length ? '\n' : ''}${count.fail} incompatible, ` +
      `${count.warn} warning${count.warn === 1 ? '' : 's'}, ${count.ok} ok, ${count.skip} skipped`);
  }
  if (!reports.length) {
    console.error('so16k: no native libraries found');
    return 2;
  }
  return count.fail ? 1 : 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(error.code?.startsWith?.('ERR_PARSE_ARGS') ? `so16k: ${error.message}` : error);
  process.exitCode = 2;
}
