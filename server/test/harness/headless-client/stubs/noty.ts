/** Recording stand-in for `noty`: `new Noty({ type, text }).show()` records the greeting. */
import { record } from '../recorder.ts';

export default class Noty {
    type: string;
    text: string;

    constructor(options: { type?: string; text?: string } = {}) {
        this.type = options.type ?? 'info';
        this.text = String(options.text ?? '').replace(/<[^>]*>/g, '');
    }

    show() {
        record({ kind: 'noty', variant: this.type, text: this.text });
        return this;
    }

    close() {}

    static closeAll() {}

    static setMaxVisible() {}

    static overrideDefaults() {}
}
