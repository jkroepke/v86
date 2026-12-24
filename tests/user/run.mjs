#!/usr/bin/env node
// Test and benchmark of the user-mode run (src/rust/cpu/user.rs): node tests/user/run.mjs
// Builds prog.c with gcc -m32 (no libc needed). BUSYBOX=<static i386 busybox> runs it too.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadCPU, Kernel, O } from "./v86user.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url));
const wasm = process.env.V86_WASM || path.join(dir, "../../build/v86.wasm");
const MEMORY = 128 << 20, SLICE = 100_000;

const prog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "v86user-")), "prog");
execFileSync(process.env.CC || "gcc", ["-m32", "-O2", "-static", "-nostdlib", "-ffreestanding", "-fno-pic", "-no-pie",
  "-fno-stack-protector", "-fno-asynchronous-unwind-tables", "-Wl,--build-id=none", "-o", prog, path.join(dir, "prog.c")]);
const elf = new Uint8Array(fs.readFileSync(prog));

// RAM=alloc: guest RAM from allocate_memory of v86 instead of a fixed offset
const ramAt = process.env.RAM === "alloc" ? null : 32 << 20;
async function boot(opts) { const cpu = await loadCPU(wasm, MEMORY, { ramAt, ...opts }); return { cpu, k: new Kernel(cpu) }; }
// one program to its exit; returns output, instructions and time
function runOne(k, argv, file = elf) {
  const task = k.exec(file, argv), i0 = k.cpu.icount, t0 = performance.now();
  k.out = "";
  const r = k.run(task, SLICE);
  const ms = performance.now() - t0, instructions = (k.cpu.icount - i0) >>> 0;
  return { r, task, out: k.out, ms, instructions };
}
const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
const log = (...a) => console.log(...a);

// 1. system calls, demand paging, brk
{
  const { k } = await boot();
  const { r, out, task } = runOne(k, ["prog", "hello"]);
  assert.equal(r, "exit"); assert.equal(task.exited, 0);
  assert.equal(out, "hello from user mode\npid=00000064\nbrk=00100000\nsum=" + (() => {
    let s = 0; for (let c = task.heap.start; c < task.heap.start + (1 << 20); c += 4096) s += (c >>> 12) & 255; return s.toString(16).padStart(8, "0"); })() + "\n");
  assert(k.stats.faults >= 256);
  log(`ok hello: ${k.stats.syscalls} system calls, ${k.stats.faults} page faults`);
}

// 2. every exception comes back with its vector, error code, eip and cr2; nothing reaches CPL 0
for (const jit of [true, false]) {
  const { k, cpu } = await boot({ jit });
  const seen = [];
  k.onException = (task, e) => {
    const ebx = cpu.i32[(O.reg32 >> 2) + 3] >>> 0;
    seen.push({ ...e, len: ebx - e.eip });
    cpu.i32[O.eip >> 2] = ebx;  // resume after the instruction
    return true;
  };
  const { r, out } = runOne(k, ["prog", "fault"]);
  assert.equal(r, "exit"); assert.equal(out, "faults done\n");
  const want = [
    [14, 6, 10, 0x10], [14, 4, 5, 0x10], [14, 7, 10], [6, 0, 2], [0, 0, 2], [13, 0, 1], [13, 0, 1], [13, 0, 2], [13, 0x40a, 2], [3, 0, 0],
    [13, 0, 3], [13, 0x0c, 2], [13, 0x70, 7], [13, 0, 2], [6, 0, 2],
  ];
  assert.equal(seen.length, want.length);
  want.forEach(([vector, error, len, cr2], i) => {
    const s = seen[i], what = `fault ${i}: ${JSON.stringify(s)}`;
    assert.equal(s.vector, vector, what); assert.equal(s.error, error, what); assert.equal(s.len, len, what);
    if (cr2 !== undefined) assert.equal(s.cr2, cr2, what);
  });
  assert.equal(cpu.u8[612], 3);
  log(`ok fault (${jit ? "JIT" : "interpreter"}): ${seen.length} exceptions`);
}

// 3. TLS: set_thread_area, mov to gs, gs: accesses in the interpreter and in JIT code
{
  const { k, cpu } = await boot();
  const { out } = runOne(k, ["prog", "tls"]);
  assert.equal(out, "gs4=22222222\ngss=" + (Math.imul(0x11111111, 400000) >>> 0).toString(16).padStart(8, "0") + "\n");
  assert(cpu.modules > 0);
  log(`ok tls: ${cpu.modules} JIT modules`);
}

// 4. code that changes: by the guest, by the kernel (jit_dirty_cache), by a new mapping (user_invlpg)
{
  const { k, cpu } = await boot();
  const { out } = runOne(k, ["prog", "code"]);
  const h = (n) => (n * 300000).toString(16).padStart(8, "0");
  assert.equal(out, `a=${h(1)}\nb=${h(2)}\nc=${h(3)}\nd=${h(4)}\n`);
  log(`ok code: ${cpu.modules} JIT modules`);
}

// 5. two tasks that take turns every 20k instructions give the results of one task alone:
//    registers, lazy flags, x87 and SSE state and address spaces are switched
{
  const { k } = await boot();
  const alone = [runOne(k, ["prog", "mix", "20000"]).out, runOne(k, ["prog", "mix", "30000"]).out];
  const a = k.exec(elf, ["prog", "mix", "20000"]), b = k.exec(elf, ["prog", "mix", "30000"]);
  a.pid = k.tasks[0].pid; b.pid = k.tasks[1].pid;  // the result depends on getpid
  const outs = ["", ""]; let live = [a, b], switches = 0;
  while (live.length) {
    for (const t of live.slice()) {
      k.out = "";
      const r = k.run(t, 20_000, 1);
      outs[t === a ? 0 : 1] += k.out;
      if (r === "exit") live = live.filter((x) => x !== t);
      else { assert.equal(r, "budget"); k.save(t); k.current = null; switches++; }
    }
  }
  assert.deepEqual(outs, alone);
  log(`ok tasks: ${switches} task switches, ${alone[0].trim()} ${alone[1].trim()}`);
}

// 6. the pending flag ends a run
{
  const { k, cpu } = await boot();
  const t = k.exec(elf, ["prog", "work", "1000000"]);
  cpu.i32[O.user_pending >> 2] = 1;
  assert.equal(k.run(t, SLICE, 1), "pending");
  cpu.i32[O.user_pending >> 2] = 0;
  assert.equal(k.run(t, SLICE), "exit");
  log("ok pending");
}

// Benchmarks: medians of 5 runs in one instance (the JIT modules are there after the first)
log("\nbenchmarks (medians of 5):");
for (const jit of [true, false]) {
  const { k, cpu } = await boot({ jit });
  const name = jit ? "JIT" : "interpreter";
  const rounds = (argv) => { const all = []; for (let i = 0; i < 6; i++) all.push(runOne(k, argv)); return all.slice(1); };
  {
    const n = jit ? 30_000_000 : 3_000_000, rs = rounds(["prog", "work", String(n)]);
    const mips = median(rs.map((r) => r.instructions / r.ms / 1000));
    log(`  ${name}: user loop ${mips.toFixed(0)} million instructions/s (${(rs[0].instructions / n).toFixed(1)} instructions per iteration, ${median(rs.map((r) => r.ms)).toFixed(0)} ms)`);
  }
  for (const mode of ["getpid", "sysenter"]) {
    const n = 1_000_000, rs = rounds(["prog", mode, String(n)]);
    log(`  ${name}: ${mode === "getpid" ? "int 0x80" : "sysenter"} round trip ${(median(rs.map((r) => r.ms)) / n * 1e6).toFixed(0)} ns (user -> JavaScript handler -> user, ${(rs[0].instructions / n).toFixed(1)} instructions per call)`);
  }
  if (jit) {
    // the bare cost of leaving and entering user_run, without a kernel around it
    const t = k.exec(elf, ["prog", "getpid", "1000000"]); k.load(t);
    const step = () => { const r = cpu.run(SLICE); if ((r & 0xff) === 3) assert(k.fault(t, cpu.i32[O.cr2 >> 2])); return r & 0xff; };
    for (let i = 0; i < 1000; i++) while (step() !== 1) ;  // into the loop, modules compiled
    const t0 = performance.now(), i32 = cpu.i32; let n = 0;
    for (; n < 500_000; n++) { if (cpu.x.user_run(SLICE) !== 0x8001) break; i32[O.reg32 >> 2] = 100; }
    assert.equal(n, 500_000);
    log(`  ${name}: user_run() to user_run() ${((performance.now() - t0) / n * 1e6).toFixed(0)} ns per int 0x80`);
    log(`  ${name}: ${cpu.modules} modules, ${cpu.moduleBytes} bytes of wasm`);
  }
}

// A real program: static busybox of Alpine (musl): TLS through set_thread_area and gs
if (process.env.BUSYBOX) {
  const bb = new Uint8Array(fs.readFileSync(process.env.BUSYBOX));
  const { k, cpu } = await boot();
  log("\nbusybox:");
  let r = runOne(k, ["echo", "hello", "from", "busybox"], bb);
  assert.equal(r.out, "hello from busybox\n");
  log(`  echo: ${r.instructions} instructions, ${r.ms.toFixed(1)} ms, ${k.stats.syscalls} system calls, ${k.stats.faults} page faults`);
  const data = new Uint8Array(8 << 20); for (let i = 0; i < data.length; i++) data[i] = i * 7 + (i >> 8);
  const { createHash } = await import("node:crypto");
  for (let i = 0; i < 3; i++) {
    k.stdin = data;
    r = runOne(k, ["sha256sum"], bb);
    assert.equal(r.out, createHash("sha256").update(data).digest("hex") + "  -\n");
    log(`  sha256sum of 8 MiB: ${(r.instructions / 1e6).toFixed(0)}M instructions, ${r.ms.toFixed(0)} ms, ${(r.instructions / r.ms / 1000).toFixed(0)} million instructions/s`);
  }
  r = runOne(k, ["seq", "1", "200000"], bb);
  assert(r.out.endsWith("199999\n200000\n"));
  log(`  seq 1 200000: ${(r.instructions / 1e6).toFixed(0)}M instructions, ${r.ms.toFixed(0)} ms`);
  if (k.unknown) log(`  system calls without a handler: ${[...k.unknown].join(" ")}`);
  log(`  ${cpu.modules} JIT modules`);
}
log(`\nall ok (guest RAM at 0x${(await boot()).cpu.ram.toString(16)} of the linear memory)`);
