import test from 'node:test';
import assert from 'node:assert/strict';
import { GroqCloudAPI } from '../src/models/groq.js';

test('Groq vision forwards the system prompt to its chat request', async () => {
    const provider = Object.create(GroqCloudAPI.prototype);
    let received;
    provider.sendRequest = async (...args) => {
        received = args;
        return 'vision result';
    };

    const result = await provider.sendVisionRequest(
        [{ role: 'system', content: 'old system prompt' }, { role: 'user', content: 'describe this' }],
        'current vision instructions',
        Buffer.from('image')
    );

    assert.equal(result, 'vision result');
    assert.equal(received.length, 2);
    assert.equal(received[1], 'current vision instructions');
    assert.equal(received[0].length, 2);
    assert.deepEqual(received[0][0], { role: 'user', content: 'describe this' });
    assert.equal(received[0][1].content[0].text, 'current vision instructions');
});
