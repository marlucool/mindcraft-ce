import { Vec3 } from 'vec3';
import * as skills from '../library/skills.js';
import { REPLACEABLE_PLACEMENT_BLOCKS } from '../library/skills.js';
import * as world from '../library/world.js';
import * as mc from '../../utils/mcdata.js';
import { blockSatisfied, getTypeOfGeneric, rotateXZ } from './utils.js';


export class BuildGoal {
    constructor(agent) {
        this.agent = agent;
    }

    async wrapSkill(func) {
        if (!this.agent.isIdle())
            return false;
        // Keep successive block actions at least one game tick apart. Without this,
        // fast build loops can trigger ActionManager's rapid-action shutdown guard.
        const stopCount = this.agent.actions.stopCount;
        await new Promise(resolve => setTimeout(resolve, 50));
        if (!this.agent.isIdle() || this.agent.actions.stopCount !== stopCount)
            return false;
        let res = await this.agent.actions.runAction('BuildGoal', func);
        return res.success === true && !res.interrupted;
    }

    async executeNext(goal, position = null, orientation = null) {
        if (!Array.isArray(goal?.blocks) || !Array.isArray(goal.blocks[0]) ||
            !Array.isArray(goal.blocks[0][0]) || goal.blocks.length === 0) {
            return {missing: {}, acted: false, position: null, orientation, blocked: true,
                error: 'The construction template has no valid block layers.'};
        }

        const sizex = goal.blocks[0][0].length;
        const sizez = goal.blocks[0].length;
        const sizey = goal.blocks.length;
        const offset = Number.isSafeInteger(goal.offset) ? goal.offset : 0;
        if (sizex < 1 || sizez < 1) {
            return {missing: {}, acted: false, position: null, orientation, blocked: true,
                error: 'The construction template has an empty footprint.'};
        }

        if (orientation === null) orientation = Math.floor(Math.random() * 4);
        if (!Number.isInteger(orientation) || orientation < 0 || orientation > 3) {
            return {missing: {}, acted: false, position: null, orientation, blocked: true,
                error: 'The construction orientation must be between 0 and 3.'};
        }

        // A quarter-turn swaps the footprint's width and depth. Search for the
        // complete footprint once; accepting a smaller patch would allow the
        // remainder of the build to overlap occupied or unsupported cells.
        const width = orientation % 2 === 1 ? sizez : sizex;
        const depth = orientation % 2 === 1 ? sizex : sizez;
        if (!position) {
            position = world.getNearestFreeSpace(this.agent.bot, width, 16, depth, sizey, offset);
            if (!position) {
                return {
                    missing: {},
                    acted: false,
                    position: null,
                    orientation,
                    error: 'No suitable free space was found for the complete construction footprint.'
                };
            }
        }

        const inventory = world.getInventoryCounts(this.agent.bot);
        const missing = {};
        let acted = false;
        for (let y = offset; y < sizey + offset; y++) {
            for (let z = 0; z < depth; z++) {
                for (let x = 0; x < width; x++) {
                    const [rx, rz] = rotateXZ(x, z, orientation, sizex, sizez);
                    const ry = y - offset;
                    const block_name = goal.blocks[ry]?.[rz]?.[rx];
                    if (block_name === undefined) {
                        return {missing, acted, position, orientation, blocked: true,
                            error: `The construction template is missing a block entry at layer ${ry}, row ${rz}, column ${rx}.`};
                    }
                    if (block_name === null || block_name === '') continue;

                    const world_pos = new Vec3(position.x + x, position.y + y, position.z + z);
                    let current_block = this.agent.bot.blockAt(world_pos);
                    if (current_block === null) {
                        return {
                            missing,
                            acted,
                            position,
                            orientation,
                            blocked: true,
                            error: `World data is not loaded at ${world_pos}; construction progress is unverified.`
                        };
                    }

                    if (!blockSatisfied(block_name, current_block)) {
                        acted = true;

                        if (current_block.name !== 'air') {
                            const cleared = await this.wrapSkill(async () => {
                                const latest = this.agent.bot.blockAt(world_pos);
                                if (latest === null) return false;
                                if (latest.name === 'air' || blockSatisfied(block_name, latest)) return true;
                                return await skills.breakBlockAt(this.agent.bot, world_pos.x, world_pos.y, world_pos.z);
                            });
                            if (!cleared) return {
                                missing, acted, position, orientation, blocked: true,
                                error: `Could not safely clear the block at ${world_pos}; construction progress is incomplete.`
                            };
                            current_block = this.agent.bot.blockAt(world_pos);
                            if (current_block === null) {
                                return {missing, acted, position, orientation, blocked: true,
                                    error: `World data is not loaded at ${world_pos}; construction progress is unverified.`};
                            }
                            if (blockSatisfied(block_name, current_block)) continue;
                            if (!REPLACEABLE_PLACEMENT_BLOCKS.includes(current_block.name)) return {
                                missing, acted, position, orientation, blocked: true,
                                error: `The block at ${world_pos} was not cleared; construction progress is incomplete.`
                            };
                        }

                        if (block_name !== 'air') {
                            const block_typed = getTypeOfGeneric(this.agent.bot, block_name);
                            if (inventory[block_typed] > 0) {
                                let blockWasAlreadySatisfied = false;
                                const placedSuccessfully = await this.wrapSkill(async () => {
                                    const latest = this.agent.bot.blockAt(world_pos);
                                    if (latest === null) return false;
                                    if (blockSatisfied(block_name, latest)) {
                                        blockWasAlreadySatisfied = true;
                                        return true;
                                    }
                                    if (!REPLACEABLE_PLACEMENT_BLOCKS.includes(latest.name)) return false;
                                    return await skills.placeBlock(this.agent.bot, block_typed, world_pos.x, world_pos.y, world_pos.z);
                                });
                                if (!placedSuccessfully) return {
                                    missing, acted, position, orientation, blocked: true,
                                    error: `Could not place the required block at ${world_pos}; construction progress is incomplete.`
                                };
                                const placed = this.agent.bot.blockAt(world_pos);
                                if (placed === null) {
                                    return {missing, acted, position, orientation, blocked: true,
                                        error: `World data is not loaded at ${world_pos}; construction progress is unverified.`};
                                }
                                if (!blockSatisfied(block_name, placed)) return {
                                    missing, acted, position, orientation, blocked: true,
                                    error: `The required block at ${world_pos} was not verified; construction progress is incomplete.`
                                };
                                if (!blockWasAlreadySatisfied) inventory[block_typed]--;
                            } else {
                                missing[block_typed] = (missing[block_typed] ?? 0) + 1;
                            }
                        }
                    }
                }
            }
        }
        return {missing, acted, position, orientation};
    }

}
