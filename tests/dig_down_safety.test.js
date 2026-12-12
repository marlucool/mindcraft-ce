// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Vec3 from 'vec3';
import minecraftData from 'minecraft-data';
import { withAction } from '../src/agent/action_context.js';
import { digDown } from '../src/agent/library/skills.js';
import { createMiningMovements } from '../src/agent/library/mining.js';
import { initializeMinecraftData } from '../src/utils/mcdata.js';

const VERSION = '1.21.11';
const registry = minecraftData(VERSION);

test.before(() => initializeMinecraftData(VERSION));

const key = position => `${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`;

function makeBlock(name, position, { shapes, diggable } = {}) {
    const data = registry.blocksByName[name];
    return {
        name,
        type: data.id,
        position: position.clone(),
        boundingBox: name === 'air' || name === 'cave_air' || name === 'void_air' ? 'empty' : data.boundingBox,
        shapes: shapes ?? (name === 'air' || name === 'cave_air' || name === 'void_air' ? [] : [[0, 0, 0, 1, 1, 1]]),
        diggable: diggable ?? data.diggable,
        getProperties: () => ({}),
        digTime: () => 100,
        canHarvest: () => true,
    };
}

function makeBot({ floors = [], extraBlocks = [], unloaded = [], gotoPosition, landingDelayMs = 0 } = {}) {
    const blocks = new Map([['0,63,0', makeBlock('stone', new Vec3(0, 63, 0))]]);
    for (const [x, y, z, name] of floors) blocks.set(`${x},${y},${z}`, makeBlock(name, new Vec3(x, y, z)));
    for (const [x, y, z, name, options] of extraBlocks) {
        blocks.set(`${x},${y},${z}`, makeBlock(name, new Vec3(x, y, z), options));
    }

    const bot = Object.assign(new EventEmitter(), {
        output: '',
        interrupt_code: false,
        version: VERSION,
        registry,
        game: { gameMode: 'survival', minY: -64 },
        entity: {
            position: new Vec3(0.5, 64, 0.5),
            yaw: 0,
            onGround: true,
            effects: {},
        },
        modes: { isOn: () => false },
        inventory: { items: () => [] },
        heldItem: { type: registry.itemsByName.iron_pickaxe.id },
        digCalls: 0,
        tool: { equipForBlock: async () => {} },
        async dig(block) {
            this.digCalls++;
            blocks.delete(key(block.position));
        },
        pathfinder: {
            bestHarvestTool: () => null,
            setMovements(movements) { this.movements = movements; },
            getPathFromTo: function* () {
                yield { result: { status: 'success', path: [] } };
            },
            async goto(goal) {
                this.movementsDuringGoto = this.movements;
                const target = gotoPosition
                    ? gotoPosition(goal)
                    : new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
                bot.entity.position = target.clone();
                bot.entity.onGround = landingDelayMs === 0;
                if (landingDelayMs > 0) setTimeout(() => { bot.entity.onGround = true; }, landingDelayMs);
            },
            stop() {},
        },
        blockAt(position) {
            const k = key(position);
            if (unloaded.includes(k)) return null;
            return blocks.get(k) ?? makeBlock('air', position.floored());
        },
    });
    return bot;
}

async function runDigDown(bot, distance) {
    const owner = { bot, signal: new AbortController().signal, cleanups: new Set() };
    return withAction(owner, () => digDown(bot, distance));
}

test('digDown descends forward one supported block at a time and recalculates from each landing', async () => {
    const bot = makeBot({
        floors: [
            [0, 62, -1, 'stone'],
            [0, 61, -2, 'stone'],
        ],
        landingDelayMs: 60,
    });

    const originalMovements = createMiningMovements(bot);
    bot.pathfinder.setMovements(originalMovements);

    assert.equal(await runDigDown(bot, 2), true);
    assert.deepEqual(bot.entity.position, new Vec3(0.5, 62, -1.5));
    assert.equal(bot.pathfinder.movementsDuringGoto.canDig, false);
    assert.deepEqual(bot.pathfinder.movementsDuringGoto.scafoldingBlocks, []);
    assert.equal(bot.pathfinder.movementsDuringGoto.allow1by1towers, false);
    assert.equal(bot.pathfinder.movements, originalMovements);
    assert.match(bot.output, /Descended 2 blocks using supported diagonal steps/);
});

test('digDown chooses a safe sideways step when the forward landing is liquid', async () => {
    const bot = makeBot({
        floors: [
            [0, 62, -1, 'water'],
            [1, 62, 0, 'stone'],
        ],
    });

    assert.equal(await runDigDown(bot, 1), true);
    assert.deepEqual(bot.entity.position, new Vec3(1.5, 63, 0.5));
});

test('digDown refuses to descend when no stable diagonal landing exists', async () => {
    const bot = makeBot();
    let navigationCalls = 0;
    bot.pathfinder.goto = async () => { navigationCalls++; };

    assert.equal(await runDigDown(bot, 1), false);
    assert.equal(navigationCalls, 0);
    assert.match(bot.output, /no safe one-block diagonal step with a stable landing/i);
});

test('digDown rejects lower slabs and falling blocks as return-route floors', async () => {
    const lowerSlab = makeBlock('stone_slab', new Vec3(0, 62, 1), {
        shapes: [[0, 0, 0, 1, 0.5, 1]],
    });
    const bot = makeBot({
        extraBlocks: [
            [0, 62, -1, 'stone_slab', { shapes: lowerSlab.shapes }],
            [1, 62, 0, 'sand'],
            [-1, 62, 0, 'gravel'],
            [0, 62, 1, 'sand'],
        ],
    });

    assert.equal(await runDigDown(bot, 1), false);
    assert.match(bot.output, /no safe one-block diagonal step with a stable landing/i);
});

test('digDown stops when any part of the descending route is unloaded', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
        unloaded: ['0,65,-1'],
    });

    assert.equal(await runDigDown(bot, 1), false);
    assert.equal(bot.entity.position.y, 64);
});

test('digDown rejects an open landing column exposed to adjacent lava', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
        extraBlocks: [[1, 64, -1, 'lava']],
    });
    let navigationCalls = 0;
    bot.pathfinder.goto = async () => { navigationCalls++; };

    assert.equal(await runDigDown(bot, 1), false);
    assert.equal(navigationCalls, 0);
    assert.equal(bot.entity.position.y, 64);
});

test('digDown does not break a route obstruction beside lava', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
        extraBlocks: [
            [0, 63, -1, 'stone'],
            [1, 63, -1, 'lava'],
        ],
    });

    assert.equal(await runDigDown(bot, 1), false);
    assert.equal(bot.digCalls, 0);
    assert.equal(bot.entity.position.y, 64);
});

test('digDown only clears a checked route obstruction and retains a normal jump back', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
        extraBlocks: [[0, 63, -1, 'stone']],
    });

    assert.equal(await runDigDown(bot, 1), true);
    assert.equal(bot.digCalls, 1);
    assert.equal(bot.entity.position.z, -0.5);
});

test('digDown does not report success when pathfinding lands in the wrong cell', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
        gotoPosition: () => new Vec3(1.5, 63, -1.5),
    });

    const result = await runDigDown(bot, 1);
    assert.equal(result.status, 'partial');
    assert.equal(result.data.descended, 0);
    assert.equal(result.data.position, '(1, 63, -2)');
    assert.equal(result.data.positionChanged, true);
    assert.equal(result.data.progressMade, true);
    assert.equal(result.data.landingFloorSafe, false);
    assert.match(result.text, /expected grounded landing was not confirmed/);
});

test('digDown checks return headroom before breaking a route obstruction', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
        extraBlocks: [
            [0, 63, -1, 'stone'],
            [0, 65, 0, 'bedrock'],
        ],
    });

    assert.equal(await runDigDown(bot, 1), false);
    assert.equal(bot.digCalls, 0);
    assert.equal(bot.entity.position.y, 64);
});

test('digDown never mines an earlier foothold to create a later step', async () => {
    const bot = makeBot({
        floors: [
            [0, 62, -1, 'stone'],
            [0, 61, 0, 'stone'],
        ],
    });

    const result = await runDigDown(bot, 2);
    assert.equal(result.status, 'partial');
    assert.equal(result.data.descended, 1);
    assert.equal(result.data.returnRouteVerified, true);
    assert.equal(bot.entity.position.z, -0.5);
    assert.equal(bot.digCalls, 0);
    assert.equal(bot.blockAt(new Vec3(0, 63, 0)).name, 'stone');
});

test('digDown rechecks the obstruction after tool preparation', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
        extraBlocks: [[0, 63, -1, 'stone']],
    });
    const obstruction = bot.blockAt(new Vec3(0, 63, -1));
    bot.tool.equipForBlock = async () => {
        Object.assign(obstruction, makeBlock('glass', new Vec3(0, 63, -1)));
    };

    assert.equal(await runDigDown(bot, 1), false);
    assert.equal(bot.digCalls, 0);
    assert.equal(obstruction.name, 'glass');
});

test('digDown revalidates the landing floor after arrival', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
    });
    bot.pathfinder.goto = async goal => {
        bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
        const floor = bot.blockAt(new Vec3(0, 62, -1));
        Object.assign(floor, makeBlock('sand', new Vec3(0, 62, -1)));
        bot.entity.onGround = true;
    };

    const result = await runDigDown(bot, 1);
    assert.equal(result.status, 'partial');
    assert.equal(result.data.descended, 1);
    assert.equal(result.data.landingFloorSafe, false);
    assert.match(result.text, /supporting floor is no longer safe/);
});

test('digDown refuses a step whose return jump has blocked headroom', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
        extraBlocks: [[0, 65, 0, 'bedrock']],
    });

    assert.equal(await runDigDown(bot, 1), false);
    assert.equal(bot.entity.position.y, 64);
    assert.match(bot.output, /no safe one-block diagonal step with a stable landing/i);
});

test('digDown requires a confirmed grounded starting position', async () => {
    const bot = makeBot({ floors: [[0, 62, -1, 'stone']] });
    bot.entity.onGround = false;

    assert.equal(await runDigDown(bot, 1), false);
    assert.match(bot.output, /standing on solid ground/);
});

test('mining movement settings prefer normal jumps to scaffold placement', () => {
    const bot = makeBot();
    const movements = createMiningMovements(bot);
    assert.equal(movements.allowParkour, true);
    assert.equal(movements.placeCost, 4);
});

test('the lower mining step has a normal one-block jump back onto the previous ledge', () => {
    const bot = makeBot({
        floors: [
            [0, 63, 0, 'stone'],
            [0, 62, 1, 'stone'],
        ],
    });
    const movements = createMiningMovements(bot);
    // Make digging through the old platform unavailable; the return route must be a jump.
    movements.blocksCantBreak.add(registry.blocksByName.stone.id);
    const lowerNode = { x: 0, y: 63, z: 1, remainingBlocks: 0 };
    const returnMoves = movements.getNeighbors(lowerNode).filter(move =>
        move.x === 0 && move.y === 64 && move.z === 0
    );

    assert.equal(returnMoves.length, 1);
    assert.equal(returnMoves[0].toPlace.length, 0);
    assert.equal(returnMoves[0].parkour, false);
    assert.equal(returnMoves[0].cost, 2);
});


test('digDown rejects a half-block landing even when its floored Y matches', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
    });
    bot.pathfinder.goto = async goal => {
        bot.entity.position = new Vec3(goal.x + 0.5, goal.y + 0.5, goal.z + 0.5);
        const floor = bot.blockAt(new Vec3(0, 62, -1));
        Object.assign(floor, makeBlock('stone_slab', new Vec3(0, 62, -1), {
            shapes: [[0, 0, 0, 1, 0.5, 1]],
        }));
        bot.entity.onGround = true;
    };

    const result = await runDigDown(bot, 1);
    assert.equal(result.status, 'partial');
    assert.equal(result.data.descended, 0);
    assert.equal(result.data.position, '(0, 63, -1)');
    assert.equal(result.data.positionChanged, true);
    assert.equal(result.data.progressMade, true);
    assert.equal(result.data.landingFloorSafe, false);
    assert.match(result.text, /expected grounded landing was not confirmed/);
});


test('digDown disables automatic door activation during its bounded traversal', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
    });

    assert.equal(await runDigDown(bot, 1), true);
    assert.equal(bot.pathfinder.movementsDuringGoto.canOpenDoors, false);
});


test('digDown preserves an already-open door in its selected descending column', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
    });
    const originalBlockAt = bot.blockAt.bind(bot);
    const openDoor = makeBlock('oak_door', new Vec3(0, 64, -1));
    openDoor.getProperties = () => ({open: true});
    bot.blockAt = position => key(position) === '0,64,-1'
        ? openDoor
        : originalBlockAt(position);

    const result = await runDigDown(bot, 1);
    assert.equal(result, true);
    assert.equal(bot.digCalls, 0);
    assert.equal(bot.blockAt(new Vec3(0, 64, -1)).name, 'oak_door');
});

test('digDown rechecks an obstruction that becomes an open door during tool preparation', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
    });
    const door = makeBlock('oak_door', new Vec3(0, 64, -1));
    let doorOpen = false;
    door.getProperties = () => ({open: doorOpen});
    const originalBlockAt = bot.blockAt.bind(bot);
    bot.blockAt = position => key(position) === '0,64,-1'
        ? door
        : originalBlockAt(position);
    bot.tool.equipForBlock = async () => {
        doorOpen = true;
    };

    const result = await runDigDown(bot, 1);
    assert.equal(result, false);
    assert.equal(bot.digCalls, 0);
    assert.equal(bot.blockAt(new Vec3(0, 64, -1)).name, 'oak_door');
    assert.equal(doorOpen, true);
});

test('digDown reports attempted route edits when the first descent cannot be confirmed', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
        extraBlocks: [
            [0, 65, -1, 'stone'],
            [0, 64, -1, 'stone'],
        ],
    });
    const originalDig = bot.dig.bind(bot);
    bot.dig = async block => {
        if (block.position.y === 65) {
            await originalDig(block);
        }
        // The lower obstruction refuses to clear; the earlier route edit remains.
    };

    const result = await runDigDown(bot, 1);
    assert.equal(result.status, 'partial');
    assert.equal(result.data.descended, 0);
    assert.equal(result.data.routeEditAttempted, true);
    assert.equal(result.data.positionChanged, false);
    assert.equal(result.data.progressMade, true);
    assert.equal(bot.blockAt(new Vec3(0, 65, -1)).name, 'air');
    assert.equal(bot.blockAt(new Vec3(0, 64, -1)).name, 'stone');
});

test('digDown reports partial progress if the return jump is lost after landing', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
    });
    const blockAt = bot.blockAt.bind(bot);
    let returnHeadBlocked = false;
    bot.blockAt = position => {
        if (returnHeadBlocked && key(position) === '0,65,0') {
            return makeBlock('bedrock', new Vec3(0, 65, 0));
        }
        return blockAt(position);
    };
    bot.pathfinder.goto = async goal => {
        bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
        bot.entity.onGround = true;
        returnHeadBlocked = true;
    };

    const result = await runDigDown(bot, 1);
    assert.equal(result.status, 'partial');
    assert.equal(result.data.descended, 1);
    assert.equal(result.data.requested, 1);
    assert.equal(result.data.returnRouteVerified, false);
    assert.equal(result.data.landingFloorSafe, true);
    assert.match(result.text, /earlier return-jump edge changed/);
});


test('digDown rejects damaging full-block landing floors such as magma', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'magma_block']],
    });

    assert.equal(await runDigDown(bot, 1), false);
    assert.equal(bot.digCalls, 0);
    assert.match(bot.output, /no safe one-block diagonal step with a stable landing/i);
});

test('digDown reports partial progress if interrupted between clearing later-step obstructions', async () => {
    const bot = makeBot({
        floors: [
            [0, 62, -1, 'stone'],
            [0, 61, -2, 'stone'],
        ],
        extraBlocks: [
            [0, 64, -2, 'stone'],
            [0, 63, -2, 'stone'],
        ],
    });
    const originalDig = bot.dig.bind(bot);
    bot.dig = async block => {
        await originalDig(block);
        if (bot.digCalls === 1) bot.interrupt_code = true;
    };

    const result = await runDigDown(bot, 2);
    assert.equal(result.status, 'partial');
    assert.equal(result.data.descended, 1);
    assert.equal(result.data.requested, 2);
    assert.equal(bot.entity.position.z, -0.5);
    assert.equal(bot.digCalls, 1);
    assert.match(result.text, /interrupted while clearing the selected route/);
});

test('digDown reports partial progress when a closed door blocks the return jump', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
    });
    const originalBlockAt = bot.blockAt.bind(bot);
    let doorAfterLanding = false;
    const closedDoor = makeBlock('oak_door', new Vec3(0, 65, 0));
    closedDoor.getProperties = () => ({ open: false });
    bot.blockAt = position => doorAfterLanding && key(position) === '0,65,0'
        ? closedDoor
        : originalBlockAt(position);
    bot.pathfinder.goto = async goal => {
        bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
        bot.entity.onGround = true;
        doorAfterLanding = true;
    };

    const result = await runDigDown(bot, 1);
    assert.equal(result.status, 'partial');
    assert.equal(result.data.returnRouteVerified, false);
    assert.equal(result.data.landingFloorSafe, true);
    assert.match(result.text, /earlier return-jump edge changed/);
});


test('digDown preserves a return route through an already-open raw Mineflayer door', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
    });
    const originalBlockAt = bot.blockAt.bind(bot);
    let doorAfterLanding = false;
    const openDoor = makeBlock('oak_door', new Vec3(0, 65, 0));
    openDoor.getProperties = () => ({ open: true });
    bot.blockAt = position => doorAfterLanding && key(position) === '0,65,0'
        ? openDoor
        : originalBlockAt(position);
    bot.pathfinder.goto = async goal => {
        bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
        bot.entity.onGround = true;
        doorAfterLanding = true;
    };

    assert.equal(await runDigDown(bot, 1), true);
});

test('digDown reports partial progress if an earlier return edge is blocked during a later step', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone'], [0, 61, -2, 'stone']],
    });
    const originalBlockAt = bot.blockAt.bind(bot);
    let originalHeadBlocked = false;
    let moves = 0;
    const bedrock = makeBlock('bedrock', new Vec3(0, 65, 0));
    bot.blockAt = position => originalHeadBlocked && key(position) === '0,65,0'
        ? bedrock
        : originalBlockAt(position);
    bot.pathfinder.goto = async goal => {
        moves++;
        bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
        bot.entity.onGround = true;
        if (moves === 2) originalHeadBlocked = true;
    };

    const result = await runDigDown(bot, 2);
    assert.equal(moves, 2);
    assert.equal(result.status, 'partial');
    assert.equal(result.data.descended, 2);
    assert.equal(result.data.returnRouteVerified, false);
    assert.equal(result.data.landingFloorSafe, true);
    assert.match(result.text, /earlier return-jump edge changed/);
});

test('digDown reports partial progress if its landing support changes to magma after arrival', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
    });
    const originalBlockAt = bot.blockAt.bind(bot);
    let unsafeAfterLanding = false;
    const magma = makeBlock('magma_block', new Vec3(0, 62, -1));
    bot.blockAt = position => unsafeAfterLanding && key(position) === '0,62,-1'
        ? magma
        : originalBlockAt(position);
    bot.pathfinder.goto = async goal => {
        bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
        bot.entity.onGround = true;
        unsafeAfterLanding = true;
    };

    const result = await runDigDown(bot, 1);
    assert.equal(result.status, 'partial');
    assert.equal(result.data.descended, 1);
    assert.equal(result.data.landingFloorSafe, false);
    assert.match(result.text, /supporting floor is no longer safe/);
});


test('digDown allows already-open doors in the verified return chain', async () => {
    const bot = makeBot({
        floors: [[0, 62, -1, 'stone']],
    });
    const originalBlockAt = bot.blockAt.bind(bot);
    let doorAfterLanding = false;
    const openDoor = makeBlock('oak_door', new Vec3(0, 65, 0));
    openDoor.openable = true;
    openDoor.getProperties = () => ({ open: true });
    bot.blockAt = position => doorAfterLanding && key(position) === '0,65,0'
        ? openDoor
        : originalBlockAt(position);
    bot.pathfinder.goto = async goal => {
        bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
        bot.entity.onGround = true;
        doorAfterLanding = true;
    };

    assert.equal(await runDigDown(bot, 1), true);
});
