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
