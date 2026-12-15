import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { UsageMeter } from '../src/models/usage.js';

test('empty provider usage objects are not converted into zero-cost priced calls', () => {
    const meter = new UsageMeter({usd_per_session: 1});
    const usage = meter.record({usage:{}}, 'task', {
        input_per_million: 1,
        output_per_million: 2
    });

    assert.equal(usage.cost, null);
    assert.equal(meter.unpricedCalls, 1);
    assert.throws(() => meter.assertAvailable(), /USD budget cannot be enforced/);
});

test('embedding pricing accepts input-only token counts as complete', () => {
    const meter = new UsageMeter({usd_per_session: 1});
    const usage = meter.record({usageMetadata:{promptTokenCount:10}}, 'embedding', {
        input_per_million: 2,
        output_per_million: 1
    });

    assert.equal(usage.cost, 0.00002);
    assert.equal(meter.snapshot().unmetered_calls, 0);
    assert.doesNotThrow(() => meter.assertAvailable());
});

test('corrupt persisted usage state fails closed for daily and hourly caps', () => {
    const dir = mkdtempSync(path.join(tmpdir(),'ce-usage-integrity-'));
    const file = path.join(dir,'usage.json');
    const original = '{ invalid usage history';
    writeFileSync(file, original);
    try {
        const daily = new UsageMeter({usd_per_day: 10}, {file});
        assert.throws(() => daily.assertAvailable(), error => error.code === 'budget_state_unavailable');
        daily.record({usage:{input_tokens:1,output_tokens:1,cost:0.001}}, 'task');
        assert.equal(readFileSync(file,'utf8'), original, 'the corrupt history must not be overwritten');

        const hourly = new UsageMeter({tokens_per_hour: 100}, {file});
        assert.throws(() => hourly.assertAvailable(), error => error.code === 'budget_state_unavailable');
    } finally {
        rmSync(dir,{recursive:true,force:true});
    }
});

test('persisted events without token-integrity flags are treated as unknown', () => {
    const dir = mkdtempSync(path.join(tmpdir(),'ce-usage-legacy-'));
    const file = path.join(dir,'usage.json');
    writeFileSync(file, JSON.stringify({
        day: new Date().toLocaleDateString('en-CA'),
        dayCost: 0,
        dayUnpriced: 0,
        events: [{at:Date.now(),tokens:20}]
    }));
    try {
        const meter = new UsageMeter({tokens_per_hour: 100}, {file});
        assert.throws(() => meter.assertAvailable(), error => error.code === 'budget_unmetered');
    } finally {
        rmSync(dir,{recursive:true,force:true});
    }
});


test('instrumented embedding methods are recorded as embedding requests without caller role context', async () => {
    const meter = new UsageMeter({tokens_per_hour: 100});
    const model = {
        async embed() { return {usage:{prompt_tokens:10}}; },
        async embedMany() { return {usage:{prompt_tokens:20}}; }
    };
    meter.instrument(model, {input_per_million:2,output_per_million:2});

    await model.embed('one query');
    await model.embedMany(['two','queries']);

    assert.equal(meter.snapshot().roles.embedding.calls, 2);
    assert.equal(meter.snapshot().unmetered_calls, 0);
    assert.equal(meter.snapshot().tokens_last_hour, 30);
});

test('an unpriced backup is blocked before its first request when a USD budget is active', async () => {
    const meter = new UsageMeter({usd_per_session:1});
    let providerCalls = 0;
    const model = {async sendRequest(){providerCalls++;return {usage:{prompt_tokens:10,completion_tokens:5}};}};
    meter.instrument(model, null);
    await assert.rejects(
        meter.run('backup', () => model.sendRequest([])),
        error => error.code === 'budget_unpriced'
    );
    assert.equal(providerCalls, 0, 'no billable backup request should be dispatched');
    assert.equal(meter.snapshot().calls, 0);
    assert.equal(meter.snapshot().unpriced_calls, 0);
});

test('a backup with explicit pricing is admitted under a USD budget', async () => {
    const meter = new UsageMeter({usd_per_session:1});
    let providerCalls = 0;
    const model = {async sendRequest(){providerCalls++;return {usage:{prompt_tokens:10,completion_tokens:5}};}};
    meter.instrument(model, {input_per_million:1,output_per_million:2});
    await meter.run('backup', () => model.sendRequest([]));
    assert.equal(providerCalls, 1);
    assert.equal(meter.snapshot().unpriced_calls, 0);
});

test('local unsupported embedding capability does not poison provider usage budgets', async () => {
    const meter = new UsageMeter({usd_per_session: 1, tokens_per_hour: 100});
    const model = {
        async embed() {
            const error = new Error('Embeddings are not supported by this provider.');
            error.code = 'embedding_not_supported';
            throw error;
        },
        async sendRequest() {
            return {usage:{prompt_tokens:10,completion_tokens:5}};
        }
    };
    meter.instrument(model, {input_per_million:2,output_per_million:2});

    await assert.rejects(model.embed('query'), error => error.code === 'embedding_not_supported');
    assert.equal(meter.snapshot().calls, 0);
    assert.equal(meter.snapshot().unmetered_calls, 0);
    assert.equal(meter.snapshot().unpriced_calls, 0);
    assert.doesNotThrow(() => meter.assertAvailable());

    await model.sendRequest([]);
    assert.equal(meter.snapshot().calls, 1);
    assert.equal(meter.snapshot().tokens_last_hour, 15);
    assert.equal(meter.snapshot().unmetered_calls, 0);
});
