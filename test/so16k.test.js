import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { judge } from '../lib/so16k.js';

const BIN = fileURLToPath(new URL('../bin/so16k.js', import.meta.url));

/** The smallest file with the headers a loader reads. */
function elf({ align = 16384, machine = 183, relro = 0, bits = 64 } = {}) {
  const segments = [[1, 5, 0, 0x4000, align], [1, 6, 0x10000, 0x9000, align]];
  if (relro) segments.push([0x6474e552, 4, 0x10000, relro, 1]);
  const wide = bits === 64;
  const [head, entry] = wide ? [64, 56] : [52, 32];
  const data = Buffer.alloc(head + entry * segments.length);
  data.set([0x7f, 0x45, 0x4c, 0x46, wide ? 2 : 1, 1, 1]);
  data.writeUInt16LE(machine, 18);
  if (wide) data.writeBigUInt64LE(64n, 32);
  else data.writeUInt32LE(52, 28);
  data.writeUInt16LE(entry, wide ? 54 : 42);
  data.writeUInt16LE(segments.length, wide ? 56 : 44);
  segments.forEach(([kind, flags, start, size, a], i) => {
    const at = head + i * entry;
    data.writeUInt32LE(kind, at);
    if (wide) {
      data.writeUInt32LE(flags, at + 4);
      data.writeBigUInt64LE(BigInt(start), at + 16);
      data.writeBigUInt64LE(BigInt(size), at + 40);
      data.writeBigUInt64LE(BigInt(a), at + 48);
    } else {
      data.writeUInt32LE(start, at + 8);
      data.writeUInt32LE(size, at + 20);
      data.writeUInt32LE(flags, at + 24);
      data.writeUInt32LE(a, at + 28);
    }
  });
  return data;
}

function zip(files, { stored = false, align = 0 } = {}) {
  const parts = [];
  const directory = [];
  let at = 0;
  for (const [name, data] of Object.entries(files)) {
    const packed = stored ? data : deflateRawSync(data);
    const pad = align ? (align - ((at + 30 + name.length) % align)) % align : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    for (const [record, shift] of [[local, 0], [central, 2]]) {
      record.writeUInt16LE(stored ? 0 : 8, 8 + shift);
      record.writeUInt32LE(crc32(data), 14 + shift);
      record.writeUInt32LE(packed.length, 18 + shift);
      record.writeUInt32LE(data.length, 22 + shift);
      record.writeUInt16LE(name.length, 26 + shift);
    }
    local.writeUInt16LE(pad, 28);
    central.writeUInt32LE(at, 42);
    parts.push(local, Buffer.from(name), Buffer.alloc(pad), packed);
    directory.push(central, Buffer.from(name));
    at += 30 + name.length + pad + packed.length;
  }
  const middle = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(middle.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, middle, end]);
}

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'so16k-'));
  t.after(() => rmSync(root, { recursive: true }));
  return {
    root,
    write(name, data) {
      const path = join(root, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, data);
      return path;
    },
    run: (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' }),
  };
}

const status = (data, offset) => judge('lib.so', data, '', offset).status;

test('segment alignment', () => {
  assert.equal(status(elf({ align: 4096 })), 'fail');
  assert.equal(status(elf({ align: 4096, machine: 62 })), 'fail');
  assert.equal(status(elf()), 'ok');
  assert.equal(status(elf({ align: 65536 })), 'ok');
});

test('32-bit libraries are not affected', () => {
  const report = judge('lib.so', elf({ align: 4096, machine: 40, bits: 32 }));
  assert.deepEqual([report.status, report.abi], ['skip', 'armeabi-v7a']);
});

test('RELRO', () => {
  assert.equal(status(elf({ relro: 0x5000 })), 'warn');
  assert.equal(status(elf({ relro: 0x8000 })), 'ok');
  assert.equal(status(elf({ relro: 0x9000 })), 'ok'); // nothing writable follows
});

test('damaged input is skipped', () => {
  for (const data of ['', 'text', '\x7fELF'].map((s) => Buffer.from(s))) {
    assert.equal(status(data), 'skip');
  }
  assert.equal(status(elf().subarray(0, 80)), 'skip');
});

test('packaging inside an APK', (t) => {
  const { write, run } = workspace(t);
  const files = { 'lib/arm64-v8a/liba.so': elf(), 'lib/arm64-v8a/libb.so': elf() };
  assert.equal(run(write('deflated.apk', zip(files))).status, 0);
  assert.equal(run(write('aligned.apk', zip(files, { stored: true, align: 16384 }))).status, 0);
  const loose = run(write('loose.apk', zip(files, { stored: true, align: 4 })));
  assert.equal(loose.status, 1);
  assert.match(loose.stdout, /not 16 KB aligned inside the APK/);
  // The same layout in a bundle is fine: bundletool repackages it.
  assert.equal(run(write('app.aab', zip(files, { stored: true, align: 4 }))).status, 0);
});

test('blame finds npm packages and Gradle modules', (t) => {
  const { root, write, run } = workspace(t);
  const old = elf({ align: 4096 });
  const app = write('app.apk', zip({
    'lib/arm64-v8a/libnpm.so': old, 'lib/arm64-v8a/libgradle.so': old,
    'lib/arm64-v8a/libmystery.so': old,
  }));
  write('node_modules/@scope/native/package.json', '{"name":"@scope/native","version":"1.2.0"}');
  write('node_modules/@scope/native/android/libs/arm64-v8a/libnpm.so', old);
  write('caches/files-2.1/com.acme/lib/3.1/abc123/lib-3.1.aar',
    zip({ 'jni/arm64-v8a/libgradle.so': old }));
  const result = run(app, '--json', '--blame', join(root, 'node_modules'),
    '--blame', join(root, 'caches'));
  assert.equal(result.status, 1);
  const owners = JSON.parse(result.stdout).libraries.map((r) => [r.path.split('/').pop(), r.owner]);
  assert.deepEqual(Object.fromEntries(owners), {
    'libnpm.so': '@scope/native@1.2.0', 'libgradle.so': 'com.acme:lib:3.1', 'libmystery.so': '',
  });
});

test('blame finds modules in a Maven repository', (t) => {
  const { root, write, run } = workspace(t);
  const old = elf({ align: 4096 });
  const names = ['own', 'inherited', 'bundled', 'nopom'];
  const app = write('app.aab', zip(Object.fromEntries(
    names.map((name) => [`base/lib/arm64-v8a/lib${name}.so`, old]),
  )));
  const module = (repository, name, pom) => {
    const folder = `${repository}/com/acme/sdk/${name}/1.2`;
    write(`${folder}/${name}-1.2.aar`, zip({ [`jni/arm64-v8a/lib${name}.so`]: old }));
    if (pom) write(`${folder}/${name}-1.2.pom`, `<project>${pom}</project>`);
  };
  const group = '<groupId>com.acme.sdk</groupId>';
  module('m2', 'own', `<parent><groupId>org.other</groupId></parent>${group}`);
  module('m2', 'inherited', `<parent>${group}</parent><artifactId>inherited</artifactId>`);
  module('m2', 'nopom');
  write('node_modules/host/package.json', '{"name":"host","version":"3.0.0"}');
  module('node_modules/host/local-maven-repo', 'bundled', group);
  const result = run(app, '--json', '--blame', join(root, 'm2'),
    '--blame', join(root, 'node_modules'));
  const owners = JSON.parse(result.stdout).libraries.map((r) => r.owner);
  assert.deepEqual(owners, [
    'com.acme.sdk:own:1.2', 'com.acme.sdk:inherited:1.2', 'host@3.0.0', '',
  ]);
});

test('blame names packages whose libraries your build compiles', (t) => {
  const { root, write, run } = workspace(t);
  const old = elf({ align: 4096 });
  const names = ['plain', 'included', 'variable', 'project', 'shipped', 'commented', 'static', 'linked'];
  const app = write('app.apk', zip(Object.fromEntries(
    names.map((name) => [`lib/arm64-v8a/lib${name}.so`, old]),
  )));
  const pack = (name, cmake) => {
    write(`node_modules/${name}/package.json`, `{"name":"${name}","version":"1.0.0"}`);
    write(`node_modules/${name}/android/CMakeLists.txt`, cmake);
  };
  pack('one', 'add_library(\n  plain SHARED\n  ${libPath}\n  a.cpp)\ntarget_link_libraries(plain linked)');
  write('node_modules/one/android/cmake/main.cmake', 'add_library(included SHARED a.cpp)');
  pack('two', 'set (PACKAGE_NAME "variable")\nADD_LIBRARY(${PACKAGE_NAME} # name\n  MODULE a.cpp)');
  pack('three', 'project(project CXX)\nadd_library(${PROJECT_NAME} SHARED a.cpp)');
  pack('four', '# add_library(commented SHARED a.cpp)\nadd_library(static STATIC a.cpp)\n'
    + 'add_library(linked SHARED IMPORTED)\nadd_library(shipped SHARED a.cpp)');
  write('node_modules/five/package.json', '{"name":"five","version":"1.0.0"}');
  write('node_modules/five/libs/arm64-v8a/libshipped.so', old);
  const result = run(app, '--json', '--blame', join(root, 'node_modules'));
  assert.equal(result.status, 1);
  const { libraries } = JSON.parse(result.stdout);
  const owners = libraries.map((r) => [r.path.split('/').pop().slice(3, -3), r.owner]);
  assert.deepEqual(Object.fromEntries(owners), {
    plain: 'one@1.0.0', included: 'one@1.0.0', variable: 'two@1.0.0', project: 'three@1.0.0',
    shipped: 'five@1.0.0', // a real file beats a build script
    commented: '', static: '', linked: '',
  });
  for (const { owner, detail } of libraries) {
    assert.equal(detail.includes('compiled by your build'), /one|two|three/.test(owner));
  }
});

test('summary uses the singular for one warning', (t) => {
  const { write, run } = workspace(t);
  const file = write('one.apk', zip({ 'lib/arm64-v8a/liba.so': elf({ relro: 0x1000 }) }));
  assert.match(run(file).stdout, /0 incompatible, 1 warning, 0 ok/);
});

test('nothing to check', (t) => {
  const { root, write, run } = workspace(t);
  assert.equal(run(root).status, 2);
  assert.equal(run(join(root, 'absent.apk')).status, 2);
  assert.match(run(write('fake.apk', 'text'), '--all').stdout, /cannot open/);
});
