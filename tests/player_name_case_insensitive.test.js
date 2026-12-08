import test from 'node:test';
import assert from 'node:assert/strict';
import { findPlayerName } from '../src/agent/library/skills.js';

test('player lookup matches usernames without case sensitivity', () => {
    const bot = {players: {Marlu: {}, Steve: {}}};
    assert.equal(findPlayerName(bot, 'marlu'), 'Marlu');
    assert.equal(findPlayerName(bot, 'STEVE'), 'Steve');
    assert.equal(findPlayerName(bot, 'unknown'), null);
});

test('player lookup handles missing names and an empty player list', () => {
    assert.equal(findPlayerName({players: {}}, ''), null);
    assert.equal(findPlayerName({}, 'Steve'), null);
    assert.equal(findPlayerName({players: {Marlu: {}}}, null), null);
});
