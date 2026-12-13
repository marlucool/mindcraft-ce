import test from 'node:test';
import assert from 'node:assert/strict';
import { UsageMeter, normalizeUsage } from '../src/models/usage.js';

// Tokens written to Claude's prompt cache are counted apart, and priced by cache_write_per_million when the
// rates give one (writes cost more than plain input). Without it nothing changes.

const claude = {usage: {input_tokens: 100, cache_read_input_tokens: 800, cache_creation_input_tokens: 100, output_tokens: 50}};

test('cache reads and writes are told apart', () => {
    assert.deepEqual(normalizeUsage(claude), {input: 1000, output: 50, cached: 800, written: 100, cost: null});
    assert.equal(normalizeUsage({usage: {prompt_tokens: 10, completion_tokens: 2}}).written, 0);
});

test('a write rate prices writes; without one they cost plain input as before', () => {
    const rates = {input_per_million: 1, output_per_million: 10, cached_input_per_million: 0.1};
    const plain = new UsageMeter().record(claude, 'task', rates);
    assert.ok(Math.abs(plain.cost - (200 * 1 + 800 * 0.1 + 50 * 10) / 1e6) < 1e-12);
    const priced = new UsageMeter().record(claude, 'task', {...rates, cache_write_per_million: 1.25});
    assert.ok(Math.abs(priced.cost - (100 * 1 + 800 * 0.1 + 100 * 1.25 + 50 * 10) / 1e6) < 1e-12);
});

test('each role counts the tokens it wrote to the cache', () => {
    const meter = new UsageMeter();
    meter.record(claude, 'task');
    meter.record(claude, 'task');
    assert.equal(meter.snapshot().roles.task.written, 200);
    assert.equal(meter.snapshot().roles.task.cached, 1600);
});

test('OpenAI Responses API usage is instrumented and counted exactly once', async () => {
    const meter = new UsageMeter();
    const responses = {
        async create() {
            return {
                output_text: 'hello',
                usage: { input_tokens: 8, output_tokens: 4 }
            };
        }
    };
    const model = {
        openai: { responses },
        async sendRequest() {
            const response = await this.openai.responses.create();
            return response.output_text;
        }
    };

    meter.instrument(model);
    const result = await meter.run('chat', () => model.sendRequest());

    assert.equal(result, 'hello');
    assert.equal(meter.calls, 1);
    assert.equal(meter.snapshot().roles.chat.input, 8);
    assert.equal(meter.snapshot().roles.chat.output, 4);
    assert.equal(meter.snapshot().unmetered_calls, 0);
});

test('OpenAI embedding usage is instrumented and counted exactly once', async () => {
    const meter = new UsageMeter();
    const embeddings = {
        async create() {
            return {
                data: [{ embedding: [0.1, 0.2] }],
                usage: { prompt_tokens: 7, total_tokens: 7 }
            };
        }
    };
    const model = {
        openai: { embeddings },
        async embed() {
            const response = await this.openai.embeddings.create({ input: 'test' });
            return response.data[0].embedding;
        }
    };

    meter.instrument(model);
    const result = await meter.run('embedding', () => model.embed('test'));

    assert.deepEqual(result, [0.1, 0.2]);
    assert.equal(meter.calls, 1);
    assert.equal(meter.snapshot().roles.embedding.input, 7);
    assert.equal(meter.snapshot().unmetered_calls, 0);
});

test('nested instrumented vision methods count one underlying provider request once', async () => {
    const meter = new UsageMeter();
    const client = {
        chat: {
            completions: {
                async create() {
                    return { usage: { prompt_tokens: 11, completion_tokens: 5 } };
                }
            }
        }
    };
    const model = {
        client,
        async sendVisionRequest(turns, prompt) {
            return this.sendRequest(turns, prompt);
        },
        async sendRequest() {
            await this.client.chat.completions.create({});
            return 'vision answer';
        }
    };

    meter.instrument(model);
    const result = await model.sendVisionRequest([], 'describe image');

    assert.equal(result, 'vision answer');
    assert.equal(meter.calls, 1);
    assert.equal(meter.snapshot().roles.text.input, 11);
    assert.equal(meter.snapshot().roles.text.output, 5);
    assert.equal(meter.snapshot().unmetered_calls, 0);
});

test('Gemini embedding usage is instrumented and counted once', async () => {
    const meter = new UsageMeter();
    const models = {
        async embedContent() {
            return {
                embeddings: [{ values: [0.1, 0.2] }],
                usageMetadata: { promptTokenCount: 9 }
            };
        }
    };
    const model = {
        genAI: { models },
        async embed() {
            const response = await this.genAI.models.embedContent({ contents: 'text' });
            return response.embeddings[0].values;
        }
    };

    meter.instrument(model);
    const result = await meter.run('embedding', () => model.embed('text'));

    assert.deepEqual(result, [0.1, 0.2]);
    assert.equal(meter.calls, 1);
    assert.equal(meter.snapshot().roles.embedding.input, 9);
    assert.equal(meter.snapshot().unmetered_calls, 0);
});
