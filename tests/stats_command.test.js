import assert from 'node:assert/strict';
import { test } from 'node:test';
import { queryList } from '../src/agent/commands/queries.js';

const stats = queryList.find(command => command.name === '!stats');

test('!stats reports unavailable metadata instead of throwing before the world is ready', async () => {
    const bot = {
        entity: { position: { x: 1, y: 64, z: -2 } },
        entities: {},
        username: 'TestBot',
    };
    const agent = {
        bot,
        name: 'TestBot',
        actions: {},
        isIdle: () => false,
    };

    const result = await stats.perform(agent);

    assert.match(result, /Gamemode: Unknown/);
    assert.match(result, /Health: Unknown/);
    assert.match(result, /Hunger: Unknown/);
    assert.match(result, /Biome: unknown/);
    assert.match(result, /Time: Unknown/);
});

test('!stats returns a clear not-spawned result when there is no entity yet', async () => {
    const result = await stats.perform({
        bot: { entity: null },
        name: 'TestBot',
    });

    assert.match(result, /Bot has not spawned yet/);
});
