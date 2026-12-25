#!/usr/bin/env node

// connect() of the network adapter against a stand-in for the TCP of a Linux guest that
// closes first: its connections stay in TIME_WAIT for a minute, and a SYN on the port of one
// of them gets an ACK instead of a SYN+ACK.

import assert from "assert/strict";

import { FetchNetworkAdapter } from "../../src/browser/fetch_network.js";
import { set_log_level } from "../../src/log.js";

set_log_level(0);

const FIN = 1, SYN = 2, RST = 4, ACK = 16;
const ROUTER_MAC = [0x52, 0x54, 0, 1, 2, 3], VM_MAC = [2, 0, 0, 0, 0, 1];

class Guest
{
    constructor()
    {
        this.time_wait = new Map(); // port of the other side -> {seq, ack}
        this.half_open = new Map();
        this.log = [];
        const listeners = {};
        const bus = {
            register: (name, fn, self) => { listeners[name] = fn.bind(self); },
            send: (name, data) => { if(name === "net0-receive") this.queue.push(new Uint8Array(data)); },
        };
        bus.pair = bus;
        this.queue = [];
        this.adapter = new FetchNetworkAdapter(bus);
        listeners["net0-mac"](VM_MAC.map(x => x.toString(16)).join(":"));
        this.to_adapter = listeners["net0-send"];
    }

    // run answers the packets of the adapter until there are none
    run()
    {
        while(this.queue.length) this.packet(this.queue.shift());
    }

    packet(p)
    {
        const v = new DataView(p.buffer, p.byteOffset, p.length);
        assert.equal(v.getUint16(12), 0x800, "an IPv4 packet");
        const t = 14 + 4 * (p[14] & 15);
        const port = v.getUint16(t), dport = v.getUint16(t + 2), seq = v.getUint32(t + 4), ack = v.getUint32(t + 8), flags = p[t + 13];
        this.log.push({ port, flags, seq });
        const old = this.time_wait.get(port);
        if(old) {
            if(flags & RST) {
                if(seq === old.ack) this.time_wait.delete(port);
            }
            else if(flags & FIN) {
                old.ack = seq + 1;
                this.reply(port, dport, old.seq, old.ack, ACK);
            }
            else if(flags & SYN) {
                this.reply(port, dport, old.seq, old.ack, ACK);
            }
        }
        else if(flags & SYN) {
            this.half_open.set(port, true);
            this.reply(port, dport, 5000, seq + 1, SYN | ACK);
        }
        else if(this.half_open.delete(port)) {
            // established: the guest closes at once
            this.reply(port, dport, 5001, seq, FIN | ACK);
            this.time_wait.set(port, { seq: 5002, ack: seq + 1 });
        }
    }

    reply(port, sport, seq, ack, flags)
    {
        const p = new Uint8Array(54), v = new DataView(p.buffer);
        p.set(ROUTER_MAC, 0);
        p.set(VM_MAC, 6);
        v.setUint16(12, 0x800);
        p[14] = 0x45;
        v.setUint16(16, 40);
        p[22] = 64;
        p[23] = 6;
        p.set(this.adapter.vm_ip, 26);
        p.set(this.adapter.router_ip, 30);
        v.setUint16(34, sport);
        v.setUint16(36, port);
        v.setUint32(38, seq);
        v.setUint32(42, ack);
        p[46] = 0x50;
        p[47] = flags;
        v.setUint16(48, 64240);
        this.to_adapter(p);
    }

    connect()
    {
        const c = this.adapter.connect(80);
        let connected = false;
        c.on("connect", () => { connected = true; });
        c.on("shutdown", () => c.close());
        this.run();
        return connected;
    }
}

{
    const guest = new Guest();
    for(let i = 0; i < 2000; i++) {
        assert(guest.connect(), `connection ${i} is answered`);
    }
    const ports = guest.log.filter(p => p.flags & SYN).map(p => p.port);
    assert.equal(ports.length, 2000, "one SYN per connection");
    assert.equal(new Set(ports).size, 2000, "no port is used again");
    assert(ports.every(p => p >= 49152 && p <= 65535), "dynamic ports");
    console.log("[+] 2000 connections, each from its own port");
}

{
    const guest = new Guest();
    assert(guest.connect());
    const port = guest.log[0].port;
    assert(guest.time_wait.has(port), "the first connection is in TIME_WAIT");
    guest.log = [];
    guest.adapter.tcp_next_port = port - 49152; // all ports went by
    assert(guest.connect(), "connected on a port in TIME_WAIT");
    assert.deepEqual(guest.log.slice(0, 3).map(p => [p.port, p.flags]), [[port, SYN], [port, RST], [port, SYN]]);
    console.log("[+] a port in TIME_WAIT is reset and used again");
}

{
    // a guest that never accepts the reset must not keep both sides busy
    const guest = new Guest();
    guest.time_wait.set(50000, { seq: 1, ack: 1 });
    guest.time_wait.delete = () => false;
    guest.adapter.tcp_next_port = 50000 - 49152;
    assert(!guest.connect());
    assert.equal(guest.log.filter(p => p.flags & SYN).length, 2, "the SYN goes out twice at most");
    console.log("[+] no endless repetition");
}
