// User-mode run: the CPU of v86 as the user-mode CPU of a kernel that is not a guest.
//
// The embedder (a kernel compiled to wasm that shares this linear memory, or a test in
// JavaScript) owns the page tables and the tasks. It writes i386 page tables (two levels,
// 4 KiB pages) into guest RAM, sets cr3 and the registers and calls user_run(). The CPU
// then runs at CPL 3 until something needs the kernel, and returns instead of going
// through an IDT: there is no CPL 0 code in the guest at all.
//
// Everything is behind USER_MODE (off by default): normal v86 does not change.
//
// Memory offsets (wasm linear memory, see global_pointers.rs for the rest):
//   64   eax ecx edx ebx esp ebp esi edi (8 x i32)
//   96   last_op_size, 100 flags_changed, 104 last_op1, 112 last_result, 120 flags:
//        the lazy eflags. Use get_eflags() / user_set_eflags() or copy all five words.
//   556  eip
//   588  cr2 (address of a page fault), 592 cr3 (set it with user_set_cr3)
//   664  instruction_counter (u32, wraps)
//   668  selectors es cs ss ds fs gs (6 x u16)
//   724  segment_is_null (8 x u8), 736 segment bases (8 x i32; fs = 752, gs = 756)
//   816..1288 FPU, MMX and SSE state; use user_fxsave() / user_fxrstor() (512 bytes, the
//        FXSAVE layout that Linux keeps in its thread struct and signal frames)
//   1536 USER_MODE (u32)
//   1540 event of the last user_run (USER_EVENT_*), 1544 vector, 1548 error code
//   1552 pending (u32): user_run returns USER_EVENT_PENDING while it is not 0
//   1568 GDT of user mode (32 x u64): mov to a segment register and pop read from here,
//        not from guest memory. Entries 14 (cs 0x73) and 15 (ds, ss 0x7b) are set by
//        user_init like in Linux; TLS entries (6-8, set_thread_area) are for the caller.
//
// After changing a base at 736.. or a selector by hand, call update_state_flags().
// After changing a page table entry, call user_invlpg(addr) or user_flush_tlb(); after
// writing to a physical page that may hold code that ran (new program in a recycled page,
// copy-on-write, a read() into a code page), call jit_dirty_cache(start, end): JIT
// modules are per physical page, and only writes of the guest CPU are noticed.

use crate::cpu::cpu::*;
use crate::cpu::fpu::{fpu_load_status_word, fpu_set_status_word, set_control_word};
use crate::cpu::global_pointers::*;
use crate::cpu::memory;
use crate::softfloat::F80;

pub const USER_MODE: *mut u32 = 1536 as *mut u32;
pub const USER_EVENT: *mut i32 = 1540 as *mut i32;
pub const USER_VECTOR: *mut i32 = 1544 as *mut i32;
pub const USER_ERROR_CODE: *mut i32 = 1548 as *mut i32;
pub const USER_PENDING: *mut u32 = 1552 as *mut u32;
pub const USER_GDT: *mut u64 = 1568 as *mut u64;
pub const USER_GDT_ENTRIES: u32 = 32;

pub const USER_EVENT_NONE: i32 = 0;
// int 0x80; eip is after the instruction
pub const USER_EVENT_INT80: i32 = 1;
// sysenter; eip is after the instruction (Linux returns to its vdso instead)
pub const USER_EVENT_SYSENTER: i32 = 2;
// a fault (eip at the instruction) or the traps int3 and into (eip after it):
// vector at 1544, error code at 1548 (0 if the vector has none), cr2 for #PF
pub const USER_EVENT_EXCEPTION: i32 = 3;
// the budget of instructions is used up
pub const USER_EVENT_BUDGET: i32 = 4;
// the pending flag at 1552 is set
pub const USER_EVENT_PENDING: i32 = 5;

#[inline(always)]
pub fn on() -> bool { unsafe { *USER_MODE != 0 } }

const USER_CS: u16 = 0x73;
const USER_DS: u16 = 0x7b;

/// Put the CPU into user mode: protected mode with paging, CPL 3, flat 32-bit segments, an
/// empty FPU. Call it once after rust_init and reset_cpu, and after guest RAM is set
/// (allocate_memory, or user_set_memory for RAM that the caller owns).
#[no_mangle]
pub unsafe fn user_init() {
    *USER_MODE = 1;
    *USER_EVENT = USER_EVENT_NONE;
    *USER_PENDING = 0;
    for i in 0..USER_GDT_ENTRIES {
        *USER_GDT.offset(i as isize) = 0;
    }
    *USER_GDT.offset((USER_CS >> 3) as isize) = 0x00cf_fa00_0000_ffff;
    *USER_GDT.offset((USER_DS >> 3) as isize) = 0x00cf_f200_0000_ffff;

    *protected_mode = true;
    // no CR0_TS: the caller switches the FPU state itself (or sets TS at 580 to get #NM)
    *cr = CR0_PE | CR0_MP | CR0_ET | CR0_WP | CR0_PG | 1 << 5;
    *cr.offset(4) = CR4_OSFXSR | CR4_OSXMMEXCPT;
    *cpl = 3;
    *is_32 = true;
    *stack_size_32 = true;
    *in_hlt = false;
    *prefixes = 0;

    for seg in [ES, CS, SS, DS, FS, GS] {
        let code = seg == CS;
        let null = seg == FS || seg == GS;
        *sreg.offset(seg as isize) = if null { 0 } else if code { USER_CS } else { USER_DS };
        *segment_is_null.offset(seg as isize) = null;
        *segment_offsets.offset(seg as isize) = 0;
        *segment_limits.offset(seg as isize) = u32::MAX;
        *segment_access_bytes.offset(seg as isize) =
            0x80 | (3 << 5) | 0x10 | 0x02 | if code { 0x08 } else { 0 };
    }

    user_set_eflags(0);
    update_state_flags();
    full_clear_tlb();
}

/// Use guest RAM that the caller owns: `size` bytes at `ptr` of this linear memory (page
/// aligned), instead of allocate_memory. Physical address p is the byte at ptr + p.
#[no_mangle]
pub unsafe fn user_set_memory(ptr: u32, size: u32) {
    dbg_assert!(ptr & 0xFFF == 0 && size & 0xFFF == 0);
    memory::mem8 = ptr as *mut u8;
    *memory_size = size;
}

/// A new address space. Drops the whole TLB.
#[no_mangle]
pub unsafe fn user_set_cr3(cr3: i32) {
    *cr.offset(3) = cr3 & !0xFFF;
    full_clear_tlb();
}

#[no_mangle]
pub unsafe fn user_flush_tlb() { full_clear_tlb(); }

#[no_mangle]
pub unsafe fn user_invlpg(addr: i32) { invlpg(addr); }

#[no_mangle]
pub unsafe fn user_set_eflags(eflags: i32) {
    // IOPL 0 and IF set, always: cli, sti, in and out fault in user mode
    *flags = eflags & FLAGS_MASK & !FLAG_IOPL & !FLAG_VM | FLAG_INTERRUPT | FLAGS_DEFAULT;
    *flags_changed = 0;
}

/// Run user code for about `budget` instructions (a block or a JIT module is not cut, so
/// it can be up to ~100k more). Returns event | vector << 8; see USER_EVENT_*.
#[no_mangle]
pub unsafe fn user_run(budget: u32) -> i32 {
    dbg_assert!(on() && *cpl == 3);
    *USER_EVENT = USER_EVENT_NONE;
    let start = *instruction_counter;
    loop {
        if *USER_PENDING != 0 {
            *USER_EVENT = USER_EVENT_PENDING;
            return USER_EVENT_PENDING;
        }
        if (*instruction_counter).wrapping_sub(start) >= budget {
            *USER_EVENT = USER_EVENT_BUDGET;
            return USER_EVENT_BUDGET;
        }
        cycle_internal();
        let event = *USER_EVENT;
        if event != USER_EVENT_NONE {
            dbg_assert!(*cpl == 3);
            return event | *USER_VECTOR << 8;
        }
    }
}

unsafe fn event(kind: i32, vector: i32, error_code: i32) {
    *USER_EVENT = kind;
    *USER_VECTOR = vector;
    *USER_ERROR_CODE = error_code;
    // ends the block of the interpreter; the translation of eip stays valid
    after_block_boundary();
}

/// call_interrupt_vector in user mode: nothing is pushed and no gate is read
pub unsafe fn interrupt(interrupt_nr: i32, is_software_int: bool, error_code: Option<i32>) {
    if !is_software_int {
        // the caller has set eip back to the instruction
        event(USER_EVENT_EXCEPTION, interrupt_nr, error_code.unwrap_or(0));
    }
    else if interrupt_nr == 0x80 {
        event(USER_EVENT_INT80, interrupt_nr, 0);
    }
    else if interrupt_nr == CPU_EXCEPTION_BP || interrupt_nr == CPU_EXCEPTION_OF {
        // gates with DPL 3 in Linux
        event(USER_EVENT_EXCEPTION, interrupt_nr, 0);
    }
    else {
        // a gate with DPL 0
        *instruction_pointer = *previous_ip;
        event(USER_EVENT_EXCEPTION, CPU_EXCEPTION_GP, interrupt_nr << 3 | 2);
    }
}

pub unsafe fn sysenter() { event(USER_EVENT_SYSENTER, 0, 0); }

/// The descriptor of a selector, from the GDT at 1568
pub unsafe fn descriptor(selector: SegmentSelector) -> Option<u64> {
    let index = selector.descriptor_offset() as u32 >> 3;
    if !selector.is_gdt() || index >= USER_GDT_ENTRIES {
        None
    }
    else {
        Some(*USER_GDT.offset(index as isize))
    }
}

/// FXSAVE to `ptr` of the linear memory (not a guest address), 512 bytes
#[no_mangle]
pub unsafe fn user_fxsave(ptr: u32) {
    let p = ptr as *mut u8;
    std::ptr::write_bytes(p, 0, 512);
    (p as *mut u16).write_unaligned(*fpu_control_word);
    (p.offset(2) as *mut u16).write_unaligned(fpu_load_status_word());
    *p.offset(4) = !*fpu_stack_empty;
    (p.offset(6) as *mut u16).write_unaligned(*fpu_opcode as u16);
    (p.offset(8) as *mut i32).write_unaligned(*fpu_ip);
    (p.offset(12) as *mut u16).write_unaligned(*fpu_ip_selector as u16);
    (p.offset(16) as *mut i32).write_unaligned(*fpu_dp);
    (p.offset(20) as *mut u16).write_unaligned(*fpu_dp_selector as u16);
    (p.offset(24) as *mut i32).write_unaligned(*mxcsr);
    (p.offset(28) as *mut i32).write_unaligned(MXCSR_MASK);
    for i in 0..8 {
        let st = *fpu_st.offset((i + *fpu_stack_ptr as isize) & 7);
        let q = p.offset(32 + (i << 4));
        (q as *mut u64).write_unaligned(st.mantissa);
        (q.offset(8) as *mut u16).write_unaligned(st.sign_exponent);
    }
    std::ptr::copy_nonoverlapping(reg_xmm as *const u8, p.offset(160), 8 * 16);
}

/// FXRSTOR from `ptr` of the linear memory (not a guest address)
#[no_mangle]
pub unsafe fn user_fxrstor(ptr: u32) {
    let p = ptr as *const u8;
    set_control_word((p as *const u16).read_unaligned());
    fpu_set_status_word((p.offset(2) as *const u16).read_unaligned());
    *fpu_stack_empty = !*p.offset(4);
    *fpu_opcode = (p.offset(6) as *const u16).read_unaligned() as i32;
    *fpu_ip = (p.offset(8) as *const i32).read_unaligned();
    *fpu_ip_selector = (p.offset(12) as *const u16).read_unaligned() as i32;
    *fpu_dp = (p.offset(16) as *const i32).read_unaligned();
    *fpu_dp_selector = (p.offset(20) as *const u16).read_unaligned() as i32;
    set_mxcsr((p.offset(24) as *const i32).read_unaligned() & MXCSR_MASK);
    for i in 0..8 {
        let q = p.offset(32 + (i << 4));
        *fpu_st.offset((i + *fpu_stack_ptr as isize) & 7) = F80 {
            mantissa: (q as *const u64).read_unaligned(),
            sign_exponent: (q.offset(8) as *const u16).read_unaligned(),
        };
    }
    std::ptr::copy_nonoverlapping(p.offset(160), reg_xmm as *mut u8, 8 * 16);
}
