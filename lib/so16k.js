import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PAGE, readElf } from './elf.js';
import { readZip } from './zip.js';

const ARCHIVE = /\.(apk|aab|aar|apks|xapk|jar)$/i;

/** Status is "ok", "fail", "warn" or "skip". */
export function judge(path, data, owner = '', zipOffset = null) {
  const report = (abi, status, detail = '') => ({ path, abi, status, detail, owner });
  let elf;
  try {
    elf = readElf(data);
  } catch (error) {
    return report('?', 'skip', error.message);
  }
  if (!elf.is64) return report(elf.abi, 'skip', '32-bit, not affected');
  if (elf.align < PAGE) {
    const size = elf.align >= 1024 ? `${Math.floor(elf.align / 1024)} KB` : `${elf.align} bytes`;
    return report(elf.abi, 'fail', `LOAD segments aligned to ${size}`);
  }
  if (zipOffset !== null && zipOffset % PAGE) {
    return report(elf.abi, 'fail', 'stored uncompressed but not 16 KB aligned inside the APK');
  }
  if (!elf.relroOk) return report(elf.abi, 'warn', 'RELRO does not end on a 16 KB boundary');
  return report(elf.abi, 'ok');
}

function* scanArchive(data, label, owner) {
  let entries;
  try {
    entries = readZip(data);
  } catch (error) {
    yield { path: label, abi: '?', status: 'skip', detail: `cannot open: ${error.message}`, owner };
    return;
  }
  for (const entry of entries) {
    const inner = `${label}!/${entry.name}`;
    const library = /\.so$/i.test(entry.name);
    if (!library && !/\.(apk|aar)$/i.test(entry.name)) continue;
    let content;
    try {
      content = entry.read();
    } catch (error) {
      yield { path: inner, abi: '?', status: 'skip', detail: `cannot read: ${error.message}`, owner };
      continue;
    }
    if (library) {
      // Only an APK is mapped as is; an AAB or AAR is repackaged first.
      const mapped = entry.stored && /\.apk$/i.test(label);
      yield judge(inner, content, owner, mapped ? entry.offset : null);
    } else {
      yield* scanArchive(content, inner, owner);
    }
  }
}

/** The npm package or Gradle module a file on disk belongs to. */
function ownerOf(file, cache) {
  const path = resolve(file);
  const gradle = /files-2\.1\/([^/]+)\/([^/]+)\/([^/]+)\/[0-9a-f]+\//.exec(path.replaceAll('\\', '/'));
  if (gradle) return gradle.slice(1, 4).join(':');
  const visited = [];
  let found = '';
  for (let folder = dirname(path); /(^|[\\/])node_modules([\\/]|$)/.test(folder);
    folder = dirname(folder)) {
    if (cache.has(folder)) {
      found = cache.get(folder);
      break;
    }
    visited.push(folder);
    try {
      const text = readFileSync(join(folder, 'package.json'), 'utf8').replace(/^\uFEFF/, '');
      const { name, version } = JSON.parse(text);
      if (name && version) {
        found = `${name}@${version}`;
        break;
      }
    } catch {
      // No package.json here, or not a usable one: keep going up.
    }
  }
  for (const folder of visited) cache.set(folder, found);
  return found;
}

function* walk(folder) {
  let items;
  try {
    items = readdirSync(folder, { withFileTypes: true });
  } catch {
    return;
  }
  for (const item of items.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = join(folder, item.name);
    if (item.isDirectory()) yield* walk(path);
    else if (item.isFile()) yield path;
    else if (statSync(path, { throwIfNoEntry: false })?.isFile()) yield path;
  }
}

/** Check a library, an archive, or everything below a directory. */
export function* scan(path) {
  const single = statSync(path).isFile();
  const cache = new Map();
  for (const file of single ? [path] : walk(path)) {
    if (/\.so$/i.test(file)) yield judge(file, readFileSync(file), ownerOf(file, cache));
    else if (single || ARCHIVE.test(file)) {
      yield* scanArchive(readFileSync(file), file, ownerOf(file, cache));
    }
  }
}

const bad = (report) => report.status === 'fail' || report.status === 'warn';
const key = (path) => path.split(/!\/|[/\\]/).slice(-2).join('/');

/** Name the package behind each bad library in an app by finding the same file on disk. */
export function blame(reports, sources) {
  const wanted = new Set(reports.filter(bad).map((report) => key(report.path)));
  const owners = new Map();
  for (const source of sources) {
    for (const found of scan(source)) {
      const id = key(found.path);
      if (!found.owner || !bad(found) || !wanted.has(id)) continue;
      owners.set(id, (owners.get(id) ?? new Set()).add(found.owner));
    }
  }
  return reports.map((report) => (report.owner ? report
    : { ...report, owner: [...(owners.get(key(report.path)) ?? [])].join(', ') }));
}
