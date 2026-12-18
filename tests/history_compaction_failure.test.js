import test from 'node:test';
import assert from 'node:assert/strict';
import { History } from '../src/agent/history.js';

function makeHistory(promptMemSaving, turns = []) {
    const history = Object.create(History.prototype);
    history.agent = {
        name: 'Bot',
        prompter: { promptMemSaving }
    };
    history.name = 'Bot';
    history.memory_fp = './bots/Bot/memory.json';
    history.full_history_fp = './history-test.json';
    history.turns = turns.slice();
    history.memory = 'last good summary';
    history.max_messages = 3;
    history.summary_chunk_size = 2;
    history.compactionPromise = null;
    history.clearEpoch = 0;
    history.compactionFailures = 0;
    history.compactionRetryAt = 0;
    history.appendFullHistory = async () => {};
    return history;
}

test('failed memory summarization preserves the old summary and every source turn', async () => {
    const startingTurns = [
        { role: 'user', content: 'first message' },
        { role: 'assistant', content: 'first reply' }
    ];
    const history = makeHistory(async () => { throw new Error('model has no usable answer'); }, startingTurns);

    await history.add('Player', 'second message');

    assert.equal(history.memory, 'last good summary');
    assert.deepEqual(history.turns, [
        ...startingTurns,
        { role: 'user', content: 'Player: second message' }
    ]);
});

test('empty memory summaries are rejected without removing source turns', async () => {
    const startingTurns = [
        { role: 'user', content: 'first message' },
        { role: 'assistant', content: 'first reply' }
    ];
    const history = makeHistory(async () => '   ', startingTurns);

    await history.add('Player', 'second message');

    assert.equal(history.memory, 'last good summary');
    assert.equal(history.turns.length, 3);
});

test('successful memory compaction commits the summary and archives removed turns', async () => {
    const startingTurns = [
        { role: 'user', content: 'first message' },
        { role: 'assistant', content: 'first reply' }
    ];
    const history = makeHistory(async () => 'new summary', startingTurns);
    let archived;
    history.appendFullHistory = async turns => { archived = turns; };

    await history.add('Player', 'second message');

    assert.equal(history.memory, 'new summary');
    assert.deepEqual(archived, [
        { role: 'user', content: 'first message' },
        { role: 'assistant', content: 'first reply' }
    ]);
    assert.deepEqual(history.turns, [{ role: 'user', content: 'Player: second message' }]);
});

test('history archive failure preserves the previous summary and all source turns', async () => {
    const startingTurns = [
        { role: 'user', content: 'first message' },
        { role: 'assistant', content: 'first reply' }
    ];
    const history = makeHistory(async () => 'new summary', startingTurns);
    history.appendFullHistory = async () => { throw new Error('disk full'); };

    await history.add('Player', 'second message');

    assert.equal(history.memory, 'last good summary');
    assert.deepEqual(history.turns, [
        ...startingTurns,
        { role: 'user', content: 'Player: second message' }
    ]);
});

test('clearing history invalidates an in-flight memory compaction', async () => {
    const startingTurns = [
        { role: 'user', content: 'before clear' },
        { role: 'assistant', content: 'old reply' }
    ];
    let resolveSummary;
    const history = makeHistory(
        () => new Promise(resolve => { resolveSummary = resolve; }),
        startingTurns
    );
    let archived = false;
    history.appendFullHistory = async () => { archived = true; };

    const pendingAdd = history.add('Player', 'message that triggers compaction');
    assert.equal(typeof resolveSummary, 'function');

    history.clear();
    const afterClear = { role: 'user', content: 'message after clear' };
    history.turns.push(afterClear);
    resolveSummary('stale summary');
    await pendingAdd;

    assert.equal(history.memory, '');
    assert.deepEqual(history.turns, [afterClear]);
    assert.equal(archived, false);
});


test('a rolled-back captured turn invalidates an in-flight compaction snapshot', async () => {
    const startingTurns = [
        { role: 'user', content: 'first message' },
        { role: 'assistant', content: 'reply that will be rolled back' }
    ];
    let resolveSummary;
    const history = makeHistory(
        () => new Promise(resolve => { resolveSummary = resolve; }),
        startingTurns
    );
    let archived = false;
    history.appendFullHistory = async () => { archived = true; };

    const pendingAdd = history.add('Player', 'newer request');
    assert.equal(typeof resolveSummary, 'function');
    assert.equal(history.remove(startingTurns[1]), true);

    resolveSummary('summary containing a rolled-back reply');
    await pendingAdd;

    assert.equal(archived, false, 'rolled-back turns must not be written to the archive');
    assert.equal(history.memory, 'last good summary');
    assert.deepEqual(history.turns, [
        startingTurns[0],
        { role: 'user', content: 'Player: newer request' }
    ]);
});

test('repeated archive failures back off instead of summarizing on every message', async () => {
    let summaries = 0;
    const history = makeHistory(async () => {
        summaries++;
        return 'new summary';
    }, [
        { role: 'user', content: 'first message' },
        { role: 'assistant', content: 'first reply' }
    ]);
    history.appendFullHistory = async () => { throw new Error('archive disk unavailable'); };

    await history.add('Player', 'second message');
    assert.equal(summaries, 1);
    assert.ok(history.compactionRetryAt > Date.now());

    await history.add('Player', 'third message');
    assert.equal(summaries, 1);
    assert.equal(history.memory, 'last good summary');
    assert.equal(history.turns.length, 4);
});


test('history prompt view stays bounded while preserving every stored turn', () => {
    const turns = Array.from({length: 6}, (_, index) => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: 'turn ' + index
    }));
    const history = makeHistory(async () => 'unused', turns);
    history.max_messages = 3;

    const view = history.getHistory();

    assert.equal(view.length, 3);
    assert.equal(view[0].role, 'system');
    assert.match(view[0].content, /temporarily omitted/);
    assert.deepEqual(view.slice(1), turns.slice(-2));
    assert.deepEqual(history.turns, turns);
});


test('a one-message limit never compacts away the newest inbound request', async () => {
    let summaries = 0;
    const history = makeHistory(async () => {
        summaries++;
        return 'summary';
    }, []);
    history.max_messages = 1;
    history.summary_chunk_size = 5;

    await history.add('Player', 'please answer this');

    assert.equal(summaries, 0);
    assert.deepEqual(history.getHistory().at(-1), {
        role: 'user',
        content: 'Player: please answer this'
    });
    assert.equal(history.turns.length, 1);
});


test('compaction preserves the newest assistant turn when the remaining tail is assistant-only', async () => {
    let summarized;
    const history = makeHistory(async turns => {
        summarized = turns;
        return 'summary of earlier turns';
    }, [
        { role: 'user', content: 'first request' },
        { role: 'assistant', content: 'first reply' }
    ]);
    history.summary_chunk_size = 2;

    await history.add('Bot', 'latest assistant reply');

    assert.deepEqual(summarized, [
        { role: 'user', content: 'first request' },
        { role: 'assistant', content: 'first reply' }
    ]);
    assert.deepEqual(history.turns, [
        { role: 'assistant', content: 'latest assistant reply' }
    ]);
});


test('shutdown history append bypasses a potentially hung compaction', async () => {
    const history = makeHistory(async () => 'unused', [
        { role: 'user', content: 'first message' },
        { role: 'assistant', content: 'first reply' }
    ]);
    let compactionStarted = false;
    history.compactHistory = () => {
        compactionStarted = true;
        return new Promise(() => {});
    };

    await history.add('system', 'shutdown requested', { compact: false });

    assert.equal(compactionStarted, false);
    assert.equal(history.turns.at(-1).content, 'shutdown requested');
});
