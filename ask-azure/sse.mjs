export async function* readSSE(body) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let data = [];
    let eventSize = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            buffer += decoder.decode(value, { stream: !done });
            if (buffer.length > 262144) throw new Error('Response event is too large.');
            const lines = buffer.split('\n');
            buffer = lines.pop();
            if (done && buffer) {
                lines.push(buffer);
                buffer = '';
            }
            if (done) lines.push('');
            for (const rawLine of lines) {
                const line = rawLine.replace(/\r$/, '');
                if (!line) {
                    if (data.length) {
                        const text = data.join('\n');
                        data = [];
                        eventSize = 0;
                        if (text !== '[DONE]') yield JSON.parse(text);
                    }
                } else if (line.startsWith('data:')) {
                    const text = line.slice(5).replace(/^ /, '');
                    eventSize += text.length;
                    if (eventSize > 262144) throw new Error('Response event is too large.');
                    data.push(text);
                }
            }
            if (done) return;
        }
    } finally {
        await reader.cancel();
        reader.releaseLock();
    }
}
