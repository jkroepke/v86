// A freestanding i386 Linux program for tests/user/run.mjs.
// gcc -m32 -O2 -static -nostdlib -ffreestanding -fno-pic -no-pie -fno-stack-protector -o prog prog.c
typedef unsigned int u32;

static inline long sc3(long n, long a, long b, long c) {
    long r;
    __asm__ volatile("int $0x80" : "=a"(r) : "a"(n), "b"(a), "c"(b), "d"(c) : "memory");
    return r;
}
// not the vdso convention of Linux: the test kernel resumes after the instruction
static inline long sc3_sysenter(long n, long a, long b, long c) {
    long r;
    __asm__ volatile("sysenter" : "=a"(r) : "a"(n), "b"(a), "c"(b), "d"(c) : "memory");
    return r;
}
#define SYS_exit 1
#define SYS_write 4
#define SYS_getpid 20
#define SYS_brk 45
#define SYS_set_thread_area 243
// test kernel only
#define SYS_test_patch 1000
#define SYS_test_remap 1001

static u32 slen(const char *s) { u32 n = 0; while (s[n]) n++; return n; }
static void puts_(const char *s) { sc3(SYS_write, 1, (long)s, slen(s)); }
static void puthex(const char *name, u32 v) {
    char b[11]; b[0] = '='; b[9] = '\n'; b[10] = 0;
    for (int i = 0; i < 8; i++) b[1 + i] = "0123456789abcdef"[v >> (28 - 4 * i) & 15];
    puts_(name); puts_(b);
}
static u32 atou(const char *s) { u32 n = 0; while (*s >= '0' && *s <= '9') n = n * 10 + (*s++ - '0'); return n; }
static int eq(const char *a, const char *b) { while (*a && *a == *b) a++, b++; return *a == *b; }

static unsigned char buf[65536];

// integer work with memory accesses, and x87 and SSE2 state that must survive a task switch
__attribute__((noinline)) static u32 work(u32 n, u32 seed) {
    u32 x = seed | 1, sum = 0;
    for (u32 i = 0; i < n; i++) {
        x ^= x << 13; x ^= x >> 17; x ^= x << 5;
        buf[x & 65535] += (unsigned char)i;
        sum += buf[(x >> 8) & 65535] + (x & 255);
    }
    return sum;
}
__attribute__((noinline)) static u32 fwork(u32 n, u32 seed) {
    long double a = seed;
    for (u32 i = 1; i <= n; i++) a = a * 1.0000001L + 1.0L / i;
    double d = (double)a;
    return ((u32 *)&d)[0] ^ ((u32 *)&d)[1];
}
__attribute__((noinline, target("sse2"))) static u32 swork(u32 n, u32 seed) {
    typedef u32 v4 __attribute__((vector_size(16)));
    v4 a = { seed, 1, 2, 3 }, b = { 0x9e3779b9, 0x7f4a7c15, 0x85ebca6b, 0xc2b2ae35 };
    for (u32 i = 0; i < n; i++) { a = a * b + (a >> 7); a ^= b; }
    return a[0] ^ a[1] ^ a[2] ^ a[3];
}

// instr faults; the test kernel checks vector, error code, eip and cr2 and resumes at ebx
#define FAULT(instr) __asm__ volatile("movl $1f, %%ebx\n" instr "\n1:" : : : "eax", "ebx", "edx", "memory", "cc")

static int main_(int argc, char **argv) {
    const char *mode = argc > 1 ? argv[1] : "hello";
    u32 n = argc > 2 ? atou(argv[2]) : 0;
    if (eq(mode, "hello")) {
        puts_("hello from user mode\n");
        puthex("pid", sc3(SYS_getpid, 0, 0, 0));
        // brk: grow the heap by 1 MiB and touch every page (demand paging)
        char *p = (char *)sc3(SYS_brk, 0, 0, 0);
        char *q = (char *)sc3(SYS_brk, (long)p + (1 << 20), 0, 0);
        u32 sum = 0;
        for (char *c = p; c < q; c += 4096) *c = (char)((u32)c >> 12);
        for (char *c = p; c < q; c += 4096) sum += (unsigned char)*c;
        puthex("brk", q - p);
        puthex("sum", sum);
    }
    else if (eq(mode, "getpid")) { u32 s = 0; for (u32 i = 0; i < n; i++) s += sc3(SYS_getpid, 0, 0, 0); puthex("s", s); }
    else if (eq(mode, "sysenter")) { u32 s = 0; for (u32 i = 0; i < n; i++) s += sc3_sysenter(SYS_getpid, 0, 0, 0); puthex("s", s); }
    else if (eq(mode, "work")) puthex("work", work(n, 12345));
    else if (eq(mode, "mix")) {
        // three kinds of state, a syscall now and then
        u32 r = 0;
        for (u32 i = 0; i < 20; i++) {
            r ^= work(n, i + 1) ^ fwork(n, i + 1) ^ swork(n, i + 1);
            r += sc3(SYS_getpid, 0, 0, 0);
        }
        puthex("mix", r);
    }
    else if (eq(mode, "fault")) {
        FAULT("movl $1, 0x10");                       // #PF, write, not present
        FAULT("movl 0x10, %%eax");                    // #PF, read
        FAULT("movl $1, _start");                     // #PF, write, present (read-only: copy-on-write)
        FAULT("ud2");                                 // #UD
        FAULT("xorl %%edx, %%edx; xorl %%eax, %%eax; divl %%eax"); // #DE
        FAULT("hlt");                                 // #GP
        FAULT("cli");                                 // #GP
        FAULT("inb $0x60, %%al");                     // #GP
        FAULT("int $0x81");                           // #GP, error code 0x40a
        FAULT("int3");                                // #BP, a trap
        FAULT("movl %%cr3, %%eax");                   // #GP
        FAULT("movl $0x0f, %%eax; movl %%eax, %%fs"); // #GP: LDT selector
        FAULT("ljmp $0x73, $1f");                     // #GP: no far transfers
        FAULT("sysexit");                             // #GP
        FAULT(".byte 0x0f, 0x05");                    // syscall: #UD on a 32-bit CPU
        puts_("faults done\n");
    }
    else if (eq(mode, "tls")) {
        // like musl and glibc: set_thread_area, then %gs
        static u32 tcb[4] = { 0x11111111, 0x22222222 };
        struct { u32 entry, base, limit, flags; } ud = { -1, (u32)tcb, 0xfffff, 0x51 };
        sc3(SYS_set_thread_area, (long)&ud, 0, 0);
        u32 sel = ud.entry << 3 | 3, v;
        __asm__ volatile("movl %0, %%gs" : : "r"(sel));
        __asm__ volatile("movl %%gs:4, %0" : "=r"(v));
        puthex("gs4", v);
        // also while the JIT runs the loop
        u32 s = 0;
        for (u32 i = 0; i < 400000; i++) { __asm__ volatile("movl %%gs:0, %0" : "=r"(v)); s += v; }
        puthex("gss", s);
    }
    else if (eq(mode, "code")) {
        // code on the heap: mov eax, imm32; ret
        unsigned char *p = (unsigned char *)sc3(SYS_brk, 0, 0, 0);
        p = (unsigned char *)(((u32)p + 4095) & ~4095u);
        sc3(SYS_brk, (long)p + 8192, 0, 0);
        p[0] = 0xb8; p[1] = 1; p[2] = 0; p[3] = 0; p[4] = 0; p[5] = 0xc3;
        u32 (*f)(void) = (u32 (*)(void))p;
        u32 s = 0;
        for (u32 i = 0; i < 300000; i++) s += f();   // hot: JIT
        puthex("a", s);
        p[1] = 2;                                    // the guest writes its code
        s = 0; for (u32 i = 0; i < 300000; i++) s += f();
        puthex("b", s);
        sc3(SYS_test_patch, (long)p + 1, 3, 0);      // the kernel writes the code
        s = 0; for (u32 i = 0; i < 300000; i++) s += f();
        puthex("c", s);
        p[4096] = 0xb8; p[4097] = 4; p[4098] = 0; p[4099] = 0; p[4100] = 0; p[4101] = 0xc3;
        sc3(SYS_test_remap, (long)p, (long)p + 4096, 0); // the kernel maps another page at p
        s = 0; for (u32 i = 0; i < 300000; i++) s += f();
        puthex("d", s);
    }
    return 0;
}

__attribute__((used)) static void start_c(u32 *sp) { sc3(SYS_exit, main_(sp[0], (char **)(sp + 1)), 0, 0); for (;;) ; }
__asm__(".globl _start\n_start:\nmovl %esp, %eax\nandl $-16, %esp\nsubl $12, %esp\npushl %eax\ncall start_c\n");
