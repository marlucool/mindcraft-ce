// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';

test('game data follows Mineflayer’s negotiated version instead of the configured fallback', async () => {
    setSettings({
        ...rootSettings,
        minecraft_version: '1.21.6',
        host: '127.0.0.1',
        port: 1,
        auth: 'offline',
    });
    const mc = await import('../src/utils/mcdata.js');
    const bot = mc.initBot('RuntimeVersionTest');
    bot.on('error', () => {});

    // Simulate Mineflayer negotiating a newer server protocol than the stale setting.
    bot.version = '1.21.11';
    bot.emit('login');

    const negotiatedRegistry = minecraftData('1.21.11');
    assert.equal(mc.getItemId('jungle_planks'), negotiatedRegistry.itemsByName.jungle_planks.id);
    assert.equal(mc.getItemId('crafting_table'), negotiatedRegistry.itemsByName.crafting_table.id);
    bot.end();
});
