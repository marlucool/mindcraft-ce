// A bot standing where it is asked to put a block steps back from the spot first. When it finds no way to
// step back, placeBlock says so and places nothing, like any other placement that can't be made. A stop
// that comes during the step back still stops the skill.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import registryFactory from 'prismarine-registry';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { initializeMinecraftData } from '../src/utils/mcdata.js';
import { placeBlock } from '../src/agent/library/skills.js';
import { withAction } from '../src/agent/action_context.js';

const VERSION = '1.21.11';

test.before(() => {
    setSettings({ ...rootSettings, minecraft_version: VERSION });
    initializeMinecraftData(VERSION);
});

// A bot standing in the cell it is to put cobblestone in, on stone, whose walks end with `walkError`.
function botOnTheSpot(dest, walkError) {
    const placed = [];
    const originalMovements = { name: 'original movement profile' };
    const bot = {
        output: '', modes: { isOn: () => false }, game: { gameMode: 'survival' },
        registry: registryFactory(VERSION), version: VERSION, interrupt_code: false,
        entity: { position: dest.offset(0.5, 0, 0.5) },
        blockAt: position => ({
            name: position.equals(dest) || position.y > dest.y ? 'air' : 'stone',
            position,
        }),
        inventory: {
            items: () => [],
            findInventoryItem: () => ({ name: 'cobblestone', type: 1 }),
        },
        equip: () => Promise.resolve(), lookAt: () => Promise.resolve(),
        pathfinder: {
            movements: originalMovements,
            setMovements(movements) { this.movements = movements; },
            getPathFromTo: function* () {
                yield { result: { status: 'success', path: [] } };
            },
            goto: () => Promise.reject(walkError()),
            stop() {},
        },
        placeBlock: async block => { placed.push(block.name); },
    };
    return { bot, placed, originalMovements };
}

const noPath = () => Object.assign(new Error('No path to the goal!'), { name: 'NoPath' });

test('step-back uses the shared wrapper without digging or scaffolding, and restores movements on failure', async () => {
    const dest = new Vec3(1, 64, 2);
    const { bot, placed, originalMovements } = botOnTheSpot(dest, noPath);
    let attemptedMovements;
    bot.pathfinder.goto = () => {
        attemptedMovements = bot.pathfinder.movements;
        return Promise.reject(noPath());
    };

    assert.equal(await placeBlock(bot, 'cobblestone', dest.x, dest.y, dest.z), false);
    assert.equal(attemptedMovements.canDig, false);
    assert.deepEqual(attemptedMovements.scafoldingBlocks, []);
    assert.equal(attemptedMovements.allow1by1towers, false);
    assert.equal(attemptedMovements.canOpenDoors, false);
    assert.equal(bot.pathfinder.movements, originalMovements);
    assert.match(bot.output, /Cannot place cobblestone at \(1, 64, 2\): could not step back from the spot/);
    assert.deepEqual(placed, []);
});

test('a stop during the step back still stops placeBlock and restores movements', async () => {
    const dest = new Vec3(1, 64, 2);
    const controller = new AbortController();
    const owner = { id: 1, controller, signal: controller.signal, cleanups: new Set() };
    const { bot, placed, originalMovements } = botOnTheSpot(dest, () => {
        controller.abort(Object.assign(new Error('Action cancelled'), { code: 'interrupted' }));
        return noPath();
    });
    owner.bot = bot;

    await assert.rejects(withAction(owner, () => placeBlock(bot, 'cobblestone', dest.x, dest.y, dest.z)), /cancelled/i);
    assert.equal(bot.pathfinder.movements, originalMovements);
    assert.deepEqual(placed, []);
});
