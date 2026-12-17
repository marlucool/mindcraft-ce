import pf from 'mineflayer-pathfinder';
import Vec3 from 'vec3';
import * as mc from '../../utils/mcdata.js';
import { worldQueries } from './world_queries.js';


const EMPTY_BUILD_CELLS = new Set(['air', 'cave_air', 'void_air']);

function hasFullBuildSupport(block) {
    if (!block || block.boundingBox !== 'block') return false;
    // A non-empty collision box is not necessarily a full-height, full-width
    // support surface (slabs, carpets and many stairs are not suitable).
    // Require at least one collision shape to cover the complete top face.
    if (!Array.isArray(block.shapes)) return true;
    return block.shapes.some(shape =>
        Array.isArray(shape) && shape.length >= 6 &&
        Number.isFinite(shape[0]) && Number.isFinite(shape[2]) &&
        Number.isFinite(shape[3]) && Number.isFinite(shape[4]) &&
        Number.isFinite(shape[5]) &&
        shape[0] <= 0.001 && shape[2] <= 0.001 &&
        shape[3] >= 0.999 && shape[4] >= 0.999 && shape[5] >= 0.999
    );
}

export function getNearestFreeSpace(bot, width=1, distance=8, depth=width, clearanceHeight=1, verticalOffset=0) {
    /**
     * Find the nearest rectangular footprint of empty cells, each supported by
     * a full top face. The bot's current collision volume is never a build site.
     * @param {Bot} bot
     * @param {number} width - Footprint size along X.
     * @param {number} distance - Search radius.
     * @param {number} depth - Footprint size along Z; defaults to width.
     * @returns {Vec3|null} The south-west corner of a complete build site.
     */
    if (!Number.isSafeInteger(width) || width < 1 ||
        !Number.isSafeInteger(depth) || depth < 1 ||
        !Number.isSafeInteger(clearanceHeight) || clearanceHeight < 1 ||
        !Number.isSafeInteger(verticalOffset)) return null;
    if (!bot || typeof bot.findBlocks !== 'function' || typeof bot.blockAt !== 'function') return null;

    if (!Number.isFinite(distance) || distance <= 0) return null;
    // Mineflayer truncates findBlocks results at count. Air is extremely common,
    // so 1,000 matches can all be near the bot and hide valid build sites near
    // the configured radius. Size the result budget to cover the whole search
    // sphere, with margin for the integer grid.
    const candidateLimit = Math.min(
        100000,
        Math.max(1000, Math.ceil((4 / 3) * Math.PI * distance ** 3 * 1.5))
    );
    const emptyPositions = worldQueries().findBlocks(bot, {
        matching: block => EMPTY_BUILD_CELLS.has(block?.name),
        maxDistance: distance,
        count: candidateLimit
    }) || [];

    const feet = bot.entity?.position;
    const halfWidth = (bot.entity?.width ?? 0.6) / 2;
    const height = bot.entity?.height ?? 1.8;
    const bodyTakes = cell => {
        if (!feet) return false;
        return cell.x + 1 > feet.x - halfWidth && cell.x < feet.x + halfWidth &&
            cell.z + 1 > feet.z - halfWidth && cell.z < feet.z + halfWidth &&
            cell.y + 1 > feet.y && cell.y < feet.y + height;
    };

    for (const origin of emptyPositions) {
        let suitable = true;
        for (let x = 0; x < width && suitable; x++) {
            for (let z = 0; z < depth; z++) {
                const candidate = new Vec3(origin.x + x, origin.y, origin.z + z);
                const supportPosition = new Vec3(origin.x + x, origin.y - 1, origin.z + z);
                const support = worldQueries().blockAt(bot, supportPosition);
                if (!EMPTY_BUILD_CELLS.has(worldQueries().blockAt(bot, candidate)?.name) ||
                    !hasFullBuildSupport(support) || bodyTakes(candidate)) {
                    suitable = false;
                    break;
                }

                // Negative-offset templates intentionally excavate below the ground.
                // Require all above-ground layers of the actual building volume to
                // be empty so a new build cannot clear trees, walls or old structures.
                for (let layer = 0; layer < clearanceHeight; layer++) {
                    const relativeY = verticalOffset + layer;
                    const volumeCell = new Vec3(origin.x + x, origin.y + relativeY, origin.z + z);
                    if (bodyTakes(volumeCell)) {
                        suitable = false;
                        break;
                    }
                    // Negative-offset cells are intentionally excavated, but they
                    // must be diggable. In particular, bedrock must never be selected
                    // as the floor of a basement/shelter that has to excavate below grade.
                    const volumeBlock = worldQueries().blockAt(bot, volumeCell);
                    if (relativeY < 0) {
                        // Air beneath the anchor is already excavated; it does not need
                        // to be diggable. Solid cells must be breakable within the same
                        // bounded limit used by the eventual construction action.
                        if (EMPTY_BUILD_CELLS.has(volumeBlock?.name)) continue;
                        if (!volumeBlock || volumeBlock.diggable !== true ||
                            volumeBlock.name === 'bedrock' ||
                            (typeof bot.digTime === 'function' &&
                                (!Number.isFinite(bot.digTime(volumeBlock)) || bot.digTime(volumeBlock) > 15000))) {
                            suitable = false;
                            break;
                        }
                        continue;
                    }
                    if (!EMPTY_BUILD_CELLS.has(volumeBlock?.name)) {
                        suitable = false;
                        break;
                    }
                }
                if (!suitable) break;
            }
        }
        if (suitable) return new Vec3(origin.x, origin.y, origin.z);
    }
    return null;
}

export function getBlockAtPosition(bot, x=0, y=0, z=0) {
     /**
     * Get a block from the bot's relative position 
     * @param {Bot} bot - The bot to get the block for.
     * @param {number} x - The relative x offset to serach, default 0.
     * @param {number} y - The relative y offset to serach, default 0.
     * @param {number} y - The relative z offset to serach, default 0. 
     * @returns {Block} - The block there, or one named 'unknown' when the bot has no block for that spot
     *   (its chunk isn't loaded), since calling that 'air' would tell the model it is open space.
     * @example
     * let blockBelow = world.getBlockAtPosition(bot, 0, -1, 0);
     * let blockAbove = world.getBlockAtPosition(bot, 0, 2, 0); since minecraft position is at the feet
     **/
    let block = worldQueries().blockAt(bot, bot.entity.position.offset(x, y, z));
    if (!block) block = {name: 'unknown'};
       
    return block;
}


export function getSurroundingBlocks(bot) {
    /**
     * Get the surrounding blocks from the bot's environment.
     * @param {Bot} bot - The bot to get the block for.
     * @returns {string[]} - A list of block results as strings.
     * @example
     **/
    // Create a list of block position results that can be unpacked.
    let res = [];
    res.push(`Block Below: ${getBlockAtPosition(bot, 0, -1, 0).name}`);
    res.push(`Block at Legs: ${getBlockAtPosition(bot, 0, 0, 0).name}`);
    res.push(`Block at Head: ${getBlockAtPosition(bot, 0, 1, 0).name}`);

    return res;
}


export function getFirstBlockAboveHead(bot, ignore_types=null, distance=32) {
     /**
     * Searches a column from the bot's position for the first solid block above its head
     * @param {Bot} bot - The bot to get the block for.
     * @param {string[]} ignore_types - The names of the blocks to ignore.
     * @param {number} distance - The maximum distance to search, default 32.
     * @returns {string} - The first block above the head, 'none', or an incomplete scan result.
     * @example
     * let firstBlockAboveHead = world.getFirstBlockAboveHead(bot, null, 32);
     **/
    // if ignore_types is not a list, make it a list.
    let ignore_blocks = []; 
    if (ignore_types === null) ignore_blocks = ['air', 'cave_air'];
    else {
        if (!Array.isArray(ignore_types))
            ignore_types = [ignore_types];
        for (const ignore_type of ignore_types) {
            // Air has block ID 0; test existence rather than truthiness.
            if (mc.getBlockId(ignore_type) !== null) ignore_blocks.push(ignore_type);
        }
    }
    // The block above, stops when it finds a solid block .
    let block_above = {name: 'air'};
    let height = 0
    for (let i = 0; i < distance; i++) {
        const block = worldQueries().blockAt(bot, bot.entity.position.offset(0, i+2, 0));
        if (!block) return 'unknown (incomplete scan)';
        // Ignore and continue
        if (ignore_blocks.includes(block.name)) continue;
        // Defaults to any block
        block_above = block;
        height = i;
        break;
    }

    if (ignore_blocks.includes(block_above.name)) return 'none';
    
    return `${block_above.name} (${height} blocks up)`;
}


export function getNearestBlocks(bot, block_types=null, distance=8, count=10000) {
    /**
     * Get a list of the nearest blocks of the given types.
     * @param {Bot} bot - The bot to get the nearest block for.
     * @param {string[]} block_types - The names of the blocks to search for.
     * @param {number} distance - The maximum distance to search, default 16.
     * @param {number} count - The maximum number of blocks to find, default 10000.
     * @returns {Block[]} - The nearest blocks of the given type.
     * @example
     * let woodBlocks = world.getNearestBlocks(bot, ['oak_log', 'birch_log'], 16, 1);
     **/
    // if blocktypes is not a list, make it a list
    let block_ids = [];
    if (block_types === null) {
        block_ids = mc.getAllBlockIds(['air']);
    }
    else {
        if (!Array.isArray(block_types))
            block_types = [block_types];
        const unknown = [];
        for (const block_type of block_types) {
            const id = mc.getBlockId(block_type);
            if (id === null) unknown.push(block_type);
            else block_ids.push(id);
        }
        if (block_ids.length === 0) {
            if (unknown.length === 0) return [];
            throw new Error(`Unknown block name${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. Use the block's own name, such as "oak_log".`);
        }
    }
    return getNearestBlocksWhere(bot, block_ids, distance, count);  
}

const MAX_BLOCK_SEARCH_DISTANCE = 128;
const MAX_BLOCK_SEARCH_COUNT = 4000;

export function getNearestBlocksWhere(bot, predicate, distance=8, count=10000) {
    /**
     * Get a list of the nearest blocks that satisfy the given predicate.
     * @param {Bot} bot - The bot to get the nearest blocks for.
     * @param {function} predicate - The predicate to filter the blocks.
     * @param {number} distance - The maximum distance to search, default 16.
     * @param {number} count - The maximum number of blocks to find, default 10000.
     * @returns {Block[]} - The nearest blocks that satisfy the given predicate.
     * @example
     * let waterBlocks = world.getNearestBlocksWhere(bot, block => block.name === 'water', 16, 10);
     **/
    const requestedDistance = Number(distance);
    const requestedCount = Number(count);
    distance = Number.isFinite(requestedDistance)
        ? Math.min(Math.max(requestedDistance, 1), MAX_BLOCK_SEARCH_DISTANCE)
        : 8;
    count = Number.isFinite(requestedCount)
        ? Math.min(Math.max(Math.floor(requestedCount), 1), MAX_BLOCK_SEARCH_COUNT)
        : MAX_BLOCK_SEARCH_COUNT;
    let positions = [];
    try {
        positions = worldQueries().findBlocks(bot, {matching: predicate, maxDistance: distance, count});
    } catch (error) {
        console.warn('findBlocks failed:', error?.message || error);
        throw new Error(`World block search failed: ${error?.message || error}`, { cause: error });
    }
    const blocks = (Array.isArray(positions) ? positions : [])
        .map(position => position ? worldQueries().blockAt(bot, position) : null)
        .filter(Boolean);
    return blocks;
}


export function getNearestBlock(bot, block_type, distance=16) {
     /**
     * Get the nearest block of the given type.
     * @param {Bot} bot - The bot to get the nearest block for.
     * @param {string} block_type - The name of the block to search for.
     * @param {number} distance - The maximum distance to search, default 16.
     * @returns {Block} - The nearest block of the given type.
     * @example
     * let coalBlock = world.getNearestBlock(bot, 'coal_ore', 16);
     **/
    let blocks = getNearestBlocks(bot, block_type, distance, 1);
    if (blocks.length > 0) {
        return blocks[0];
    }
    return null;
}


export function getNearbyEntities(bot, maxDistance=16) {
    let entities = [];
    for (const entity of worldQueries().entities(bot)) {
        const distance = entity.position.distanceTo(bot.entity.position);
        if (distance > maxDistance) continue;
        entities.push({ entity: entity, distance: distance });
    }
    entities.sort((a, b) => a.distance - b.distance);
    let res = [];
    for (let i = 0; i < entities.length; i++) {
        res.push(entities[i].entity);
    }
    return res;
}

export function getNearestEntityWhere(bot, predicate, maxDistance=16) {
    return worldQueries().nearestEntity(bot, entity => predicate(entity) && bot.entity.position.distanceTo(entity.position) < maxDistance);
}


/** Look up a player's server-list record, optionally requiring a currently visible entity. */
export function getPlayerEntry(bot, username, { visibleOnly = false } = {}) {
    const entries = Object.entries(bot.players ?? {}).filter(([, player]) => !visibleOnly || player.entity);
    const lower = String(username).toLowerCase();
    const nameOf = ([key, player]) => player.username ?? key;
    const match = entries.find(entry => nameOf(entry) === username)
        ?? entries.find(entry => String(nameOf(entry)).toLowerCase() === lower);
    return match?.[1] ?? null;
}

/** Resolve only players in the bot's current world knowledge, respecting fair-play perception. */
export function getPlayerEntity(bot, username) {
    const players = worldQueries().entities(bot).filter(entity => entity.type === 'player');
    const lower = String(username).toLowerCase();
    return players.find(entity => entity.username === username)
        ?? players.find(entity => entity.username?.toLowerCase() === lower)
        ?? null;
}

export function getNearbyPlayers(bot, maxDistance) {
    if (maxDistance == null) maxDistance = 16;
    let players = [];
    for (const entity of worldQueries().entities(bot)) {
        const distance = entity.position.distanceTo(bot.entity.position);
        if (distance > maxDistance) continue;
        if (entity.type == 'player' && entity.username != bot.username) {
            players.push({ entity: entity, distance: distance });
        } 
    }
    players.sort((a, b) => a.distance - b.distance);
    let res = [];
    for (let i = 0; i < players.length; i++) {
        res.push(players[i].entity);
    }
    return res;
}

// Helper function to get villager profession from metadata
export function getVillagerProfession(entity) {
    const professions = {
        0: 'Unemployed',
        1: 'Armorer',
        2: 'Butcher',
        3: 'Cartographer',
        4: 'Cleric',
        5: 'Farmer',
        6: 'Fisherman',
        7: 'Fletcher',
        8: 'Leatherworker',
        9: 'Librarian',
        10: 'Mason',
        11: 'Nitwit',
        12: 'Shepherd',
        13: 'Toolsmith',
        14: 'Weaponsmith'
    };
    const metadata = entity?.metadata;
    if (!metadata || typeof metadata !== 'object' || metadata[16] === true) return 'Unknown';

    // Profession and level travel together in a villager-data metadata value.
    // Other numeric metadata (including the head-shake timer) is not a profession ID.
    const villagerData = Object.values(metadata)
        .find(value => value && typeof value === 'object' && value.villagerProfession !== undefined);
    if (villagerData) {
        const professionName = professions[villagerData.villagerProfession] || 'Unknown';
        const level = Number.isInteger(villagerData.level) && villagerData.level > 0 ? villagerData.level : 1;
        return `${professionName} L${level}`;
    }

    // An adult villager without a profession entry has no assigned job.
    return 'Unemployed L1';
}
export function getInventoryCounts(bot) {
    /**
     * Get an object representing the bot's inventory.
     * @param {Bot} bot - The bot to get the inventory for.
     * @returns {object} - An object with item names as keys and counts as values.
     * @example
     * let inventory = world.getInventoryCounts(bot);
     * let oakLogCount = inventory['oak_log'];
     * let hasWoodenPickaxe = inventory['wooden_pickaxe'] > 0;
     **/
    let inventory = {};
    for (let index = 0; index < bot.inventory.slots.length; index++) {
        // Slots 5 to 8 are the armor the bot wears, which !inventory lists apart. It isn't carried.
        if (index >= 5 && index <= 8) continue;
        const slot = bot.inventory.slots[index];
        if (slot != null && slot.name) {
            if (inventory[slot.name] == null) {
                inventory[slot.name] = 0;
            }
            inventory[slot.name] += slot.count;
        }
    }
    return inventory;
}


export function getCraftableItems(bot) {
    /**
     * Get a list of all items that can be crafted with the bot's current inventory.
     * @param {Bot} bot - The bot to get the craftable items for.
     * @returns {string[]} - A list of all items that can be crafted.
     * @example
     * let craftableItems = world.getCraftableItems(bot);
     **/
    let table = getNearestBlock(bot, 'crafting_table');
    if (!table) {
        for (const item of bot.inventory.items()) {
            if (item != null && item.name === 'crafting_table') {
                table = item;
                break;
            }
        }
    }
    let res = [];
    for (const item of mc.getAllItems()) {
        let recipes = bot.recipesFor(item.id, null, 1, table);
        if (recipes.length > 0)
            res.push(item.name);
    }
    return res;
}


export function getPosition(bot) {
    /**
     * Get your position in the world (Note that y is vertical).
     * @param {Bot} bot - The bot to get the position for.
     * @returns {Vec3} - An object with x, y, and x attributes representing the position of the bot.
     * @example
     * let position = world.getPosition(bot);
     * let x = position.x;
     **/
    return bot.entity.position;
}


/** Whether Mineflayer currently has the chunk column for a block position loaded. */
export function isChunkLoaded(bot, x, z) {
    return Boolean(bot.world?.getColumn?.(Math.floor(x) >> 4, Math.floor(z) >> 4));
}

export function getNearbyEntityTypes(bot) {
    /**
     * Get a list of all nearby mob types.
     * @param {Bot} bot - The bot to get nearby mobs for.
     * @returns {string[]} - A list of all nearby mobs.
     * @example
     * let mobs = world.getNearbyEntityTypes(bot);
     **/
    let mobs = getNearbyEntities(bot, 16);
    let found = [];
    for (let i = 0; i < mobs.length; i++) {
        if (!found.includes(mobs[i].name)) {
            found.push(mobs[i].name);
        }
    }
    return found;
}

export function isEntityType(name) {
    /**
     * Check if a given name is a valid entity type.
     * @param {string} name - The name of the entity type to check.
     * @returns {boolean} - True if the name is a valid entity type, false otherwise.
     */
    return mc.getEntityId(name) !== null;
}

export function getNearbyPlayerNames(bot) {
    /**
     * Get a list of all nearby player names.
     * @param {Bot} bot - The bot to get nearby players for.
     * @returns {string[]} - A list of all nearby players.
     * @example
     * let players = world.getNearbyPlayerNames(bot);
     **/
    let players = getNearbyPlayers(bot, 64);
    let found = [];
    for (let i = 0; i < players.length; i++) {
        if (!found.includes(players[i].username) && players[i].username != bot.username) {
            found.push(players[i].username);
        }
    }
    return found;
}


export function getNearbyBlockTypes(bot, distance=16) {
    /**
     * Get a list of all nearby block names.
     * @param {Bot} bot - The bot to get nearby blocks for.
     * @param {number} distance - The maximum distance to search, default 16.
     * @returns {string[]} - A list of all nearby blocks.
     * @example
     * let blocks = world.getNearbyBlockTypes(bot);
     **/
    let blocks = getNearestBlocks(bot, null, distance);
    let found = [];
    for (let i = 0; i < blocks.length; i++) {
        if (!found.includes(blocks[i].name)) {
            found.push(blocks[i].name);
        }
    }
    return found;
}

export async function isClearPath(bot, target) {
    /**
     * Check if there is a path to the target that requires no digging, scaffolding or placing blocks.
     * Continue across the pathfinder's partial search slices until it finds a path or reaches the budget.
     * @param {Bot} bot - The bot to get the path for.
     * @param {Entity} target - The target to path to.
     * @returns {boolean} - True if there is a clear path, false otherwise.
     */
    const movements = new pf.Movements(bot);
    movements.canDig = false;
    movements.canPlaceOn = false;
    movements.canOpenDoors = false;
    movements.scafoldingBlocks = [];
    movements.allow1by1towers = false;

    const goal = new pf.goals.GoalNear(target.position.x, target.position.y, target.position.z, 1);
    const getPathFromTo = bot.pathfinder?.getPathFromTo;
    if (typeof getPathFromTo !== 'function') return false;

    const timeoutMs = 100;
    const startedAt = Date.now();
    const search = getPathFromTo.call(bot.pathfinder, movements, bot.entity.position, goal, { timeout: timeoutMs });
    if (!search || typeof search[Symbol.iterator] !== 'function') return false;

    let lastResult = null;
    for (const entry of search) {
        lastResult = entry?.result ?? null;
        if (lastResult?.status !== 'partial' || Date.now() - startedAt >= timeoutMs) break;
        await new Promise(resolve => setImmediate(resolve));
    }
    return lastResult?.status === 'success';
}

export function shouldPlaceTorch(bot) {
    if (!bot.modes.isOn('torch_placing') || bot.interrupt_code) return false;
    const pos = getPosition(bot);
    // TODO: check light level instead of nearby torches, block.light is broken
    let nearest_torch = getNearestBlock(bot, 'torch', 6);
    if (!nearest_torch)
        nearest_torch = getNearestBlock(bot, 'wall_torch', 6);
    if (!nearest_torch) {
        const block = bot.blockAt(pos);
        let has_torch = bot.inventory.findInventoryItem('torch');
        return has_torch && block?.name === 'air';
    }
    return false;
}

export function getBiomeName(bot) {
    /**
     * Get the name of the biome the bot is in.
     * @param {Bot} bot - The bot to get the biome for.
     * @returns {string} - The name of the biome.
     * @example
     * let biome = world.getBiomeName(bot);
     **/
    const biomeId = bot.world.getBiome(bot.entity.position);
    // The game data may have no entry for this biome (a server newer than the data, for one). The bot's
    // status is built from this on every prompt, so an error here stops it from answering at all.
    return mc.getAllBiomes()[biomeId]?.name ?? 'unknown';
}
