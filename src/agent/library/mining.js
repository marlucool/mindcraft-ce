import pf from 'mineflayer-pathfinder';
import { actionContext, assertActionOwner, onActionCleanup, cancellable } from '../action_context.js';
import { toolResult } from '../tool_result.js';

const failures = new WeakMap();

// Restore temporary movement profiles even when an action is cancelled. ActionManager
// runs registered cleanup callbacks outside the aborted AsyncLocalStorage context.
function installMovementProfile(bot, movements) {
    const previous = bot.pathfinder.movements;
    const restore = () => {
        if (bot.pathfinder.movements === movements && previous) {
            bot.pathfinder.setMovements(previous);
        }
    };
    const unregister = onActionCleanup(bot, restore);
    bot.pathfinder.setMovements(movements);
    return () => {
        restore();
        unregister();
    };
}
const counts = bot => Object.fromEntries(bot.inventory.items().map(i => [i.name,
    bot.inventory.items().filter(x => x.name === i.name).reduce((sum, x) => sum + x.count, 0)]));

const SAFE_SCAFFOLDING_NAMES = new Set([
    'dirt', 'coarse_dirt', 'rooted_dirt', 'grass_block', 'podzol', 'mycelium',
    'mud', 'clay', 'cobblestone', 'stone', 'cobbled_deepslate', 'deepslate',
    'andesite', 'diorite', 'granite', 'tuff', 'calcite', 'netherrack',
    'end_stone', 'blackstone', 'basalt', 'bamboo_block'
]);

/**
 * Fresh movement settings for a mining approach. Tower movement is bounded by
 * the whitelist of full-cube scaffold items actually carried by the bot.
 */
export function createMiningMovements(bot, {
    allowDigging = true,
    allowScaffolding = true,
    allowParkour = true,
    allowTowers = allowScaffolding,
    allowedScaffoldingIds = null,
} = {}) {
    const movements = new pf.Movements(bot);
    movements.dontCreateFlow = true;
    // Prefer normal jumps and safe routes. Digging/scaffolding are fallback
    // capabilities and are disabled for the first approach search.
    movements.canDig = allowDigging;
    movements.allowParkour = allowParkour;
    movements.placeCost = 4;
    movements.digCost = 10;
    movements.allow1by1towers = allowTowers;

    const scaffoldIds = new Set(allowScaffolding ? movements.scafoldingBlocks : []);
    if (allowScaffolding) {
        for (const item of bot.inventory?.items?.() ?? []) {
            const name = item?.name;
            const isCommonWoodBlock = typeof name === 'string' &&
                (name.endsWith('_planks') || name.endsWith('_log') ||
                 name.endsWith('_stem') || name.endsWith('_hyphae'));
            if (!SAFE_SCAFFOLDING_NAMES.has(name) && !isCommonWoodBlock) continue;

            const block = bot.registry?.blocksByName?.[name];
            const itemInfo = bot.registry?.itemsByName?.[name];
            if (!block || !itemInfo || block.boundingBox !== 'block') continue;
            scaffoldIds.add(item.type);
        }
    }
    // Keep the caller's allowlist authoritative. Inventory discovery may add
    // safe blocks only when the caller's profile also permits those block IDs.
    if (Array.isArray(allowedScaffoldingIds)) {
        const allowed = new Set(allowedScaffoldingIds);
        for (const id of scaffoldIds) {
            if (!allowed.has(id)) scaffoldIds.delete(id);
        }
    }
    movements.scafoldingBlocks = [...scaffoldIds];
    return movements;
}

/** Search a mining approach in slices so the game loop can continue between A* ticks. */
async function searchMiningPath(bot, movements, goal, timeoutMs) {
    movements.updateLavaAvoidance?.();
    const getPathFromTo = bot.pathfinder?.getPathFromTo;
    // If an adapter offers live goto() but no A* iterator, do not guess that
    // a destructive route is needed. Continue using the non-destructive profile.
    if (typeof getPathFromTo !== 'function') return null;
    const search = getPathFromTo.call(
        bot.pathfinder, movements, bot.entity.position, goal, {timeout: timeoutMs}
    );
    if (!search || typeof search[Symbol.iterator] !== 'function') return null;
    let last = null;
    for (const {result} of search) {
        assertActionOwner(bot);
        last = result;
        if (result.status !== 'partial' || bot.interrupt_code) break;
        await new Promise(resolve => setImmediate(resolve));
        assertActionOwner(bot);
        if (bot.interrupt_code) break;
    }
    return last;
}

/**
 * Navigate to a mining target without altering the world when an ordinary route
 * exists. Digging and whitelisted scaffolding are considered only after A* has
 * definitively exhausted the non-destructive search (status: noPath).
 */
export async function gotoMiningGoal(bot, goal, timeoutMs, report, label) {
    let lastPosition = bot.entity?.position?.clone();
    const progressTimer = setInterval(() => {
        const position = bot.entity?.position;
        if (!position || !lastPosition || position.distanceTo(lastPosition) < 0.35) return;
        lastPosition = position.clone();
        report(`Moving toward ${label}; current position ${position.floored()}.`);
    }, 1000);

    const previousMovements = bot.pathfinder.movements;
    const allowParkour = previousMovements?.allowParkour !== false;
    const deadline = Date.now() + Math.max(1, Number(timeoutMs) || 1);
    const remainingMs = () => deadline - Date.now();
    const remainingBudget = () => {
        const remaining = remainingMs();
        if (remaining <= 0) {
            throw Object.assign(new Error(`Mining approach to ${label} exceeded its ${timeoutMs} ms time budget.`), {code: 'timeout'});
        }
        return remaining;
    };
    const searchBudget = () => Math.min(remainingBudget(), 3000);
    const safeMovements = createMiningMovements(bot, {
        allowDigging: false,
        allowScaffolding: false,
        allowTowers: false,
        allowParkour,
    });
    let selectedMovements = safeMovements;
    const restoreMovements = () => {
        if (previousMovements && bot.pathfinder.movements === selectedMovements) {
            bot.pathfinder.setMovements(previousMovements);
        }
    };
    const unregisterRestore = onActionCleanup(bot, restoreMovements);

    try {
        const safePath = await searchMiningPath(bot, safeMovements, goal, searchBudget());
        assertActionOwner(bot);
        if (bot.interrupt_code) return false;

        if (safePath?.status === 'noPath') {
            // Respect the profile selected by the caller. In particular, plant
            // collection deliberately forbids terrain edits and jumps through crops.
            const allowDiggingFallback = previousMovements?.canDig !== false;
            // Pathfinder uses allow1by1towers for vertical pillars, but still
            // honours scafoldingBlocks for forward bridges. Do not conflate them.
            const callerScaffoldIds = Array.isArray(previousMovements?.scafoldingBlocks)
                ? previousMovements.scafoldingBlocks : null;
            const allowScaffoldingFallback = previousMovements == null ||
                (Array.isArray(callerScaffoldIds) && callerScaffoldIds.length > 0);
            const allowTowersFallback = previousMovements?.allow1by1towers !== false;
            if (!allowDiggingFallback && !allowScaffoldingFallback) {
                throw Object.assign(new Error(`No non-destructive route to ${label}; the current action forbids digging and scaffolding.`), {name: 'NoPath'});
            }
            const fallbackMovements = createMiningMovements(bot, {
                allowDigging: allowDiggingFallback,
                allowScaffolding: allowScaffoldingFallback,
                allowTowers: allowTowersFallback,
                allowedScaffoldingIds: callerScaffoldIds,
                allowParkour,
            });
            const fallbackPath = await searchMiningPath(bot, fallbackMovements, goal, searchBudget());
            assertActionOwner(bot);
            if (bot.interrupt_code) return false;
            if (fallbackPath?.status === 'noPath') {
                throw Object.assign(new Error(`No route to ${label}, even with the permitted mining fallback movements.`), {name: 'NoPath'});
            }
            if (fallbackPath?.status === 'success') {
                selectedMovements = fallbackMovements;
                report(`No non-destructive route to ${label}; using the permitted mining fallback (digging=${allowDiggingFallback}, scaffolding=${allowScaffoldingFallback}).`);
            } else {
                // A fallback timeout/partial result does not prove that a route
                // requiring edits exists. Continue only with the safe profile.
                report(`Fallback route search for ${label} was inconclusive; continuing without digging or scaffolding.`);
            }
        } else if (safePath?.status !== 'success') {
            // Timeout/partial results are inconclusive and must never enable edits.
            report(`Non-destructive route search for ${label} was inconclusive; continuing without digging or scaffolding.`);
        }

        bot.pathfinder.setMovements(selectedMovements);
        return await cancellable(bot, () => bot.pathfinder.goto(goal), remainingBudget(),
            () => bot.pathfinder.setGoal(null));
    } finally {
        clearInterval(progressTimer);
        // Cancellation cleanup runs outside the aborted action context; normal
        // completion uses the same identity-checked restoration.
        restoreMovements();
        unregisterRestore();
    }
}

export function blockTypes(type, registry = null) {
    const types = new Set([type]);

    // "log(s)" is a category search: include every log block in this Minecraft
    // registry, including future wood species and stripped-log variants.
    if (type === 'log' || type === 'logs') {
        types.clear();
        for (const name of Object.keys(registry?.blocksByName ?? {})) {
            if (name.endsWith('_log')) types.add(name);
        }
        return types;
    }
    if (['coal', 'diamond', 'emerald', 'iron', 'gold', 'lapis_lazuli', 'redstone'].includes(type)) types.add(`${type}_ore`);
    for (const name of [...types]) if (name.endsWith('_ore') && !name.startsWith('deepslate_')) types.add(`deepslate_${name}`);
    if (type === 'dirt') types.add('grass_block');
    if (type === 'cobblestone') types.add('stone');
    return types;
}

// Crops are collected only when fully grown. A young plant breaks just as easily and gives back a seed at
// best, so collecting "wheat" used to flatten a whole field. The growth stage is `age` in Java Edition and
// `growth` in Bedrock Edition, whose beetroot block is `beetroot` and ripe at 7. A plant whose stage can't be
// read is not ruled out: it is checked again once the bot stands at it, before anything is broken.
const RIPE_AGE = {wheat: 7, carrots: 7, potatoes: 7, beetroots: 3, beetroot: 7, nether_wart: 3};
export function isUnripeCrop(block) {
    if (!block || !Object.hasOwn(RIPE_AGE, block.name)) return false;
    const props = typeof block.getProperties === 'function' ? block.getProperties() : null;
    const raw = props?.age ?? props?.growth;
    if (raw === undefined || raw === null || raw === '') return false;
    const age = Number(raw);
    return Number.isFinite(age) && age < RIPE_AGE[block.name];
}

// Sugar cane, bamboo and cactus grow up from their bottom block, and only that block regrows the plant. A
// player cuts the stalk above it and leaves it, so collecting does the same: breaking the second block brings
// down everything above it, and the plant grows back. Bedrock Edition calls sugar cane `reeds`.
//
// Which blocks are bottoms is read from the blocks the search found: one of the same kind directly beneath
// means it is not the bottom. One with nothing of its kind seen beneath it is taken for a bottom and left,
// and the block is checked again once the bot stands at it, before anything is broken.
const STALKS = new Set(['sugar_cane', 'reeds', 'bamboo', 'cactus']);
export function plantBases(blocks) {
    const stalks = blocks.filter(block => STALKS.has(block?.name) && block.position);
    const tall = new Set(stalks.map(block => `${block.name} ${block.position.offset(0, 1, 0)}`));
    return new Set(stalks.filter(block => !tall.has(`${block.name} ${block.position}`)).map(block => block.position.toString()));
}
export function isPlantBase(block, below) {
    return STALKS.has(block?.name) && below?.name !== block.name;
}

// The sides of a block, in the order Mineflayer numbers the hit faces.
const DIG_SIDES = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]];

/**
 * Dig a visible block while recovering from Mineflayer's "Block not in view" face-rounding edge case.
 * Mineflayer's raycast can reject the only face on a block directly in front of the bot. A single ray
 * from the bot's eyes to the block centre confirms visibility and supplies the exact face to dig.
 */
export async function digInView(bot, block) {
    try {
        return await bot.dig(block, true, 'raycast');
    } catch (error) {
        if (error?.message !== 'Block not in view' || !bot.world?.raycast || !bot.entity?.position ||
            !block?.position || !Number.isFinite(bot.entity.eyeHeight)) {
            throw error;
        }
        const eye = bot.entity.position.offset(0, bot.entity.eyeHeight, 0);
        const centre = block.position.offset(0.5, 0.5, 0.5);
        const hit = bot.world.raycast(eye, centre.minus(eye).normalize(), 5);
        const side = Number.isInteger(hit?.face) && hit.face >= 0 && hit.face < DIG_SIDES.length &&
            hit.position?.equals?.(block.position) ? DIG_SIDES[hit.face] : null;
        if (!side) throw error;
        return bot.dig(block, true, { x: side[0], y: side[1], z: side[2] });
    }
}

export async function collectBlocks(bot, type, requested, {find, pickup, liquid, afterBreak, exclude = [], now = Date.now} = {}) {
    if (!Number.isSafeInteger(requested) || requested < 1) return toolResult('failed', 'Block count must be a positive integer.', 'bad_args');
    const before = counts(bot);
    const types = blockTypes(type, bot.registry);
    const excluded = new Set((exclude || []).map(p => p.toString()));
    const failed = failures.get(bot) || new Map();
    failures.set(bot, failed);
    for (const [key, info] of failed) {
        const current=info.position&&bot.blockAt(info.position);
        if (now()-info.at>30000 || (current&&(current.stateId??current.type)!==info.state)) failed.delete(key);
    }
    let broken = 0, attempts = 0, blocker = '', wasInterrupted = false;
    const confirmed = new Set();
    const attemptedPositions = new Set();
    const perTarget = new Map();
    const interrupt = () => bot.interrupt_code || actionContext(bot)?.signal.aborted;
    const report = message => {
        if (!interrupt()) bot.emit('mining_progress', {message, broken, requested, type});
    };
    const onBlockUpdate = (oldBlock, newBlock) => {
        if (!oldBlock?.position || !types.has(oldBlock.name) || oldBlock.type === newBlock?.type) return;
        const key = oldBlock.position.toString();
        if (!attemptedPositions.has(key)) return;
        if (!confirmed.has(key)) { confirmed.add(key); excluded.add(key); broken++; }
    };
    bot.on('blockUpdate', onBlockUpdate);
    const onDigTarget = block => {
        if (block?.position && types.has(block.name)) attemptedPositions.add(block.position.toString());
    };
    bot.on('action_dig_target', onDigTarget);
    try {
    while (broken < requested && attempts++ < Math.max(6, requested * 4)) {
        if (interrupt()) break;
        assertActionOwner(bot);
        const bases = [...types].some(name => STALKS.has(name)) ? plantBases(find(block => types.has(block.name))) : new Set();
        const blocks = find(block => types.has(block.name) && !isUnripeCrop(block) && (!block.position || (!excluded.has(block.position.toString()) &&
            !bases.has(block.position.toString()) &&
            !failed.has(block.position.toString()))) && (type !== 'water' && type !== 'lava' || block.metadata === 0))
            .filter(block => block.position && !excluded.has(block.position.toString()) && !failed.has(block.position.toString()) &&
                !bases.has(block.position.toString()));
        const target = blocks[0];
        if (!target) {
            const young = find(block => types.has(block.name) && isUnripeCrop(block)).length > 0;
            blocker ||= young ? `The ${type} nearby is not fully grown yet; breaking it now would waste it.`
                : bases.size ? `The ${type} nearby is only the bottom block of each plant; it is left to grow back.`
                : `No reachable ${type} found nearby.`;
            break;
        }
        const key = target.position.toString();
        perTarget.set(key, (perTarget.get(key) || 0) + 1);
        try {
            report(`Approaching ${type}; collected ${broken} of ${requested}.`);
            if (type === 'water' || type === 'lava') {
                if (!await liquid(target)) throw new Error('A bucket and reachable source block are required.');
            } else if (target.boundingBox === 'empty') {
                // A block with no collision box (a crop, a flower, grass) can't be hit by the ray the goal below
                // casts, so that goal was never met and every walk to one timed out. Standing near is enough:
                // nothing hides a plant from the bot standing beside it. And the walk neither digs, places nor
                // leaps: a plant never needs it, and in a field a dug or jumped-on cell takes the crops with it.
                const walking = new pf.Movements(bot);
                walking.canDig = false;
                walking.allowParkour = false;
                walking.allow1by1towers = false;
                walking.scafoldingBlocks = [];
                const restoreWalking = installMovementProfile(bot, walking);
                try {
                    await gotoMiningGoal(bot,
                        new pf.goals.GoalNear(target.position.x, target.position.y, target.position.z, 2),
                        20000, report, `${type} at ${key}`);
                } finally { restoreWalking(); }
            } else {
                // Do not inherit a previous action's restricted movements. This restores
                // safe tower approaches for elevated blocks, using only carried, whitelisted blocks.
                const miningMovements = createMiningMovements(bot);
                const restoreMining = installMovementProfile(bot, miningMovements);
                try {
                    const goal = new pf.goals.GoalLookAtBlock(target.position, bot.world, {reach: 4.0});
                    try {
                        await gotoMiningGoal(bot, goal, 20000, report, `${type} at ${key}`);
                    } catch (error) {
                        assertActionOwner(bot);
                        if (error.name !== 'NoPath') throw error;
                        await gotoMiningGoal(bot,
                            new pf.goals.GoalGetToBlock(target.position.x, target.position.y, target.position.z),
                            20000, report, `${type} at ${key}`);
                        await gotoMiningGoal(bot, goal, 15000, report, `${type} at ${key}`);
                    }
                } finally {
                    restoreMining();
                }
            }
            if (type !== 'water' && type !== 'lava') {
                assertActionOwner(bot);
                const block = bot.blockAt(target.position);
                if (!block || !types.has(block.name) || isUnripeCrop(block) ||
                    isPlantBase(block, bot.blockAt(block.position.offset(0, -1, 0)))) { excluded.add(key); continue; }
                await bot.tool.equipForBlock(block);
                if (bot.game.gameMode !== 'creative' && !block.canHarvest(bot.heldItem?.type)) {
                    blocker = `Missing the required tool to harvest ${block.name}.`;
                    break;
                }
                report(`Mining ${block.name}; collected ${broken} of ${requested}.`);
                await cancellable(bot, () => digInView(bot, block), Math.min(bot.digTime(block), 300000) + 8000,
                    () => bot.stopDigging());
                assertActionOwner(bot);
                // The digging dependency waits for a server update, rather than predicting air.
                if (bot.blockAt(block.position)?.type === block.type) throw new Error('Server did not confirm the block break.');
                excluded.add(key);
            }
            if (!confirmed.has(key)) { confirmed.add(key); broken++; }
            report(`Broke ${broken} of ${requested} ${type}; collecting drops.`);
            await cancellable(bot, () => pickup(target), 10000, () => bot.pathfinder.setGoal(null));
            if(afterBreak) await afterBreak();
            blocker = '';
        } catch (error) {
            if (interrupt()) break;
            // A newer navigation command cancelled this route. Do not retry the old target.
            if (['PathStopped', 'GoalChanged'].includes(error?.name)) {
                wasInterrupted = true;
                blocker = `Collection of ${type} interrupted: ${error.message}`;
                break;
            }
            blocker = `${type} at ${key}: ${error.message}`;
            if (perTarget.get(key) >= 2) {
                failed.set(key, {at: now(), reason: error.message,position:target.position,state:target.stateId??target.type});
                report(`Cannot reach ${type} at ${key}; trying another target.`);
            }
        }
    }
    } finally { bot.off('blockUpdate', onBlockUpdate); bot.off('action_dig_target', onDigTarget); }
    const after = counts(bot);
    const gains = Object.fromEntries(Object.entries(after).filter(([name, count]) => count > (before[name] || 0))
        .map(([name, count]) => [name, count - (before[name] || 0)]));
    const acquired = Object.entries(gains).map(([name, n]) => `${n} ${name}`).join(', ') || 'no items';
    const expected=new Set(types);
    const oreDrops={iron:'raw_iron',gold:'raw_gold',copper:'raw_copper',lapis:'lapis_lazuli',nether_quartz:'quartz',nether_gold:'gold_nugget'};
    for(const name of types) {
        const ore=name.replace(/^deepslate_/,'').replace(/_ore$/,'');
        if(name.endsWith('_ore')) expected.add(oreDrops[ore]||ore);
        for(const id of bot.registry?.blocksByName?.[name]?.drops||[]) {
            const item=bot.registry.items?.[id]?.name;if(item) expected.add(item);
        }
    }
    if(type==='cobblestone'||type==='stone') expected.add('cobblestone');
    if(type==='grass_block'||type==='dirt') expected.add('dirt');
    if(type==='water'||type==='lava') expected.add(`${type}_bucket`);
    if(broken&&bot.game.gameMode!=='creative'&&!Object.keys(gains).some(name=>expected.has(name)))
        blocker ||= 'Blocks broke, but their drops were not acquired.';
    const cancelled = interrupt() || wasInterrupted;
    const status = cancelled ? 'cancelled' : broken >= requested && !blocker ? 'ok' : broken ? 'partial' : 'blocked';
    const text = `Broke ${broken}/${requested} ${type}; acquired ${acquired}.${blocker ? ` Blocker: ${blocker}` : ''}`;
    return toolResult(status, text, cancelled ? 'interrupted' : status === 'ok' ? null : 'incomplete', {broken, requested, gains, blocker});
}
