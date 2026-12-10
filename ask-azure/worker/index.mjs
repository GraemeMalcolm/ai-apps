import { readSSE } from '../sse.mjs';

const SESSION_SECONDS = 3600;
const encoder = new TextEncoder();
const routes = new Set(['/session', '/chat', '/speech/transcribe', '/speech/synthesize']);

class HttpError extends Error {
    constructor(status, message, code = 'request_failed') {
        super(message);
        this.status = status;
        this.code = code;
    }
}

function fail(status, message, code) {
    throw new HttpError(status, message, code);
}

function json(data, status = 200) {
    return Response.json(data, { status });
}

async function readBody(request, limit) {
    if (Number(request.headers.get('Content-Length')) > limit) fail(413, 'Request is too large.');
    if (!request.body) fail(400, 'A request body is required.');
    const reader = request.body.getReader();
    const chunks = [];
    let size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > limit) fail(413, 'Request is too large.');
            chunks.push(value);
        }
    } finally {
        await reader.cancel();
        reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return bytes;
}

async function readJson(request) {
    if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/json') {
        fail(415, 'Expected application/json.');
    }
    const bytes = await readBody(request, 32768);
    let body;
    try {
        body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
        fail(400, 'Invalid JSON.');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'Expected a JSON object.');
    return body;
}

function validateFields(body, allowed) {
    if (Object.keys(body).some(key => !allowed.includes(key))) fail(400, 'Unexpected request field.');
}

function validateText(value, name, maximum) {
    if (typeof value !== 'string' || !value.trim() || value.length > maximum) {
        fail(400, `${name} must contain between 1 and ${maximum} characters.`);
    }
}

function baseUrl(value, suffix) {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !url.hostname.endsWith(suffix)
        || url.username || url.password || url.search || url.hash
        || (url.pathname !== '/' && url.pathname !== '')) {
        throw new Error('Invalid upstream configuration.');
    }
    return url.origin;
}

function configuration(env) {
    for (const name of ['FOUNDRY_ENDPOINT', 'FOUNDRY_KEY', 'FOUNDRY_MODEL', 'SYSTEM_PROMPT',
        'TURNSTILE_SECRET_KEY', 'SESSION_SECRET', 'ALLOWED_ORIGINS']) {
        if (typeof env[name] !== 'string' || !env[name].trim()) {
            console.error('Missing Worker secret or variable:', name);
            throw new Error('Missing Worker configuration.');
        }
    }
    if (env.SESSION_SECRET.length < 32 || !env.IP_LIMITER || !env.SESSION_LIMITER || !env.GLOBAL_LIMITER) {
        console.error('Worker requires a strong SESSION_SECRET and all three rate-limit bindings.');
        throw new Error('Missing Worker protection configuration.');
    }
    const foundry = baseUrl(env.FOUNDRY_ENDPOINT, '.services.ai.azure.com');
    const speech = env.SPEECH_ENDPOINT
        ? baseUrl(env.SPEECH_ENDPOINT, '.cognitiveservices.azure.com')
        : foundry.replace('.services.ai.azure.com', '.cognitiveservices.azure.com');
    return { foundry, speech };
}

function encode(bytes) {
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decode(text) {
    return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
}

async function signingKey(secret) {
    return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function sign(payload, secret) {
    const data = encode(encoder.encode(JSON.stringify(payload)));
    const signature = await crypto.subtle.sign('HMAC', await signingKey(secret), encoder.encode(data));
    return `${data}.${encode(new Uint8Array(signature))}`;
}

async function verify(token, secret) {
    try {
        if (typeof token !== 'string' || token.length > 2048) return null;
        const parts = token.split('.');
        if (parts.length !== 2) return null;
        const valid = await crypto.subtle.verify('HMAC', await signingKey(secret), decode(parts[1]), encoder.encode(parts[0]));
        if (!valid) return null;
        return JSON.parse(new TextDecoder().decode(decode(parts[0])));
    } catch {
        return null;
    }
}

async function limit(binding, key) {
    if (!(await binding.limit({ key })).success) fail(429, 'Too many requests. Please wait a minute and try again.', 'rate_limited');
}

async function createSession(request, env, origin, ip) {
    const body = await readJson(request);
    validateFields(body, ['token']);
    validateText(body.token, 'Verification token', 2048);
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: env.TURNSTILE_SECRET_KEY, response: body.token, remoteip: ip }),
        signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) fail(503, 'Verification is unavailable. Please try again.');
    const result = await response.json();
    if (!result.success || result.hostname !== new URL(origin).hostname || result.action !== 'ask-azure') {
        fail(403, 'Verification failed. Please try again.', 'verification_failed');
    }
    const exp = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
    const token = await sign({ type: 'session', sid: crypto.randomUUID(), origin, exp }, env.SESSION_SECRET);
    return json({ token, expiresAt: exp * 1000 });
}

async function authenticate(request, env, origin) {
    const token = request.headers.get('Authorization')?.match(/^Bearer (.+)$/)?.[1];
    const session = await verify(token, env.SESSION_SECRET);
    if (session?.type !== 'session' || typeof session.sid !== 'string' || session.origin !== origin
        || !Number.isFinite(session.exp) || session.exp <= Date.now() / 1000) {
        fail(401, 'Your verification session expired. Please send your message again.', 'session_expired');
    }
    return session;
}

function filtered(data) {
    const error = data?.error || data?.response?.error;
    return error?.code === 'content_filter'
        || error?.code === 'ResponsibleAIPolicyViolation'
        || error?.content_filters?.some(item => item.blocked)
        || (typeof error?.message === 'string' && error.message.includes('content management policy'));
}

async function checkUpstream(response) {
    if (response.ok) return;
    let data;
    try {
        data = JSON.parse(new TextDecoder().decode(await readBody(response, 32768)));
    } catch {
        console.error('Could not parse upstream error response.');
    }
    console.error('Azure request failed with status', response.status);
    if (filtered(data)) fail(400, 'The request was blocked by the content-safety policy.', 'content_filter');
    if (response.status === 429) fail(429, 'Azure is busy. Please wait a minute and try again.', 'rate_limited');
    fail(502, 'The Azure service could not complete this request. Please try again.');
}

async function responseToken(id, session, env) {
    if (typeof id !== 'string' || !/^resp_[A-Za-z0-9_-]+$/.test(id)) {
        fail(502, 'The model returned an invalid response ID.');
    }
    return sign({ type: 'response', id, sid: session.sid, exp: session.exp }, env.SESSION_SECRET);
}

function reportToolUsage(response) {
    const output = response?.output || [];
    console.info('Model tool usage:', JSON.stringify({
        webSearchCalls: output.filter(item => item.type === 'web_search_call').length,
        mcpCalls: output.filter(item => item.type === 'mcp_call').length,
        mcpFailures: output.filter(item => item.type === 'mcp_call' && (item.error || item.status === 'failed')).length
    }));
}

function streamResponse(upstream, session, env) {
    async function* events() {
        let completed = false;
        try {
            for await (const event of readSSE(upstream.body)) {
                if (filtered(event)) fail(400, 'The response was blocked by the content-safety policy.', 'content_filter');
                if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
                    yield { type: event.type, delta: event.delta };
                } else if (event.type === 'response.refusal.delta' && typeof event.delta === 'string') {
                    yield { type: 'response.output_text.delta', delta: event.delta };
                } else if (event.type === 'response.completed') {
                    reportToolUsage(event.response);
                    yield { type: event.type, response: { id: await responseToken(event.response?.id, session, env) } };
                    completed = true;
                    break;
                } else if (['error', 'response.failed', 'response.incomplete'].includes(event.type)) {
                    reportToolUsage(event.response);
                    console.error('Model response ended:', event.type,
                        event.response?.incomplete_details?.reason === 'max_output_tokens' ? 'output_token_limit' : 'upstream_failure');
                    fail(502, 'The model could not finish its response. Please try again.');
                }
            }
            if (!completed) fail(502, 'The model connection ended before the response was complete.');
        } catch (error) {
            console.error('Model stream failed:', error instanceof HttpError ? error.code : 'upstream_stream_error');
            yield {
                type: 'error',
                error: {
                    code: error instanceof HttpError ? error.code : 'upstream_error',
                    message: error instanceof HttpError ? error.message : 'The model connection failed. Please try again.'
                }
            };
        }
    }
    const iterator = events();
    return new Response(new ReadableStream({
        async pull(controller) {
            const { done, value } = await iterator.next();
            if (done) controller.close();
            else controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
        },
        async cancel() {
            await iterator.return();
        }
    }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}

async function chat(request, env, config, session) {
    const body = await readJson(request);
    validateFields(body, ['input', 'previousResponseId', 'stream']);
    validateText(body.input, 'Input', 16000);
    if (body.stream !== undefined && typeof body.stream !== 'boolean') fail(400, 'stream must be a boolean.');
    const payload = {
        model: env.FOUNDRY_MODEL,
        instructions: env.SYSTEM_PROMPT,
        input: body.input,
        store: true,
        stream: body.stream === true,
        max_output_tokens: 2048,
        tools: [{
            type: 'mcp',
            server_label: 'microsoft_learn',
            server_description: 'Search and fetch Microsoft documentation, and link to relevant pages.',
            server_url: 'https://learn.microsoft.com/api/mcp',
            require_approval: 'never'
        }, { type: 'web_search' }],
        tool_choice: 'auto'
    };
    if (body.previousResponseId !== undefined && body.previousResponseId !== null) {
        const previous = await verify(body.previousResponseId, env.SESSION_SECRET);
        if (previous?.type !== 'response' || previous.sid !== session.sid
            || !Number.isFinite(previous.exp) || previous.exp <= Date.now() / 1000) {
            fail(400, 'Invalid conversation. Please start a new chat.');
        }
        payload.previous_response_id = previous.id;
    }
    const upstream = await fetch(`${config.foundry}/openai/v1/responses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'api-key': env.FOUNDRY_KEY },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(120000)])
    });
    await checkUpstream(upstream);
    if (body.stream) {
        if (!upstream.headers.get('Content-Type')?.includes('text/event-stream')) {
            await upstream.body?.cancel();
            fail(502, 'The model did not return a streaming response.');
        }
        return streamResponse(upstream, session, env);
    }
    const data = await upstream.json();
    if (filtered(data)) fail(400, 'The response was blocked by the content-safety policy.', 'content_filter');
    reportToolUsage(data);
    if (data.status !== 'completed') fail(502, 'The model could not finish its response. Please try again.');
    const text = (data.output || []).filter(item => item.type === 'message')
        .flatMap(item => item.content || [])
        .map(item => item.type === 'output_text' ? item.text : item.type === 'refusal' ? item.refusal : '')
        .join('');
    if (!text) fail(502, 'The model returned no response text.');
    // Never return the raw Responses payload: it can echo instructions and tool configuration.
    return json({ id: await responseToken(data.id, session, env), text });
}

function escapeXml(text) {
    return text.replace(/[<>&'"]/g, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[char]);
}

async function speech(request, env, config, path) {
    const headers = { 'Ocp-Apim-Subscription-Key': env.SPEECH_KEY || env.FOUNDRY_KEY };
    let body;
    let paths;
    if (path === '/speech/transcribe') {
        if (!request.headers.get('Content-Type')?.startsWith('audio/wav')) fail(415, 'Expected WAV audio.');
        body = await readBody(request, 2 * 1024 * 1024);
        if (body.length < 44 || new TextDecoder().decode(body.subarray(0, 4)) !== 'RIFF'
            || new TextDecoder().decode(body.subarray(8, 12)) !== 'WAVE') fail(400, 'Invalid WAV audio.');
        headers['Content-Type'] = 'audio/wav; codecs=audio/pcm; samplerate=16000';
        headers.Accept = 'application/json';
        paths = ['/stt/speech/recognition/conversation/cognitiveservices/v1?language=en-US&format=detailed',
            '/speech/recognition/conversation/cognitiveservices/v1?language=en-US&format=detailed'];
    } else {
        const data = await readJson(request);
        validateFields(data, ['text']);
        validateText(data.text, 'Speech text', 16000);
        body = `<speak version="1.0" xml:lang="en-US"><voice xml:lang="en-US" name="en-US-ChristopherMultilingualNeural">${escapeXml(data.text)}</voice></speak>`;
        headers['Content-Type'] = 'application/ssml+xml';
        headers['User-Agent'] = 'AskAzure';
        headers['X-Microsoft-OutputFormat'] = 'audio-16khz-128kbitrate-mono-mp3';
        paths = ['/tts/cognitiveservices/v1'];
    }
    let response;
    for (const candidate of paths) {
        response = await fetch(`${config.speech}${candidate}`, {
            method: 'POST', headers, body, redirect: 'error',
            signal: AbortSignal.any([request.signal, AbortSignal.timeout(60000)])
        });
        if (response.status !== 404 || candidate === paths.at(-1)) break;
        await response.body?.cancel();
    }
    await checkUpstream(response);
    if (path === '/speech/transcribe') {
        const data = await response.json();
        return json({
            DisplayText: data.DisplayText || data.NBest?.[0]?.Display || data.NBest?.[0]?.Lexical || '',
            RecognitionStatus: data.RecognitionStatus
        });
    }
    return new Response(response.body, { headers: { 'Content-Type': 'audio/mpeg' } });
}

export default {
    async fetch(request, env) {
        const origin = request.headers.get('Origin');
        const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(value => value.trim());
        const headers = new Headers({
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            Vary: 'Origin'
        });
        if (origin && allowed.includes(origin)) {
            headers.set('Access-Control-Allow-Origin', origin);
            headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
            headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
            headers.set('Access-Control-Expose-Headers', 'Retry-After');
        }
        let response;
        try {
            if (!origin || !allowed.includes(origin)) fail(403, 'This origin is not allowed.');
            const path = new URL(request.url).pathname;
            if (!routes.has(path)) fail(404, 'Not found.');
            if (request.method === 'OPTIONS') response = new Response(null, { status: 204 });
            else {
                if (request.method !== 'POST') fail(405, 'Use POST.');
                const config = configuration(env);
                const ip = request.headers.get('CF-Connecting-IP');
                if (!ip) fail(403, 'Client address is unavailable.');
                await limit(env.IP_LIMITER, `ip:${ip}`);
                if (path === '/session') response = await createSession(request, env, origin, ip);
                else {
                    const session = await authenticate(request, env, origin);
                    await limit(env.SESSION_LIMITER, session.sid);
                    await limit(env.GLOBAL_LIMITER, 'azure-requests');
                    response = path === '/chat'
                        ? await chat(request, env, config, session)
                        : await speech(request, env, config, path);
                }
            }
        } catch (error) {
            const known = error instanceof HttpError;
            if (!known) console.error('Worker request failed:', error?.name || 'UnknownError');
            response = json({
                error: {
                    code: known ? error.code : 'service_unavailable',
                    message: known ? error.message : 'The service is unavailable. Please try again or contact the site owner.'
                }
            }, known ? error.status : 503);
            if (response.status === 429) headers.set('Retry-After', '60');
        }
        for (const [name, value] of headers) response.headers.set(name, value);
        return response;
    }
};
