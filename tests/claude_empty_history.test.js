import test from 'node:test';
import assert from 'node:assert/strict';
import { Claude } from '../src/models/claude.js';

test('Claude accepts an empty turn list for memory summarization', async () => {
    const claude = Object.create(Claude.prototype);
    claude.model_name = 'claude-test';
    claude.params = {};
    claude.anthropic = {
        messages: {
            async create(request) {
                assert.deepEqual(request.messages, [{ role: 'user', content: '_' }]);
                return {
                    stop_reason: 'end_turn',
                    content: [{ type: 'text', text: 'summary' }]
                };
            }
        }
    };

    assert.equal(await claude.sendRequest([], 'summarize this'), 'summary');
});
