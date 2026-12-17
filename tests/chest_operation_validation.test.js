// SPDX-License-Identifier: CC0-1.0
import test, { before } from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import { Vec3 } from 'vec3';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { initializeMinecraftData } from '../src/utils/mcdata.js';
import { putInChest, takeFromChest, viewChest, goToPosition } from '../src/agent/library/skills.js';

const VERSION = '1.21.11';
const registry = minecraftData(VERSION);

before(() => {
    setSettings({ ...rootSettings, minecraft_version: VERSION, host: '127.0.0.1', port: 1, auth: 'offline' });
    initializeMinecraftData(VERSION);
});

function fakeBot({ cheat = true, container = null } = {}) {
    const chest = {
        name: 'chest',
        type: registry.blocksByName.chest.id,
        position: new Vec3(10, 64, 0),
    };
    const bot = Object.assign(new EventEmitter(), {
        username: 'ChestValidationTest',
        registry,
        version: VERSION,
        game: { minY: -64 },
        entity: { position: new Vec3(0, 64, 0), effects: {} },
        output: '',
        interrupt_code: false,
        inventory: {
            items: () => [],
            findInventoryItem: () => ({ name: 'oak_log', type: registry.itemsByName.oak_log.id, count: 4 }),
        },
        modes: { isOn: mode => mode === 'cheat' && cheat, pause() {} },
        chat() {},
        findBlocks: () => [chest.position],
        blockAt: () => chest,
        openContainer: async () => container,
    });
    return bot;
}

test('putInChest rejects invalid names and quantities before opening a container', async () => {
    const bot = fakeBot();
    let opened = 0;
    bot.openContainer = async () => { opened++; return {}; };

    for (const [name, amount] of [
        ['', 1], ['   ', 1], ['oak_log', 0], ['oak_log', -2],
        ['oak_log', 1.5], ['oak_log', Number.NaN], ['oak_log', Number.POSITIVE_INFINITY],
    ]) {
        assert.equal(await putInChest(bot, name, amount), false);
    }
    assert.equal(opened, 0);
});

test('takeFromChest rejects invalid names and quantities before opening a container', async () => {
    const bot = fakeBot();
    let opened = 0;
    bot.openContainer = async () => { opened++; return {}; };

    for (const [name, amount] of [
        ['', 1], ['   ', 1], ['oak_log', 0], ['oak_log', -2],
        ['oak_log', 1.5], ['oak_log', Number.NaN], ['oak_log', Number.POSITIVE_INFINITY],
    ]) {
        assert.equal(await takeFromChest(bot, name, amount), false);
    }
    assert.equal(opened, 0);
});

test('putInChest does not open a container when navigation fails', async () => {
    const bot = fakeBot({ cheat: false });
    let opened = false;
    bot.openContainer = async () => { opened = true; return {}; };
    assert.equal(await putInChest(bot, 'oak_log', 1), false);
    assert.equal(opened, false);
    assert.match(bot.output, /Could not reach the chest/);
});

test('takeFromChest does not open a container when navigation fails', async () => {
    const bot = fakeBot({ cheat: false });
    let opened = false;
    bot.openContainer = async () => { opened = true; return {}; };
    assert.equal(await takeFromChest(bot, 'oak_log', 1), false);
    assert.equal(opened, false);
    assert.match(bot.output, /Could not reach the chest/);
});

test('viewChest does not open a container when navigation fails', async () => {
    const bot = fakeBot({ cheat: false });
    let opened = false;
    bot.openContainer = async () => { opened = true; return {}; };
    assert.equal(await viewChest(bot), false);
    assert.equal(opened, false);
    assert.match(bot.output, /Could not reach the chest/);
});

test('putInChest closes its container if deposit fails', async () => {
    const bot = fakeBot({
        container: {
            async deposit() { throw new Error('deposit failed'); },
            async close() { this.closed = true; },
        },
    });
    const container = await bot.openContainer();
    await assert.rejects(putInChest(bot, 'oak_log', 2), /deposit failed/);
    assert.equal(container.closed, true);
});

test('takeFromChest closes its container if withdrawal fails', async () => {
    const container = {
        containerItems: () => [{ name: 'oak_log', type: registry.itemsByName.oak_log.id, count: 4 }],
        async withdraw() { throw new Error('withdraw failed'); },
        async close() { this.closed = true; },
    };
    const bot = fakeBot({ container });
    await assert.rejects(takeFromChest(bot, 'oak_log', 2), /withdraw failed/);
    assert.equal(container.closed, true);
});

test('viewChest closes its container after reading contents', async () => {
    const container = {
        containerItems: () => [{ name: 'oak_log', count: 4 }],
        async close() { this.closed = true; },
    };
    const bot = fakeBot({ container });
    assert.equal(await viewChest(bot), true);
    assert.equal(container.closed, true);
});


test('a missing pathfinder does not leave navigation intervals running', async () => {
    const bot = fakeBot({ cheat: false });
    const scheduled = new Set();
    const cleared = new Set();
    const originalSetInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;

    globalThis.setInterval = (callback, delay, ...args) => {
        const handle = originalSetInterval(callback, delay, ...args);
        scheduled.add(handle);
        return handle;
    };
    globalThis.clearInterval = handle => {
        cleared.add(handle);
        return originalClearInterval(handle);
    };

    try {
        assert.equal(await goToPosition(bot, 4, 64, 0), false);
        assert.equal(scheduled.size, 1, 'only the goToPosition progress interval should be allocated');
        assert.equal(cleared.size, scheduled.size, 'every allocated interval must be cleared');
    } finally {
        globalThis.setInterval = originalSetInterval;
        globalThis.clearInterval = originalClearInterval;
        for (const handle of scheduled) if (!cleared.has(handle)) originalClearInterval(handle);
    }
});
