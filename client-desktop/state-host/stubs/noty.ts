/** Minimal `noty` stand-in: login greetings become log lines. */
export default class Noty {
    type: string;
    text: string;
    constructor(options: { type?: string; text?: string } = {}) {
        this.type = options.type ?? 'info';
        this.text = String(options.text ?? '').replace(/<[^>]*>/g, '');
    }
    show() {
        console.log(`[state-host] noty.${this.type}: ${this.text}`);
        return this;
    }
    close() {}
    static closeAll() {}
    static setMaxVisible() {}
    static overrideDefaults() {}
}
