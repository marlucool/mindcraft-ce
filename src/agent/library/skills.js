import * as mc from "../../utils/mcdata.js";
import * as world from "./world.js";
import { blockTypes, collectBlocks, createMiningMovements } from './mining.js';
import { assertActionOwner, actionContext, onActionCleanup, cancellable } from '../action_context.js';
import pf from 'mineflayer-pathfinder';
import Vec3 from 'vec3';
import settings from "../../../settings.js";

const blockPlaceDelay = settings.block_place_delay == null ? 0 : settings.block_place_delay;
const useDelay = blockPlaceDelay > 0;

/** Report meaningful work to the action watchdog without reviving an aborted action. */
export function reportSkillProgress(bot, message) {
    if (actionContext(bot)?.signal.aborted) return false;
    bot.emit?.('skill_progress', { message });
    return true;
}

export const REPLACEABLE_PLACEMENT_BLOCKS = [
    'air', 'cave_air', 'void_air', 'water', 'lava', 'grass', 'short_grass',
    'tall_grass', 'fern', 'dead_bush', 'snow', 'seagrass', 'tall_seagrass', 'fire'
];

/** Find a supported adjacent placement cell without targeting the bot's occupied space. */
export function findPlaceHerePosition(bot) {
    const position = bot.entity?.position;
    if (!position || typeof bot.blockAt !== 'function') return null;

    const yaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
    const forwardX = -Math.sin(yaw);
    const forwardZ = Math.cos(yaw);
    const forward = Math.abs(forwardX) > Math.abs(forwardZ)
        ? { x: Math.sign(forwardX), z: 0 }
        : { x: 0, z: Math.sign(forwardZ) || 1 };
    const directions = [
        forward,
        { x: forward.z, z: -forward.x },
        { x: -forward.z, z: forward.x },
        { x: -forward.x, z: -forward.z }
    ];

    const x = Math.floor(position.x);
    const y = Math.floor(position.y);
    const z = Math.floor(position.z);

    for (const direction of directions) {
        const target = new Vec3(x + direction.x, y, z + direction.z);
        const targetBlock = bot.blockAt(target);
        if (!targetBlock || !REPLACEABLE_PLACEMENT_BLOCKS.includes(targetBlock.name)) continue;

        const support = bot.blockAt(target.offset(0, -1, 0));
        if (!support || REPLACEABLE_PLACEMENT_BLOCKS.includes(support.name) || support.boundingBox === 'empty') continue;
        return target;
    }
    return null;
}

export function log(bot, message) {
    if (actionContext(bot)?.signal.aborted) {
        console.debug('Cancelled action output:', message);
        return;
    }
    bot.output += message + '\n';
}

/**
 * Exclude blocks that require a harvest tool the bot does not currently carry
 * from the preferred, non-destructive route. The destructive fallback remains
 * available for emergency escape routes.
 */
export function protectUnharvestableBlocks(bot, movements, { allowBoundedHandDigging = false } = {}) {
    if (!movements?.blocksCantBreak?.add || bot.game?.gameMode === 'creative') return movements;

    const availableTools = new Set((bot.inventory?.items?.() ?? []).map(item => item.type));
    if (bot.heldItem?.type != null) availableTools.add(bot.heldItem.type);

    // Keep the route planner and the live dig-progress guard on the same safety
    // rule: quick non-harvestable blocks (for example snow) may be cleared, but
    // slow hand-digging and blocks a held tool cannot harvest are excluded.
    const maxDigMs = allowBoundedHandDigging ? 15000 : 2000;
    const sample = typeof bot.digTime === 'function'
        ? bot.blockAt?.(bot.entity?.position?.floored?.())
        : null;
    const Block = sample?.constructor;
    const protectedIds = new Set();

    for (const block of Object.values(bot.registry?.blocksByName ?? {})) {
        if (!Number.isInteger(block?.id)) continue;
        const requiredTools = Object.keys(block.harvestTools ?? {}).map(Number);
        if (requiredTools.length === 0 || requiredTools.some(toolId => availableTools.has(toolId))) continue;

        const stateId = Number.isSafeInteger(block.defaultState) ? block.defaultState : block.minStateId;
        const digTimeBlock = typeof Block?.fromStateId === 'function' && Number.isSafeInteger(stateId)
            ? Block.fromStateId(stateId, sample.biome?.id ?? 0)
            : null;
        const safelyDiggable = digTimeBlock && canContinuePathDig(bot, digTimeBlock, maxDigMs);
        if (!safelyDiggable) {
            movements.blocksCantBreak.add(block.id);
            protectedIds.add(block.id);
        }
    }

    // mineflayer-pathfinder's cost-based route planner reads exclusionAreasBreak;
    // blocksCantBreak is a separate hard guard used by the live navigator.
    if (protectedIds.size && Array.isArray(movements.exclusionAreasBreak)) {
        movements.exclusionAreasBreak.push(block => protectedIds.has(block?.type ?? block?.id) ? 100 : 0);
    }
    return movements;
}

/**
 * Allow hand-digging only when the block is diggable and the current tool can
 * break it within a bounded time. This permits escape through ordinary stone
 * without letting a fallback route spend minutes on obsidian or bedrock.
 */

/**
 * Standard route profile for navigation which must not edit the world.
 * Doors, jumps and ordinary traversal remain available; block breaking and
 * temporary pillar placement are always disabled.
 */
export function createNonDestructiveMovements(bot, {
    allowParkour = true,
    allowDoorInteraction = true,
} = {}) {
    const movements = protectUnharvestableBlocks(bot, new pf.Movements(bot));
    movements.canDig = false;
    movements.scafoldingBlocks = [];
    movements.allow1by1towers = false;
    movements.allowParkour = allowParkour;
    movements.placeCost = 4;
    if (!allowDoorInteraction) movements.canOpenDoors = false;
    for (const name of ['glass', 'glass_pane']) {
        const id = bot.registry?.blocksByName?.[name]?.id;
        if (Number.isInteger(id)) movements.blocksCantBreak.add(id);
    }
    return movements;
}

export function canContinuePathDig(bot, block, maxDigMs = 15000) {
    if (!block?.diggable || typeof bot?.digTime !== 'function') return false;

    // A fast break is not safe when the available tool cannot harvest the block:
    // the pathfinder would destroy valuable blocks without producing their drops.
    const bestTool = bot.pathfinder?.bestHarvestTool?.(block) ?? bot.heldItem ?? null;
    if (bestTool?.type != null && typeof block.canHarvest === 'function' &&
        !block.canHarvest(bestTool.type)) return false;

    const digTime = bot.digTime(block);
    return Number.isFinite(digTime) && digTime >= 0 && digTime <= maxDigMs;
}

async function autoLight(bot) {
    if (world.shouldPlaceTorch(bot)) {
        try {
            const pos = world.getPosition(bot);
            return await placeBlock(bot, 'torch', pos.x, pos.y, pos.z, 'bottom', true);
        } catch (err) {return false;}
    }
    return false;
}

async function equipHighestAttack(bot) {
    let weapons = bot.inventory.items().filter(item => item.name.includes('sword') || (item.name.includes('axe') && !item.name.includes('pickaxe')));
    if (weapons.length === 0)
        weapons = bot.inventory.items().filter(item => item.name.includes('pickaxe') || item.name.includes('shovel'));
    if (weapons.length === 0)
        return;
    weapons.sort((a, b) => b.attackDamage - a.attackDamage);
    let weapon = weapons[0];
    if (weapon)
        await bot.equip(weapon, 'hand');
}

export function calculateRecipeCraftLimit(inventory, requiredIngredients) {
    let num = Infinity;
    let limitingResource = null;
    for (const [itemName, rawCount] of Object.entries(requiredIngredients ?? {})) {
        const required = Math.abs(Number(rawCount));
        if (!Number.isFinite(required) || required === 0) continue;
        const available = Number(inventory?.[itemName]) || 0;
        const possible = Math.floor(available / required);
        if (possible < num) {
            num = possible;
            limitingResource = itemName;
        }
    }
    return { num, limitingResource };
}

function recipeFitsInventory(inventory, recipe, registry) {
    const required = mc.ingredientsFromPrismarineRecipe(recipe, registry || undefined);
    return Object.entries(required).every(([itemName, count]) =>
        (Number(inventory?.[itemName]) || 0) >= Math.abs(Number(count))
    );
}

/** Synchronize the inventory between sequential crafting operations when the bot adapter supports it. */
async function syncCraftInventory(bot) {
    if (typeof bot._syncWindow !== 'function' || bot.currentWindow) return;
    if (typeof bot.closeWindow === 'function') {
        try { await bot.closeWindow(bot.inventory); } catch { /* already closed */ }
    }
    await new Promise(resolve => setTimeout(resolve, 100));
    const sync = bot._syncWindow(bot.inventory);
    if (sync && typeof sync.catch === 'function') sync.catch(() => {});
    await Promise.race([
        Promise.resolve(sync),
        new Promise(resolve => setTimeout(resolve, 2000))
    ]);
}

export async function craftRecipe(bot, itemName, num=1) {
    assertActionOwner(bot);
    /**
     * Attempt to craft the given item name from a recipe. May craft many items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item name to craft.
     * @returns {Promise<boolean>} true if the recipe was crafted, false otherwise.
     * @example
     * await skills.craftRecipe(bot, "stick");
     **/
    let placedTable = false;

    // Resolve output IDs and recipe data against the same server registry Mineflayer uses.
    const registry = bot.registry;
    const itemId = registry?.itemsByName?.[itemName]?.id ?? mc.getItemId(itemName);
    if (itemId == null || !mc.getItemCraftingRecipes(itemName, registry)?.length) {
        log(bot, `${itemName} is either not an item, or it does not have a crafting recipe!`);
        return false;
    }
    let craftingTable = world.getNearestBlock(bot, 'crafting_table', 16);
    const craftingTableRange = 16;
    const inventory = world.getInventoryCounts(bot);

    const findCraftableRecipe = station => {
        const available = bot.recipesFor(itemId, null, 1, station) ?? [];
        // recipesFor normally returns only recipes usable at least once; recipesAll
        // lets us fall back to the full station recipe list if the filtered list is empty.
        const candidates = available.length > 0
            ? available
            : (bot.recipesAll?.(itemId, null, station) ?? []).filter(recipe => recipeFitsInventory(inventory, recipe, registry));

        // Prefer the first recipe that can meet the requested batch count. If none can,
        // keep the recipe with the greatest number of batches available.
        let selected = null;
        let bestLimit = null;
        for (const candidate of candidates) {
            const limit = calculateRecipeCraftLimit(inventory, mc.ingredientsFromPrismarineRecipe(candidate, registry || undefined));
            if (!bestLimit || limit.num > bestLimit.num) {
                selected = candidate;
                bestLimit = limit;
            }
            if (bestLimit.num >= num) break;
        }
        return selected;
    };

    // First try recipes that fit in the 2x2 inventory grid.
    let recipe = findCraftableRecipe(null);
    let requiresTable = false;
    if (!recipe) {
        // A 3x3 recipe requires an existing or newly placed crafting table.
        const tableRecipe = findCraftableRecipe(true);
        if (tableRecipe) {
            requiresTable = true;
            if (!craftingTable) {
                if ((inventory.crafting_table ?? 0) <= 0) {
                    log(bot, `Crafting ${itemName} requires a crafting table, and you do not have one.`);
                    return false;
                }
                const pos = world.getNearestFreeSpace(bot, 1, 6);
                if (!pos) {
                    log(bot, `Could not find a free space to place a crafting table for ${itemName}.`);
                    return false;
                }
                if (!await placeBlock(bot, 'crafting_table', pos.x, pos.y, pos.z)) {
                    log(bot, `Could not place a crafting table for ${itemName}.`);
                    return false;
                }
                craftingTable = world.getNearestBlock(bot, 'crafting_table', craftingTableRange);
                if (!craftingTable) {
                    log(bot, `Could not find the crafting table placed for ${itemName}.`);
                    return false;
                }
                placedTable = true;
            }
            recipe = findCraftableRecipe(craftingTable);
        }
    }

    if (!recipe) {
        const candidates = [
            ...(bot.recipesAll?.(itemId, null, null) ?? []),
            ...(bot.recipesAll?.(itemId, null, true) ?? [])
        ];
        const diagnosticRecipe = candidates[0] ?? null;
        if (diagnosticRecipe) {
            const requirements = mc.ingredientsFromPrismarineRecipe(diagnosticRecipe, registry || undefined);
            const missing = Object.entries(requirements)
                .map(([name, amount]) => {
                    const required = Math.abs(Number(amount));
                    const available = Number(inventory[name]) || 0;
                    return available < required ? `${name}: need ${required}, have ${available}` : null;
                })
                .filter(Boolean);
            log(bot, missing.length
                ? `You do not have the resources to craft ${itemName}. Missing: ${missing.join(', ')}.`
                : `Could not resolve a usable recipe for ${itemName}; check the crafting station and Minecraft data version.`);
        } else {
            log(bot, `${itemName} is either not an item, or it does not have a crafting recipe.`);
        }
        if (placedTable) await collectBlock(bot, 'crafting_table', 1);
        return false;
    }

    if (requiresTable && craftingTable && bot.entity.position.distanceTo(craftingTable.position) > 4) {
        const reachedTable = await goToPosition(bot, craftingTable.position.x, craftingTable.position.y, craftingTable.position.z, 4);
        if (!reachedTable) {
            log(bot, `Could not reach the crafting table to craft ${itemName}.`);
            if (placedTable) await collectBlock(bot, 'crafting_table', 1);
            return false;
        }
    }

    const requiredIngredients = mc.ingredientsFromPrismarineRecipe(recipe, registry || undefined);
    const craftLimit = calculateRecipeCraftLimit(inventory, requiredIngredients);
    const craftCount = Math.min(craftLimit.num, num);
    if (craftCount <= 0) {
        log(bot, `No complete batch of ${itemName} can be crafted with the current inventory.`);
        if (placedTable) await collectBlock(bot, 'crafting_table', 1);
        return false;
    }

    console.log('crafting...');
    const actualCraftCount = craftCount === Infinity ? num : craftCount;
    const craftingStation = requiresTable ? craftingTable : null;
    if (typeof bot._syncWindow === 'function' && actualCraftCount > 1) {
        // On servers that need explicit inventory resynchronization, confirm each craft
        // before starting the next one. These are real server acknowledgements, not timer heartbeats.
        for (let index = 0; index < actualCraftCount; index++) {
            assertActionOwner(bot);
            reportSkillProgress(bot, `Crafting ${itemName} (${index + 1}/${actualCraftCount}).`);
            await bot.craft(recipe, 1, craftingStation);
            reportSkillProgress(bot, `Crafted ${itemName} (${index + 1}/${actualCraftCount}).`);
            if (index < actualCraftCount - 1) await syncCraftInventory(bot);
        }
    } else {
        reportSkillProgress(bot, `Crafting ${actualCraftCount} ${itemName}.`);
        await bot.craft(recipe, actualCraftCount, craftingStation);
        reportSkillProgress(bot, `Crafted ${itemName}.`);
    }
    if (craftCount < num) {
        log(bot, `Not enough ${craftLimit.limitingResource} to craft ${num}, crafted ${craftCount}. You now have ${world.getInventoryCounts(bot)[itemName] ?? 0} ${itemName}.`);
    } else {
        log(bot, `Successfully crafted ${itemName}, you now have ${world.getInventoryCounts(bot)[itemName] ?? 0} ${itemName}.`);
    }
    if (placedTable) {
        await collectBlock(bot, 'crafting_table', 1);
    }

    // Equipping crafted armor is follow-up work: a slot or plugin failure must not
    // turn a successful craft into a failed skill result.
    try {
        await bot.armorManager?.equipAll?.();
    } catch (error) {
        log(bot, `Could not put on armor: ${error.message}`);
    }

    return true;
}

export async function wait(bot, milliseconds) {
    assertActionOwner(bot);
    /**
     * Waits for the given number of milliseconds.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} milliseconds, the number of milliseconds to wait.
     * @returns {Promise<boolean>} true if the wait was successful, false otherwise.
     * @example
     * await skills.wait(bot, 1000);
     **/
    if (!Number.isFinite(milliseconds) || milliseconds < 0) {
        log(bot, 'Wait duration must be a non-negative finite number.');
        return false;
    }

    // setTimeout is disabled to prevent unawaited code, so this is a safe alternative that enables interrupts
    let timeLeft = milliseconds;
    let startTime = Date.now();
    
    while (timeLeft > 0) {
        if (bot.interrupt_code) return false;
        
        let waitTime = Math.min(2000, timeLeft);
        await new Promise(resolve => setTimeout(resolve, waitTime));
        
        let elapsed = Date.now() - startTime;
        timeLeft = milliseconds - elapsed;
    }
    return true;
}

/**
 * Whether a furnace is still burning after its fuel slot became empty.
 * Mineflayer exposes the fuel slot separately from the current burn-time bar.
 */
export function hasActiveFurnaceFuel(furnace) {
    return typeof furnace?.fuel === 'number' && Number.isFinite(furnace.fuel) && furnace.fuel > 0;
}

/**
 * Wait for smelting output while observing the furnace's progress and burn-time bars.
 * The timeout measures inactivity, not time since the input was inserted.
 */
export async function waitForSmeltingProgress(bot, furnace, num) {
    let total = 0;
    let smelted_item = null;
    let lastProgress = typeof furnace.progress === 'number' && Number.isFinite(furnace.progress)
        ? furnace.progress : null;
    let lastFuel = typeof furnace.fuel === 'number' && Number.isFinite(furnace.fuel)
        ? furnace.fuel : null;
    let lastProgressAt = Date.now();

    while (total < num) {
        await new Promise(resolve => setTimeout(resolve, 500));

        const currentProgress = typeof furnace.progress === 'number' && Number.isFinite(furnace.progress)
            ? furnace.progress : null;
        const currentFuel = typeof furnace.fuel === 'number' && Number.isFinite(furnace.fuel)
            ? furnace.fuel : null;
        if ((currentProgress !== null && currentProgress !== lastProgress) ||
            (currentFuel !== null && currentFuel !== lastFuel)) {
            lastProgressAt = Date.now();
            if (currentProgress !== null) lastProgress = currentProgress;
            if (currentFuel !== null) lastFuel = currentFuel;
        }

        if (furnace.outputItem()) {
            smelted_item = await furnace.takeOutput();
            if (smelted_item) {
                total += smelted_item.count;
                lastProgressAt = Date.now();
            }
        }
        if (Date.now() - lastProgressAt > 30000) {
            break; // no progress, burn-time change or output for 30 seconds
        }
        if (bot.interrupt_code) {
            break;
        }
    }
    return { total, smelted_item };
}

export async function smeltItem(bot, itemName, num=1) {
    assertActionOwner(bot);
    /**
     * Puts 1 coal in furnace and smelts the given item name, waits until the furnace runs out of fuel or input items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item name to smelt. Ores must contain "raw" like raw_iron.
     * @param {number} num, the number of items to smelt. Defaults to 1.
     * @returns {Promise<boolean>} true if the item was smelted, false otherwise. Fail
     * @example
     * await skills.smeltItem(bot, "raw_iron");
     * await skills.smeltItem(bot, "beef");
     **/

    if (!mc.isSmeltable(itemName)) {
        log(bot, `Cannot smelt ${itemName}. Hint: make sure you are smelting the 'raw' item.`);
        return false;
    }

    let placedFurnace = false;
    let furnaceBlock = undefined;
    const furnaceRange = 16;
    furnaceBlock = world.getNearestBlock(bot, 'furnace', furnaceRange);
    if (!furnaceBlock){
        // Try to place furnace
        let hasFurnace = world.getInventoryCounts(bot)['furnace'] > 0;
        if (hasFurnace) {
            const pos = world.getNearestFreeSpace(bot, 1, furnaceRange);
            if (!pos) {
                log(bot, `Could not find a free space to place a furnace for ${itemName}.`);
                return false;
            }
            if (!await placeBlock(bot, 'furnace', pos.x, pos.y, pos.z)) {
                log(bot, `Could not place a furnace for ${itemName}.`);
                return false;
            }
            furnaceBlock = world.getNearestBlock(bot, 'furnace', furnaceRange);
            if (!furnaceBlock) {
                log(bot, `Could not find the furnace placed for ${itemName}.`);
                return false;
            }
            placedFurnace = true;
        }
    }
    if (!furnaceBlock){
        log(bot, `There is no furnace nearby and you have no furnace.`)
        return false;
    }
    if (bot.entity.position.distanceTo(furnaceBlock.position) > 4) {
        if (!await goToNearestBlock(bot, 'furnace', 4, furnaceRange)) {
            log(bot, 'Could not reach the furnace.');
            if (placedFurnace) await collectBlock(bot, 'furnace', 1);
            return false;
        }
    }
    bot.modes.pause('unstuck');
    let furnace;
    try {
        await bot.lookAt(furnaceBlock.position);
        console.log('smelting...');
        furnace = await bot.openFurnace(furnaceBlock);
    // check if the furnace is already smelting something
    let input_item = furnace.inputItem();
    if (input_item && input_item.type !== mc.getItemId(itemName) && input_item.count > 0) {
        // TODO: check if furnace is currently burning fuel. furnace.fuel is always null, I think there is a bug.
        // This only checks if the furnace has an input item, but it may not be smelting it and should be cleared.
        log(bot, `The furnace is currently smelting ${mc.getItemName(input_item.type)}.`);
        return false;
    }
    // check if the bot has enough items to smelt
    let inv_counts = world.getInventoryCounts(bot);
    if (!inv_counts[itemName] || inv_counts[itemName] < num) {
        log(bot, `You do not have enough ${itemName} to smelt.`);
        return false;
    }

    // A furnace can keep burning after the last item leaves its fuel slot.
    if (!furnace.fuelItem() && !hasActiveFurnaceFuel(furnace)) {
        let fuel = mc.getSmeltingFuel(bot);
        if (!fuel) {
            log(bot, `You have no fuel to smelt ${itemName}, you need coal, charcoal, or wood.`);
            return false;
        }
        log(bot, `Using ${fuel.name} as fuel.`);

        const put_fuel = Math.ceil(num / mc.getFuelSmeltOutput(fuel.name));

        if (fuel.count < put_fuel) {
            log(bot, `You don't have enough ${fuel.name} to smelt ${num} ${itemName}; you need ${put_fuel}.`);
            return false;
        }
        await furnace.putFuel(fuel.type, null, put_fuel);
        log(bot, `Added ${put_fuel} ${mc.getItemName(fuel.type)} to furnace fuel.`);
        console.log(`Added ${put_fuel} ${mc.getItemName(fuel.type)} to furnace fuel.`)
    }
    // put the items in the furnace
    await furnace.putInput(mc.getItemId(itemName), null, num);
    const { total, smelted_item } = await waitForSmeltingProgress(bot, furnace, num);
    // take all remaining in input/fuel slots
    if (furnace.inputItem()) {
        await furnace.takeInput();
    }
    if (furnace.fuelItem()) {
        await furnace.takeFuel();
    }

    if (total === 0) {
        log(bot, `Failed to smelt ${itemName}.`);
        return false;
    }
    if (total < num) {
        log(bot, `Only smelted ${total} ${mc.getItemName(smelted_item.type)}.`);
        return false;
    }
    log(bot, `Successfully smelted ${itemName}, got ${total} ${mc.getItemName(smelted_item.type)}.`);
    return true;
    } finally {
        if (furnace) {
            try {
                await bot.closeWindow(furnace);
            } catch (error) {
                log(bot, `Could not close furnace window cleanly: ${error.message}`);
            }
        }
        bot.modes.unpause('unstuck');
        if (placedFurnace) {
            try {
                await collectBlock(bot, 'furnace', 1);
            } catch (error) {
                log(bot, `Could not recover the placed furnace: ${error.message}`);
            }
        }
    }
}

export async function clearNearestFurnace(bot) {
    assertActionOwner(bot);
    /**
     * Clears the nearest furnace of all items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the furnace was cleared, false otherwise.
     * @example
     * await skills.clearNearestFurnace(bot);
     **/
    let furnaceBlock = world.getNearestBlock(bot, 'furnace', 32);
    if (!furnaceBlock) {
        log(bot, `No furnace nearby to clear.`);
        return false;
    }
    if (bot.entity.position.distanceTo(furnaceBlock.position) > 4) {
        if (!await goToNearestBlock(bot, 'furnace', 4, 32)) {
            log(bot, 'Could not reach the furnace.');
            return false;
        }
    }

    console.log('clearing furnace...');
    const furnace = await bot.openFurnace(furnaceBlock);
    try {
        console.log('opened furnace...');
        // take the items out of the furnace
        let smelted_item, input_item, fuel_item;
        if (furnace.outputItem())
            smelted_item = await furnace.takeOutput();
        if (furnace.inputItem())
            input_item = await furnace.takeInput();
        if (furnace.fuelItem())
            fuel_item = await furnace.takeFuel();
        console.log(smelted_item, input_item, fuel_item);
        let smelted_name = smelted_item ? `${smelted_item.count} ${smelted_item.name}` : `0 smelted items`;
        let input_name = input_item ? `${input_item.count} ${input_item.name}` : `0 input items`;
        let fuel_name = fuel_item ? `${fuel_item.count} ${fuel_item.name}` : `0 fuel items`;
        log(bot, `Cleared furnace, received ${smelted_name}, ${input_name}, and ${fuel_name}.`);
        return true;
    } finally {
        try {
            await bot.closeWindow(furnace);
        } catch (error) {
            log(bot, `Could not close furnace window cleanly: ${error.message}`);
        }
    }

}


export async function attackNearest(bot, mobType, kill=true) {
    assertActionOwner(bot);
    /**
     * Attack mob of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} mobType, the type of mob to attack.
     * @param {boolean} kill, whether or not to continue attacking until the mob is dead. Defaults to true.
     * @returns {Promise<boolean>} true if the mob was attacked, false if the mob type was not found.
     * @example
     * await skills.attackNearest(bot, "zombie", true);
     **/
    // Checked before anything is paused: a model that leaves the type out shouldn't turn off a reflex.
    if (typeof mobType !== 'string' || mobType.trim() === '') {
        log(bot, 'Please provide a mob type to attack.');
        return false;
    }
    bot.modes.pause('cowardice');
    if (mobType === 'drowned' || mobType === 'cod' || mobType === 'salmon' || mobType === 'tropical_fish' || mobType === 'squid')
        bot.modes.pause('self_preservation'); // so it can go underwater. TODO: have an drowning mode so we don't turn off all self_preservation
    const mob = world.getNearbyEntities(bot, 24).find(entity => entity.name === mobType);
    if (mob) {
        return await attackEntity(bot, mob, kill);
    }
    log(bot, 'Could not find any '+mobType+' to attack.');
    return false;
}

export async function attackEntity(bot, entity, kill=true) {
    assertActionOwner(bot);
    /**
     * Attack mob of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Entity} entity, the entity to attack.
     * @returns {Promise<boolean>} true if the entity was attacked, false if interrupted
     * @example
     * await skills.attackEntity(bot, entity);
     **/

    let pos = entity.position;
    await equipHighestAttack(bot)

    if (!kill) {
        if (bot.entity.position.distanceTo(pos) > 5) {
            console.log('moving to mob...')
            if (!await goToPosition(bot, pos.x, pos.y, pos.z)) return false;
        }
        console.log('attacking mob...');
        await bot.attack(entity);
        return true;
    }
    else {
        let pvpStopped = false;
        const stopPvp = () => {
            if (pvpStopped) return;
            pvpStopped = true;
            bot.pvp.stop();
        };
        const unregisterCleanup = onActionCleanup(bot, stopPvp);
        try {
            bot.pvp.attack(entity);
            while (true) {
                if (bot.interrupt_code) return false;
                const nearby = world.getNearbyEntities(bot, 24);
                if (nearby.includes(entity)) {
                    await new Promise(resolve => setTimeout(resolve, 100));
                    continue;
                }

                // Visibility can be narrower than Mineflayer's entity registry (fair-play
                // providers do this), and an entity can also move beyond the search radius.
                // A same-ID stand-in is a remembered sighting, not proof of death.
                const stillTracked = Object.values(bot.entities || {}).includes(entity);
                const rememberedStandIn = nearby.some(candidate => candidate !== entity &&
                    entity.id != null && candidate?.id === entity.id);
                if (stillTracked || rememberedStandIn) {
                    log(bot, `Lost sight of ${entity.username || entity.name}; it may still be alive.`);
                    return false;
                }
                break;
            }

            stopPvp();
            log(bot, `Successfully killed ${entity.username || entity.name}.`); // a player by name, not as "player"
            await pickupNearbyItems(bot);
            return true;
        } finally {
            stopPvp();
            unregisterCleanup();
        }
    }
}

export async function defendSelf(bot, range=9) {
    assertActionOwner(bot);
    /**
     * Defend yourself from all nearby hostile mobs until there are no more.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} range, the range to look for mobs. Defaults to 8.
     * @returns {Promise<boolean>} true if the bot found any enemies and has killed them, false if no entities were found.
     * @example
     * await skills.defendSelf(bot);
     * **/
    bot.modes.pause('self_defense');
    bot.modes.pause('cowardice');
    let attacked = false;
    const shouldFight = entity => mc.isHostile(entity) && entity.name !== 'creeper';
    let pvpStopped = false;
    const stopPvp = () => {
        if (pvpStopped) return;
        pvpStopped = true;
        bot.pvp.stop();
    };
    const unregisterPvpCleanup = onActionCleanup(bot, stopPvp);
    try {
        let enemy = world.getNearestEntityWhere(bot, shouldFight, range);
        while (enemy) {
            await equipHighestAttack(bot);
            assertActionOwner(bot);
            if (bot.entity.position.distanceTo(enemy.position) >= 4 && enemy.name !== 'phantom') {
                try {
                    await goToGoal(bot, new pf.goals.GoalFollow(enemy, 3.5));
                } catch (err) {
                    // A target can die while approaching. Action cancellation must not be swallowed.
                    assertActionOwner(bot);
                }
            }
            assertActionOwner(bot);
            if (bot.entity.position.distanceTo(enemy.position) <= 2) {
                try {
                    const retreat = new pf.goals.GoalInvert(new pf.goals.GoalFollow(enemy, 2));
                    await goToGoal(bot, retreat);
                } catch (err) {
                    assertActionOwner(bot);
                }
            }
            assertActionOwner(bot);
            bot.pvp.attack(enemy);
            attacked = true;
            await new Promise(resolve => setTimeout(resolve, 500));
            assertActionOwner(bot);
            enemy = world.getNearestEntityWhere(bot, shouldFight, range);
            if (bot.interrupt_code) return false;
        }
        if (attacked) log(bot, 'Successfully defended self.');
        else log(bot, 'No enemies nearby to defend self from.');
        return attacked;
    } finally {
        stopPvp();
        unregisterPvpCleanup();
    }
}


export async function collectBlockResult(bot, blockType, num=1, exclude=null) {
    assertActionOwner(bot);
    const movements = new pf.Movements(bot);
    movements.dontCreateFlow = true;
    const result = await collectBlocks(bot, blockType, num, {
        find: predicate => world.getNearestBlocksWhere(bot, block => predicate(block) &&
            (!block.position || movements.safeToBreak(block) || block.name === 'obsidian'), 64, 128)
            .filter(block => predicate(block) && (movements.safeToBreak(block) || block.name === 'obsidian')),
        // A plant's drops land where the bot can walk. Digging for them would dig through the farmland and the
        // young crops beside it, so only a solid block's drops may be dug for.
        pickup: target => pickupNearbyItems(bot, target?.boundingBox !== 'empty'),
        afterBreak: () => autoLight(bot),
        liquid: block => useToolOnBlock(bot, 'bucket', block), exclude,
    });
    log(bot, result.text);
    if (result.status === 'ok' || result.status === 'partial') reportSkillProgress(bot, result.text);
    return result;
}

export async function collectBlock(bot, blockType, num=1, exclude=null) {
    assertActionOwner(bot);
    /**
     * Collect nearby blocks with the correct tool and pick up their drops.
     * @param {MinecraftBot} bot, reference to the Minecraft bot.
     * @param {string} blockType, block type to collect.
     * @param {number} num, number of blocks to collect. Defaults to 1.
     * @param {list} exclude, optional positions to exclude.
     * @returns {Promise<boolean>} true when at least partial progress was made.
     * @example
     * await skills.collectBlock(bot, "oak_log", 3);
     **/
    const result = await collectBlockResult(bot, blockType, num, exclude);
    return result.status === 'ok' || result.status === 'partial';
}


// The goal for fetching a dropped item: be close enough to pick it up, not in the item's own cell.
//
// A player picks an item up from about a block away. The pickup box is the player's own, one block wider on
// each side and half a block taller and deeper. So any cell in the 3 by 3 columns round the item will do, at
// the item's own height or one block below it: one below covers an item at rest on the lip of the hole its ore
// left. One block above it will not do, since the box reaches only half a block under the feet, so an item in
// a pit beside the bot still means stepping down into the pit.
//
// GoalFollow keeps track of the item if it slides, and plans again once it has moved more than a block.
class GoalPickUp extends pf.goals.GoalFollow {
    constructor(item, previousApproach) {
        super(item, 1);
        this.previousApproach = previousApproach;
    }

    isEnd(node) {
        // Once an approach stalls, try a different column around the drop.
        if (node.x === this.previousApproach?.x && node.z === this.previousApproach?.z) return false;
        const below = this.y - node.y; // how far the bot's feet are under the item's cell
        return Math.abs(this.x - node.x) <= 1 && Math.abs(this.z - node.z) <= 1 && (below === 0 || below === 1);
    }
}

// Walks the last half step to an item the bot stands next to but can't quite reach.
//
// "Next to" is counted in whole cells, but neither the bot nor the item has to be in the middle of its cell. An
// item that slid to the back of a notch in a wall can sit just out of reach of a bot stopped at the near edge of
// the cell beside it. A player walks on into the wall; so does the bot, for a moment, looking at the item.
// It sneaks while it does, which keeps it from stepping off an edge, and a wall simply stops it.
async function stepToward(bot, item, maxMs = 800) {
    await bot.lookAt(item.position.offset(0, 0.1, 0), true);
    bot.setControlState('sneak', true);
    bot.setControlState('forward', true);
    try {
        const until = Date.now() + maxMs;
        while (Date.now() < until && bot.entities[item.id] && !bot.interrupt_code) {
            const dx = item.position.x - bot.entity.position.x, dz = item.position.z - bot.entity.position.z;
            if (dx * dx + dz * dz < 0.25) break; // on top of it: nowhere further to go
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    } finally {
        bot.setControlState('forward', false);
        bot.setControlState('sneak', false);
    }
}

export async function pickupNearbyItems(bot, allowDig=false) {
    assertActionOwner(bot);
    /**
     * Pick up nearby dropped items with bounded navigation and cancellation.
     * @param {MinecraftBot} bot, reference to the Minecraft bot.
     * @param {boolean} allowDig, allow digging or placing blocks to reach an item that walking can't get close to. Defaults to false.
     * @returns {Promise<boolean>} whether any item pickup was attempted.
     * @example
     * await skills.pickupNearbyItems(bot);
     **/
    // Every attempt goes through goToGoal's non-destructive-first search. The
    // second attempt may dig only when the caller allows it and the fresh safe
    // A* search definitively returns noPath; timeouts and missing search APIs
    // stay on the no-dig/no-scaffold profile. Scaffolding is never needed here.
    let pickedUp = 0;
    const targeted = new Set();
    const collectedByBot = new Set();
    const counted = new Set();
    const onCollect = (collector, collected) => {
        if (collector?.username === bot.username && targeted.has(collected?.id)) {
            collectedByBot.add(collected.id);
        }
    };
    const canObserveCollections = typeof bot.on === 'function';
    if (canObserveCollections) bot.on('playerCollect', onCollect);
    try {
        // The block update can arrive before the drop entity; do not leave immediately.
        await new Promise(resolve => setTimeout(resolve, 350));
        const deadline = Date.now() + 7000;
        const attempts = new Map();
        const approaches = new Map();
        while (Date.now() < deadline && !bot.interrupt_code) {
            assertActionOwner(bot);
            const nearest = world.getNearestEntityWhere(bot, entity => entity.name === 'item' &&
                (attempts.get(entity.id) || 0) < 2, 8);
            if (!nearest) break;
            const tries = attempts.get(nearest.id) || 0;
            attempts.set(nearest.id, tries + 1);
            targeted.add(nearest.id);
            try {
                await goToGoal(
                    bot,
                    new GoalPickUp(nearest, approaches.get(nearest.id)),
                    {
                        allowDigging: tries > 0 && allowDig,
                        allowScaffolding: false,
                        allowBoundedHandDigging: tries > 0 && allowDig,
                        // Keep both A* searches short enough that the pickup
                        // action's overall deadline remains meaningful.
                        pathfindTimeoutMs: 750,
                        navigationTimeoutMs: 3000,
                    }
                );
                await new Promise(resolve => setTimeout(resolve, 400));
                if (bot.entities[nearest.id]) {
                    approaches.set(nearest.id, bot.entity.position.floored());
                    await stepToward(bot, nearest);
                    await new Promise(resolve => setTimeout(resolve, 250));
                }
                // Entity disappearance alone is not proof of pickup: it may have despawned
                // or another player may have collected it. Count only this bot's collect event.
                if (collectedByBot.has(nearest.id) && !counted.has(nearest.id)) {
                    counted.add(nearest.id);
                    pickedUp++;
                }
            } catch (error) {
                if (bot.interrupt_code) break;
            }
        }
    } finally {
        if (canObserveCollections) bot.off?.('playerCollect', onCollect);
    }
    if (pickedUp > 0 && !bot.interrupt_code) {
        log(bot, `Picked up ${pickedUp} item entities.`);
        return true;
    }
    log(bot, bot.interrupt_code ? 'Item collection was interrupted.' : 'No items were picked up.');
    return false;
}


export async function breakBlockAt(bot, x, y, z, validateBlock = null) {
    assertActionOwner(bot);
    /**
     * Break the block at the given position. Will use the bot's equipped item.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate of the block to break.
     * @param {number} y, the y coordinate of the block to break.
     * @param {number} z, the z coordinate of the block to break.
     * @returns {Promise<boolean>} true if the block was broken, false otherwise.
     * @example
     * let position = world.getPosition(bot);
     * await skills.breakBlockAt(bot, position.x, position.y - 1, position.z);
     **/
    if (x == null || y == null || z == null) throw new Error('Invalid position to break block at.');
    let block = bot.blockAt(new Vec3(x, y, z));
    if (!block) return false;
    if (block.name !== 'air' && block.name !== 'water' && block.name !== 'lava') {
        if (validateBlock && !validateBlock(block)) return false;
        if (bot.modes.isOn('cheat')) {
            if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
            let msg = '/setblock ' + Math.floor(x) + ' ' + Math.floor(y) + ' ' + Math.floor(z) + ' air';
            block = bot.blockAt(new Vec3(x, y, z));
            if (!block || block.name === 'air' ||
                (validateBlock && !validateBlock(block))) return false;
            bot.chat(msg);
            log(bot, `Used /setblock to break block at ${x}, ${y}, ${z}.`);
            return true;
        }

        if (bot.entity.position.distanceTo(block.position) > 4.5) {
            let pos = block.position;
            await goToGoal(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4), {
                allowScaffolding: false,
            });
        }
        if (bot.game.gameMode !== 'creative') {
            await bot.tool.equipForBlock(block);
            assertActionOwner(bot);
            block = bot.blockAt(new Vec3(x, y, z));
            if (!block || block.name === 'air' ||
                (validateBlock && !validateBlock(block))) return false;
            const itemId = bot.heldItem ? bot.heldItem.type : null
            if (!block.canHarvest(itemId)) {
                log(bot, `Don't have right tools to break ${block.name}.`);
                return false;
            }
        }
        if (validateBlock) {
            block = bot.blockAt(new Vec3(x, y, z));
            if (!block || block.name === 'air' ||
                !validateBlock(block)) return false;
        }
        reportSkillProgress(bot, `Digging ${block.name} at ${block.position}.`);
        await bot.dig(block, true);
        reportSkillProgress(bot, `Broke ${block.name} at ${block.position}.`);
        log(bot, `Broke ${block.name} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
    }
    else {
        log(bot, `Skipping block at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)} because it is ${block.name}.`);
        return false;
    }
    return true;
}


export function placementMatches(actual, expected) {
    if (actual === expected) return true;
    if (actual === 'grass_block' && expected === 'dirt') return true;
    if (actual === 'wall_torch' && expected === 'torch') return true;
    // Wall-mounted blocks commonly use a distinct block ID while retaining the
    // inventory item name (oak_wall_sign -> oak_sign, soul_wall_torch -> soul_torch).
    return typeof actual === 'string' && actual.includes('_wall_') &&
        actual.replace('_wall_', '_') === expected;
}

export async function placeBlock(bot, blockType, x, y, z, placeOn='bottom', dontCheat=false, desiredProperties = {}) {
    assertActionOwner(bot);
    /**
     * Place the given block type at the given position. It will build off from any adjacent blocks. Will fail if there is a block in the way or nothing to build off of.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to place, which can be a block or item name.
     * @param {number} x, the x coordinate of the block to place.
     * @param {number} y, the y coordinate of the block to place.
     * @param {number} z, the z coordinate of the block to place.
     * @param {string} placeOn, the preferred side of the block to place on. Can be 'top', 'bottom', 'north', 'south', 'east', 'west', or 'side'. Defaults to bottom. Will place on first available side if not possible.
     * @param {boolean} dontCheat, overrides cheat mode to place the block normally. Defaults to false.
     * @returns {Promise<boolean>} true if the block was placed, false otherwise.
     * @example
     * let p = world.getPosition(bot);
     * await skills.placeBlock(bot, "oak_log", p.x + 2, p.y, p.x);
     * await skills.placeBlock(bot, "torch", p.x + 1, p.y, p.x, 'side');
     **/
    blockType = mc.placedBlockName(blockType);
    const target_dest = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));

    if (mc.isAir(blockType)) {
        log(bot, `Placing air (removing block) at ${target_dest}.`);
        return await breakBlockAt(bot, x, y, z);
    }

    if (bot.modes.isOn('cheat') && !dontCheat) {
        if (bot.restrict_to_inventory) {
            let block = bot.inventory.findInventoryItem(mc.placingItemName(blockType));
            if (!block) {
                log(bot, `Cannot place ${blockType}, you are restricted to your current inventory.`);
                return false;
            }
        }

        // invert the facing direction
        let face = placeOn === 'north' ? 'south' : placeOn === 'south' ? 'north' : placeOn === 'east' ? 'west' : 'east';
        if (blockType.includes('torch') && placeOn !== 'bottom') {
            // insert wall_ before torch
            blockType = blockType.replace('torch', 'wall_torch');
            if (placeOn !== 'side' && placeOn !== 'top') {
                blockType += `[facing=${face}]`;
            }
        }
        if (blockType.includes('button') || blockType === 'lever') {
            if (placeOn === 'top') {
                blockType += `[face=ceiling]`;
            }
            else if (placeOn === 'bottom') {
                blockType += `[face=floor]`;
            }
            else {
                blockType += `[facing=${face}]`;
            }
        }
        if (blockType === 'ladder' || blockType === 'repeater' || blockType === 'comparator') {
            blockType += `[facing=${face}]`;
        }
        if (blockType.includes('stairs')) {
            blockType += `[facing=${face}]`;
        }
        if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
        let msg = '/setblock ' + Math.floor(x) + ' ' + Math.floor(y) + ' ' + Math.floor(z) + ' ' + blockType;
        bot.chat(msg);
        if (blockType.endsWith('_door')) {
            if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
            bot.chat('/setblock ' + Math.floor(x) + ' ' + Math.floor(y+1) + ' ' + Math.floor(z) + ' ' + blockType + '[half=upper]');
        }
        if (blockType.endsWith('_bed')) {
            if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
            bot.chat('/setblock ' + Math.floor(x) + ' ' + Math.floor(y) + ' ' + Math.floor(z-1) + ' ' + blockType + '[part=head]');
        }
        log(bot, `Used /setblock to place ${blockType} at ${target_dest}.`);
        return true;
    }

    const targetBlock = bot.blockAt(target_dest);
    if (!targetBlock) {
        log(bot, `Cannot place ${blockType} at ${target_dest}: area is not loaded.`);
        return false;
    }
    // Placement describes the desired world state. An existing matching block
    // satisfies it without another item, click, or model recovery attempt.
    if (placementMatches(targetBlock.name, blockType)) {
        log(bot, `${blockType} is already in place at ${target_dest}. No placement needed.`);
        return true;
    }

    const item_name = mc.placingItemName(blockType);
    let block_item = bot.inventory.findInventoryItem(item_name);
    if (!block_item && bot.game.gameMode === 'creative' && !bot.restrict_to_inventory) {
        await bot.creative.setInventorySlot(36, mc.makeItem(item_name, 1)); // 36 is first hotbar slot
        block_item = bot.inventory.findInventoryItem(item_name);
    }
    if (!block_item) {
        log(bot, `Don't have any ${item_name} to place.`);
        return false;
    }

    const empty_blocks = REPLACEABLE_PLACEMENT_BLOCKS;
    if (!empty_blocks.includes(targetBlock.name)) {
        log(bot, `${targetBlock.name} in the way at ${targetBlock.position}.`);
        const removed = await breakBlockAt(bot, x, y, z);
        if (!removed) {
            log(bot, `Cannot place ${blockType} at ${targetBlock.position}: block in the way.`);
            return false;
        }
        await new Promise(resolve => setTimeout(resolve, 200)); // wait for block to break
    }
    // get the buildoffblock and facevec based on whichever adjacent block is not empty
    let buildOffBlock = null;
    let faceVec = null;
    const dir_map = {
        'top': Vec3(0, 1, 0),
        'bottom': Vec3(0, -1, 0),
        'north': Vec3(0, 0, -1),
        'south': Vec3(0, 0, 1),
        'east': Vec3(1, 0, 0),
        'west': Vec3(-1, 0, 0),
    }
    let dirs = [];
    if (placeOn === 'side') {
        dirs.push(dir_map['north'], dir_map['south'], dir_map['east'], dir_map['west']);
    }
    else if (dir_map[placeOn] !== undefined) {
        dirs.push(dir_map[placeOn]);
    }
    else {
        dirs.push(dir_map['bottom']);
        log(bot, `Unknown placeOn value "${placeOn}". Defaulting to bottom.`);
    }
    dirs.push(...Object.values(dir_map).filter(d => !dirs.includes(d)));
    // Horizontal faces can produce either stair half using the requested click position.
    // A floor support produces a bottom stair; a ceiling support produces a top stair.
    // Keep vertical supports only when their resulting half matches the request.
    if (blockType.endsWith('_stairs') && desiredProperties?.half) {
        const verticalSupportY = desiredProperties.half === 'bottom' ? -1
            : desiredProperties.half === 'top' ? 1 : null;
        dirs = dirs.filter(d => d.y === 0 || d.y === verticalSupportY);
    }
    if (item_name.endsWith('torch')) dirs = dirs.filter(d => d.y !== 1);

    // Prefer a plain support block; clicking an interactive block uses it unless the bot sneaks.
    let clickableSide = null;
    for (let d of dirs) {
        const block = bot.blockAt(target_dest.plus(d));
        if (!block || empty_blocks.includes(block.name)) continue;
        const side = { buildOffBlock: block, faceVec: new Vec3(-d.x, -d.y, -d.z) };
        if (!mc.actsWhenClicked(block.name)) {
            ({ buildOffBlock, faceVec } = side);
            break;
        }
        clickableSide ??= side;
    }
    if (!buildOffBlock && clickableSide) ({ buildOffBlock, faceVec } = clickableSide);
    if (!buildOffBlock) {
        log(bot, `Cannot place ${blockType} at ${targetBlock.position}: nothing to place on.`);
        return false;
    }

    const pos = bot.entity.position;
    const pos_above = pos.plus(Vec3(0,1,0));
    const dont_move_for = ['torch', 'redstone_torch', 'redstone', 'lever', 'button', 'rail', 'detector_rail', 
        'powered_rail', 'activator_rail', 'tripwire_hook', 'tripwire', 'water_bucket', 'string'];
    if (!dont_move_for.includes(item_name) && (pos.distanceTo(targetBlock.position) < 1.1 || pos_above.distanceTo(targetBlock.position) < 1.1)) {
        // too close
        const goal = new pf.goals.GoalNear(targetBlock.position.x, targetBlock.position.y, targetBlock.position.z, 2);
        const invertedGoal = new pf.goals.GoalInvert(goal);
        // This is a short reposition, not a terrain-editing task. Use shared navigation
        // while forbidding digging, scaffolding and door toggles.
        try {
            const steppedBack = await goToGoal(bot, invertedGoal, {
                allowDigging: false,
                allowScaffolding: false,
                allowDoorInteraction: false,
            });
            assertActionOwner(bot);
            if (!steppedBack) return false;
        } catch (err) {
            assertActionOwner(bot);
            log(bot, `Cannot place ${blockType} at ${targetBlock.position}: could not step back from the spot (${err.message}).`);
            return false;
        }
    }
    if (bot.entity.position.distanceTo(targetBlock.position) > 4.5) {
        // too far
        const pos = targetBlock.position;
        await goToGoal(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4));
    }

    // will throw error if an entity is in the way, and sometimes even if the block was placed
    try {
        if (item_name.includes('bucket')) {
            reportSkillProgress(bot, `Placing ${blockType} at ${target_dest}.`);
            const used = await useToolOnBlock(bot, item_name, buildOffBlock);
            if (!used) return false;
            log(bot, `Used ${item_name} to place ${blockType} at ${target_dest}.`);
            // placeBlockAt verifies the resulting block state after this action reports
            // success. Bucket placement must return true here rather than fall through
            // with undefined (which used to turn a successful water/lava placement into
            // a failed tool result).
            return true;
        }
        else {
            reportSkillProgress(bot, `Preparing to place ${blockType} at ${target_dest}.`);
            await bot.equip(block_item, 'hand');
            if (blockType.endsWith('_stairs') && (desiredProperties?.facing || desiredProperties?.half)) {
                // Mineflayer 4.39.0 lookAt convention: 0 faces north; PI faces south.
                const yawByFacing = {
                    north: 0,
                    east: -Math.PI / 2,
                    south: Math.PI,
                    west: Math.PI / 2,
                };
                const yaw = desiredProperties.facing ? yawByFacing[desiredProperties.facing] : undefined;
                const placeWithOptions = bot._placeBlockWithOptions || bot._genericPlace;
                if ((desiredProperties.facing && yaw === undefined) || typeof placeWithOptions !== 'function') {
                    throw new Error('Stateful stair placement is unavailable on this Mineflayer bot.');
                }

                // Facing is explicit only when supplied. For half-only requests, Mineflayer
                // must look at the half-offset point on the selected horizontal support face.
                if (desiredProperties.facing) {
                    await bot.look(yaw, 0, false);
                    assertActionOwner(bot);
                }
                const wasSneaking = Boolean(bot.getControlState?.('sneak'));
                const sneakForSupport = !wasSneaking && mc.actsWhenClicked(buildOffBlock.name);
                let sneakRestored = false;
                const restoreSneak = () => {
                    if (!sneakForSupport || sneakRestored) return;
                    sneakRestored = true;
                    try {
                        bot.setControlState('sneak', false);
                    } catch (error) {
                        if (!actionContext(bot)?.signal.aborted) throw error;
                    }
                };
                const unregisterSneakCleanup = sneakForSupport ? onActionCleanup(bot, restoreSneak) : () => {};
                try {
                    if (sneakForSupport) {
                        bot.setControlState('sneak', true);
                        if (bot.waitForTicks) await bot.waitForTicks(1);
                        else await new Promise(resolve => setTimeout(resolve, 50));
                        assertActionOwner(bot);
                    }
                    reportSkillProgress(bot, `Placing ${blockType} at ${target_dest}.`);
                    await placeWithOptions.call(bot, buildOffBlock, faceVec, {
                        forceLook: desiredProperties.facing ? 'ignore' : true,
                        half: desiredProperties.half,
                    });
                    reportSkillProgress(bot, `Placed ${blockType} at ${target_dest}.`);
                } finally {
                    restoreSneak();
                    unregisterSneakCleanup();
                }
                log(bot, `Placed ${blockType} at ${target_dest}.`);
                await new Promise(resolve => setTimeout(resolve, 200));
                return true;
            }

            await bot.lookAt(buildOffBlock.position.offset(0.5, 0.5, 0.5));
            const wasSneaking = Boolean(bot.getControlState?.('sneak'));
            const sneak = !wasSneaking && mc.actsWhenClicked(buildOffBlock.name);
            let sneakRestored = false;
            const restoreSneak = () => {
                if (!sneak || sneakRestored) return;
                sneakRestored = true;
                try {
                    bot.setControlState('sneak', false);
                } catch (error) {
                    // The action cleanup already released the key outside the aborted context.
                    if (!actionContext(bot)?.signal.aborted) throw error;
                }
            };
            const unregisterSneakCleanup = sneak ? onActionCleanup(bot, restoreSneak) : () => {};
            try {
                if (sneak) {
                    bot.setControlState('sneak', true);
                    if (bot.waitForTicks) await bot.waitForTicks(1);
                    else await new Promise(resolve => setTimeout(resolve, 50));
                    assertActionOwner(bot);
                }
                reportSkillProgress(bot, `Placing ${blockType} at ${target_dest}.`);
                await bot.placeBlock(buildOffBlock, faceVec);
                reportSkillProgress(bot, `Placed ${blockType} at ${target_dest}.`);
            } finally {
                restoreSneak();
                unregisterSneakCleanup();
            }
            log(bot, `Placed ${blockType} at ${target_dest}.`);
            await new Promise(resolve => setTimeout(resolve, 200));
            return true;
        }
    } catch (err) {
        assertActionOwner(bot);
        if (placementMatches(bot.blockAt(target_dest)?.name, blockType)) {
            reportSkillProgress(bot, `Placed ${blockType} at ${target_dest}.`);
            log(bot, `Confirmed ${blockType} at ${target_dest} after placement feedback: ${err.message}.`);
            return true;
        }
        log(bot, `Failed to place ${blockType} at ${target_dest}: ${err.message}`);
        return false;
    }
}

export async function equip(bot, itemName) {
    assertActionOwner(bot);
    /**
     * Equip the given item to the proper body part, like tools or armor.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to equip.
     * @returns {Promise<boolean>} true if the item was equipped, false otherwise.
     * @example
     * await skills.equip(bot, "iron_pickaxe");
     **/
    if (itemName === 'hand') {
        await bot.unequip('hand');
        log(bot, `Unequipped hand.`);
        return true;
    }
    let item = bot.inventory.slots.find(slot => slot && slot.name === itemName);
    if (!item) {
        if (bot.game.gameMode === "creative") {
            await bot.creative.setInventorySlot(36, mc.makeItem(itemName, 1));
            item = bot.inventory.findInventoryItem(itemName);
        }
        else {
            log(bot, `You do not have any ${itemName} to equip.`);
            return false;
        }
    }
    if (itemName.includes('leggings')) {
        await bot.equip(item, 'legs');
    }
    else if (itemName.includes('boots')) {
        await bot.equip(item, 'feet');
    }
    else if (itemName.includes('helmet')) {
        await bot.equip(item, 'head');
    }
    else if (itemName.includes('chestplate') || itemName.includes('elytra')) {
        await bot.equip(item, 'torso');
    }
    else if (itemName.includes('shield')) {
        await bot.equip(item, 'off-hand');
    }
    else {
        await bot.equip(item, 'hand');
    }
    log(bot, `Equipped ${itemName}.`);
    return true;
}

const armorDestinations = ['head', 'torso', 'legs', 'feet'];

export function findInventoryOrEquipmentItem(bot, itemName) {
    const inventoryItem = bot.inventory.findInventoryItem(itemName);
    if (inventoryItem) return { item: inventoryItem, equipmentDestination: null };

    const equipmentDestinations = [...armorDestinations];
    if (!bot.supportFeature('doesntHaveOffHandSlot')) equipmentDestinations.push('off-hand');
    for (const equipmentDestination of equipmentDestinations) {
        const slot = bot.getEquipmentDestSlot(equipmentDestination);
        const item = bot.inventory.slots[slot];
        if (item && item.name === itemName) return { item, equipmentDestination };
    }
    return { item: null, equipmentDestination: null };
}

export async function discard(bot, itemName, num=-1) {
    assertActionOwner(bot);
    /**
     * Discard the given item.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to discard.
     * @param {number} num, the number of items to discard. Defaults to -1, which discards all items.
     * @returns {Promise<boolean>} true if the item was discarded, false otherwise.
     * @example
     * await skills.discard(bot, "oak_log");
     **/
    if (typeof itemName !== 'string' || itemName.trim().length === 0 ||
        !(num === -1 || (Number.isSafeInteger(num) && num > 0))) {
        log(bot, 'Discard amount must be a positive whole number or -1 to discard all.');
        return false;
    }

    let discarded = 0;
    while (true) {
        const { item } = findInventoryOrEquipmentItem(bot, itemName);
        if (!item) {
            break;
        }
        let to_discard = num === -1 ? item.count : Math.min(num - discarded, item.count);
        await bot.transfer({
            window: bot.inventory,
            itemType: item.type,
            metadata: item.metadata,
            nbt: item.nbt,
            count: to_discard,
            sourceStart: item.slot,
            sourceEnd: item.slot + 1,
            destStart: -999
        });
        discarded += to_discard;
        if (num !== -1 && discarded >= num) {
            break;
        }
    }
    if (discarded === 0) {
        log(bot, `You do not have any ${itemName} to discard.`);
        return false;
    }
    log(bot, `Discarded ${discarded} ${itemName}.`);
    return true;
}

// The containers the chest skills use: chests, trapped chests and barrels all hold 27 stacks and open the same
// way. Only chests were searched for, so a bot standing by a barrel said there was no chest nearby.
const CHEST_BLOCKS = ['chest', 'trapped_chest', 'barrel'];
function nearestChest(bot) {
    return world.getNearestBlocks(bot, CHEST_BLOCKS, 32, 1)[0] ?? null;
}

function isValidContainerRequest(itemName, num) {
    return typeof itemName === 'string' && itemName.trim().length > 0
        && (num === -1 || (Number.isSafeInteger(num) && num > 0));
}

export async function putInChest(bot, itemName, num=-1) {
    assertActionOwner(bot);
    /**
     * Put the given item in the nearest chest or barrel.
     * @param {MinecraftBot} bot
     * @param {string} itemName
     * @param {number} num Positive whole number, or -1 to put all.
     * @returns {Promise<boolean>}
     **/
    if (!isValidContainerRequest(itemName, num)) {
        log(bot, 'Item name must be non-empty and amount must be a positive whole number or -1 for all.');
        return false;
    }
    const chest = nearestChest(bot);
    if (!chest) {
        log(bot, 'Could not find a chest or barrel nearby.');
        return false;
    }
    const item = bot.inventory.findInventoryItem(itemName);
    if (!item) {
        log(bot, `You do not have any ${itemName} to put in the chest.`);
        return false;
    }
    const toPut = num === -1 ? item.count : Math.min(num, item.count);
    if (toPut <= 0) return false;
    if (!await goToPosition(bot, chest.position.x, chest.position.y, chest.position.z, 2)) {
        log(bot, 'Could not reach the chest.');
        return false;
    }
    const container = await bot.openContainer(chest);
    try {
        await container.deposit(item.type, null, toPut);
    } finally {
        await container.close();
    }
    log(bot, `Successfully put ${toPut} ${itemName} in the chest.`);
    return true;
}


export async function takeFromChest(bot, itemName, num=-1) {
    assertActionOwner(bot);
    /**
     * Take the given item from the nearest chest or barrel, potentially from multiple slots.
     * @param {MinecraftBot} bot
     * @param {string} itemName
     * @param {number} num Positive whole number, or -1 to take all.
     * @returns {Promise<boolean>}
     **/
    if (!isValidContainerRequest(itemName, num)) {
        log(bot, 'Item name must be non-empty and amount must be a positive whole number or -1 for all.');
        return false;
    }
    const chest = nearestChest(bot);
    if (!chest) {
        log(bot, 'Could not find a chest or barrel nearby.');
        return false;
    }
    if (!await goToPosition(bot, chest.position.x, chest.position.y, chest.position.z, 2)) {
        log(bot, 'Could not reach the chest.');
        return false;
    }
    const container = await bot.openContainer(chest);
    try {
        const matchingItems = container.containerItems().filter(item => item.name === itemName);
        if (matchingItems.length === 0) {
            log(bot, `Could not find any ${itemName} in the chest.`);
            return false;
        }
        const totalAvailable = matchingItems.reduce((sum, item) => sum + item.count, 0);
        let remaining = num === -1 ? totalAvailable : Math.min(num, totalAvailable);
        let totalTaken = 0;
        for (const item of matchingItems) {
            if (remaining <= 0) break;
            const toTake = Math.min(remaining, item.count);
            await container.withdraw(item.type, null, toTake);
            totalTaken += toTake;
            remaining -= toTake;
        }
        log(bot, `Successfully took ${totalTaken} ${itemName} from the chest.`);
        return totalTaken > 0;
    } finally {
        await container.close();
    }
}


export async function viewChest(bot) {
    assertActionOwner(bot);
    /**
     * View the contents of the nearest chest or barrel.
     * @param {MinecraftBot} bot
     * @returns {Promise<boolean>}
     **/
    const chest = nearestChest(bot);
    if (!chest) {
        log(bot, 'Could not find a chest or barrel nearby.');
        return false;
    }
    if (!await goToPosition(bot, chest.position.x, chest.position.y, chest.position.z, 2)) {
        log(bot, 'Could not reach the chest.');
        return false;
    }
    const container = await bot.openContainer(chest);
    try {
        const items = container.containerItems();
        if (items.length === 0) {
            log(bot, 'The chest is empty.');
        } else {
            log(bot, 'The chest contains:');
            for (const item of items) log(bot, `${item.count} ${item.name}`);
        }
        return true;
    } finally {
        await container.close();
    }
}


export async function consume(bot, itemName="") {
    assertActionOwner(bot);
    /**
     * Eat/drink the given item.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item to eat/drink.
     * @returns {Promise<boolean>} true if the item was eaten, false otherwise.
     * @example
     * await skills.eat(bot, "apple");
     **/
    let item, name;
    if (itemName) {
        item = bot.inventory.findInventoryItem(itemName);
        name = itemName;
    }
    if (!item) {
        log(bot, `You do not have any ${name} to eat.`);
        return false;
    }
    await bot.equip(item, 'hand');
    await bot.consume();
    log(bot, `Consumed ${item.name}.`);
    return true;
}


// A tossed stack carries a couple of blocks before it lands. Standing 2-3.5 blocks from the player
// drops it at their feet; the old code backed away until the player was 5 blocks off, so the stack
// landed short of a player who stayed still.
const GIVE_STAND_MIN = 1.5;
const GIVE_STAND_TARGET = 2.5;
const GIVE_STAND_MAX = 3.5;
const GIVE_BACKOFF_TARGET = 2;
const GIVE_COLLECT_TIMEOUT_MS = 10000;
const GIVE_POLL_MS = 100;

// A player on a pillar needs more room: thrown from right below them the stack sails over the top.
// Backing off to the normal 2.5-block toss distance drops it onto the pillar instead.
const GIVE_ELEVATED_MIN = 2.2;

export function giveStandingPlan(distance, { elevated = false } = {}) {
    const min = elevated ? GIVE_ELEVATED_MIN : GIVE_STAND_MIN;
    if (distance < min) return { action: 'backoff', distance: elevated ? GIVE_STAND_TARGET : GIVE_BACKOFF_TARGET };
    if (distance > GIVE_STAND_MAX) return { action: 'approach', distance: GIVE_STAND_TARGET };
    return { action: 'toss', distance };
}

// A GoalFollow on the player measures 3D distance, so it is already "satisfied" when the player is
// two blocks above the bot. Walk to a point the same distance away horizontally instead.
async function backOffHorizontally(bot, player, distance) {
    const dx = bot.entity.position.x - player.position.x;
    const dz = bot.entity.position.z - player.position.z;
    const length = Math.hypot(dx, dz);
    const ux = length > 0.001 ? dx / length : 1;
    const uz = length > 0.001 ? dz / length : 0;
    await goToPosition(bot, player.position.x + ux * distance, bot.entity.position.y,
        player.position.z + uz * distance, 0.25);
}

export function findPlayerName(bot, username) {
    const wanted = String(username ?? '').toLowerCase();
    if (!wanted) return null;
    return Object.keys(bot.players ?? {}).find(name => name.toLowerCase() === wanted) ?? null;
}

function findPlayerEntity(bot, username) {
    return world.getPlayerEntity(bot, username);
}

function inventoryCount(bot, itemName) {
    return bot.inventory.items()
        .filter(item => item.name === itemName)
        .reduce((total, item) => total + item.count, 0);
}

export async function giveToPlayer(bot, itemType, username, num=1, options={}) {
    assertActionOwner(bot);
    /**
     * Give one of the specified item to the specified player
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemType, the name of the item to give.
     * @param {string} username, the username of the player to give the item to.
     * @param {number} num, the number of items to give. Defaults to 1.
     * @returns {Promise<boolean>} true if the item was given, false otherwise.
     * @example
     * await skills.giveToPlayer(bot, "oak_log", "player1");
     **/
    const timeoutMs = options.collectTimeoutMs ?? GIVE_COLLECT_TIMEOUT_MS;
    const pollMs = options.pollMs ?? GIVE_POLL_MS;
    if (String(bot.username).toLowerCase() === String(username).toLowerCase()) {
        log(bot, `You cannot give items to yourself.`);
        return false;
    }
    let player = findPlayerEntity(bot, username);
    if (!player) {
        log(bot, `Could not find ${username}.`);
        return false;
    }
    const available = inventoryCount(bot, itemType);
    if (available === 0) {
        log(bot, `You do not have any ${itemType} to give ${username}.`);
        return false;
    }
    const requested = num === -1 ? available : Math.min(num, available);
    if (num !== -1 && requested < num) {
        log(bot, `You only have ${available} ${itemType}; giving ${requested}.`);
    }

    // Measure the gap horizontally: a player two blocks up a pillar is only 1 block away in 3D when
    // the bot is at their feet, and a 1-block throw carries the stack right over the pillar.
    // Recheck once after moving: a 3D GoalFollow can stop short of the horizontal toss distance
    // when the player is above the bot.
    for (let attempt = 0; attempt < 2; attempt++) {
        const current = findPlayerEntity(bot, username) ?? player;
        const horizontal = Math.hypot(bot.entity.position.x - current.position.x,
            bot.entity.position.z - current.position.z);
        const elevated = current.position.y > bot.entity.position.y + 1.2;
        const plan = giveStandingPlan(horizontal, { elevated });
        if (plan.action === 'toss') break;
        if (elevated) await backOffHorizontally(bot, current, plan.distance);
        else if (plan.action === 'approach') await goToPlayer(bot, username, plan.distance);
        else await moveAwayFromEntity(bot, current, plan.distance);
    }
    player = findPlayerEntity(bot, username) ?? player;

    // Aim at the player's eyes rather than their feet, so the arc still reaches them when they
    // stand on a block or a pillar.
    const eyeHeight = player.eyeHeight ?? Math.min(player.height ?? 1.62, 1.62);
    await bot.lookAt(player.position.offset(0, eyeHeight, 0));

    // Watch for our own stacks landing, and for the target player picking them up. Both listeners
    // go on before the toss: the drop can land and be collected before discard() has even returned.
    const origin = bot.entity.position.clone();
    const known = new Set();
    for (const entity of Object.values(bot.entities ?? {})) {
        if (entity?.name === 'item') known.add(entity.id);
    }
    const dropped = new Map(); // item entity id -> stack size
    const pending = new Set(); // spawned near us, item metadata not seen yet
    const dropCount = entity => {
        // entitySpawn arrives before the item metadata packet, and getDroppedItem() throws while
        // the stack is still missing. Treat that as "wait for itemDrop" rather than crashing the bot.
        try {
            const item = typeof entity?.getDroppedItem === 'function' ? entity.getDroppedItem() : null;
            return item?.name === itemType ? (item.count ?? 1) : 0;
        }
        catch {
            return 0;
        }
    };
    const trackDrop = entity => {
        if (!entity || entity.name !== 'item' || entity.id == null) return;
        if (known.has(entity.id) || dropped.has(entity.id)) return;
        if (entity.position && entity.position.distanceTo(origin) > 4) return;
        const count = dropCount(entity);
        if (count > 0) {
            dropped.set(entity.id, count);
            pending.delete(entity.id);
        }
        else {
            pending.add(entity.id);
        }
    };
    let received = 0;
    const onCollect = (collector, collected) => {
        if (String(collector?.username ?? '').toLowerCase() !== String(username ?? '').toLowerCase()) return; // the bot picking up its own stack is not a gift
        const id = collected?.id;
        if (id == null) return;
        let count = dropped.get(id);
        if (count == null && pending.has(id)) {
            count = dropCount(collected);
            if (count > 0) pending.delete(id);
        }
        if (!count) return;
        dropped.delete(id);
        received += count;
    };

    bot.on('entitySpawn', trackDrop);
    bot.on('itemDrop', trackDrop);
    bot.on('playerCollect', onCollect);
    try {
        if (!await discard(bot, itemType, requested)) {
            log(bot, `You do not have any ${itemType} to give ${username}.`);
            return false;
        }
        // Stay put while the player collects: walking over our own stack would pick it back up.
        bot.pathfinder?.setGoal?.(null);
        const start = Date.now();
        while (received < requested && !bot.interrupt_code) {
            const remaining = timeoutMs - (Date.now() - start);
            if (remaining <= 0) break;
            await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, remaining)));
        }
    }
    finally {
        bot.off('entitySpawn', trackDrop);
        bot.off('itemDrop', trackDrop);
        bot.off('playerCollect', onCollect);
    }

    if (received >= requested) {
        log(bot, `${username} received ${received} ${itemType}.`);
        return true;
    }
    log(bot, `${username} received ${received} of ${requested} ${itemType}; ${requested - received} still on the ground near you.`);
    return false;
}

// Searches for a path to the goal for up to timeoutMs, and returns the pathfinder's last result.
//
// bot.pathfinder.getPathTo(movements, goal, timeout) looks like it searches for `timeout` ms, but it runs
// only the first slice of the search: the pathfinder stops after bot.pathfinder.tickTimeout (40 ms) and
// reports "partial", expecting to be called again. So any route that takes longer than 40 ms to find came
// back as not found. This keeps going until the search succeeds, fails or runs out of time, and lets the
// game run between slices so the bot does not freeze while it thinks.
//
// The comment sits outside the function body on purpose: only functions with a doc block inside are
// described to the model as skills, and this is a helper, not a skill.
export async function searchPath(bot, movements, goal, timeoutMs) {
    movements.updateLavaAvoidance?.(); // getPathTo does this before searching; keep the same behavior
    const getPathFromTo = bot.pathfinder?.getPathFromTo;
    // Some embedded/test pathfinder adapters expose goto() but not the optional
    // A* inspection API. Treat that as inconclusive and keep the safe profile.
    if (typeof getPathFromTo !== 'function') return null;
    const search = getPathFromTo.call(bot.pathfinder, movements, bot.entity.position, goal, { timeout: timeoutMs });
    if (!search || typeof search[Symbol.iterator] !== 'function') return null;
    let last = null;
    for (const { result } of search) {
        last = result;
        if (result.status !== 'partial' || bot.interrupt_code) break;
        await new Promise(resolve => setImmediate(resolve));
        if (bot.interrupt_code) break;
    }
    return last;
}

export async function goToGoal(bot, goal, movementOptions = {}) {
    assertActionOwner(bot);
    /**
     * Navigate to the given goal. Use doors and attempt minimally destructive movements.
     * Optional movementOptions can forbid digging or scaffold placement for tightly bounded moves.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {pf.goals.Goal} goal, the goal to navigate to.
     * @param {{allowDigging?: boolean, allowScaffolding?: boolean, allowBoundedHandDigging?: boolean, allowDoorInteraction?: boolean, pathfindTimeoutMs?: number, navigationTimeoutMs?: number}} movementOptions
     **/

    if (bot.interrupt_code) return false;

    const configureMovements = (movements, {
        allowDigging,
        allowScaffolding
    }) => {
        // The primary profile is genuinely non-destructive: it cannot break blocks
        // or place temporary pillars. Those capabilities are enabled only in the
        // fallback profile after a complete safe search returns a definitive noPath.
        movements.canDig = allowDigging === true;
        if (allowScaffolding !== true) {
            movements.scafoldingBlocks = [];
            movements.allow1by1towers = false;
        }
        if (movementOptions.allowDoorInteraction === false) {
            movements.canOpenDoors = false;
        }
        movements.allowParkour = movementOptions.allowParkour !== false;
        movements.placeCost = 4;
        if (movements.canDig) movements.digCost = 10;
        return movements;
    };

    const nonDestructiveMovements = createNonDestructiveMovements(bot, {
        allowParkour: movementOptions.allowParkour !== false,
        allowDoorInteraction: movementOptions.allowDoorInteraction !== false,
    });

    const canUseDigFallback = movementOptions.allowDigging !== false;
    const canUseScaffoldFallback = movementOptions.allowScaffolding === true;
    const destructiveMovements = configureMovements(
        protectUnharvestableBlocks(bot, new pf.Movements(bot), {
            allowBoundedHandDigging: movementOptions.allowBoundedHandDigging === true,
        }),
        {
            allowDigging: canUseDigFallback,
            allowScaffolding: canUseScaffoldFallback
        }
    );

    let final_movements = nonDestructiveMovements;
    const requestedPathfindTimeout = Number(movementOptions.pathfindTimeoutMs);
    const pathfind_timeout = Number.isFinite(requestedPathfindTimeout) && requestedPathfindTimeout > 0
        ? Math.min(requestedPathfindTimeout, 10000)
        : 3000;
    const nonDestructivePath = await searchPath(bot, nonDestructiveMovements, goal, pathfind_timeout);
    assertActionOwner(bot);
    if (bot.interrupt_code) return false;

    if (nonDestructivePath?.status === 'success') {
        log(bot, 'Found a non-destructive path; digging and scaffolding are disabled.');
    } else if (nonDestructivePath?.status === 'noPath') {
        // Only a completed noPath result proves that the safe movement profile
        // cannot reach this goal. A timeout or partial result is inconclusive
        // and must never authorize terrain edits.
        if (!canUseDigFallback && !canUseScaffoldFallback) {
            const error = new Error('No non-destructive path exists, and destructive movement is disabled.');
            error.name = 'NoPath';
            throw error;
        }

        log(bot, 'No non-destructive path exists; checking a restricted fallback route.');
        const destructivePath = await searchPath(bot, destructiveMovements, goal, pathfind_timeout);
        assertActionOwner(bot);
        if (bot.interrupt_code) return false;
        if (destructivePath?.status === 'noPath') {
            const error = new Error('No route was found, even with the permitted fallback movement options.');
            error.name = 'NoPath';
            throw error;
        }

        // Only a completed fallback search can authorize terrain edits. A timeout,
        // partial result, or missing iterator is inconclusive: keep the safe profile
        // while the live navigator continues, rather than guessing that digging helps.
        if (destructivePath?.status === 'success') {
            final_movements = destructiveMovements;
            log(bot, `Found a fallback path (digging=${canUseDigFallback}, scaffolding=${canUseScaffoldFallback}).`);
        } else {
            log(bot, 'Fallback search was inconclusive; continuing with digging and scaffolding disabled.');
        }
    } else {
        // A timeout, partial result or missing result is not proof that safe travel
        // is impossible. Let the live navigator continue with the safe profile.
        log(bot, 'Non-destructive path search was inconclusive; continuing without digging or scaffolding.');
    }

    // Validate the pathfinder before allocating any intervals. Some adapters and
    // lightweight test bots do not expose navigation; failing fast avoids leaking
    // the stuck-door timer on that error path.
    if (!bot.pathfinder || typeof bot.pathfinder.setMovements !== 'function' ||
        typeof bot.pathfinder.goto !== 'function') {
        throw new Error('Pathfinding is unavailable.');
    }

    const previousMovements = bot.pathfinder.movements || new pf.Movements(bot);
    const doorCheckInterval = movementOptions.allowDoorInteraction === false ? null : startDoorInterval(bot);
    const restoreMovements = () => {
        // Do not let an interrupted, stale action overwrite a newer action's profile.
        if (previousMovements && bot.pathfinder.movements === final_movements) {
            bot.pathfinder.setMovements(previousMovements);
        }
    };
    const unregister = onActionCleanup(bot, () => {
        stopDoorInterval(bot, doorCheckInterval);
        bot.pathfinder.stop?.();
        restoreMovements();
    });

    try {
        bot.pathfinder.setMovements(final_movements);
        const navigationTimeout = Number(movementOptions.navigationTimeoutMs);
        if (Number.isFinite(navigationTimeout) && navigationTimeout > 0) {
            await cancellable(bot, () => bot.pathfinder.goto(goal), navigationTimeout,
                () => bot.pathfinder.setGoal(null));
        } else {
            await bot.pathfinder.goto(goal);
        }
        assertActionOwner(bot);
        return true;
    } finally {
        // Setup, navigation, cancellation and restoration must all retire the timer.
        stopDoorInterval(bot, doorCheckInterval);
        unregister();
        restoreMovements();
    }
}

const doorIntervals = new WeakMap();
/**
 * Start helper interval that opens nearby doors if the bot is stuck.
 * @param {MinecraftBot} bot, reference to the minecraft bot.
 * @returns {number} the interval id.
 **/
export function startDoorInterval(bot) {
    const previous = doorIntervals.get(bot);
    if (previous) clearInterval(previous);
    let prev_pos = bot.entity.position.clone();
    let prev_check = Date.now();
    let stuck_time = 0;


    const doorCheckInterval = setInterval(() => {
        if (bot.interrupt_code) return;
        const now = Date.now();
        if (bot.entity.position.distanceTo(prev_pos) >= 0.1) {
            stuck_time = 0;
        } else {
            stuck_time += now - prev_check;
        }
        
        if (stuck_time > 1200) {
            // shuffle positions so we're not always opening the same door
            const positions = [
                bot.entity.position.clone(),
                bot.entity.position.offset(0, 0, 1),
                bot.entity.position.offset(0, 0, -1), 
                bot.entity.position.offset(1, 0, 0),
                bot.entity.position.offset(-1, 0, 0),
            ]
            let elevated_positions = positions.map(position => position.offset(0, 1, 0));
            positions.push(...elevated_positions);
            positions.push(bot.entity.position.offset(0, 2, 0)); // above head
            positions.push(bot.entity.position.offset(0, -1, 0)); // below feet
            
            let currentIndex = positions.length;
            while (currentIndex != 0) {
                let randomIndex = Math.floor(Math.random() * currentIndex);
                currentIndex--;
                [positions[currentIndex], positions[randomIndex]] = [
                positions[randomIndex], positions[currentIndex]];
            }
            
            for (let position of positions) {
                let block = bot.blockAt(position);
                if (block && block.name &&
                    !block.name.includes('iron') &&
                    (block.name.includes('door') ||
                     block.name.includes('fence_gate') ||
                     block.name.includes('trapdoor'))) 
                {
                    // Pathfinding may have opened this already; activating it again closes it.
                    if (block.getProperties?.().open === true) continue;
                    Promise.resolve(bot.activateBlock(block)).catch(error =>
                        console.warn('Door interaction:', error?.message || error)
                    );
                    break;
                }
            }
            stuck_time = 0;
        }
        prev_pos = bot.entity.position.clone();
        prev_check = now;
    }, 200);
    doorIntervals.set(bot, doorCheckInterval);
    return doorCheckInterval;
}

function stopDoorInterval(bot, interval) {
    if (!interval) return;
    clearInterval(interval);
    if (doorIntervals.get(bot) === interval) doorIntervals.delete(bot);
}

export async function goToPosition(bot, x, y, z, min_distance=2, movementOptions={}) {
    assertActionOwner(bot);
    /**
     * Coordinate convenience wrapper: create a GoalNear and delegate movement to goToGoal().
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the required x coordinate to navigate to.
     * @param {number} y, the required y coordinate to navigate to.
     * @param {number} z, the required z coordinate to navigate to.
     * @param {number} min_distance, the distance to keep from the position. Defaults to 2.
     * @param {{allowDigging?: boolean, allowScaffolding?: boolean, allowDoorInteraction?: boolean, allowParkour?: boolean}} movementOptions
     * @returns {Promise<boolean>} true if the position was reached, false otherwise.
     * @example
     * let position = world.getNearestBlock(bot, "oak_log", 64).position;
     * await skills.goToPosition(bot, position.x, position.y, position.z + 20);
     **/
    if (x == null || y == null || z == null) {
        log(bot, `Missing coordinates, given x:${x} y:${y} z:${z}`);
        return false;
    }
    if (bot.modes.isOn('cheat')) {
        bot.chat('/tp @s ' + x + ' ' + y + ' ' + z);
        log(bot, `Teleported to ${x}, ${y}, ${z}.`);
        return true;
    }
    
    const checkDigProgress = () => {
        if (bot.interrupt_code) return;
        if (bot.targetDigBlock) {
            const targetBlock = bot.targetDigBlock;
            // Harvestability controls drops, not whether a diggable block can be broken.
            // Hand-digging is slower but can be necessary to escape an underground spawn.
            if (!canContinuePathDig(bot, targetBlock, 2000)) {
                log(bot, `Cannot break ${targetBlock.name} with current tools within the safe digging limit.`);
                bot.pathfinder.stop();
                bot.stopDigging();
            }
        }
    };
    
    const progressInterval = setInterval(checkDigProgress, 1000);
    const unregister = onActionCleanup(bot, () => {
        clearInterval(progressInterval);
        bot.pathfinder.stop();
    });
    
    try {
        await goToGoal(bot, new pf.goals.GoalNear(x, y, z, min_distance), movementOptions);
        assertActionOwner(bot);
        clearInterval(progressInterval);
        const distance = bot.entity.position.distanceTo(new Vec3(x, y, z));
        if (distance <= min_distance+1) {
            log(bot, `You have reached at ${x}, ${y}, ${z}.`);
            return true;
        }
        else {
            log(bot, `Unable to reach ${x}, ${y}, ${z}, you are ${Math.round(distance)} blocks away.`);
            return false;
        }
    } catch (err) {
        assertActionOwner(bot);
        log(bot, `Pathfinding stopped: ${err.message}.`);
        clearInterval(progressInterval);
        return false;
    } finally {
        // The catch path may rethrow cancellation before reaching its local clear.
        clearInterval(progressInterval);
        unregister();
    }
}

export async function goToNearestBlock(bot, blockType,  min_distance=2, range=64) {
    assertActionOwner(bot);
    /**
     * Navigate to the nearest block of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to navigate to.
     * @param {number} min_distance, the distance to keep from the block. Defaults to 2.
     * @param {number} range, the range to look for the block. Defaults to 64.
     * @returns {Promise<boolean>} true if the block was reached, false otherwise.
     * @example
     * await skills.goToNearestBlock(bot, "oak_log", 2, 64);
     * **/
    const MAX_RANGE = 512;
    if (range > MAX_RANGE) {
        log(bot, `Maximum search range capped at ${MAX_RANGE}. `);
        range = MAX_RANGE;
    }
    let block = null;
    const searchTypes = blockTypes(blockType, bot.registry);
    if (blockType === 'water' || blockType === 'lava') {
        let blocks = world.getNearestBlocksWhere(bot, block => block.name === blockType && block.metadata === 0, range, 1);
        if (blocks.length === 0) {
            log(bot, `Could not find any source ${blockType} in ${range} blocks, looking for uncollectable flowing instead...`);
            blocks = world.getNearestBlocksWhere(bot, block => block.name === blockType, range, 1);
        }
        block = blocks[0];
    }
    else if (blockType === 'log' || blockType === 'logs' || searchTypes.size > 1) {
        block = world.getNearestBlocksWhere(bot, candidate => searchTypes.has(candidate.name), range, 1)[0] ?? null;
    }
    else {
        block = world.getNearestBlock(bot, blockType, range);
    }
    if (!block) {
        log(bot, `Could not find any ${blockType} in ${range} blocks.`);
        return false;
    }
    log(bot, `Found ${blockType} at ${block.position}. Navigating...`);
    return await goToPosition(bot, block.position.x, block.position.y, block.position.z, min_distance);
}

export async function goToNearestEntity(bot, entityType, min_distance=2, range=64) {
    assertActionOwner(bot);
    /**
     * Navigate to the nearest entity of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} entityType, the type of entity to navigate to.
     * @param {number} min_distance, the distance to keep from the entity. Defaults to 2.
     * @param {number} range, the range to look for the entity. Defaults to 64.
     * @returns {Promise<boolean>} true if the entity was reached, false otherwise.
     **/
    let entity = world.getNearestEntityWhere(bot, entity => entity.name === entityType, range);
    if (!entity) {
        log(bot, `Could not find any ${entityType} in ${range} blocks.`);
        return false;
    }
    let distance = bot.entity.position.distanceTo(entity.position);
    log(bot, `Found ${entityType} ${distance} blocks away.`);
    return await goToPosition(bot, entity.position.x, entity.position.y, entity.position.z, min_distance);
}

export async function goToPlayer(bot, username, distance=3) {
    assertActionOwner(bot);
    /**
     * Navigate to the given player.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} username, the username of the player to navigate to.
     * @param {number} distance, the goal distance to the player.
     * @returns {Promise<boolean>} true if the player was found, false otherwise.
     * @example
     * await skills.goToPlayer(bot, "player");
     **/
    const requestedName = String(username ?? '');
    if (requestedName && String(bot.username ?? '').toLowerCase() === requestedName.toLowerCase()) {
        log(bot, `You are already at ${username}.`);
        return true;
    }

    const playerName = findPlayerName(bot, username);
    if (!playerName) {
        log(bot, `Could not find ${username}.`);
        return false;
    }
    if (bot.modes.isOn('cheat')) {
        bot.chat('/tp @s ' + playerName);
        log(bot, `Teleported to ${playerName}.`);
        return true;
    }

    bot.modes.pause('self_defense');
    bot.modes.pause('cowardice');
    let player = findPlayerEntity(bot, playerName);
    if (!player) {
        log(bot, `Could not find ${username}.`);
        return false;
    }

    distance = Math.max(distance, 0.5);
    const goal = new pf.goals.GoalFollow(player, distance);

    let reached;
    try {
        reached = await goToGoal(bot, goal);
    } catch (err) {
        assertActionOwner(bot);
        log(bot, `Could not reach ${username}: ${err.message}`);
        return false;
    }
    if (!reached) {
        log(bot, `Could not reach ${username}.`);
        return false;
    }
    log(bot, `You have reached ${username}.`);
    return true;
}


export async function followPlayer(bot, username, distance=4) {
    assertActionOwner(bot);
    /**
     * Follow the given player endlessly. Will not return until the code is manually stopped.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} username, the username of the player to follow.
     * @returns {Promise<boolean | null>} true while following, false if the player is unavailable, or null when temporarily interrupted.
     * @example
     * await skills.followPlayer(bot, "player");
     **/
    const playerName = findPlayerName(bot, username);
    if (!playerName) return false;

    // A player can remain online while their entity is temporarily outside the
    // bot's tracking range. Keep this follow action alive until they return or
    // leave the server; do not bind GoalFollow to a missing/stale entity.
    let player = findPlayerEntity(bot, playerName);
    while (!player && !bot.interrupt_code) {
        await new Promise(resolve => setTimeout(resolve, 500));
        if (!findPlayerName(bot, playerName)) {
            log(bot, `Stopped following ${playerName}: player is no longer available.`);
            return false;
        }
        player = findPlayerEntity(bot, playerName);
    }
    if (!player) return null;

    const previousMovements = bot.pathfinder.movements;
    const move = createNonDestructiveMovements(bot);
    bot.pathfinder.setMovements(move);
    let doorCheckInterval = startDoorInterval(bot);
    let followCleaned = false;
    const cleanupFollow = () => {
        if (followCleaned) return;
        followCleaned = true;
        stopDoorInterval(bot, doorCheckInterval);
        doorCheckInterval = null;
        bot.pathfinder.stop();
        // Do not overwrite a movement profile installed by a newer action.
        if (previousMovements && bot.pathfinder.movements === move) {
            bot.pathfinder.setMovements(previousMovements);
        }
    };
    const unregisterFollowCleanup = onActionCleanup(bot, cleanupFollow);

    try {
        bot.pathfinder.setGoal(new pf.goals.GoalFollow(player, distance), true);
        log(bot, `You are now actively following player ${username}.`);

        while (!bot.interrupt_code) {
        await new Promise(resolve => setTimeout(resolve, 500));
        if (bot.interrupt_code) break;
        const latestPlayer = findPlayerEntity(bot, playerName);
        if (!latestPlayer) {
            if (!findPlayerName(bot, playerName)) {
                log(bot, `Stopped following ${playerName}: player is no longer available.`);
                return false;
            }
            if (player) {
                player = null;
                bot.pathfinder.stop();
            }
            // Still online, but temporarily not tracked. Wait for its entity to
            // reappear before creating a new dynamic follow goal.
            continue;
        }
        if (latestPlayer !== player) {
            player = latestPlayer;
            bot.pathfinder.setGoal(new pf.goals.GoalFollow(player, distance), true);
        }
        // in cheat mode, if the distance is too far, teleport to the player
        const distance_from_player = bot.entity.position.distanceTo(player.position);

        const teleport_distance = 100;
        const ignore_modes_distance = 30; 
        const nearby_distance = distance + 2;

        if (distance_from_player > teleport_distance && bot.modes.isOn('cheat')) {
            // teleport with cheat mode
            await goToPlayer(bot, username);
        }
        else if (distance_from_player > ignore_modes_distance) {
            // these modes slow down the bot, and we want to catch up
            bot.modes.pause('item_collecting');
            bot.modes.pause('hunting');
            bot.modes.pause('torch_placing');
        }
        else if (distance_from_player <= ignore_modes_distance) {
            bot.modes.unpause('item_collecting');
            bot.modes.unpause('hunting');
            bot.modes.unpause('torch_placing');
        }

        if (distance_from_player <= nearby_distance) {
            stopDoorInterval(bot, doorCheckInterval);
            doorCheckInterval = null;
            bot.modes.pause('unstuck');
            bot.modes.pause('elbow_room');
        }
        else {
            if (!doorCheckInterval) {
                doorCheckInterval = startDoorInterval(bot);
            }
            bot.modes.unpause('unstuck');
            bot.modes.unpause('elbow_room');
        }
        }
    } finally {
        cleanupFollow();
        unregisterFollowCleanup();
    }
    // null signals a temporary action interruption; retain the resumable follow callback.
    return bot.interrupt_code ? null : true;
}


export async function moveAway(bot, distance) {
    assertActionOwner(bot);
    /**
     * Move away from current position in any direction and verify the result.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} distance, the minimum distance to move away.
     * @returns {Promise<boolean>} true only when the requested distance is confirmed.
     * @example
     * await skills.moveAway(bot, 8);
     **/
    if (!Number.isFinite(distance) || distance <= 0 || !bot.entity?.position) {
        log(bot, 'Recovery distance must be a positive number.');
        return false;
    }

    const startPos = bot.entity.position.clone();

    // Nearby hostile entities require the survival planner, not an arbitrary point away
    // from the current location. Keep the result contract: success only if the bot really
    // gained the requested distance before the bounded retreat window expires.
    if (distance >= 10 && bot.modes?.isOn?.('self_preservation') &&
        world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), 12)) {
        try {
            const fled = await avoidEnemies(bot, 16, 12);
            assertActionOwner(bot);
            const movedDistance = bot.entity.position.distanceTo(startPos);
            const recovered = Boolean(fled) && !bot.interrupt_code && movedDistance > distance;
            if (!recovered) {
                log(bot, `Retreat did not reach the requested distance (moved ${movedDistance.toFixed(1)} of ${distance} blocks).`);
            }
            return recovered;
        } catch (error) {
            assertActionOwner(bot);
            log(bot, `Retreat navigation failed: ${error.message}.`);
            return false;
        }
    }
    const nearGoal = new pf.goals.GoalNear(startPos.x, startPos.y, startPos.z, distance);
    const invertedGoal = new pf.goals.GoalInvert(nearGoal);

    if (bot.modes.isOn('cheat')) {
        const movements = new pf.Movements(bot);
        try {
            const result = await searchPath(bot, movements, invertedGoal, 10000);
            assertActionOwner(bot);
            const lastMove = result?.status === 'success' ? result.path?.at(-1) : null;
            if (!lastMove) {
                log(bot, 'Could not find a complete recovery destination.');
                return false;
            }

            bot.chat('/tp @s ' + Math.floor(lastMove.x) + ' ' + Math.floor(lastMove.y) + ' ' + Math.floor(lastMove.z));
            // Teleports are asynchronous; confirm the server actually moved the bot.
            for (let attempt = 0; attempt < 15; attempt++) {
                await new Promise(resolve => setTimeout(resolve, 100));
                assertActionOwner(bot);
                if (bot.interrupt_code) return false;
                if (bot.entity.position.distanceTo(startPos) > distance) return true;
            }
            log(bot, 'Teleport was requested, but the bot did not reach the recovery distance.');
            return false;
        } catch (error) {
            assertActionOwner(bot);
            log(bot, `Recovery pathfinding failed: ${error.message}.`);
            return false;
        }
    }

    try {
        const reachedGoal = await goToGoal(bot, invertedGoal);
        const movedDistance = bot.entity.position.distanceTo(startPos);
        const recovered = reachedGoal && !bot.interrupt_code && movedDistance > distance;
        if (recovered) {
            log(bot, `Moved away from ${startPos.floored()} to ${bot.entity.position.floored()} (${movedDistance.toFixed(1)} blocks).`);
        } else {
            log(bot, `Recovery did not reach the requested distance (moved ${movedDistance.toFixed(1)} of ${distance} blocks).`);
        }
        return recovered;
    } catch (error) {
        assertActionOwner(bot);
        log(bot, `Recovery navigation failed: ${error.message}.`);
        return false;
    }
}

export async function moveAwayFromEntity(bot, entity, distance=16, others=[]) {
    assertActionOwner(bot);
    /**
     * Move away from the given entity and verify the final separation.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Entity} entity, the entity to move away from.
     * @param {number} distance, the minimum horizontal separation to reach.
     * @param {Entity[]} others, additional entities to end up that far from as well. None by default.
     * @returns {Promise<boolean>} true only when the requested separation is confirmed.
     **/
    if (!entity?.position || !bot.entity?.position || !Number.isFinite(distance) ||
        distance <= 0 || bot.interrupt_code || !Array.isArray(others)) {
        return false;
    }

    const targets = [entity, ...others];
    if (targets.some(target => !target?.position)) return false;

    // Keep the cell-centre adjustment used by the pathfinder goal, but verify the live entity
    // positions after navigation so a moving target cannot make a stale route count as success.
    const targetPositions = targets.map(target => target.position.clone());
    const isSeparatedFromLiveTargets = position => targets.every(target => {
        const targetPosition = target.position;
        if (!targetPosition) return false;
        const horizontalDistance = Math.hypot(
            position.x - targetPosition.x,
            position.z - targetPosition.z
        );
        return horizontalDistance > distance ||
            Math.abs(position.y - targetPosition.y) > distance + 1;
    });

    if (isSeparatedFromLiveTargets(bot.entity.position)) return true;

    const goal = new pf.goals.Goal();
    const apart = node => Math.min(...targetPositions.map(position =>
        Math.hypot(node.x + 0.5 - position.x, node.z + 0.5 - position.z)
    ));
    goal.isEnd = node => targetPositions.every(position => {
        const horizontalDistance = Math.hypot(
            node.x + 0.5 - position.x,
            node.z + 0.5 - position.z
        );
        return horizontalDistance > distance ||
            Math.abs(node.y - position.y) > distance + 1;
    });
    goal.heuristic = node => Math.max(0, distance - apart(node));
    goal.hasChanged = () => false;

    bot.pathfinder.setMovements(new pf.Movements(bot));
    try {
        await bot.pathfinder.goto(goal);
    } catch (error) {
        assertActionOwner(bot);
        log(bot, `Could not move away from target: ${error.message}.`);
        return false;
    }

    const recovered = !bot.interrupt_code && isSeparatedFromLiveTargets(bot.entity.position);
    if (!recovered) {
        log(bot, `Could not move far enough away from ${entity.username || entity.name || 'the target'}.`);
    }
    return recovered;
}

const activeFlees = new WeakMap();

// Used by self-preservation to keep an active retreat from being replaced by another low-health retreat.
export function isFleeing(bot) {
    return activeFlees.has(bot);
}

export async function avoidEnemies(bot, distance=16, max_seconds=-1) {
    assertActionOwner(bot);
    /**
     * Move a given distance away from all nearby enemy mobs.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} distance, the distance to keep from nearby hostile mobs.
     * @returns {Promise<boolean>} true if avoidance completed, false if interrupted.
     * @example
     * await skills.avoidEnemies(bot, 8);
     **/
    if (!Number.isFinite(distance) || distance <= 0) {
        log(bot, 'Enemy avoidance distance must be a positive finite number.');
        return false;
    }

    const flee = {};
    const previousMovements = bot.pathfinder.movements;
    const fleeMovements = createNonDestructiveMovements(bot);
    const clearFlee = () => {
        if (activeFlees.get(bot) !== flee) return;
        activeFlees.delete(bot);
        // Cleanup runs outside the cancelled action, before a replacement action starts.
        bot.pathfinder.stop();
        if (previousMovements && bot.pathfinder.movements === fleeMovements) {
            bot.pathfinder.setMovements(previousMovements);
        }
    };
    activeFlees.set(bot, flee);
    const unregister = onActionCleanup(bot, clearFlee);
    bot.pathfinder.setMovements(fleeMovements);
    try {
        const startedAt = Date.now();
        let enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), distance);
        while (enemy && !bot.interrupt_code) {
            if (max_seconds > 0 && Date.now() - startedAt > max_seconds * 1000) {
                bot.pathfinder.stop?.();
                log(bot, `Could not get ${distance} blocks away from ${enemy.name} in ${max_seconds} seconds.`);
                return false;
            }
            const follow = new pf.goals.GoalFollow(enemy, distance + 1);
            bot.pathfinder.setGoal(new pf.goals.GoalInvert(follow), true);
            await new Promise(resolve => setTimeout(resolve, 500));
            if (bot.interrupt_code) break;
            enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), distance);
            if (enemy && enemy.name !== 'creeper' && bot.entity.position.distanceTo(enemy.position) < 3) {
                await attackEntity(bot, enemy, false);
            }
        }
    } finally {
        unregister();
        if (activeFlees.get(bot) === flee) clearFlee();
    }

    if (bot.interrupt_code) {
        log(bot, 'Enemy avoidance was interrupted before threats were clear.');
        return false;
    }
    log(bot, `Moved ${distance} away from enemies.`);
    return true;
}

export async function stay(bot, seconds=30) {
    assertActionOwner(bot);
    /**
     * Stay in the current position until interrupted.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} seconds, the number of seconds to stay. Defaults to 30. -1 for indefinite.
     * @returns {Promise<boolean>} true if the bot stayed, false if interrupted or invalid.
     * @example
     * await skills.stay(bot);
     **/
    if (!Number.isFinite(seconds) || (seconds < 0 && seconds !== -1)) {
        log(bot, 'Stay duration must be a non-negative number or -1.');
        return false;
    }
    bot.modes.pause('self_preservation');
    bot.modes.pause('unstuck');
    bot.modes.pause('cowardice');
    bot.modes.pause('self_defense');
    bot.modes.pause('hunting');
    bot.modes.pause('torch_placing');
    bot.modes.pause('item_collecting');
    const start = Date.now();
    while (!bot.interrupt_code && (seconds === -1 || Date.now() - start < seconds * 1000)) {
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    const stayed = !bot.interrupt_code;
    if (stayed) {
        log(bot, `Stayed for ${(Date.now() - start) / 1000} seconds.`);
    } else {
        log(bot, `Stay was interrupted after ${(Date.now() - start) / 1000} seconds.`);
    }
    return stayed;
}

export async function useDoor(bot, door_pos=null) {
    assertActionOwner(bot);
    /**
     * Use the door at the given position.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Vec3} door_pos, the position of the door to use. If null, the nearest door will be used.
     * @returns {Promise<boolean>} true if the door was used, false otherwise.
     **/
    if (!door_pos) {
        door_pos = world.getNearestBlocks(bot, mc.HAND_OPENED_DOORS, 16, 1)[0]?.position;
    } else {
        door_pos = Vec3(door_pos.x, door_pos.y, door_pos.z);
    }
    if (!door_pos) {
        log(bot, 'Could not find a door to use.');
        return false;
    }

    const previousMovements = bot.pathfinder.movements;
    const doorMovements = createNonDestructiveMovements(bot);
    const restoreMovements = () => {
        if (previousMovements && bot.pathfinder.movements === doorMovements) {
            bot.pathfinder.setMovements(previousMovements);
        }
    };
    const unregisterRestore = onActionCleanup(bot, restoreMovements);
    bot.pathfinder.setMovements(doorMovements);
    try {
        // A raw setGoal plus a fixed delay can leave this action running after another
        // command has taken over navigation. Make the wait cancellable and clear only
        // this action's goal when it is interrupted.
        bot.pathfinder.setGoal(new pf.goals.GoalNear(door_pos.x, door_pos.y, door_pos.z, 1));
        await cancellable(bot, () => new Promise(resolve => setTimeout(resolve, 1000)),
            1500, () => bot.pathfinder.setGoal(null));
        assertActionOwner(bot);
        while (bot.pathfinder.isMoving()) {
            await cancellable(bot, () => new Promise(resolve => setTimeout(resolve, 100)),
                500, () => bot.pathfinder.setGoal(null));
            assertActionOwner(bot);
        }
    
        // setGoal is intentionally non-blocking here. Never interact with a distant
        // doorway if pathfinding did not bring the bot within activation range.
        const doorDistance = bot.entity.position.distanceTo(door_pos);
        if (doorDistance > 4.5) {
            log(bot, `Could not reach the door at ${door_pos}; it is ${doorDistance.toFixed(1)} blocks away.`);
            return false;
        }
    
        const door_block = bot.blockAt(door_pos);
        if (!door_block || !door_block.name?.includes('door')) {
            log(bot, `Could not use the door at ${door_pos}; it is no longer present.`);
            return false;
        }
        await bot.lookAt(door_pos.offset(0.5, 0.5, 0.5));
        assertActionOwner(bot);
        if (!door_block.getProperties?.().open && !door_block._properties?.open) {
            await bot.activateBlock(door_block);
            assertActionOwner(bot);
        }
    
        // Register cleanup outside the action context: setControlState is guarded
        // against stale actions, but cleanup must still release a held movement key.
        let forwardReleased = false;
        const releaseForward = () => {
            if (forwardReleased) return;
            forwardReleased = true;
            try {
                bot.setControlState('forward', false);
            } catch (error) {
                // The registered cleanup runs before the next action; finally may run after abort.
                if (!actionContext(bot)?.signal.aborted) throw error;
            }
        };
        const unregister = onActionCleanup(bot, releaseForward);
        try {
            bot.setControlState('forward', true);
            await cancellable(bot, () => new Promise(resolve => setTimeout(resolve, 600)),
                1000, releaseForward);
            assertActionOwner(bot);
            releaseForward();
            await bot.activateBlock(door_block);
            assertActionOwner(bot);
        } finally {
            releaseForward();
            unregister();
        }
    
        log(bot, `Used door at ${door_pos}.`);
        return true;
    } finally {
        restoreMovements();
        unregisterRestore();
    }
}

const latestSleeps = new WeakMap();

export async function goToBed(bot) {
    assertActionOwner(bot);
    /**
     * Sleep in the nearest available bed. A stopped sleep wakes the bot without allowing
     * a late server acknowledgement to cancel a newer sleep action.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the bot slept until morning, false otherwise.
     */
    const freeBed = block => {
        if (!block?.name?.endsWith('_bed')) return false;
        const { part, occupied } = block.getProperties?.() ?? {};
        return part !== 'foot' && occupied !== true;
    };
    // Use the shared world-query provider so strict FairPlay applies its visibility filter.
    const [bedBlock] = world.getNearestBlocksWhere(bot, freeBed, 32, 1);
    const loc = bedBlock?.position;
    if (!loc) {
        log(bot, 'Could not find a bed to sleep in.');
        return false;
    }
    if (!await goToPosition(bot, loc.x, loc.y, loc.z)) {
        log(bot, 'Could not reach the bed.');
        return false;
    }
    assertActionOwner(bot);
    const bed = bot.blockAt(loc);
    if (!freeBed(bed)) {
        log(bot, 'The bed is no longer available.');
        return false;
    }

    // A sleep request can be acknowledged after its action has been cancelled. Keep
    // that pending wake registered until the acknowledgement arrives or its bounded
    // expiry passes. A newer request takes ownership only after bot.sleep resolves.
    const previousSleep = latestSleeps.get(bot);
    const sleep = { cancelled: false, accepted: false, pending: false, superseded: false, cleanupTimer: null, onSleep: null, onWake: null, wakePromise: null };
    const retireSleep = token => {
        if (!token) return;
        clearTimeout(token.cleanupTimer);
        token.cleanupTimer = null;
        if (token.onSleep) bot.off?.('sleep', token.onSleep);
        if (token.onWake) bot.off?.('wake', token.onWake);
    };
    const removeSleep = token => {
        retireSleep(token);
        if (latestSleeps.get(bot) === token) latestSleeps.delete(bot);
    };
    const getUp = () => {
        sleep.cancelled = true;
        // A rejected newer request must not displace an older request's pending
        // cleanup. With no previous owner, retain this token for a late ack.
        const currentOwner = latestSleeps.get(bot);
        if (currentOwner && currentOwner !== sleep) return;
        if (!currentOwner) latestSleeps.set(bot, sleep);
        if (bot.isSleeping) {
            if (!sleep.wakePromise) {
                // Mineflayer's wake() only sends the request; isSleeping is cleared
                // asynchronously by the server's entityWake event. Keep ownership
                // until that event so another cancelled token cannot send a duplicate.
                sleep.wakePromise = Promise.resolve(bot.wake()).catch(err => {
                    console.warn('Getting out of bed:', err.message);
                    sleep.wakePromise = null;
                }).then(() => {
                    sleep.pending = false;
                    if (!bot.isSleeping) removeSleep(sleep);
                });
            }
            return sleep.wakePromise;
        }
        sleep.pending = true;
        if (!sleep.cleanupTimer) {
            sleep.cleanupTimer = setTimeout(() => removeSleep(sleep), 15000);
            sleep.cleanupTimer.unref?.();
        }
    };
    sleep.onSleep = () => {
        if (!sleep.cancelled) return;
        // Let a newer bot.sleep() continuation claim the acknowledged sleep before
        // considering whether this cancelled token should wake it.
        setImmediate(() => {
            const currentOwner = latestSleeps.get(bot);
            if ((!currentOwner || currentOwner === sleep) && bot.isSleeping) getUp();
        });
    };
    sleep.onWake = () => {
        if (latestSleeps.get(bot) === sleep) removeSleep(sleep);
    };
    bot.on?.('sleep', sleep.onSleep);
    bot.on?.('wake', sleep.onWake);
    const unregister = onActionCleanup(bot, getUp);
    try {
        await bot.sleep(bed);
        if (sleep.cancelled) {
            // A newer bot.sleep() may be resolving from the same server event.
            // Yield one microtask so its continuation can claim ownership first.
            await Promise.resolve();
            if (sleep.superseded) return false;
            getUp();
            log(bot, 'You got out of bed: the sleep was stopped.');
            return false;
        }
        sleep.accepted = true;
        sleep.pending = false;
        // A newer accepted sleep owns the bed now. The older cancelled request
        // may also resolve from the same server event, but must not wake it.
        if (sleep.superseded) return false;
        if (latestSleeps.get(bot) !== sleep) {
            if (previousSleep && latestSleeps.get(bot) === previousSleep) {
                previousSleep.superseded = true;
                retireSleep(previousSleep);
            }
            latestSleeps.set(bot, sleep);
        }
        if (bot.interrupt_code) {
            getUp();
            log(bot, 'You got out of bed: the sleep was stopped.');
            return false;
        }
        log(bot, 'You are in bed.');
        bot.modes.pause('unstuck');
        while (bot.isSleeping && !bot.interrupt_code && !sleep.cancelled) {
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        if (bot.interrupt_code || sleep.cancelled) {
            getUp();
            log(bot, 'You got out of bed: the sleep was stopped.');
            return false;
        }
    } catch (error) {
        // Even a timed-out client wait can be followed by a server-side sleep ack.
        getUp();
        throw error;
    } finally {
        unregister();
        if (latestSleeps.get(bot) === sleep && !sleep.cancelled && !bot.isSleeping) removeSleep(sleep);
        else if (latestSleeps.get(bot) !== sleep) retireSleep(sleep);
    }
    log(bot, 'You have woken up.');
    return true;
}

export async function tillAndSow(bot, x, y, z, seedType=null) {
    assertActionOwner(bot);
    /**
     * Till the ground at the given position and plant the given seed type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate to till.
     * @param {number} y, the y coordinate to till.
     * @param {number} z, the z coordinate to till.
     * @param {string} plantType, the type of plant to plant. Defaults to none, which will only till the ground.
     * @returns {Promise<boolean>} true only when the requested server-side state is confirmed.
     */
    const pos = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
    let block = bot.blockAt(pos);
    log(bot, `Planting ${seedType} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);

    if (bot.modes.isOn('cheat')) {
        let to_remove = ['_seed', '_seeds'];
        for (let remove of to_remove) {
            if (seedType?.endsWith(remove)) seedType = seedType.replace(remove, '');
        }
        if (!await placeBlock(bot, 'farmland', x, y, z)) return false;
        return seedType ? await placeBlock(bot, seedType, x, y+1, z) : true;
    }

    if (!block || !['grass_block', 'dirt', 'farmland'].includes(block.name)) {
        log(bot, `Cannot till ${block?.name ?? 'an unloaded block'}, must be grass_block or dirt.`);
        return false;
    }

    if (seedType?.endsWith('seed') && !seedType.endsWith('seeds')) seedType += 's';
    const cropNames = {
        wheat_seeds: 'wheat',
        beetroot_seeds: 'beetroots',
        melon_seeds: 'melon_stem',
        pumpkin_seeds: 'pumpkin_stem',
        carrot: 'carrots',
        potato: 'potatoes',
        carrots: 'carrots',
        potatoes: 'potatoes',
        nether_wart: 'nether_wart',
        torchflower_seeds: 'torchflower_crop',
        pitcher_pod: 'pitcher_crop'
    };
    const expectedCrop = seedType ? cropNames[seedType] : null;
    if (seedType && !expectedCrop) {
        log(bot, `Unsupported farmland seed type: ${seedType}.`);
        return false;
    }

    const abovePos = pos.offset(0, 1, 0);
    let above = bot.blockAt(abovePos);
    if (!above || above.name !== 'air') {
        if (block.name === 'farmland') {
            if (!seedType) {
                log(bot, `Land is already farmed with ${above?.name ?? 'an unloaded block'}.`);
                return true;
            }
            if (above && above.name === expectedCrop) {
                log(bot, `Land is already planted with ${seedType}.`);
                return true;
            }
            log(bot, `Land is already occupied by ${above?.name ?? 'an unloaded block'}, not the requested ${seedType}.`);
            return false;
        }
        const broken = await breakBlockAt(bot, x, y+1, z);
        if (!broken) {
            log(bot, 'Cannot break the block above the soil to till it.');
            return false;
        }
        above = bot.blockAt(abovePos);
        if (!above || above.name !== 'air') {
            log(bot, 'Cannot till while the block above the soil is occupied.');
            return false;
        }
    }

    if (bot.entity.position.distanceTo(block.position) > 4.5) {
        await goToGoal(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4));
        block = bot.blockAt(pos);
        if (!block || !['grass_block', 'dirt', 'farmland'].includes(block.name)) {
            log(bot, 'The target soil changed or became unavailable while moving into range.');
            return false;
        }
    }

    const waitForBlock = async (position, predicate, timeoutMs = 2500) => {
        const deadline = Date.now() + timeoutMs;
        do {
            if (bot.interrupt_code) return null;
            const current = bot.blockAt(position);
            if (current && predicate(current.name)) return current;
            await new Promise(resolve => setTimeout(resolve, 50));
        } while (Date.now() < deadline);
        return null;
    };

    if (block.name !== 'farmland') {
        const hoe = bot.inventory.items().find(item => item.name.includes('hoe'));
        const to_equip = hoe?.name || 'diamond_hoe';
        if (!await equip(bot, to_equip)) {
            log(bot, 'Cannot till, no hoes.');
            return false;
        }
        await bot.activateBlock(block);
        block = await waitForBlock(pos, name => name === 'farmland');
        if (!block) {
            log(bot, 'The server did not confirm that the soil became farmland.');
            return false;
        }
        log(bot, `Tilled block x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
    }

    if (seedType) {
        // seedType was normalized before checking the existing crop.
        if (!await equip(bot, seedType)) {
            log(bot, `No ${seedType} to plant.`);
            return false;
        }

        await bot.activateBlock(block);
        const crop = await waitForBlock(
            abovePos,
            name => expectedCrop ? name === expectedCrop : name !== 'air'
        );
        if (!crop) {
            log(bot, `Could not plant ${seedType}: the server did not confirm a crop.`);
            return false;
        }
        log(bot, `Planted ${seedType} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
    }
    return true;
}

export async function activateNearestBlock(bot, type) {
    assertActionOwner(bot);
    /**
     * Activate the nearest block of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} type, the type of block to activate.
     * @returns {Promise<boolean>} true if the block was activated, false otherwise.
     * @example
     * await skills.activateNearestBlock(bot, "lever");
     * **/
    let block = world.getNearestBlock(bot, type, 16);
    if (!block) {
        log(bot, `Could not find any ${type} to activate.`);
        return false;
    }
    if (bot.entity.position.distanceTo(block.position) > 4.5) {
        const pos = block.position;
        await goToGoal(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4));
    }
    await bot.activateBlock(block);
    log(bot, `Activated ${type} at x:${block.position.x.toFixed(1)}, y:${block.position.y.toFixed(1)}, z:${block.position.z.toFixed(1)}.`);
    return true;
}

/**
 * Helper function to find and navigate to a villager for trading
 * @param {MinecraftBot} bot - reference to the minecraft bot
 * @param {number} id - the entity id of the villager
 * @returns {Promise<Object|null>} the villager entity if found and reachable, null otherwise
 */
async function findAndGoToVillager(bot, id) {
    id = id+"";
    const entity = world.getNearbyEntities(bot, Infinity).find(candidate => String(candidate.id) === id);
    
    if (!entity) {
        log(bot, `Cannot find villager with id ${id}`);
        let entities = world.getNearbyEntities(bot, 16);
        let villager_list = "Available villagers:\n";
        for (let entity of entities) {
            if (entity.name === 'villager') {
                if (entity.metadata && entity.metadata[16] === true) {
                    villager_list += `${entity.id}: baby villager\n`;
                } else {
                    const profession = world.getVillagerProfession(entity);
                    villager_list += `${entity.id}: ${profession}\n`;
                }
            }
        }
        if (villager_list === "Available villagers:\n") {
            log(bot, "No villagers found nearby.");
            return null;
        }
        log(bot, villager_list);
        return null;
    }
    
    if (entity.entityType !== bot.registry.entitiesByName.villager.id) {
        log(bot, 'Entity is not a villager');
        return null;
    }
    
    if (entity.metadata && entity.metadata[16] === true) {
        log(bot, 'This is either a baby villager or a villager with no job - neither can trade');
        return null;
    }
    
    const distance = bot.entity.position.distanceTo(entity.position);
    if (distance > 4) {
        log(bot, `Villager is ${distance.toFixed(1)} blocks away, moving closer...`);
        try {
            bot.modes.pause('unstuck');
            const goal = new pf.goals.GoalFollow(entity, 2);
            await goToGoal(bot, goal);
            
            
            log(bot, 'Successfully reached villager');
        } catch (err) {
            log(bot, 'Failed to reach villager - pathfinding error or villager moved');
            console.log(err);
            return null;
        } finally {
            bot.modes.unpause('unstuck');
        }
    }
    
    return entity;
}

/**
 * Show available trades for a specified villager
 * @param {MinecraftBot} bot - reference to the minecraft bot
 * @param {number} id - the entity id of the villager to show trades for
 * @returns {Promise<boolean>} true if trades were shown successfully, false otherwise
 * @example
 * await skills.showVillagerTrades(bot, "123");
 */
export async function showVillagerTrades(bot, id) {
    assertActionOwner(bot);
    const villagerEntity = await findAndGoToVillager(bot, id);
    if (!villagerEntity) {
        return false;
    }
    
    try {
        const villager = await bot.openVillager(villagerEntity);
        
        if (!villager.trades || villager.trades.length === 0) {
            log(bot, 'This villager has no trades available - might be sleeping, a baby, or jobless');
            villager.close();
            return false;
        }
        
        log(bot, `Villager has ${villager.trades.length} available trades:`);
        stringifyTrades(bot, villager.trades).forEach((trade, i) => {
            const tradeInfo = `${i + 1}: ${trade}`;
            console.log(tradeInfo);
            log(bot, tradeInfo);
        });
        
        villager.close();
        return true;
    } catch (err) {
        log(bot, 'Failed to open villager trading interface - they might be sleeping, a baby, or jobless');
        console.log('Villager trading error:', err.message);
        return false;
    }
}

/**
 * Trade with a specified villager
 * @param {MinecraftBot} bot - reference to the minecraft bot
 * @param {number} id - the entity id of the villager to trade with
 * @param {number} index - the index (1-based) of the trade to execute
 * @param {number} count - how many times to execute the trade (optional)
 * @returns {Promise<boolean>} true if trade was successful, false otherwise
 * @example
 * await skills.tradeWithVillager(bot, "123", "1", "2");
 */
export async function tradeWithVillager(bot, id, index, count) {
    assertActionOwner(bot);
    const villagerEntity = await findAndGoToVillager(bot, id);
    if (!villagerEntity) {
        return false;
    }
    
    try {
        const villager = await bot.openVillager(villagerEntity);
        
        if (!villager.trades || villager.trades.length === 0) {
            log(bot, 'This villager has no trades available - might be sleeping, a baby, or jobless');
            villager.close();
            return false;
        }
        
        const tradeIndex = parseInt(index) - 1; // Convert to 0-based index
        const trade = villager.trades[tradeIndex];
        
        if (!trade) {
            log(bot, `Trade ${index} not found. This villager has ${villager.trades.length} trades available.`);
            villager.close();
            return false;
        }
        
        if (trade.disabled) {
            log(bot, `Trade ${index} is currently disabled`);
            villager.close();
            return false;
        }

        const item_2 = trade.inputItem2 ? stringifyItem(bot, trade.inputItem2)+' ' : '';
        log(bot, `Trading ${stringifyItem(bot, trade.inputItem1)} ${item_2}for ${stringifyItem(bot, trade.outputItem)}...`);
        
        const maxPossibleTrades = trade.maximumNbTradeUses - trade.nbTradeUses;
        const requestedCount = count;
        const actualCount = Math.min(requestedCount, maxPossibleTrades);
        
        if (actualCount <= 0) {
            log(bot, `Trade ${index} has been used to its maximum limit`);
            villager.close();
            return false;
        }
        
        if (!hasResources(villager.slots, trade, actualCount)) {
            log(bot, `Don't have enough resources to execute trade ${index} ${actualCount} time(s)`);
            villager.close();
            return false;
        }
        
        log(bot, `Executing trade ${index} ${actualCount} time(s)...`);
        
        try {
            await bot.trade(villager, tradeIndex, actualCount);
            log(bot, `Successfully traded ${actualCount} time(s)`);
            villager.close();
            return true;
        } catch (tradeErr) {
            log(bot, 'An error occurred while trying to execute the trade');
            console.log('Trade execution error:', tradeErr.message);
            villager.close();
            return false;
        }
    } catch (err) {
        log(bot, 'Failed to open villager trading interface');
        console.log('Villager interface error:', err.message);
        return false;
    }
}

function hasResources(window, trade, count) {
    const first = enough(trade.inputItem1, count);
    const second = !trade.inputItem2 || enough(trade.inputItem2, count);
    return first && second;

    function enough(item, count) {
        let c = 0;
        window.forEach((element) => {
            if (element && element.type === item.type && element.metadata === item.metadata) {
                c += element.count;
            }
        });
        return c >= item.count * count;
    }
}

function stringifyTrades(bot, trades) {
    return trades.map((trade) => {
        let text = stringifyItem(bot, trade.inputItem1);
        if (trade.inputItem2) text += ` & ${stringifyItem(bot, trade.inputItem2)}`;
        if (trade.disabled) text += ' x '; else text += ' » ';
        text += stringifyItem(bot, trade.outputItem);
        return `(${trade.nbTradeUses}/${trade.maximumNbTradeUses}) ${text}`;
    });
}

function stringifyItem(bot, item) {
    if (!item) return 'nothing';
    let text = `${item.count} ${item.displayName}`;
    if (item.nbt && item.nbt.value) {
        const ench = item.nbt.value.ench;
        const StoredEnchantments = item.nbt.value.StoredEnchantments;
        const Potion = item.nbt.value.Potion;
        const display = item.nbt.value.display;

        if (Potion) text += ` of ${Potion.value.replace(/_/g, ' ').split(':')[1] || 'unknown type'}`;
        if (display) text += ` named ${display.value.Name.value}`;
        if (ench || StoredEnchantments) {
            text += ` enchanted with ${(ench || StoredEnchantments).value.value.map((e) => {
                const lvl = e.lvl.value;
                const id = e.id.value;
                return bot.registry.enchantments[id].displayName + ' ' + lvl;
            }).join(' ')}`;
        }
    }
    return text;
}

const DIG_DOWN_AIR_BLOCKS = new Set(['air', 'cave_air', 'void_air']);
const DIG_DOWN_LIQUID_BLOCKS = new Set(['water', 'lava', 'bubble_column', 'seagrass', 'tall_seagrass', 'kelp', 'kelp_plant']);
const DIG_DOWN_UNSAFE_FLOORS = new Set([
    // Unstable or falling supports.
    'sand', 'red_sand', 'gravel', 'suspicious_sand', 'suspicious_gravel',
    'anvil', 'chipped_anvil', 'damaged_anvil',
    // Full-height collision shapes that can still damage an entity standing on them.
    'magma_block', 'cactus', 'campfire', 'soul_campfire',
    'sweet_berry_bush', 'wither_rose', 'fire', 'soul_fire'
]);
const DIG_DOWN_BREAK_NEIGHBORS = [
    [0, 1, 0], [-1, 0, 0], [1, 0, 0], [0, 0, -1], [0, 0, 1]
];

/** Accept only a stable, full-height surface that can support a one-block return jump. */
export function isSafeDigDownFloor(block) {
    if (!block || block.boundingBox !== 'block' ||
        DIG_DOWN_AIR_BLOCKS.has(block.name) ||
        DIG_DOWN_LIQUID_BLOCKS.has(block.name) ||
        DIG_DOWN_UNSAFE_FLOORS.has(block.name) ||
        block.name.endsWith('_concrete_powder')) return false;

    const properties = typeof block.getProperties === 'function' ? block.getProperties() : null;
    if (properties?.waterlogged === true) return false;

    // Full blocks and upper slabs have a full-height top over the cell centre.
    // Lower slabs, stairs, carpets and narrow collision shapes are not accepted.
    return (block.shapes ?? []).some(shape =>
        shape.length >= 6 &&
        shape[0] <= 0.25 && shape[3] >= 0.75 &&
        shape[2] <= 0.25 && shape[5] >= 0.75 &&
        shape[4] >= 0.999 && shape[4] <= 1.001
    );
}

function hasLiquidNeighbor(bot, block) {
    for (const [dx, dy, dz] of DIG_DOWN_BREAK_NEIGHBORS) {
        const neighbor = bot.blockAt(block.position.offset(dx, dy, dz));
        if (!neighbor || DIG_DOWN_LIQUID_BLOCKS.has(neighbor.name)) return true;
        const properties = typeof neighbor.getProperties === 'function' ? neighbor.getProperties() : null;
        if (properties?.waterlogged === true) return true;
    }
    return false;
}

/** Only clear a block when the mining movement profile agrees it is safe to break. */
function canSafelyClearDigDownBlock(bot, movements, block) {
    if (!block?.position || !block.diggable ||
        movements.blocksCantBreak.has(block.type) ||
        movements.blocksToAvoid.has(block.type) ||
        hasLiquidNeighbor(bot, block)) return false;
    return movements.safeToBreak(block);
}

/** Pathing for a selected step must not dig or scaffold its way around a failed check. */
function createDigDownTraversalMovements(bot) {
    const movements = createMiningMovements(bot);
    movements.canDig = false;
    movements.canOpenDoors = false;
    movements.scafoldingBlocks = [];
    movements.allow1by1towers = false;
    if (bot.entities) movements.updateCollisionIndex();
    else movements.allowEntityDetection = false;
    return movements;
}

/** Wait briefly for the server to confirm that a selected obstruction is gone. */
async function waitForDigDownBlockCleared(bot, position, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        assertActionOwner(bot);
        if (bot.interrupt_code) return false;
        const remaining = bot.blockAt(position);
        if (!remaining) return false;
        if (DIG_DOWN_AIR_BLOCKS.has(remaining.name) || remaining.boundingBox === 'empty') return true;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    return false;
}

/** Re-read the entire landing column after mining, before moving into it. */
function validateDigDownRoute(bot, route, previous) {
    const cells = [
        bot.blockAt(new Vec3(route.x, previous.y + 1, route.z)),
        bot.blockAt(new Vec3(route.x, previous.y, route.z)),
        bot.blockAt(new Vec3(route.x, previous.y - 1, route.z)),
        bot.blockAt(new Vec3(route.x, previous.y - 2, route.z))
    ];
    if (cells.some(block => !block)) return false;
    if (cells.some(block => DIG_DOWN_LIQUID_BLOCKS.has(block.name))) return false;
    if (cells.some(block => {
        const properties = typeof block.getProperties === 'function' ? block.getProperties() : null;
        return properties?.waterlogged === true;
    })) return false;
    if (cells.slice(0, 3).some(block =>
        block.boundingBox !== 'empty' &&
        !DIG_DOWN_AIR_BLOCKS.has(block.name) &&
        !isOpenDigDownDoor(block)
    )) return false;
    if (cells.slice(0, 3).some(block => hasLiquidNeighbor(bot, block))) return false;
    return isSafeDigDownFloor(cells[3]);
}

/** Raw Mineflayer blocks do not carry the pathfinder-only "openable" flag. */
function isOpenDigDownDoor(block) {
    if (!block?.name) return false;
    const isOpenable = block.name.endsWith('_door') ||
        block.name.endsWith('_fence_gate') ||
        block.name.endsWith('_trapdoor');
    if (!isOpenable) return false;
    const properties = typeof block.getProperties === 'function' ? block.getProperties() : null;
    return properties?.open === true;
}

/** Verify that the exact return edge is a jump, not a pillar or a longer parkour. */
function hasClearDigDownReturnHeadroom(bot, previous) {
    const feet = bot.blockAt(new Vec3(previous.x, previous.y, previous.z));
    const head = bot.blockAt(new Vec3(previous.x, previous.y + 1, previous.z));
    return [feet, head].every(block => {
        if (!block || DIG_DOWN_LIQUID_BLOCKS.has(block.name)) return false;
        const properties = typeof block.getProperties === 'function' ? block.getProperties() : null;
        if (properties?.waterlogged === true) return false;
        const alreadyOpenDoor = isOpenDigDownDoor(block);
        return DIG_DOWN_AIR_BLOCKS.has(block.name) || block.boundingBox === 'empty' || alreadyOpenDoor;
    });
}

function hasNormalJumpEdge(movements, from, to) {
    const fromNode = { x: from.x, y: from.y, z: from.z, remainingBlocks: 0 };
    return movements.getNeighbors(fromNode).some(move =>
        move.x === to.x &&
        move.y === to.y &&
        move.z === to.z &&
        move.toBreak.length === 0 &&
        move.toPlace.length === 0 &&
        move.parkour === false
    );
}

function hasNormalJumpBack(bot, route, previous) {
    const movements = createDigDownTraversalMovements(bot);
    return hasNormalJumpEdge(movements, { x: route.x, y: route.feetY, z: route.z }, previous);
}

/** Verify every recorded return edge, not only the most recent foothold. */
function hasNormalReturnChain(bot, nodes) {
    const movements = createDigDownTraversalMovements(bot);
    for (const node of nodes) {
        const support = bot.blockAt(new Vec3(node.x, node.y - 1, node.z));
        if (!isSafeDigDownFloor(support) || !hasClearDigDownReturnHeadroom(bot, node)) return false;
    }
    for (let index = nodes.length - 1; index > 0; index--) {
        if (!hasNormalJumpEdge(movements, nodes[index], nodes[index - 1])) return false;
    }
    return true;
}

function partialDigDownResult(bot, message, descended, requested, {
    returnRouteVerified = false,
    landingFloorSafe = false,
    routeEditAttempted = false,
    positionChanged = false,
} = {}) {
    const position = bot.entity.position.floored();
    const text = `${message} The bot is at ${position}; ${descended} of ${requested} requested steps were physically completed.`;
    log(bot, text);
    return {
        status: 'partial',
        text,
        data: {
            descended,
            requested,
            position: position.toString(),
            returnRouteVerified,
            landingFloorSafe,
            routeEditAttempted,
            positionChanged,
            progressMade: descended > 0 || routeEditAttempted || positionChanged,
        },
    };
}

/** Track side effects that happen before a complete one-block descent is confirmed. */
const digDownProgress = new WeakMap();

/** Preserve verified physical progress when a later step cannot safely continue. */
function stopDigDown(bot, message, descended, requested, options = {}) {
    const state = digDownProgress.get(bot);
    const routeEditAttempted = state?.routeEditAttempted === true;
    const positionChanged = Boolean(
        state?.startingPosition &&
        bot.entity?.position?.distanceTo(state.startingPosition) > 0.35
    );
    if (descended > 0 || routeEditAttempted || positionChanged) {
        return partialDigDownResult(bot, message, descended, requested, {
            ...options,
            routeEditAttempted,
            positionChanged,
        });
    }
    log(bot, message);
    return false;
}

/** Wait for both the expected block cell and the grounded state; goto can resolve while falling. */
async function waitForDigDownLanding(bot, route, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        assertActionOwner(bot);
        if (bot.interrupt_code) return false;
        const position = bot.entity?.position;
        if (position && bot.entity.onGround === true &&
            Math.floor(position.x) === route.x &&
            Math.abs(position.y - route.feetY) <= 0.15 &&
            Math.floor(position.z) === route.z) return true;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    return false;
}

/**
 * Mine a reversible descending route using safe one-block steps and a verified
 * return chain to the starting foothold. Only selected route cells may be cleared.
 *
 * @param {MinecraftBot} bot
 * @param {number} distance
 * @returns {Promise<boolean | {status: 'partial', text: string, data: object}>}
 */
export async function digDown(bot, distance = 10) {
    assertActionOwner(bot);
    if (!Number.isSafeInteger(distance) || distance < 1) {
        log(bot, 'Dig-down distance must be a positive integer.');
        return false;
    }
    if (!bot.entity?.position || bot.entity.onGround !== true) {
        log(bot, 'Cannot dig down safely unless the bot is standing on solid ground.');
        return false;
    }

    // Mineflayer yaw 0 faces north (-Z); use its forward vector, then test both sides.
    const yaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
    const cardinalYaw = Math.round(yaw / (Math.PI / 2)) * (Math.PI / 2);
    const forward = {
        x: Math.round(-Math.sin(cardinalYaw)),
        z: Math.round(-Math.cos(cardinalYaw))
    };
    const directions = [
        forward,
        { x: -forward.z, z: forward.x },
        { x: forward.z, z: -forward.x },
        { x: -forward.x, z: -forward.z }
    ];

    const progressState = {
        startingPosition: bot.entity.position.clone(),
        routeEditAttempted: false,
    };
    digDownProgress.set(bot, progressState);

    const breakMovements = protectUnharvestableBlocks(bot, createMiningMovements(bot));
    breakMovements.blocksCantBreak.add(mc.getBlockId('glass'));
    breakMovements.blocksCantBreak.add(mc.getBlockId('glass_pane'));
    if (bot.entities) breakMovements.updateCollisionIndex();
    else breakMovements.allowEntityDetection = false;

    let descended = 0;
    let returnChain = null;
    // Preserve every foothold and the two blocks of clearance needed to jump back.
    const protectedReturnCells = new Set();
    for (let step = 0; step < distance; step++) {
        assertActionOwner(bot);
        if (bot.interrupt_code) {
            return stopDigDown(bot, 'Descent interrupted; stopping at the bot\'s current position.', descended, distance);
        }
        if (bot.entity.onGround !== true) {
            return stopDigDown(bot, 'The bot is no longer standing on solid ground; stopping descent.', descended, distance, {
                returnRouteVerified: false,
                landingFloorSafe: false,
            });
        }

        const feet = bot.entity.position.floored();
        const blockAtFeet = bot.blockAt(feet);
        if (!blockAtFeet) {
            return stopDigDown(bot, 'The current foot position is not loaded; stopping descent.', descended, distance, {
                returnRouteVerified: false,
                landingFloorSafe: false,
            });
        }
        const feetY = feet.y + (
            bot.entity.position.y - feet.y > 0.001 &&
            blockAtFeet.boundingBox !== 'empty' ? 1 : 0
        );
        const previous = { x: feet.x, y: feetY, z: feet.z };
        if (returnChain) {
            const last = returnChain[returnChain.length - 1];
            if (last.x !== previous.x || last.y !== previous.y || last.z !== previous.z) {
                return partialDigDownResult(bot, 'The bot left the last verified foothold; stopping descent.', descended, distance, {
                    returnRouteVerified: false,
                    landingFloorSafe: false,
                });
            }
        }
        const currentSupport = bot.blockAt(new Vec3(feet.x, feetY - 1, feet.z));
        if (!isSafeDigDownFloor(currentSupport)) {
            if (descended > 0) {
                return partialDigDownResult(bot, 'The current supporting floor is no longer safe; stopping descent.', descended, distance, {
                    returnRouteVerified: false,
                    landingFloorSafe: false,
                });
            }
            log(bot, 'Stopping descent because the current foothold is not a stable full-height surface.');
            return false;
        }
        if (!returnChain) {
            returnChain = [previous];
        } else if (!hasNormalReturnChain(bot, returnChain)) {
            return partialDigDownResult(bot, 'An earlier return-jump edge became blocked; stopping before another descent.', descended, distance, {
                returnRouteVerified: false,
                landingFloorSafe: true,
            });
        }
        protectedReturnCells.add(`${feet.x},${feetY - 1},${feet.z}`);
        protectedReturnCells.add(`${feet.x},${feetY},${feet.z}`);
        protectedReturnCells.add(`${feet.x},${feetY + 1},${feet.z}`);

        let route = null;
        for (const direction of directions) {
            const x = feet.x + direction.x;
            const z = feet.z + direction.z;
            // Pathfinder's one-block drop checks these three cells before it
            // accepts the solid landing surface two blocks below.
            const approachHead = bot.blockAt(new Vec3(x, feetY + 1, z));
            const headSpace = bot.blockAt(new Vec3(x, feetY, z));
            const feetSpace = bot.blockAt(new Vec3(x, feetY - 1, z));
            const lowerFloor = bot.blockAt(new Vec3(x, feetY - 2, z));
            const cells = [approachHead, headSpace, feetSpace, lowerFloor];
            if (cells.some(block => !block)) continue;
            if (cells.some(block => DIG_DOWN_LIQUID_BLOCKS.has(block.name))) continue;
            // An open air column beside liquid can flood after a nearby obstruction is removed.
            if (cells.slice(0, 3).some(block => hasLiquidNeighbor(bot, block))) continue;
            if (cells.some(block => {
                const properties = typeof block.getProperties === 'function' ? block.getProperties() : null;
                return properties?.waterlogged === true;
            })) continue;
            if (!isSafeDigDownFloor(lowerFloor)) continue;
            // Do not start a step if the current foothold's return headroom is already blocked.
            if (!hasClearDigDownReturnHeadroom(bot, previous)) continue;

            const obstructions = [approachHead, headSpace, feetSpace].filter(block =>
                !DIG_DOWN_AIR_BLOCKS.has(block.name) &&
                !isOpenDigDownDoor(block) &&
                (block.boundingBox !== 'empty' || breakMovements.blocksToAvoid.has(block.type))
            );
            if (obstructions.some(block => !canSafelyClearDigDownBlock(bot, breakMovements, block))) continue;
            if (obstructions.some(block => protectedReturnCells.has(
                `${block.position.x},${block.position.y},${block.position.z}`
            ))) continue;

            route = { x, z, feetY: feetY - 1, obstructions };
            break;
        }

        if (!route) {
            const message = 'No safe one-block diagonal step with a stable landing and a normal jump-back route was found.';
            if (descended > 0) {
                return partialDigDownResult(bot, message, descended, distance, {
                    returnRouteVerified: true,
                    landingFloorSafe: true,
                });
            }
            log(bot, `Descended 0 blocks; ${message}`);
            return false;
        }

        // Clear only the three cells in the selected adjacent column. Break from
        // top to bottom, rechecking safety immediately before each edit.
        route.obstructions.sort((left, right) => right.position.y - left.position.y);
        for (const obstruction of route.obstructions) {
            assertActionOwner(bot);
            if (bot.interrupt_code) {
                return stopDigDown(
                    bot,
                    'Descent interrupted while clearing the selected route; stopping at the bot\'s current position.',
                    descended,
                    distance,
                    { returnRouteVerified: false }
                );
            }
            const liveBlock = bot.blockAt(obstruction.position);
            if (!liveBlock || liveBlock.name === 'air' || liveBlock.boundingBox === 'empty' ||
                isOpenDigDownDoor(liveBlock)) continue;
            if (!canSafelyClearDigDownBlock(bot, breakMovements, liveBlock)) {
                return stopDigDown(
                    bot,
                    `Stopped before clearing ${obstruction.position}: its surrounding blocks are not safe to mine.`,
                    descended,
                    distance
                );
            }
            const expectedType = liveBlock.type;
            const broke = await breakBlockAt(
                bot, obstruction.position.x, obstruction.position.y, obstruction.position.z,
                current => current.type === expectedType &&
                    !isOpenDigDownDoor(current) &&
                    canSafelyClearDigDownBlock(bot, breakMovements, current)
            );
            if (!broke) {
                return stopDigDown(
                    bot,
                    `Could not clear the selected descending route at ${obstruction.position}; stopping safely.`,
                    descended,
                    distance
                );
            }
            assertActionOwner(bot);
            if (bot.interrupt_code) {
                return stopDigDown(
                    bot,
                    'Descent interrupted while clearing the selected route; stopping at the bot\'s current position.',
                    descended,
                    distance,
                    { returnRouteVerified: false }
                );
            }
            progressState.routeEditAttempted = true;
            if (!await waitForDigDownBlockCleared(bot, obstruction.position)) {
                return stopDigDown(
                    bot,
                    `The server did not confirm clearing ${obstruction.position}; stopping safely.`,
                    descended,
                    distance
                );
            }
        }

        // Revalidate every landing cell after edits; a falling block or liquid
        // update must not turn the selected route into an unsafe drop.
        if (!validateDigDownRoute(bot, route, previous)) {
            return stopDigDown(
                bot,
                'The selected landing changed while clearing the route; stopping before descent.',
                descended,
                distance
            );
        }

        // World updates can invalidate an earlier edge while an obstruction is
        // being cleared. Recheck the complete chain immediately before traversal.
        if (!hasNormalReturnChain(bot, returnChain)) {
            return stopDigDown(
                bot,
                'An earlier return-jump edge changed while clearing the route; stopping before descent.',
                descended,
                distance
            );
        }

        // Confirm that the newest return edge exists in the edited world. No digging
        // or scaffold placement is allowed to create it.
        if (!hasNormalJumpBack(bot, route, previous)) {
            return stopDigDown(
                bot,
                'The preserved foothold is not reachable by a normal jump; stopping before descent.',
                descended,
                distance
            );
        }

        let reached = false;
        try {
            reached = await goToGoal(
                bot,
                new pf.goals.GoalNear(route.x, route.feetY, route.z, 0),
                { allowDigging: false, allowScaffolding: false, allowDoorInteraction: false }
            );
        } catch (error) {
            assertActionOwner(bot);
            return stopDigDown(
                bot,
                `Could not traverse the selected descending step at ${route.x}, ${route.feetY}, ${route.z}: ${error.message}.`,
                descended,
                distance
            );
        }
        assertActionOwner(bot);
        if (bot.interrupt_code) {
            return stopDigDown(bot, 'Descent interrupted; stopping at the bot\'s current position.', descended, distance);
        }
        if (!reached || !await waitForDigDownLanding(bot, route)) {
            return stopDigDown(
                bot,
                'The expected grounded landing was not confirmed; stopping descent.',
                descended,
                distance,
                { returnRouteVerified: false, landingFloorSafe: false }
            );
        }

        // Recheck the actual landing support: collision-equivalent sand/gravel is not safe.
        const landedFloor = bot.blockAt(new Vec3(route.x, route.feetY - 1, route.z));
        if (!isSafeDigDownFloor(landedFloor)) {
            return partialDigDownResult(bot, 'The descent landed, but the supporting floor is no longer safe; stopping further descent.', descended + 1, distance, {
                returnRouteVerified: false,
                landingFloorSafe: false,
            });
        }

        // Verify the entire route back to the starting foothold. A world update
        // can invalidate an older edge even when the newest jump still works.
        const landedNode = { x: route.x, y: route.feetY, z: route.z };
        const candidateReturnChain = [...returnChain, landedNode];
        if (!hasNormalReturnChain(bot, candidateReturnChain)) {
            return partialDigDownResult(bot, 'The descent landed, but an earlier return-jump edge changed; stopping further descent.', descended + 1, distance, {
                returnRouteVerified: false,
                landingFloorSafe: true,
            });
        }
        returnChain = candidateReturnChain;
        descended++;
    }

    log(bot, `Descended ${descended} blocks using supported diagonal steps with a verified return chain to the starting foothold.`);
    return true;
}

export async function goToSurface(bot) {
    assertActionOwner(bot);
    /**
     * Navigate to the surface (highest non-air block at current x,z).
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the surface was reached, false otherwise.
     **/
    const pos = bot.entity.position;
    for (let y = 360; y > -64; y--) { // probably not the best way to find the surface but it works
        const block = bot.blockAt(new Vec3(pos.x, y, pos.z));
        if (!block || block.name === 'air' || block.name === 'cave_air') {
            continue;
        }
        if (!await goToPosition(bot, block.position.x, block.position.y + 1, block.position.z, 0)) {
            log(bot, 'Could not reach the surface.');
            return false;
        }
        log(bot, `Going to the surface at y=${y+1}.`);
        return true;
    }
    return false;
}

export async function useToolOn(bot, toolName, targetName) {
    assertActionOwner(bot);
    /**
     * Equip a tool and use it on the nearest target.
     * @param {MinecraftBot} bot
     * @param {string} toolName - item name of the tool to equip, or "hand" for no tool.
     * @param {string} targetName - entity type, block type, or "nothing" for no target
     * @returns {Promise<boolean>} true if action succeeded
     */
    if (toolName !== 'hand' && bot.game.gameMode !== 'creative' &&
        !bot.inventory.slots.some(slot => slot?.name === toolName)) {
        log(bot, `You do not have any ${toolName} to use.`);
        return false;
    }

    targetName = targetName.toLowerCase();
    if (targetName === 'nothing') {
        const equipped = await equip(bot, toolName);
        if (!equipped) {
            return false;
        }
        await bot.activateItem();
        log(bot, `Used ${toolName}.`);
    } else if (world.isEntityType(targetName)) {
        const entity = world.getNearestEntityWhere(bot, e => e.name === targetName, 64);
        if (!entity) {
            log(bot, `Could not find any ${targetName}.`);
            return false;
        }
        await goToPosition(bot, entity.position.x, entity.position.y, entity.position.z);
        if (toolName === 'hand') {
            await bot.unequip('hand');
        }
        else {
            const equipped = await equip(bot, toolName);
            if (!equipped) return false;
        }
        await bot.useOn(entity);
        log(bot, `Used ${toolName} on ${targetName}.`);
    } else {
        let block = null;
        if (targetName === 'water' || targetName === 'lava') {
            // we want to get liquid source blocks, not flowing blocks
            // so search for blocks with metadata 0 (not flowing)
            let blocks = world.getNearestBlocksWhere(bot, block => block.name === targetName && block.metadata === 0, 64, 1);
            if (blocks.length === 0) {
                log(bot, `Could not find any source ${targetName}.`);
                return false;
            }
            block = blocks[0];
        }
        else {
            block = world.getNearestBlock(bot, targetName, 64);
        }
        if (!block) {
            log(bot, `Could not find any ${targetName}.`);
            return false;
        }
        return await useToolOnBlock(bot, toolName, block);
    }

    return true;
 }

 export async function useToolOnBlock(bot, toolName, block) {
    assertActionOwner(bot);
    /**
     * Use a tool on a specific block.
     * @param {MinecraftBot} bot
     * @param {string} toolName - item name of the tool to equip, or "hand" for no tool.
     * @param {Block} block - the block reference to use the tool on.
     * @returns {Promise<boolean>} true if action succeeded
     */

    const distance = toolName === 'water_bucket' && block.name !== 'lava' ? 1.5 : 2;
    await goToPosition(bot, block.position.x, block.position.y, block.position.z, distance);
    await bot.lookAt(block.position.offset(0.5, 0.5, 0.5));

    // if block in view is closer than the target block, it is in our way. try to move closer
    const viewBlocked = () => {
        const blockInView = bot.blockAtCursor(5);
        const headPos = bot.entity.position.offset(0, bot.entity.height, 0);
        return blockInView && 
            !blockInView.position.equals(block.position) && 
            blockInView.position.distanceTo(headPos) < block.position.distanceTo(headPos);
    }
    const blockInView = bot.blockAtCursor(5);
    if (viewBlocked()) {
        log(bot, `Block ${blockInView.name} is in the way, moving closer...`);
        // choose random block next to target block, go to it
        const nearbyPos = block.position.offset(Math.random() * 2 - 1, 0, Math.random() * 2 - 1);
        await goToPosition(bot, nearbyPos.x, nearbyPos.y, nearbyPos.z, 1);
        await bot.lookAt(block.position.offset(0.5, 0.5, 0.5));
        if (viewBlocked()) {
            const blockInView = bot.blockAtCursor(5);
            log(bot, `Block ${blockInView.name} is in the way, not using ${toolName}.`);
            return false;
        }
    }

    const equipped = await equip(bot, toolName);

    if (!equipped) {
        log(bot, `Could not equip ${toolName}.`);
        return false;
    }
    if (toolName.includes('bucket')) {
        await bot.activateItem();
    }
    else {
        await bot.activateBlock(block);
    }
    log(bot, `Used ${toolName} on ${block.name}.`);
    return true;
 }
