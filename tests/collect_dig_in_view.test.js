// A block directly in front can be visible to the bot while Mineflayer rejects its only face by ray-rounding.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import minecraftData from 'minecraft-data';
import Vec3 from 'vec3';
import { collectBlocks, digInView } from '../src/agent/library/mining.js';
import { guardBotActions } from '../src/agent/action_context.js';

const VERSION = '1.21.11';
const registry = minecraftData(VERSION);
const position = new Vec3(2, 64, 0);
const block = { name: 'oak_log', type: registry.blocksByName.oak_log.id, stateId: registry.blocksByName.oak_log.minStateId, position };

const sides = [
    { x: 0, y: -1, z: 0 },
    { x: 0, y: 1, z: 0 },
    { x: 0, y: 0, z: -1 },
    { x: 0, y: 0, z: 1 },
    { x: -1, y: 0, z: 0 },
    { x: 1, y: 0, z: 0 },
];

function fixture({ hit = { position, face: 2 }, firstError = new Error('Block not in view') } = {}) {
    const digs = [];
    const rays = [];
    const bot = {
        entity: { position: new Vec3(2.5, 63, -0.61), eyeHeight: 1.62 },
        world: { raycast: (origin, direction, reach) => { rays.push({ origin, direction, reach }); return hit; } },
        dig: async (target, forceLook, face) => {
            digs.push({ target, forceLook, face });
            if (face === 'raycast' && firstError) throw firstError;
            return true;
        },
    };
    return { bot, digs, rays };
}

test('digInView keeps Mineflayer raycast when it succeeds', async () => {
    const { bot, digs, rays } = fixture({ firstError: null });
    await digInView(bot, block);
    assert.deepEqual(digs.map(dig => dig.face), ['raycast']);
    assert.equal(rays.length, 0);
});

test('digInView retries the only visible face when Mineflayer reports Block not in view', async () => {
    const { bot, digs, rays } = fixture();
    await digInView(bot, block);
    assert.equal(digs.length, 2);
    assert.deepEqual(digs[1].face, sides[2]);
    assert.equal(digs[1].forceLook, true);
    assert.equal(rays.length, 1);
    assert.equal(rays[0].reach, 5);
    assert.deepEqual([rays[0].origin.x, rays[0].origin.y, rays[0].origin.z], [2.5, 64.62, -0.61]);
});

test('digInView maps every raycast face to Mineflayer direction', async () => {
    for (const [face, side] of sides.entries()) {
        const { bot, digs } = fixture({ hit: { position, face } });
        await digInView(bot, block);
        assert.deepEqual(digs[1].face, side, `face ${face}`);
    }
});

test('digInView leaves an occluded or invalid ray hit untouched', async () => {
    for (const hit of [
        { position: new Vec3(2, 64, -1), face: 2 },
        null,
        { position, face: 9 },
    ]) {
        const { bot, digs } = fixture({ hit });
        await assert.rejects(digInView(bot, block), /Block not in view/);
        assert.equal(digs.length, 1);
    }
});

test('digInView does not hide unrelated dig failures', async () => {
    const { bot, digs, rays } = fixture({ firstError: new Error('Digging aborted') });
    await assert.rejects(digInView(bot, block), /Digging aborted/);
    assert.equal(digs.length, 1);
    assert.equal(rays.length, 0);
});

test('collectBlocks uses the visible-face fallback and waits for the server block update', async () => {
    let broken = false;
    const digs = [];
    const items = [];
    const target = {
        ...block,
        boundingBox: 'block',
        metadata: 0,
        diggable: true,
        canHarvest: () => true,
    };
    const bot = Object.assign(new EventEmitter(), {
        username: 'mining-test',
        registry,
        version: VERSION,
        game: { gameMode: 'survival', minY: -64, height: 384 },
        entity: { position: new Vec3(2.5, 64, -0.61), eyeHeight: 1.62, width: 0.6, height: 1.8, onGround: true, effects: {}, velocity: new Vec3(0, 0, 0), yaw: 0, pitch: 0 },
        world: { raycast: () => ({ position: target.position, face: 2 }) },
        entities: {},
        inventory: { items: () => items },
        pathfinder: {
            movements: null,
            setMovements(value) { this.movements = value; },
            goto: async () => {},
            setGoal() {},
            stop() {},
        },
        tool: { equipForBlock: async () => {} },
        heldItem: { type: registry.itemsByName.iron_pickaxe.id },
        digTime: () => 0,
        stopDigging() {},
        blockAt: () => broken ? { name: 'air', type: 0, position: target.position } : target,
        dig: async (digTarget, forceLook, face) => {
            digs.push(face);
            if (face === 'raycast') throw new Error('Block not in view');
            broken = true;
            bot.emit('blockUpdate', digTarget, { name: 'air', type: 0, position: digTarget.position });
        },
    });
    guardBotActions(bot);
    const result = await collectBlocks(bot, 'oak_log', 1, {
        find: predicate => broken ? [] : [target].filter(predicate),
        pickup: async () => { items.push({ name: 'oak_log', count: 1 }); },
    });
    assert.equal(result.status, 'ok', result.text);
    assert.equal(result.broken, 1);
    assert.deepEqual(digs, ['raycast', sides[2]]);
});
