// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import registryFactory from 'prismarine-registry';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { initializeMinecraftData } from '../src/utils/mcdata.js';
import { breakBlockAt } from '../src/agent/library/skills.js';

const VERSION = '1.21.11';
const registry = registryFactory(VERSION);

test.before(() => {
    setSettings({ ...rootSettings, minecraft_version: VERSION });
    initializeMinecraftData(VERSION);
});

test('breakBlockAt can remove non-solid blocks such as torches', async () => {
    const position = new Vec3(1, 64, 0);
    const torch = {
        name: 'torch',
        type: registry.blocksByName.torch.id,
        position,
        boundingBox: 'empty',
        canHarvest: () => true,
    };
    let broken = false;
    const bot = {
        output: '',
        registry,
        version: VERSION,
        modes: { isOn: () => false },
        game: { gameMode: 'survival' },
        entity: { position: new Vec3(0.5, 64, 0.5) },
        heldItem: { type: registry.itemsByName.iron_pickaxe.id },
        tool: { equipForBlock: async () => {} },
        blockAt: pos => pos.equals(position) && !broken ? torch : { name: 'air', position: pos },
        dig: async () => { broken = true; },
    };

    assert.equal(await breakBlockAt(bot, position.x, position.y, position.z), true);
    assert.equal(broken, true);
});
