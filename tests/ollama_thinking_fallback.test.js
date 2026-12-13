import test from 'node:test';
import assert from 'node:assert/strict';
import { Ollama, selectResponseText } from '../src/models/ollama.js';

const open = '<think>';
const close = '</think>';
const NO_ANSWER = 'I thought too hard, sorry, try again.';

function ollamaWithReplies(...replies) {
    const ollama = new Ollama('test-model', 'http://127.0.0.1:1');
    const sent = [];
    ollama.send = async (endpoint, body) => {
        sent.push(body);
        return { message: replies[Math.min(sent.length - 1, replies.length - 1)] };
    };
    return { ollama, sent };
}

test('keeps the answer outside the reasoning trace', () => {
    assert.equal(selectResponseText(open + 'considered command' + close + 'Hello there'), 'Hello there');
});

test('never returns a response contained only inside a reasoning trace', () => {
    assert.equal(selectResponseText(open + 'Hello from the bot' + close), '');
});

test('never joins multiple reasoning traces into an answer', () => {
    assert.equal(selectResponseText(open + 'first' + close + open + 'second' + close), '');
});

test('ignores the separate thinking field when message content is empty', () => {
    assert.equal(selectResponseText('', 'I should greet the player.'), '');
});

test('ignores reasoning even when it contains a command-like string', () => {
    assert.equal(selectResponseText(open + '!attack("zombie")?' + close), '');
});

test('does not change a plain response', () => {
    assert.equal(selectResponseText('Hello there'), 'Hello there');
});

test('does not leak content when the reasoning block is unfinished', () => {
    assert.equal(selectResponseText(open + 'unfinished internal reasoning'), '');
});

test('treats a closing tag without an opening tag as reasoning', () => {
    assert.equal(selectResponseText('untrusted trace</think>'), '');
});

test('sendRequest retries once when the answer exists only inside reasoning', async () => {
    const { ollama, sent } = ollamaWithReplies(
        { content: open + 'I considered !attack("zombie") but rejected it.' + close },
        { content: open + 'reasoning' + close + 'Hello there' }
    );
    assert.equal(await ollama.sendRequest([{ role: 'user', content: 'hi' }], 'system'), 'Hello there');
    assert.equal(sent.length, 2);
});

test('sendRequest returns a safe fallback after an empty answer and never returns the reasoning', async () => {
    const { ollama, sent } = ollamaWithReplies(
        { content: open + '!attack("zombie") is only a thought.' + close },
        { content: '', thinking: '!goToPlayer("steve", 3)' }
    );
    assert.equal(await ollama.sendRequest([{ role: 'user', content: 'hi' }], 'system'), NO_ANSWER);
    assert.equal(sent.length, 2);
});

test('sendRequest preserves a normal answer without retrying', async () => {
    const { ollama, sent } = ollamaWithReplies({ content: 'Hello there' });
    assert.equal(await ollama.sendRequest([{ role: 'user', content: 'hi' }], 'system'), 'Hello there');
    assert.equal(sent.length, 1);
});


test('sendRequest propagates non-retryable provider errors instead of returning chat text', async () => {
    const { ollama } = ollamaWithReplies();
    const failure = Object.assign(new Error('Unauthorized'), { status: 401 });
    ollama.send = async () => { throw failure; };
    await assert.rejects(
        ollama.sendRequest([{ role: 'user', content: 'hi' }], 'system'),
        error => error === failure
    );
});

test('sendRequest propagates exhausted retryable provider errors', async () => {
    const { ollama } = ollamaWithReplies();
    const failure = Object.assign(new Error('Service unavailable'), { status: 503 });
    let attempts = 0;
    ollama.send = async () => { attempts++; throw failure; };
    ollama.wait = async () => {};
    await assert.rejects(
        ollama.sendRequest([{ role: 'user', content: 'hi' }], 'system'),
        error => error === failure
    );
    assert.equal(attempts, 5);
});

test('required memory summaries reject reasoning-only and empty answers', async () => {
    const { ollama, sent } = ollamaWithReplies(
        { content: open + 'considered a command' + close },
        { content: '', thinking: 'internal reasoning only' }
    );
    await assert.rejects(
        ollama.sendRequest([], 'summarize', null, { throwOnEmpty: true }),
        /no usable answer/
    );
    assert.equal(sent.length, 2);
});
