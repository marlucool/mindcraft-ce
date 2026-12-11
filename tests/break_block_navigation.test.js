// SPDX-License-Identifier: CC0-1.0
// breakBlockAt approaches the target with the shared navigation wrapper, but must not build a scaffold
// tower on the way. The movement option must reach the pathfinder's actual Movements profile.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import registryFactory from 'prismarine-registry';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { initializeMinecraftData } from '../src/utils/mcdata.js';
import { breakBlockAt } from '../src/agent/library/skills.js';

const VERSION = '1.21.11';

test.before(() => {
    setSettings({ ...rootSettings, minecraft_version: VERSION });
    initializeMinecraftData(VERSION);
});

test('breakBlockAt approaches without enabling scaffold placement', async () => {
    const registry = registryFactory(VERSION);
    const target = new Vec3(10, 64, 0);
    const block = {
        name: 'stone',
        type: registry.blocksByName.stone.id,
        position: target,
        boundingBox: 'block',
        canHarvest: () => true,
    };
    const originalMovements = { name: 'original movement profile' };
    let approachMovements = null;
    let dug = false;
    const bot = {
        output: '',
        username: 'test-bot',
        registry,
        version: VERSION,
        game: { gameMode: 'survival' },
        modes: { isOn: () => false },
        interrupt_code: false,
        entity: { position: new Vec3(0.5, 64, 0.5) },
        inventory: { items: () => [{ type: registry.itemsByName.wooden_pickaxe.id }] },
        heldItem: { type: registry.itemsByName.wooden_pickaxe.id },
        tool: { equipForBlock: async () => {} },
        blockAt: position => position.equals(target) ? block : { name: 'air', position },
        dig: async () => { dug = true; },
        pathfinder: {
            movements: originalMovements,
            setMovements(movements) { this.movements = movements; },
            *getPathFromTo() {
                yield { result: { status: 'success', path: [] } };
            },
            async goto() {
                approachMovements = this.movements;
            },
            stop() {},
        },
    };

    assert.equal(await breakBlockAt(bot, target.x, target.y, target.z), true);
    assert.ok(approachMovements);
    assert.equal(approachMovements.allow1by1towers, false);
    assert.deepEqual(approachMovements.scafoldingBlocks, []);
    assert.equal(bot.pathfinder.movements, originalMovements);
    assert.equal(dug, true);
});
