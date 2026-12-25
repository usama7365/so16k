import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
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

/** The module a folder of a Maven repository holds: group/artifact/version, with a .pom inside. */
function mavenModule(folder) {
  const parts = folder.split(/[\\/]/);
  const [artifact, version] = parts.slice(-2);
  const path = parts.slice(0, -2).join('.');
  try {
    const pom = readdirSync(folder).find((name) => name.endsWith('.pom'));
    if (!pom) return '';
    // The group may be the parent's, and dependencies have one too: take the one in the path.
    const text = readFileSync(join(folder, pom), 'utf8');
    for (const [, group] of text.matchAll(/<groupId>\s*([\w.-]+)\s*<\/groupId>/g)) {
      if (path.endsWith(`.${group}`)) return [group, artifact, version].join(':');
    }
  } catch {
    // Unreadable: treat it as any other folder.
  }
  return '';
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
  return found || mavenModule(dirname(path));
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

/** File names of the shared libraries that a CMake file builds. */
function* builtBy(text) {
  const variables = new Map();
  const commands = /\b(set|project|add_library)\s*\(([^()]*)/gi;
  for (const [, command, inside] of text.replace(/#.*/g, '').matchAll(commands)) {
    const [name = '', value = '', ...rest] = inside
      .replace(/\$\{(\w+)\}/g, (whole, variable) => variables.get(variable) ?? whole)
      .replaceAll('"', '').trim().split(/\s+/);
    if (/^set$/i.test(command)) variables.set(name, value);
    else if (/^project$/i.test(command)) variables.set('PROJECT_NAME', name);
    else if (/^(SHARED|MODULE)$/.test(value) && rest[0] !== 'IMPORTED') yield `lib${name}.so`;
  }
}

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
  const named = reports.map((report) => (report.owner ? report
    : { ...report, owner: [...(owners.get(key(report.path)) ?? [])].join(', ') }));

  // Some packages ship only sources, so until the app is built there is no file to find.
  const file = (report) => basename(key(report.path));
  const unknown = new Set(named.filter((r) => bad(r) && !r.owner).map(file));
  if (!unknown.size) return named;
  const builders = new Map();
  const cache = new Map();
  for (const source of sources) {
    for (const path of statSync(source).isDirectory() ? walk(source) : []) {
      if (!/^CMakeLists\.txt$|\.cmake$/.test(basename(path))) continue;
      const owner = ownerOf(path, cache);
      if (!owner) continue;
      for (const name of builtBy(readFileSync(path, 'utf8'))) {
        if (unknown.has(name)) builders.set(name, (builders.get(name) ?? new Set()).add(owner));
      }
    }
  }
  return named.map((report) => {
    const found = bad(report) && !report.owner && builders.get(file(report));
    return found ? { ...report, owner: [...found].join(', '),
      detail: `${report.detail}; compiled by your build from the package's sources` } : report;
  });
}
