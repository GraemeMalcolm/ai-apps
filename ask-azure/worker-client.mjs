import { readSSE } from './sse.mjs';

const CONTENT_FILTER_MESSAGE = "I'm sorry, I can't help with that because it triggered a content-safety filtering policy.\nI can only help with information about AI and computing.";

export class WorkerClient {
    constructor(config, verificationContainer) {
        this.config = config;
        this.verificationContainer = verificationContainer;
        this.session = null;
        this.sessionPromise = null;
        this.previousResponseId = null;
        this.controller = null;
    }

    resetConversation() {
        this.previousResponseId = null;
    }

    cancel() {
        this.controller?.abort();
    }

    async verificationToken(signal) {
        if (!this.turnstileReady) {
            this.turnstileReady = new Promise((resolve, reject) => {
                let script;
                const failed = message => {
                    clearTimeout(timer);
                    script?.remove();
                    this.turnstileReady = null;
                    reject(new Error(message));
                };
                const timer = setTimeout(() => failed('Verification could not load. Please try again.'), 15000);
                const ready = () => {
                    clearTimeout(timer);
                    resolve();
                };
                if (window.turnstile?.render) {
                    ready();
                    return;
                }
                script = document.createElement('script');
                script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
                script.async = true;
                script.onload = ready;
                script.onerror = () => {
                    failed('Could not load verification. Check your connection or content blocker and try again.');
                };
                document.head.appendChild(script);
            });
        }
        let abortLoading;
        try {
            await new Promise((resolve, reject) => {
                signal?.throwIfAborted();
                abortLoading = () => reject(signal.reason);
                signal?.addEventListener('abort', abortLoading, { once: true });
                this.turnstileReady.then(resolve, reject);
            });
        } finally {
            signal?.removeEventListener('abort', abortLoading);
        }
        signal?.throwIfAborted();
        let widget;
        let timer;
        let abort;
        try {
            return await new Promise((resolve, reject) => {
                abort = () => reject(new DOMException('Verification cancelled.', 'AbortError'));
                signal?.addEventListener('abort', abort, { once: true });
                timer = setTimeout(() => reject(new Error('Verification timed out. Please try again.')), 120000);
                widget = window.turnstile.render(this.verificationContainer, {
                    sitekey: this.config.turnstileSiteKey,
                    action: 'ask-azure',
                    callback: resolve,
                    'error-callback': () => {
                        reject(new Error('Verification failed. Please try again.'));
                        return true;
                    },
                    'expired-callback': () => reject(new Error('Verification expired. Please try again.')),
                    'timeout-callback': () => reject(new Error('Verification timed out. Please try again.'))
                });
            });
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            if (widget !== undefined) window.turnstile.remove(widget);
        }
    }

    async checkResponse(response) {
        if (response.ok) return;
        if (response.status === 401) {
            this.session = null;
            this.resetConversation();
        }
        let data;
        try {
            data = await response.json();
        } catch {
            throw new Error(`The chat service returned HTTP ${response.status}. Please try again.`);
        }
        const error = new Error(data.error?.code === 'content_filter'
            ? CONTENT_FILTER_MESSAGE
            : data.error?.message || `The chat service returned HTTP ${response.status}.`);
        error.isContentFilter = data.error?.code === 'content_filter';
        throw error;
    }

    async ensureSession(signal) {
        if (this.session && this.session.expiresAt > Date.now() + 5000) return;
        if (!this.sessionPromise) {
            this.sessionPromise = (async () => {
                const url = new URL(this.config.workerUrl);
                const local = ['localhost', '127.0.0.1'].includes(url.hostname);
                if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
                    || url.username || url.password || url.search || url.hash
                    || url.pathname !== '/') {
                    throw new Error('The site owner must configure a valid HTTPS Worker origin.');
                }
                const token = await this.verificationToken(signal);
                const response = await fetch(new URL('/session', url), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ token }),
                    credentials: 'omit',
                    signal
                });
                await this.checkResponse(response);
                const session = await response.json();
                if (typeof session.token !== 'string' || !Number.isFinite(session.expiresAt)
                    || session.expiresAt <= Date.now()) {
                    throw new Error('The service returned an invalid verification session.');
                }
                this.session = session;
                this.resetConversation();
            })();
        }
        try {
            await this.sessionPromise;
        } finally {
            this.sessionPromise = null;
        }
    }

    async request(path, body, contentType = 'application/json', signal) {
        await this.ensureSession(signal);
        const response = await fetch(new URL(path, this.config.workerUrl), {
            method: 'POST',
            headers: { 'Content-Type': contentType, Authorization: `Bearer ${this.session.token}` },
            body: contentType === 'application/json' ? JSON.stringify(body) : body,
            credentials: 'omit',
            signal
        });
        await this.checkResponse(response);
        return response;
    }

    async chat(input, onDelta) {
        const controller = new AbortController();
        this.controller = controller;
        try {
            await this.ensureSession(controller.signal);
            const response = await this.request('/chat', {
                input, previousResponseId: this.previousResponseId, stream: Boolean(onDelta)
            }, 'application/json', controller.signal);
            if (!onDelta) {
                const data = await response.json();
                if (typeof data.text !== 'string' || !data.text || typeof data.id !== 'string') {
                    throw new Error('The service returned an invalid chat response.');
                }
                this.previousResponseId = data.id;
                return data.text;
            }
            if (!response.headers.get('Content-Type')?.includes('text/event-stream')) {
                throw new Error('The service did not return a streaming response.');
            }
            let text = '';
            let completed = false;
            for await (const event of readSSE(response.body)) {
                if (event.type === 'error') {
                    const error = new Error(event.error?.code === 'content_filter'
                        ? CONTENT_FILTER_MESSAGE : event.error?.message || 'The response stream failed.');
                    error.isContentFilter = event.error?.code === 'content_filter';
                    throw error;
                }
                if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
                    text += event.delta;
                    onDelta(text);
                } else if (event.type === 'response.completed' && typeof event.response?.id === 'string') {
                    this.previousResponseId = event.response.id;
                    completed = true;
                }
            }
            if (!completed) throw new Error('The connection ended before the response was complete. Please try again.');
            if (!text) throw new Error('No response text was received.');
            return text;
        } finally {
            if (this.controller === controller) this.controller = null;
        }
    }

    async synthesize(text) {
        const controller = new AbortController();
        this.controller = controller;
        try {
            const response = await this.request('/speech/synthesize', { text }, 'application/json', controller.signal);
            return await response.blob();
        } finally {
            if (this.controller === controller) this.controller = null;
        }
    }
}
