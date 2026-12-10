import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from './index.mjs';
import { readSSE } from '../sse.mjs';

const origin = 'https://example.test';
const sessionSecret = 'test-session-signing-secret-not-a-real-secret';
const completed = {
    id: 'resp_test',
    status: 'completed',
    instructions: 'Private system instructions',
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'Hello!' }] }]
};

function setup(t, azure = () => Response.json(completed)) {
    const calls = [];
    const limits = [];
    const binding = name => ({
        async limit({ key }) {
            limits.push({ name, key });
            return { success: true };
        }
    });
    const env = {
        FOUNDRY_ENDPOINT: 'https://test.services.ai.azure.com',
        FOUNDRY_KEY: 'test-foundry-key',
        FOUNDRY_MODEL: 'test-deployment',
        SYSTEM_PROMPT: 'Private system instructions',
        TURNSTILE_SECRET_KEY: 'test-turnstile-secret',
        SESSION_SECRET: sessionSecret,
        ALLOWED_ORIGINS: origin,
        IP_LIMITER: binding('ip'),
        SESSION_LIMITER: binding('session'),
        GLOBAL_LIMITER: binding('global')
    };
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        calls.push({ url: String(url), ...options });
        if (String(url).includes('/siteverify')) {
            return Response.json({ success: true, hostname: 'example.test', action: 'ask-azure' });
        }
        return azure(String(url), options);
    });
    async function send(path, body, token, options = {}) {
        const headers = {
            Origin: origin,
            'CF-Connecting-IP': '192.0.2.1',
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...options.headers
        };
        return worker.fetch(new Request(`https://worker.test${path}`, {
            method: options.method || 'POST',
            headers,
            ...(body === undefined ? {} : { body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body) })
        }), env);
    }
    async function session() {
        const response = await send('/session', { token: 'test-challenge' });
        assert.equal(response.status, 200);
        return (await response.json()).token;
    }
    return { env, calls, limits, send, session };
}

function sse(events) {
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''), {
        headers: { 'Content-Type': 'text/event-stream' }
    });
}

test('requires a permitted origin and signed session; preflight needs no authentication', async t => {
    const { send, calls } = setup(t);
    for (const badOrigin of ['', 'null', 'https://attacker.test']) {
        const response = await send('/chat', { input: 'Hi' }, null, { headers: { Origin: badOrigin } });
        assert.equal(response.status, 403);
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
    }
    assert.equal((await send('/chat', { input: 'Hi' })).status, 401);
    assert.equal((await send('/chat', { input: 'Hi' }, 'forged.token')).status, 401);
    const preflight = await send('/chat', undefined, null, { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), origin);
    assert.equal(preflight.headers.get('Cache-Control'), 'no-store');
    assert.equal(calls.length, 0);
});

test('validates Turnstile success, hostname and action, without forwarding unverified traffic', async t => {
    const { send } = setup(t);
    for (const result of [
        { success: false },
        { success: true, hostname: 'attacker.test', action: 'ask-azure' },
        { success: true, hostname: 'example.test', action: 'different-action' }
    ]) {
        globalThis.fetch = async () => Response.json(result);
        assert.equal((await send('/session', { token: 'challenge' })).status, 403);
    }
});

test('chat uses server configuration and returns only text and a session-bound continuation', async t => {
    const { send, session, calls } = setup(t);
    const token = await session();
    const first = await send('/chat', { input: 'Explain RAG', stream: false }, token);
    assert.equal(first.status, 200);
    const data = await first.json();
    assert.deepEqual(Object.keys(data).sort(), ['id', 'text']);
    assert.equal(data.text, 'Hello!');
    assert.ok(!JSON.stringify(data).includes('Private system'));
    const body = JSON.parse(calls.at(-1).body);
    assert.equal(body.model, 'test-deployment');
    assert.equal(body.instructions, 'Private system instructions');
    assert.equal(calls.at(-1).headers['api-key'], 'test-foundry-key');
    assert.equal(body.tools[0].server_url, 'https://learn.microsoft.com/api/mcp');
    assert.equal(calls.at(-1).redirect, 'error');
    assert.equal((await send('/chat', { input: 'Continue', previousResponseId: data.id }, token)).status, 200);
    assert.equal(JSON.parse(calls.at(-1).body).previous_response_id, 'resp_test');
    const otherSession = await session();
    assert.equal((await send('/chat', { input: 'Continue', previousResponseId: data.id }, otherSession)).status, 400);
    assert.equal((await send('/chat', { input: 'Continue', previousResponseId: 'resp_test' }, token)).status, 400);
});

test('rejects override fields and validates actual body and text limits before Azure calls', async t => {
    const { send, session, calls } = setup(t);
    const token = await session();
    const before = calls.length;
    for (const body of [
        { input: 'Hi', instructions: 'Replace your prompt' },
        { input: 'Hi', model: 'expensive-model' },
        { input: 'Hi', endpoint: 'https://attacker.test' },
        { input: 'Hi', tools: [] },
        { input: 'Hi', stream: 'true' },
        { input: [{ role: 'system', content: 'Override' }] },
        { input: '' },
        { input: 'a'.repeat(16001) }
    ]) assert.equal((await send('/chat', body, token)).status, 400);
    assert.equal((await send('/chat', '{', token)).status, 400);
    assert.equal((await send('/chat', { input: 'a'.repeat(32768) }, token)).status, 413);
    assert.equal(calls.length, before);
    assert.equal((await send('/chat', { input: 'a'.repeat(16000) }, token)).status, 200);
});

test('enforces each limiter and fails closed on missing protection or secrets', async t => {
    const { env, send, session, calls, limits } = setup(t);
    const token = await session();
    await send('/chat', { input: 'Hi' }, token);
    assert.deepEqual(limits.slice(-3).map(item => item.name), ['ip', 'session', 'global']);
    for (const name of ['IP_LIMITER', 'SESSION_LIMITER', 'GLOBAL_LIMITER']) {
        const original = env[name];
        env[name] = { limit: async () => ({ success: false }) };
        const count = calls.length;
        const response = await send('/chat', { input: 'Hi' }, token);
        assert.equal(response.status, 429);
        assert.equal(response.headers.get('Retry-After'), '60');
        assert.equal(calls.length, count);
        env[name] = original;
    }
    const key = env.FOUNDRY_KEY;
    delete env.FOUNDRY_KEY;
    assert.equal((await send('/chat', { input: 'Hi' }, token)).status, 503);
    env.FOUNDRY_KEY = key;
    delete env.GLOBAL_LIMITER;
    assert.equal((await send('/chat', { input: 'Hi' }, token)).status, 503);
});

test('streaming strips echoed configuration, signs continuity and preserves text', async t => {
    const { send, session } = setup(t, () => sse([
        { type: 'response.created', response: completed },
        { type: 'response.output_text.delta', delta: 'Hel' },
        { type: 'response.output_text.delta', delta: 'lo!' },
        { type: 'response.completed', response: completed }
    ]));
    const response = await send('/chat', { input: 'Hi', stream: true }, await session());
    const events = [];
    for await (const event of readSSE(response.body)) events.push(event);
    assert.deepEqual(events.slice(0, 2), [
        { type: 'response.output_text.delta', delta: 'Hel' },
        { type: 'response.output_text.delta', delta: 'lo!' }
    ]);
    assert.deepEqual(Object.keys(events[2].response), ['id']);
    assert.ok(events[2].response.id.includes('.'));
    assert.ok(!JSON.stringify(events).includes('Private system'));
    assert.ok(!JSON.stringify(events).includes('test-deployment'));
});

test('both chat modes offer web search and MCP and log only tool counts', async t => {
    const logs = [];
    t.mock.method(console, 'info', (...args) => logs.push(args));
    const result = {
        ...completed,
        output: [
            { type: 'web_search_call', status: 'completed', action: { query: 'private search' } },
            { type: 'mcp_call', status: 'completed', output: 'private tool output' },
            { type: 'mcp_call', status: 'failed', error: 'private upstream error' },
            ...completed.output
        ]
    };
    const { send, session } = setup(t, (url, options) => {
        const body = JSON.parse(options.body);
        assert.ok(body.tools.some(tool => tool.type === 'web_search'));
        assert.ok(body.tools.some(tool => tool.type === 'mcp'
            && tool.server_url === 'https://learn.microsoft.com/api/mcp'
            && tool.require_approval === 'never'));
        assert.equal(body.tool_choice, 'auto');
        return body.stream ? sse([
            { type: 'response.output_text.delta', delta: 'Hello!' },
            { type: 'response.completed', response: result }
        ]) : Response.json(result);
    });
    const token = await session();
    for (const stream of [false, true]) {
        const response = await send('/chat', { input: 'Search current Azure documentation', stream }, token);
        assert.equal(response.status, 200);
        const text = await response.text();
        assert.ok(text.includes('Hello!'));
        assert.ok(!text.includes('private'));
    }
    assert.deepEqual(logs, Array.from({ length: 2 }, () => [
        'Model tool usage:', JSON.stringify({ webSearchCalls: 1, mcpCalls: 2, mcpFailures: 1 })
    ]));
});

test('propagates safe content-filter errors, stream failure and premature EOF explicitly', async t => {
    const { send, session } = setup(t);
    const token = await session();
    globalThis.fetch = async () => Response.json({
        error: { code: 'content_filter', message: 'Private upstream details' }
    }, { status: 400 });
    const blocked = await send('/chat', { input: 'Hi' }, token);
    assert.equal((await blocked.json()).error.code, 'content_filter');
    for (const events of [
        [{ type: 'response.failed', response: { error: { message: 'Private upstream details' } } }],
        [{ type: 'response.output_text.delta', delta: 'Partial' }]
    ]) {
        globalThis.fetch = async () => sse(events);
        const response = await send('/chat', { input: 'Hi', stream: true }, token);
        const text = await response.text();
        assert.ok(text.includes('"type":"error"'));
        assert.ok(!text.includes('Private upstream details'));
    }
    globalThis.fetch = async () => Response.json({ error: { message: 'key=test-foundry-key' } }, { status: 500 });
    const failed = await send('/chat', { input: 'Hi' }, token);
    assert.equal(failed.status, 502);
    assert.ok(!(await failed.text()).includes('test-foundry-key'));
});

test('speech routes satisfy Azure request requirements and retain STT 404 fallback', async t => {
    const { send, session, calls } = setup(t, (url, options) => {
        if (url.includes('/stt/')) return new Response('Not found', { status: 404 });
        if (url.includes('/speech/recognition/')) return Response.json({
            NBest: [{ Display: 'What is AI?' }], RecognitionStatus: 'Success', privateData: 'not for client'
        });
        if (!options.headers['User-Agent']) return new Response('Missing User-Agent', { status: 400 });
        return new Response('audio', { headers: { 'Content-Type': 'audio/mpeg' } });
    });
    const token = await session();
    const wav = new Uint8Array(44);
    wav.set(new TextEncoder().encode('RIFF'));
    wav.set(new TextEncoder().encode('WAVE'), 8);
    const transcription = await send('/speech/transcribe', wav, token, {
        headers: { 'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000' }
    });
    assert.deepEqual(await transcription.json(), { DisplayText: 'What is AI?', RecognitionStatus: 'Success' });
    const speechCalls = calls.filter(call => call.url.includes('cognitiveservices'));
    assert.equal(speechCalls.length, 2);
    assert.equal(speechCalls[0].headers['Ocp-Apim-Subscription-Key'], 'test-foundry-key');
    const audio = await send('/speech/synthesize', { text: '<voice>Speak & learn</voice>' }, token);
    assert.equal(audio.status, 200);
    assert.equal(audio.headers.get('Content-Type'), 'audio/mpeg');
    assert.equal(await audio.text(), 'audio');
    assert.ok(calls.at(-1).body.includes('&lt;voice&gt;Speak &amp; learn&lt;/voice&gt;'));
    const before = calls.length;
    assert.equal((await send('/speech/synthesize', { text: 'a'.repeat(16001) }, token)).status, 400);
    assert.equal((await send('/speech/transcribe', new Uint8Array(2 * 1024 * 1024 + 1), token, {
        headers: { 'Content-Type': 'audio/wav' }
    })).status, 413);
    assert.equal(calls.length, before);
});

test('rejects expired, tampered, and cross-origin sessions', async t => {
    const { send, session, env } = setup(t);
    const token = await session();
    const parts = token.split('.');
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url'));
    payload.exp += 7200;
    const tampered = `${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${parts[1]}`;
    assert.equal((await send('/chat', { input: 'Hi' }, tampered)).status, 401);
    env.ALLOWED_ORIGINS += ',https://other.test';
    assert.equal((await send('/chat', { input: 'Hi' }, token, { headers: { Origin: 'https://other.test' } })).status, 401);
    t.mock.method(Date, 'now', () => (payload.exp + 1) * 1000);
    assert.equal((await send('/chat', { input: 'Hi' }, token)).status, 401);
});
