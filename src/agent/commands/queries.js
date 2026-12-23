import * as world from '../library/world.js';
import * as mc from '../../utils/mcdata.js';
import { getCommandDocs } from './index.js';
import convoManager from '../conversation.js';
import { load } from 'cheerio';
import { Vec3 } from 'vec3';
import { worldQueries } from '../library/world_queries.js';

const pad = (str) => {
    return '\n' + str + '\n';
}

/**
 * Search the Minecraft item/block catalogue without depending on the invalid-name suggestion feature.
 * Prefix matches rank first, then remaining substring matches are ordered deterministically.
 * One extra internal result slot supports an accurate "and more" indicator for the public 1–200 limit.
 */
export function searchCatalogueNames(query, kind = 'both', limit = 25) {
    if (!['items', 'blocks', 'both'].includes(kind)) {
        throw new TypeError("kind must be 'items', 'blocks', or 'both'");
    }
    const maximum = Number.isSafeInteger(limit) ? Math.min(201, Math.max(0, limit)) : 25;
    const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
    if (maximum === 0 || !/[a-z0-9]/.test(needle)) return [];

    const names = [];
    if (kind === 'items' || kind === 'both') {
        for (const item of mc.getAllItems()) {
            if (typeof item?.name === 'string' && item.name.toLowerCase().includes(needle)) names.push(item.name);
        }
    }
    if (kind === 'blocks' || kind === 'both') {
        for (const block of mc.getAllBlocks()) {
            if (typeof block?.name === 'string' && block.name.toLowerCase().includes(needle)) names.push(block.name);
        }
    }
    return [...new Set(names)].sort((a, b) => {
        const prefixOrder = Number(!a.toLowerCase().startsWith(needle)) - Number(!b.toLowerCase().startsWith(needle));
        return prefixOrder || (a < b ? -1 : a > b ? 1 : 0);
    }).slice(0, maximum);
}

// queries are commands that just return strings and don't affect anything in the world
export const queryList = [
    {
        name: "!stats",
        description: "Get your bot's location, health, hunger, and time of day.", 
        perform: function (agent) {
            let bot = agent.bot;
            let res = 'STATS';
            let pos = bot.entity.position;
            // display position to 2 decimal places
            res += `\n- Position: x: ${pos.x.toFixed(2)}, y: ${pos.y.toFixed(2)}, z: ${pos.z.toFixed(2)}`;
            // Gameplay
            res += `\n- Gamemode: ${bot.game.gameMode}`;
            res += `\n- Health: ${Math.round(bot.health)} / 20`;
            res += `\n- Hunger: ${Math.round(bot.food)} / 20`;
            res += `\n- Biome: ${world.getBiomeName(bot)}`;
            let weather = "Clear";
            if (bot.rainState > 0)
                weather = "Rain";
            if (bot.thunderState > 0)
                weather = "Thunderstorm";
            res += `\n- Weather: ${weather}`;
            // let block = bot.blockAt(pos);
            // res += `\n- Artficial light: ${block.skyLight}`;
            // res += `\n- Sky light: ${block.light}`;
            // light properties are bugged, they are not accurate


            // the clock, where tick 0 of the day is 6:00 am, and the part of the day after it
            const ticks = bot.time.timeOfDay;
            const minutes = Math.floor(((ticks + 6000) % 24000) * 0.06);
            const hour = Math.floor(minutes / 60);
            const clock = `${hour % 12 || 12}:${String(minutes % 60).padStart(2, '0')} ${hour < 12 ? 'am' : 'pm'}`;
            res += `\n- Time: ${clock} (${ticks < 6000 ? 'Morning' : ticks < 12000 ? 'Afternoon' : 'Night'})`;

            // get the bot's current action
            let action = agent.actions.currentActionLabel;
            if (agent.isIdle())
                action = 'Idle';
            res += `\n- Current Action: ${action}`;


            let players = world.getNearbyPlayerNames(bot);
            let bots = convoManager.getInGameAgents().filter(b => b !== agent.name);
            players = players.filter(p => !bots.includes(p));

            res += '\n- Nearby Human Players: ' + (players.length > 0 ? players.join(', ') : 'None.');
            res += '\n- Nearby Bot Players: ' + (bots.length > 0 ? bots.join(', ') : 'None.');

            res += '\n' + agent.bot.modes.getMiniDocs() + '\n';
            return pad(res);
        }
    },
    {
        name: "!inventory",
        description: "Get your bot's inventory.",
        perform: function (agent) {
            let bot = agent.bot;
            let inventory = world.getInventoryCounts(bot);
            let res = 'INVENTORY';
            for (const item in inventory) {
                if (inventory[item] && inventory[item] > 0)
                    res += `\n- ${item}: ${inventory[item]}`;
            }
            if (res === 'INVENTORY') {
                res += ': Nothing';
            }
            else if (agent.bot.game.gameMode === 'creative') {
                res += '\n(You have infinite items in creative mode. You do not need to gather resources!!)';
            }

            let helmet = bot.inventory.slots[5];
            let chestplate = bot.inventory.slots[6];
            let leggings = bot.inventory.slots[7];
            let boots = bot.inventory.slots[8];
            res += '\nWEARING: ';
            if (helmet)
                res += `\nHead: ${helmet.name}`;
            if (chestplate)
                res += `\nTorso: ${chestplate.name}`;
            if (leggings)
                res += `\nLegs: ${leggings.name}`;
            if (boots)
                res += `\nFeet: ${boots.name}`;
            if (!helmet && !chestplate && !leggings && !boots)
                res += 'Nothing';

            // these are in the counts above too: this says which of them are in the hands
            const offHandSlot = typeof bot.getEquipmentDestSlot === 'function'
                ? bot.getEquipmentDestSlot('off-hand') : 45;
            const off_hand = bot.inventory.slots?.[offHandSlot];
            if (bot.heldItem || off_hand) {
                res += '\nHOLDING: ';
                if (bot.heldItem)
                    res += `\nMain hand: ${bot.heldItem.name}`;
                if (off_hand)
                    res += `\nOff hand: ${off_hand.name}`;
            }

            return pad(res);
        }
    },
    {
        name: "!nearbyBlocks",
        description: "Get the blocks near the bot.",
        perform: function (agent) {
            let bot = agent.bot;
            let res = 'NEARBY_BLOCKS';
            let blocks = world.getNearestBlocks(bot);
            let block_details = new Set();
            
            for (let block of blocks) {
                let details = block.name;
                if (block.name === 'water' || block.name === 'lava') {
                    details += block.metadata === 0 ? ' (source)' : ' (flowing)';
                }
                block_details.add(details);
            }
            for (let details of block_details) {
                res += `\n- ${details}`;
            }
            if (block_details.size === 0) {
                res += ': none';
            } 
            else {
                res += '\n- ' + world.getSurroundingBlocks(bot).join('\n- ');
                res += `\n- First Solid Block Above Head: ${world.getFirstBlockAboveHead(bot, null, 32)}`;
            }
            return pad(res);
        }
    },
    {
        name: "!blockAt",
        description: "Get the block at the given coordinates, including its state like facing or half.",
        params: {
            'x': { type: 'int', description: 'x coordinate' },
            'y': { type: 'int', description: 'y coordinate' },
            'z': { type: 'int', description: 'z coordinate' }
        },
        perform: function (agent, x, y, z) {
            const pos = new Vec3(x, y, z);
            const block = worldQueries(agent.bot).believedAt(agent.bot, pos);
            if (!block) {
                const why = worldQueries(agent.bot).whyNoBlock(agent.bot, pos);
                return pad(why === 'unseen'
                    ? `The block at (${x}, ${y}, ${z}) has not been seen.`
                    : `The block at (${x}, ${y}, ${z}) is too far away to read.`);
            }
            const properties = typeof block.getProperties === 'function' ? block.getProperties() : {};
            const state = Object.entries(properties).map(([key, value]) => `${key}=${value}`).join(',');
            return pad(`Block at (${x}, ${y}, ${z}): ${block.name}${state ? `[${state}]` : ''}`);
        }
    },
    {
        name: "!scanBlocks",
        description: "List the blocks inside a box between two corners. Boxes of up to 2048 blocks also get a top-down map of every layer. Blocks only, no entities.",
        params: {
            'x1': { type: 'int', description: 'x coordinate of the first corner' },
            'y1': { type: 'int', description: 'y coordinate of the first corner' },
            'z1': { type: 'int', description: 'z coordinate of the first corner' },
            'x2': { type: 'int', description: 'x coordinate of the opposite corner' },
            'y2': { type: 'int', description: 'y coordinate of the opposite corner' },
            'z2': { type: 'int', description: 'z coordinate of the opposite corner' }
        },
        perform: function (agent, x1, y1, z1, x2, y2, z2) {
            return pad(world.scanBlocks(agent.bot, x1, y1, z1, x2, y2, z2));
        }
    },
    {
        name: "!craftable",
        description: "Get the craftable items with the bot's inventory.",
        perform: function (agent) {
            // Sorted so the list is stable and scannable rather than in catalogue order, and headed
            // with a count so a long list reads as a summary first.
            let craftable = world.getCraftableItems(agent.bot).sort();
            let res = craftable.length
                ? `CRAFTABLE_ITEMS (${craftable.length}):`
                : 'CRAFTABLE_ITEMS: none';
            for (const item of craftable) {
                res += `\n- ${item}`;
            }
            return pad(res);
        }
    },
    {
        name: "!entities",
        description: "Get the nearby players and entities, with the id and position of each entity.",
        params: {
            'range': { type: 'int', description: 'How far to look for entities, in blocks.', domain: [1, 128, '[]'], optional: true, default: 32 }
        },
        perform: function (agent, range = 32) {
            let bot = agent.bot;
            let res = 'NEARBY_ENTITIES';
            let players = world.getNearbyPlayerNames(bot);
            let bots = convoManager.getInGameAgents().filter(b => b !== agent.name);
            // a bot is nearby when it is seen, like a player; the rest are elsewhere in the world
            const seen = new Set(players);
            players = players.filter(p => !bots.includes(p));

            for (const player of players) {
                res += `\n- Human player: ${player}`;
            }
            const botLine = (name) => `\n- Bot player: ${name}`;
            for (const name of bots.filter(b => seen.has(b))) res += botLine(name);
            const others = bots.filter(b => !seen.has(b));

            // every entity by type, nearest first, each with the id a command can take and where it is
            const MAX_LISTED = 6; // of one type: a herd is not listed whole. Villagers are, since trading takes their ids
            const byType = new Map();
            const dropped = []; // items on the ground are only counted: there can be a great many
            for (const entity of world.getNearbyEntities(bot, range)) {
                if (entity.name === 'item') dropped.push(entity);
                if (entity.type === 'player' || entity.name === 'item' || entity === bot.entity)
                    continue;
                if (!byType.has(entity.name)) byType.set(entity.name, []);
                byType.get(entity.name).push(entity);
            }
            for (const [entityType, entities] of byType) {
                const shown = entityType === 'villager' ? entities.length : MAX_LISTED;
                const listed = entities.slice(0, shown).map(entity => {
                    const { x, y, z } = entity.position.floored();
                    let note = '';
                    const villager = mc.villagerOf(entity);
                    if (villager) {
                        note = villager.baby ? ' (baby, cannot trade)' : ` (${world.getVillagerProfession(entity)})`;
                    }
                    return `id ${entity.id}${note} at (${x}, ${y}, ${z}), ${Math.round(entity.position.distanceTo(bot.entity.position))} away`;
                });
                const more = entities.length > shown ? `, and ${entities.length - shown} more further away` : '';
                res += `\n- entities: ${entities.length} ${entityType}(s): ${listed.join('; ')}${more}`;
            }

            if (dropped.length) {
                const { x, y, z } = dropped[0].position.floored();
                res += `\n- dropped items: ${dropped.length}, nearest at (${x}, ${y}, ${z})`;
            }

            if (res == 'NEARBY_ENTITIES') {
                res += ': none';
            }
            if (others.length) res += '\nOther bots in world:' + others.map(botLine).join('');
            return pad(res);
        }
    },
    {
        name: "!modes",
        description: "Get all available modes and their docs and see which are on/off.",
        perform: function (agent) {
            return agent.bot.modes.getDocs();
        }
    },
    {
        name: '!savedPlaces',
        description: 'List all saved locations.',
        perform: async function (agent) {
            return "Saved place names: " + agent.memory_bank.getKeys();
        }
    }, 
    {
        name: '!getCraftingPlan',
        description: "Provides a comprehensive crafting plan for a specified item. This includes a breakdown of required ingredients, the exact quantities needed, and an analysis of missing ingredients or extra items needed based on the bot's current inventory.",
        params: {
            targetItem: { 
                type: 'string', 
                description: 'The item that we are trying to craft' 
            },
            quantity: { 
                type: 'int',
                description: 'The quantity of the item that we are trying to craft',
                optional: true,
                domain: [1, Infinity, '[)'], // Quantity must be at least 1,
                default: 1
            }
        },
        perform: function (agent, targetItem, quantity = 1) {
            let bot = agent.bot;

            // Fetch the bot's inventory
            const curr_inventory = world.getInventoryCounts(bot); 
            const target_item = targetItem;
            let existingCount = curr_inventory[target_item] || 0;
            let prefixMessage = '';
            if (existingCount > 0) {
                curr_inventory[target_item] -= existingCount;
                prefixMessage = `You already have ${existingCount} ${target_item} in your inventory. If you need to craft more,\n`;
            }

            // Generate crafting plan
            try {
                let craftingPlan = mc.getDetailedCraftingPlan(target_item, quantity, curr_inventory);
                craftingPlan = prefixMessage + craftingPlan;
                return pad(craftingPlan);
            } catch (error) {
                console.error("Error generating crafting plan:", error);
                return `An error occurred while generating the crafting plan: ${error.message}`;
            }
            
            
        },
    },
    {
        name: '!searchWiki',
        description: 'Search the Minecraft Wiki for the given query.',
        params: {
            'query': { type: 'string', description: 'The query to search for.' }
        },
        perform: async function (agent, query) {
            const url = `https://minecraft.wiki/w/${query}`
            try {
                const response = await fetch(url);
                if (response.status === 404) {
                  return `${query} was not found on the Minecraft Wiki. Try adjusting your search term.`;
                }
                const html = await response.text();
                const $ = load(html);
            
                const parserOutput = $("div.mw-parser-output");
                
                parserOutput.find("table.navbox").remove();

                const divContent = parserOutput.text();
            
                return divContent.trim();
              } catch (error) {
                console.error("Error fetching or parsing HTML:", error);
                return `The following error occurred: ${error}`
              }
        }
    },
    {
        name: '!findNames',
        description: 'Search the Minecraft item and block catalogues for names containing text. Use kind "items", "blocks", or "both" (default). Example: !findNames("log", "both", 10). This returns names only; it does not search the world.',
        params: {
            'query': { type: 'string', description: 'Text contained in the item or block name, for example log or stairs.' },
            'kind': { type: 'string', description: 'Which catalogue to search: items, blocks, or both.', optional: true, default: 'both' },
            'limit': { type: 'int', description: 'Maximum number of names to return (1–200).', domain: [1, 200, '[]'], optional: true, default: 25 }
        },
        perform: function (_agent, query, kind = 'both', limit = 25) {
            if (!['items', 'blocks', 'both'].includes(kind)) {
                return pad('Search kind must be "items", "blocks", or "both".');
            }
            const matches = searchCatalogueNames(query, kind, limit + 1);
            const names = matches.slice(0, limit);
            const hasMore = matches.length > limit;
            const label = kind === 'both' ? 'ITEMS AND BLOCKS' : kind.toUpperCase();
            let res = `${label} containing "${query}":`;
            if (names.length === 0) {
                res += ' none. Try a shorter text fragment.';
            } else {
                for (const name of names) res += `\n- ${name}`;
                if (hasMore) res += '\n(and more; raise limit or narrow the query)';
            }
            return pad(res);
        }
    },
    {
        name: '!findNearestBlock',
        description: 'Report the nearest currently loaded/readable block of one or more exact types within a range, without moving. This searches the bot’s available world data, not the entire Minecraft world. Example: !findNearestBlock("crafting_table", 32).',
        params: {
            'block_types': { type: 'string', description: 'One exact block name, or several exact names separated by commas.' },
            'range': { type: 'int', description: 'Maximum search distance in blocks (1–128).', domain: [1, 128, '[]'], optional: true, default: 64 }
        },
        perform: function (agent, block_types, range = 64) {
            const names = [...new Set(String(block_types).split(',').map(name => mc.normalizeMinecraftName(name.trim()).toLowerCase()).filter(Boolean))];
            if (names.length === 0) return pad('Give at least one block name to search for.');
            if (names.length > 8) return pad('Search up to 8 block types at a time.');

            const bot = agent.bot;
            let result = `NEAREST ${names.length === 1 ? 'BLOCK' : 'BLOCKS'} within ${range} blocks:`;
            let found = 0;
            let searchFailed = false;
            for (const name of names) {
                if (mc.getBlockId(name) == null) {
                    const suggestions = searchCatalogueNames(name, 'blocks', 5);
                    const hint = suggestions.length ? ` Matching blocks containing "${name}": ${suggestions.join(", ")}.` : "";
                    result += `\n- ${name}: not a known block.${hint}`;
                    continue;
                }
                try {
                    const block = world.getNearestBlock(bot, name, range);
                    if (!block) {
                        result += `\n- ${name}: none within ${range} blocks`;
                        continue;
                    }
                    const distance = Math.round(bot.entity.position.distanceTo(block.position));
                    result += `\n- ${name} at (${block.position.x}, ${block.position.y}, ${block.position.z}), ${distance} away`;
                    found++;
                } catch (error) {
                    searchFailed = true;
                    result += `\n- ${name}: search failed (${error?.message || 'unknown error'})`;
                }
            }
            if (found === 0 && !searchFailed && names.every(name => mc.getBlockId(name) != null)) {
                result += '\n(No matching block was found in the bot’s available world data.)';
            }
            return pad(result);
        }
    },
    {
        name: '!recipes',
        description: 'List every crafting recipe for a valid item, including ingredient counts and output count. Example: !recipes("stick").',
        params: {
            'item': { type: 'ItemName', description: 'Exact item name to inspect.' }
        },
        perform: function (_agent, item) {
            const recipes = mc.getItemCraftingRecipes(item);
            if (!recipes?.length) return pad(`${item} has no crafting recipe.`);
            let result = `RECIPES for ${item}:`;
            for (const [ingredients, { craftedCount }] of recipes) {
                const parts = Object.entries(ingredients).map(([name, count]) => `${count} ${name}`);
                result += `\n- ${parts.join(' + ')} -> ${craftedCount} ${item}`;
            }
            return pad(result);
        }
    },
    {
        name: '!help',
        description: 'Lists all available commands and their descriptions.',
        perform: async function (agent) {
            return getCommandDocs(agent);
        }
    },
];
