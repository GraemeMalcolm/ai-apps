import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkerClient } from './worker-client.mjs';
import { readSSE } from './sse.mjs';

function setup(t, handleChat) {
    const calls = [];
    const client = new WorkerClient({ workerUrl: 'https://worker.test', turnstileSiteKey: 'test-site-key' });
    client.verificationToken = async () => 'challenge';
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        calls.push({ url: String(url), ...options });
        if (String(url).endsWith('/session')) {
            return Response.json({ token: 'test-session', expiresAt: Date.now() + 3600000 });
        }
        return handleChat(url, options);
    });
    return { client, calls };
}

test('client reuses verification, chains chat turns, and sends speech only to the Worker', async t => {
    const { client, calls } = setup(t, url => String(url).endsWith('/speech/synthesize')
        ? new Response('audio', { headers: { 'Content-Type': 'audio/mpeg' } })
        : Response.json({ id: 'signed-continuation', text: 'Hello!' }));
    assert.equal(await client.chat('Hi'), 'Hello!');
    assert.equal(await client.chat('Continue'), 'Hello!');
    assert.equal(calls.filter(call => call.url.endsWith('/session')).length, 1);
    assert.equal(JSON.parse(calls.at(-1).body).previousResponseId, 'signed-continuation');
    assert.equal(calls.at(-1).headers.Authorization, 'Bearer test-session');
    client.resetConversation();
    await client.chat('New chat');
    assert.equal(JSON.parse(calls.at(-1).body).previousResponseId, null);
    assert.equal(await (await client.synthesize('Hello')).text(), 'audio');
    assert.equal(calls.at(-1).url, 'https://worker.test/speech/synthesize');
    assert.ok(calls.every(call => call.credentials === 'omit'));
});

test('renewing verification resets the previous conversation and does not replay failed requests', async t => {
    const { client, calls } = setup(t, () => Response.json({ id: 'response', text: 'Hi' }));
    await client.chat('First');
    client.session.expiresAt = Date.now() - 1;
    await client.chat('After expiry');
    assert.equal(JSON.parse(calls.at(-1).body).previousResponseId, null);
    globalThis.fetch = async () => Response.json({
        error: { code: 'session_expired', message: 'Verification expired' }
    }, { status: 401 });
    await assert.rejects(client.chat('Expired'), /Verification expired/);
    assert.equal(client.session, null);
    assert.equal(client.previousResponseId, null);
});

test('client receives streaming deltas and reports policy blocks and truncated streams', async t => {
    const { client } = setup(t, () => new Response([
        'data: {"type":"response.output_text.delta","delta":"Hello"}\n\n',
        'data: {"type":"response.completed","response":{"id":"signed"}}\n\n'
    ].join(''), { headers: { 'Content-Type': 'text/event-stream' } }));
    const updates = [];
    assert.equal(await client.chat('Hi', text => updates.push(text)), 'Hello');
    assert.deepEqual(updates, ['Hello']);
    assert.equal(client.previousResponseId, 'signed');
    globalThis.fetch = async () => new Response('data: {"type":"response.output_text.delta","delta":"Partial"}\n\n', {
        headers: { 'Content-Type': 'text/event-stream' }
    });
    await assert.rejects(client.chat('Hi', () => {}), /before the response was complete/);
    globalThis.fetch = async () => new Response('data: {"type":"error","error":{"code":"content_filter"}}\n\n', {
        headers: { 'Content-Type': 'text/event-stream' }
    });
    await assert.rejects(client.chat('Hi', () => {}), error => error.isContentFilter === true);
});

test('cancel aborts a pending chat request rather than leaving generation running', async t => {
    const { client } = setup(t, (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        queueMicrotask(() => client.cancel());
    }));
    await assert.rejects(client.chat('Hi'), { name: 'AbortError' });
    assert.equal(client.controller, null);
});

test('verification can be cancelled during script readiness and removes completed widgets', async t => {
    let script;
    const removed = [];
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    globalThis.window = {};
    globalThis.document = {
        createElement() { return { remove() {} }; },
        head: { appendChild(element) { script = element; } }
    };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });
    const client = new WorkerClient({ turnstileSiteKey: 'test-site-key' }, '#verification-widget');
    const controller = new AbortController();
    const pending = client.verificationToken(controller.signal);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    window.turnstile = {
        ready() { throw new Error('Turnstile ready() cannot be used with an async script.'); },
        render(_container, options) {
            queueMicrotask(() => options.callback('verified-token'));
            return 'widget-id';
        },
        remove(id) { removed.push(id); }
    };
    script.onload();
    assert.equal(await client.verificationToken(new AbortController().signal), 'verified-token');
    assert.deepEqual(removed, ['widget-id']);
    const secondClient = new WorkerClient({ turnstileSiteKey: 'test-site-key' }, '#verification-widget');
    assert.equal(await secondClient.verificationToken(new AbortController().signal), 'verified-token');
});

test('SSE reader handles split UTF-8, CRLF, multiple data lines and final unterminated events', async () => {
    const encoded = new TextEncoder().encode('data: {"type":"delta",\r\ndata: "delta":"caf\u00e9"}\r\n\r\ndata: {"done":true}');
    let offset = 0;
    const body = new ReadableStream({
        pull(controller) {
            if (offset === encoded.length) return controller.close();
            controller.enqueue(encoded.subarray(offset, ++offset));
        }
    });
    const events = [];
    for await (const event of readSSE(body)) events.push(event);
    assert.deepEqual(events, [{ type: 'delta', delta: 'caf\u00e9' }, { done: true }]);
});
