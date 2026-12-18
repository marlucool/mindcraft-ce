import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import Vec3 from 'vec3';
import settings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { initBot } from '../src/utils/mcdata.js';
import { getBlockAtPosition, getSurroundingBlocks, getFirstBlockAboveHead } from '../src/agent/library/world.js';

before(() => {
    setSettings({ ...settings, minecraft_version: '1.21.11', host: '127.0.0.1', port: 1, auth: 'offline' });
    const loader = initBot('WorldScanTest');
    loader.on('error', () => {});
    loader.emit('login');
    loader.end();
});

const botWithNoBlocks = () => ({
    entity: { position: new Vec3(0.5, 64, 0.5) },
    blockAt: () => null,
});

test('an unloaded block is unknown, not air', () => {
    const bot = botWithNoBlocks();
    assert.equal(getBlockAtPosition(bot, 0, -1, 0).name, 'unknown');
    assert.deepEqual(getSurroundingBlocks(bot), [
        'Block Below: unknown',
        'Block at Legs: unknown',
        'Block at Head: unknown',
    ]);
});

test('loaded blocks retain their real names', () => {
    const bot = {
        entity: { position: new Vec3(0.5, 64, 0.5) },
        blockAt: position => ({ name: position.y < 64 ? 'stone' : 'air', position }),
    };
    assert.equal(getBlockAtPosition(bot, 0, -1, 0).name, 'stone');
    assert.equal(getBlockAtPosition(bot, 0, 0, 0).name, 'air');
});

test('an incomplete overhead scan stops at the first unloaded block', () => {
    const bot = {
        entity: { position: new Vec3(0.5, 64, 0.5) },
        blockAt: position => {
            if (position.y < 68) return { name: 'air', position };
            if (position.y === 68) return null;
            return { name: 'stone', position };
        },
    };
    assert.equal(getFirstBlockAboveHead(bot, null, 32), 'unknown (incomplete scan)');
});

test('a complete overhead scan still finds the first solid block', () => {
    const bot = {
        entity: { position: new Vec3(0.5, 64, 0.5) },
        blockAt: position => ({ name: position.y < 67 ? 'air' : 'stone', position }),
    };
    assert.equal(getFirstBlockAboveHead(bot, null, 32), 'stone (1 blocks up)');
});

test('an explicit ignore list recognises air, whose block ID is zero', () => {
    const bot = {
        entity: { position: new Vec3(0.5, 64, 0.5) },
        blockAt: position => ({
            name: position.y < 66 ? 'air' : 'stone',
            position,
        }),
    };
    assert.equal(getFirstBlockAboveHead(bot, ['air'], 8), 'stone (0 blocks up)');
});
