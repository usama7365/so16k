export const PAGE = 16384;
const MACHINES = { 183: 'arm64-v8a', 62: 'x86_64', 40: 'armeabi-v7a', 3: 'x86', 243: 'riscv64' };
const PT_LOAD = 1;
const PT_GNU_RELRO = 0x6474e552;
const PF_W = 2;

/** Read the parts of an ELF file that decide whether it loads with 16 KB pages. */
export function readElf(data) {
  if (data.length < 52 || data.readUInt32BE(0) !== 0x7f454c46) throw new Error('not an ELF file');
  const is64 = data[4] === 2;
  const little = data[5] === 1;
  const u16 = (at) => (little ? data.readUInt16LE(at) : data.readUInt16BE(at));
  const u32 = (at) => (little ? data.readUInt32LE(at) : data.readUInt32BE(at));
  const u64 = (at) => Number(little ? data.readBigUInt64LE(at) : data.readBigUInt64BE(at));
  const loads = [];
  const relro = [];
  let machine;
  try {
    machine = u16(18);
    const offset = is64 ? u64(32) : u32(28);
    const size = u16(is64 ? 54 : 42);
    const count = u16(is64 ? 56 : 44);
    for (let i = 0; i < count; i++) {
      const at = offset + i * size;
      const segment = is64
        ? { flags: u32(at + 4), start: u64(at + 16), size: u64(at + 40), align: u64(at + 48) }
        : { flags: u32(at + 24), start: u32(at + 8), size: u32(at + 20), align: u32(at + 28) };
      if (u32(at) === PT_LOAD) loads.push(segment);
      else if (u32(at) === PT_GNU_RELRO) relro.push(segment);
    }
  } catch {
    throw new Error('truncated ELF file');
  }
  if (!loads.length) throw new Error('ELF file without LOAD segments');
  // RELRO only has to end on a page boundary when writable data follows it in its segment.
  const relroOk = relro.every(({ start, size }) => loads.every((load) => {
    const end = load.start + load.size;
    const shares = load.flags & PF_W && load.start <= start && start < end && start + size < end;
    return !shares || (start + size) % PAGE === 0;
  }));
  return {
    abi: MACHINES[machine] ?? `machine-${machine}`,
    is64,
    align: Math.min(...loads.map((load) => load.align)),
    relroOk,
  };
}
