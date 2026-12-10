import test from 'node:test';
import assert from 'node:assert/strict';
import { blacklistCommands, commandExists } from '../src/agent/commands/index.js';

test('blocking !recall also blocks the !mapRecall alias', () => {
    assert.equal(commandExists('!recall'), true);
    assert.equal(commandExists('!mapRecall'), true);
    blacklistCommands(['!recall']);
    assert.equal(commandExists('!recall'), false);
    assert.equal(commandExists('!mapRecall'), false);
});
