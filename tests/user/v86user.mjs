// v86.wasm as a user-mode CPU, without the machine of v86 (no libv86.js, no devices),
// and a toy kernel in JavaScript: page tables, demand paging, a few Linux system calls,
// tasks. It plays the part that a kernel compiled to wasm would have.
import fs from "node:fs";

const WASM_TABLE_SIZE = 3000, WASM_TABLE_OFFSET = 1024;
// global_pointers.rs and cpu/user.rs
export const O = {
  reg32: 64, eip: 556, cr2: 588, cr3: 592, instruction_counter: 664, sreg: 668, segment_is_null: 724,
  segment_offsets: 736, user_event: 1540, user_vector: 1544, user_error_code: 1548, user_pending: 1552, user_gdt: 1568,
};
export const EV = { NONE: 0, INT80: 1, SYSENTER: 2, EXCEPTION: 3, BUDGET: 4, PENDING: 5 };
const FS = 4, GS = 5;

export async function loadCPU(wasmPath, memorySize, { jit = true, ramAt = 32 << 20 } = {}) {
  const table = new WebAssembly.Table({ element: "anyfunc", initial: WASM_TABLE_SIZE + WASM_TABLE_OFFSET });
  let x, memory;
  const pending = [];  // modules that the JIT generated; compiled between two runs
  const never = (name) => () => { throw new Error(`${name} in user mode`); };
  const env = {
    __indirect_function_table: table,
    microtick: () => performance.now(),
    get_rand_int: () => Math.random() * 0x100000000 | 0,
    stop_idling: () => {}, cpu_event_halt: never("hlt"), run_hardware_timers: never("timers"),
    jit_clear_func: (i) => table.set(i + WASM_TABLE_OFFSET, null),
    // v86 calls this with the JIT locked: codegen_finalize_finished must come later
    codegen_finalize: (index, start, state, ptr, len) =>
      pending.push([index, start, state, new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0).slice()]),
    console_log_from_wasm: (ptr, len) => console.error(Buffer.from(memory.buffer, ptr >>> 0, len >>> 0).toString()),
    log_from_wasm: () => {}, dbg_trace_from_wasm: () => {}, abort: never("abort"), cpu_exception_hook: () => false,
  };
  for (const n of ["io_port_read8", "io_port_read16", "io_port_read32", "io_port_write8", "io_port_write16", "io_port_write32",
    "mmap_read8", "mmap_read32", "mmap_write8", "mmap_write16", "mmap_write32", "mmap_write64", "mmap_write128"]) env[n] = never(n);
  const module = await WebAssembly.compile(fs.readFileSync(wasmPath));
  // Guest RAM at a fixed offset of the linear memory (ramAt), in memory that the embedder
  // made: v86 allocates only with memory.grow, so what is there at the start is not touched
  // above its data, bss and stack (17.2 MiB). A v86.wasm linked with --import-memory takes
  // the memory of the embedder; else the memory of v86 is grown.
  const pages = (ramAt + memorySize) >> 16;
  if (WebAssembly.Module.imports(module).some((i) => i.kind === "memory")) {
    env.memory = memory = new WebAssembly.Memory({ initial: ramAt === null ? 275 : pages });
    x = (await WebAssembly.instantiate(module, { env })).exports;
  }
  else {
    x = (await WebAssembly.instantiate(module, { env })).exports;
    memory = x.memory;
    if (ramAt !== null) memory.grow(pages - (memory.buffer.byteLength >> 16));
  }
  const jitImports = { m: memory };
  for (const [k, v] of Object.entries(x)) if (!k.startsWith("_") && !k.startsWith("zstd") && !k.endsWith("_js")) jitImports[k] = v;

  x.rust_init();
  x.reset_cpu();
  let ram = ramAt;
  if (ramAt === null) {
    new Uint32Array(memory.buffer, 812, 1)[0] = memorySize;
    ram = x.allocate_memory(memorySize) >>> 0;
  }
  else x.user_set_memory(ramAt, memorySize);
  if (!jit) x.set_jit_config(0, 1);
  x.user_init();

  const cpu = {
    x, memory, ram, memorySize, modules: 0, moduleBytes: 0,
    // views die when the memory grows (the JIT allocates)
    get u8() { return this._u8?.buffer === memory.buffer ? this._u8 : (this._u8 = new Uint8Array(memory.buffer)); },
    get i32() { return this._i32?.buffer === memory.buffer ? this._i32 : (this._i32 = new Int32Array(memory.buffer)); },
    get u16() { return this._u16?.buffer === memory.buffer ? this._u16 : (this._u16 = new Uint16Array(memory.buffer)); },
    // synchronous: a kernel in wasm does not return to the event loop
    finalize() {
      for (const [index, start, state, code] of pending.splice(0)) {
        const f = new WebAssembly.Instance(new WebAssembly.Module(code), { e: jitImports }).exports.f;
        table.set(index + WASM_TABLE_OFFSET, f);
        x.codegen_finalize_finished(index, start, state);
        this.modules++; this.moduleBytes += code.length;
      }
    },
    run(budget) {
      const r = x.user_run(budget);
      if (pending.length) this.finalize();
      return r;
    },
    get icount() { return this.i32[O.instruction_counter >> 2] >>> 0; },
  };
  return cpu;
}

const PAGE = 4096, P_PRESENT = 1, P_RW = 2, P_USER = 4;
const ENOSYS = 38, ENOMEM = 12;
const STACK_TOP = 0xbffff000, STACK_SIZE = 8 << 20, MMAP_BASE = 0x40000000;

export class Kernel {
  constructor(cpu) {
    this.cpu = cpu;
    // physical page allocator; the first MiB stays free (v86 has its VGA hole at 0xA0000)
    this.nextPage = 0x100000; this.freePages = [];
    this.tasks = []; this.current = null; this.nextPid = 100;
    this.stats = { faults: 0, syscalls: 0, switches: 0 };
    this.out = "";
  }
  phys(p) { return this.cpu.ram + p; }  // physical address -> linear memory
  allocPage() {
    const p = this.freePages.pop() ?? this.nextPage;
    if (p === this.nextPage) { this.nextPage += PAGE; if (this.nextPage > this.cpu.memorySize) throw new Error("out of memory"); }
    this.cpu.u8.fill(0, this.phys(p), this.phys(p) + PAGE);
    return p;
  }
  pte(task, va, alloc) {
    const i32 = this.cpu.i32, pde = (this.phys(task.pgd) >> 2) + (va >>> 22);
    if (!(i32[pde] & P_PRESENT)) {
      if (!alloc) return -1;
      const pt = this.allocPage();
      this.cpu.i32[pde] = pt | P_PRESENT | P_RW | P_USER;
    }
    return (this.phys(this.cpu.i32[pde] & ~0xfff) >> 2) + (va >>> 12 & 1023);
  }
  map(task, va, page, write) { this.cpu.i32[this.pte(task, va, true)] = page | P_PRESENT | P_USER | (write ? P_RW : 0); }
  // physical address of a user address, with demand paging (copy_to_user and friends)
  user(task, va, write = false) {
    let i = this.pte(task, va, false);
    if (i < 0 || !(this.cpu.i32[i] & P_PRESENT)) { if (!this.fault(task, va)) return -1; i = this.pte(task, va, false); }
    return (this.cpu.i32[i] & ~0xfff) + (va & 0xfff);
  }
  read(task, va, len) {
    const out = new Uint8Array(len);
    for (let i = 0; i < len;) {
      const p = this.user(task, va + i), n = Math.min(len - i, PAGE - (va + i & 0xfff));
      if (p < 0) throw new Error("EFAULT");
      out.set(this.cpu.u8.subarray(this.phys(p), this.phys(p) + n), i); i += n;
    }
    return out;
  }
  write(task, va, data) {
    for (let i = 0; i < data.length;) {
      const p = this.user(task, va + i, true), n = Math.min(data.length - i, PAGE - (va + i & 0xfff));
      if (p < 0) throw new Error("EFAULT");
      // a kernel write is not seen by the JIT: tell it (cheap when the page has no code)
      this.cpu.x.jit_dirty_cache(p, p + n);
      this.cpu.u8.set(data.subarray(i, i + n), this.phys(p)); i += n;
    }
  }
  r32(task, va) { return new Int32Array(this.read(task, va, 4).buffer)[0]; }
  w32(task, va, v) { this.write(task, va, new Uint8Array(new Int32Array([v]).buffer)); }
  cstr(task, va) { let s = ""; for (;;) { const c = this.read(task, va++, 1)[0]; if (!c) return s; s += String.fromCharCode(c); } }

  // a not-present page of a mapping: allocate, fill from the file, map
  fault(task, va) {
    va = va >>> 0;
    const vma = task.vmas.find((v) => va >= v.start && va < v.end);
    if (!vma) return false;
    this.stats.faults++;
    const page = this.allocPage(), start = (va & ~0xfff) >>> 0;
    if (vma.data) {
      const from = Math.max(start, vma.dataStart), to = Math.min(start + PAGE, vma.dataStart + vma.data.length);
      if (to > from) this.cpu.u8.set(vma.data.subarray(from - vma.dataStart, to - vma.dataStart), this.phys(page) + (from - start));
    }
    this.map(task, start, page, vma.write);
    // no TLB flush: v86 dropped the entry of the address with the fault
    return true;
  }

  exec(elf, argv, env = []) {
    const dv = new DataView(elf.buffer, elf.byteOffset, elf.byteLength);
    if (dv.getUint32(0) !== 0x7f454c46 || elf[4] !== 1 || dv.getUint16(18, true) !== 3) throw new Error("not an i386 ELF");
    const task = { pid: this.nextPid++, pgd: 0, vmas: [], regs: new Int32Array(8), eip: dv.getUint32(24, true) | 0, eflags: 0x202,
      sreg: new Uint16Array([0x7b, 0x73, 0x7b, 0x7b, 0, 0]), fsBase: 0, gsBase: 0, tls: new Map(), fx: this.allocPage(), fxUsed: false,
      brk: 0, mmap: MMAP_BASE, exited: null, instructions: 0 };
    task.pgd = this.allocPage();
    const phoff = dv.getUint32(28, true), phentsize = dv.getUint16(42, true), phnum = dv.getUint16(44, true);
    let phdr = 0;
    for (let i = 0; i < phnum; i++) {
      const o = phoff + i * phentsize;
      if (dv.getUint32(o, true) !== 1) continue;
      const off = dv.getUint32(o + 4, true), va = dv.getUint32(o + 8, true), filesz = dv.getUint32(o + 16, true),
        memsz = dv.getUint32(o + 20, true), flags = dv.getUint32(o + 24, true);
      task.vmas.push({ start: (va & ~0xfff) >>> 0, end: (va + memsz + 0xfff & ~0xfff) >>> 0, write: !!(flags & 2), data: elf.subarray(off, off + filesz), dataStart: va });
      if (phoff >= off && phoff < off + filesz) phdr = va + phoff - off;
      task.brk = Math.max(task.brk, (va + memsz + 0xfff & ~0xfff) >>> 0);
    }
    task.heap = { start: task.brk, end: task.brk, write: true }; task.vmas.push(task.heap);
    task.vmas.push({ start: STACK_TOP - STACK_SIZE, end: STACK_TOP, write: true });
    // the stack of a new program: strings, 16 random bytes, auxv, envp, argv, argc
    const enc = new TextEncoder(); let sp = STACK_TOP;
    const push = (bytes) => { sp -= bytes.length; this.write(task, sp, bytes); return sp; };
    const str = (s) => push(enc.encode(s + "\0"));
    const argvp = argv.map(str), envp = env.map(str), random = push(crypto.getRandomValues(new Uint8Array(16)));
    const aux = [3, phdr, 4, phentsize, 5, phnum, 6, PAGE, 9, task.eip, 11, 0, 12, 0, 13, 0, 14, 0, 23, 0, 25, random, 0, 0];
    const words = [argv.length, ...argvp, 0, ...envp, 0, ...aux];
    sp = (sp - words.length * 4 & ~15) >>> 0;
    this.write(task, sp, new Uint8Array(new Int32Array(words).buffer));
    task.regs[4] = sp;
    this.tasks.push(task);
    return task;
  }

  // the registers of the CPU <-> a task
  save(task) {
    const { cpu } = this, i32 = cpu.i32;
    task.regs.set(i32.subarray(O.reg32 >> 2, (O.reg32 >> 2) + 8));
    task.eip = i32[O.eip >> 2]; task.eflags = cpu.x.get_eflags();
    task.sreg.set(cpu.u16.subarray(O.sreg >> 1, (O.sreg >> 1) + 6));
    task.fsBase = i32[(O.segment_offsets >> 2) + FS]; task.gsBase = i32[(O.segment_offsets >> 2) + GS];
    cpu.x.user_fxsave(this.phys(task.fx)); task.fxUsed = true;
  }
  load(task) {
    const { cpu } = this, i32 = cpu.i32;
    i32.set(task.regs, O.reg32 >> 2);
    i32[O.eip >> 2] = task.eip; cpu.x.user_set_eflags(task.eflags);
    cpu.u16.set(task.sreg, O.sreg >> 1);
    i32[(O.segment_offsets >> 2) + FS] = task.fsBase; i32[(O.segment_offsets >> 2) + GS] = task.gsBase;
    cpu.u8[O.segment_is_null + FS] = +!(task.sreg[FS] & 0xfffc); cpu.u8[O.segment_is_null + GS] = +!(task.sreg[GS] & 0xfffc);
    // the TLS descriptors of the task, for a later mov to gs
    const gdt = new BigUint64Array(cpu.memory.buffer, O.user_gdt, 32);
    for (let i = 6; i < 9; i++) gdt[i] = task.tls.get(i) ?? 0n;
    if (task.fxUsed) cpu.x.user_fxrstor(this.phys(task.fx));
    else { cpu.u8.set(FX_INIT, this.phys(task.fx)); cpu.x.user_fxrstor(this.phys(task.fx)); }
    cpu.x.update_state_flags();
    cpu.x.user_set_cr3(task.pgd);
    this.current = task; this.stats.switches++;
  }

  syscall(task, nr, a, b, c) {
    this.stats.syscalls++;
    switch (nr) {
      case 1: case 252: task.exited = a; return 0;
      case 3: {  // read
        if (a !== 0 || !this.stdin) return 0;
        const n = Math.min(c >>> 0, this.stdin.length); this.write(task, b >>> 0, this.stdin.subarray(0, n)); this.stdin = this.stdin.subarray(n); return n;
      }
      case 4: this.out += Buffer.from(this.read(task, b >>> 0, c >>> 0)).toString("latin1"); return c;
      case 146: {  // writev
        let n = 0;
        for (let i = 0; i < c; i++) { const base = this.r32(task, (b >>> 0) + i * 8) >>> 0, len = this.r32(task, (b >>> 0) + i * 8 + 4) >>> 0;
          this.out += Buffer.from(this.read(task, base, len)).toString("latin1"); n += len; }
        return n;
      }
      case 20: return task.pid;
      case 45: {
        const brk = a >>> 0;
        if (brk >= task.heap.start && brk < MMAP_BASE) { task.brk = brk; task.heap.end = (brk + 0xfff & ~0xfff) >>> 0; }
        return task.brk | 0;
      }
      case 192: {  // mmap2: anonymous only
        if (!(this.cpu.i32[(O.reg32 >> 2) + 6] & 0x20)) return -ENOMEM;
        const len = ((b >>> 0) + 0xfff & ~0xfff) >>> 0, start = task.mmap; task.mmap += len;
        task.vmas.push({ start, end: start + len, write: true }); return start | 0;
      }
      case 91: case 125: return 0;  // munmap (leaks), mprotect
      case 243: {  // set_thread_area
        const u = a >>> 0; let entry = this.r32(task, u);
        if (entry === -1) { entry = 6; while (task.tls.has(entry)) entry++; if (entry > 8) return -3; this.w32(task, u, entry); }
        const base = this.r32(task, u + 4) >>> 0, limit = this.r32(task, u + 8) >>> 0;
        // present, DPL 3, data, writable, 32-bit, 4 KiB granularity
        const d = BigInt(limit & 0xffff) | BigInt(base & 0xffffff) << 16n | 0xf2n << 40n | BigInt(limit >>> 16 & 15) << 48n | 0xcn << 52n | BigInt(base >>> 24) << 56n;
        task.tls.set(entry, d);
        new BigUint64Array(this.cpu.memory.buffer, O.user_gdt, 32)[entry] = d;
        return 0;
      }
      case 258: return task.pid;  // set_tid_address
      case 199: case 200: case 201: case 202: case 24: case 47: case 49: case 50: return 0;  // uids
      case 54: return -25;  // ioctl: ENOTTY
      case 174: case 175: return 0;  // rt_sigaction, rt_sigprocmask
      case 1000: {  // test: the kernel changes a byte of user memory
        this.write(task, a >>> 0, new Uint8Array([b])); return 0;
      }
      case 1001: {  // test: the page of address b is now mapped at address a, too
        const from = this.pte(task, b >>> 0, false);
        this.cpu.i32[this.pte(task, a >>> 0, false)] = this.cpu.i32[from];
        this.cpu.x.user_invlpg(a); return 0;
      }
      default:
        (this.unknown ??= new Set()).add(nr);
        return -ENOSYS;
    }
  }

  // Runs the task on the CPU until it exits, for at most `budget` instructions per call of
  // user_run. Returns "exit", "budget" or "exception" (unhandled; see task.exception).
  run(task, budget, slices = Infinity) {
    const { cpu } = this, x = cpu.x;
    if (this.current !== task) this.load(task);
    for (let s = 0; s < slices; s++) {
      const r = cpu.run(budget), ev = r & 0xff, i32 = cpu.i32;
      if (ev === EV.INT80 || ev === EV.SYSENTER) {
        const reg = O.reg32 >> 2;
        const ret = this.syscall(task, i32[reg], i32[reg + 3], i32[reg + 1], i32[reg + 2]);
        cpu.i32[reg] = ret;
        if (task.exited !== null) { this.current = null; return "exit"; }
      }
      else if (ev === EV.EXCEPTION) {
        const vector = r >> 8, i = cpu.i32, error = i[O.user_error_code >> 2], cr2 = i[O.cr2 >> 2] >>> 0, eip = i[O.eip >> 2] >>> 0;
        if (vector === 14 && !(error & 1) && this.fault(task, cr2)) continue;
        task.exception = { vector, error, cr2, eip };
        if (!this.onException?.(task, task.exception)) return "exception";
      }
      else if (ev === EV.PENDING) return "pending";
    }
    return "budget";
  }
}
// FXSAVE image of a new task: fninit, mxcsr 0x1f80
const FX_INIT = new Uint8Array(512); FX_INIT[0] = 0x7f; FX_INIT[1] = 0x03; FX_INIT[24] = 0x80; FX_INIT[25] = 0x1f;
