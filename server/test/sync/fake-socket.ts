/**
 * A stand-in for a `ws` socket with a buffer the test sets, so flow control,
 * the slow-consumer rule, pings and heartbeats can be driven without a network.
 */
import { EventEmitter } from 'node:events';

export class FakeSocket extends EventEmitter {
    bufferedAmount = 0;
    readyState = 1;
    sent: string[] = [];
    closedWith: { code: number; reason: string } | null = null;
    terminated = false;
    pings = 0;

    send(text: string) {
        this.sent.push(text);
    }

    close(code: number, reason = '') {
        if (this.readyState !== 1) {
            return;
        }
        this.closedWith = { code, reason };
        this.readyState = 3;
        this.emit('close', code, reason);
    }

    terminate() {
        this.terminated = true;
        this.readyState = 3;
        this.emit('close', 1006, '');
    }

    ping() {
        this.pings += 1;
    }

    /** The sent frames, parsed. */
    frames(): any[] {
        return this.sent.map((text) => JSON.parse(text));
    }
}
