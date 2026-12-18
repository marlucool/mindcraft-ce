import { readdirSync, readFileSync } from 'fs';
import Vec3 from 'vec3';
import { NPCData } from './data.js';
import { ItemGoal } from './item_goal.js';
import { BuildGoal } from './build_goal.js';
import { itemSatisfied, rotateXZ } from './utils.js';
import * as skills from '../library/skills.js';
import * as world from '../library/world.js';
import * as mc from '../../utils/mcdata.js';


export class NPCContoller {
    constructor(agent) {
        this.agent = agent;
        this.data = NPCData.fromObject(agent.prompter.profile.npc);
        this.temp_goals = [];
        this.item_goal = new ItemGoal(agent, this.data);
        this.build_goal = new BuildGoal(agent);
        this.constructions = {};
        this.last_goals = {};
        this.idleTimer = null;
        this.running_next = false;
    }

    getBuiltPositions() {
        const positions = [];
        for (const name in this.data.built) {
            const construction = this.constructions[name];
            const position = this.data.built[name]?.position;
            if (!construction?.blocks?.length || !position) continue;
            const offset = Number.isSafeInteger(construction.offset) ? construction.offset : 0;
            const sourceWidth = construction.blocks[0][0].length;
            const sourceDepth = construction.blocks[0].length;
            const sizey = construction.blocks.length;
            const rotated = this.data.built[name].orientation % 2 === 1;
            const width = rotated ? sourceDepth : sourceWidth;
            const depth = rotated ? sourceWidth : sourceDepth;
            for (let y = offset; y < sizey + offset; y++) {
                for (let z = 0; z < depth; z++) {
                    for (let x = 0; x < width; x++) {
                        positions.push({x: position.x + x, y: position.y + y, z: position.z + z});
                    }
                }
            }
        }
        return positions;
    }

    migrateSavedGeometry() {
        for (const [name, built] of Object.entries(this.data.built ?? {})) {
            const construction = this.constructions[name];
            if (!construction?.blocks?.length || built?.geometryVersion >= 2 ||
                !built?.position || !Number.isInteger(built.orientation)) continue;

            const sourceWidth = construction.blocks[0]?.[0]?.length ?? 0;
            const sourceDepth = construction.blocks[0]?.length ?? 0;
            const oldSquareSize = Math.max(sourceWidth, sourceDepth);
            const widthPadding = oldSquareSize - sourceWidth;
            const depthPadding = oldSquareSize - sourceDepth;
            // Before rectangular geometry was introduced, every template was padded
            // to oldSquareSize x oldSquareSize. Rotate that blank padding into the
            // saved origin so the new rectangular footprint covers the same blocks.
            if (built.orientation === 1) built.position.x += depthPadding;
            else if (built.orientation === 2) built.position.x += widthPadding;
            else if (built.orientation === 3) built.position.z += widthPadding;
            built.geometryVersion = 2;
        }
    }

    init() {
        try {
            for (let file of readdirSync('src/agent/npc/construction')) {
                if (file.endsWith('.json')) {
                    this.constructions[file.slice(0, -5)] = JSON.parse(readFileSync('src/agent/npc/construction/' + file, 'utf8'));
                }
            }
        } catch (e) {
            console.log('Error reading construction file');
        }

        this.migrateSavedGeometry();

        for (const construction of Object.values(this.constructions)) {
            if (!Number.isSafeInteger(construction.offset)) construction.offset = 0;
            if (!Array.isArray(construction.blocks) || construction.blocks.length === 0) continue;

            // Pad ragged layers to the template's own rectangular dimensions. Do not
            // turn a 5x7 house into a 7x7 footprint: blank padding columns are not built
            // and must not require support or clearance at the selected site.
            const depth = Math.max(0, ...construction.blocks.map(layer =>
                Array.isArray(layer) ? layer.length : 0
            ));
            const width = Math.max(0, ...construction.blocks.flatMap(layer =>
                Array.isArray(layer) ? layer.map(row => Array.isArray(row) ? row.length : 0) : []
            ));
            for (const layer of construction.blocks) {
                if (!Array.isArray(layer)) continue;
                while (layer.length < depth) layer.push([]);
                for (let z = 0; z < depth; z++) {
                    if (!Array.isArray(layer[z])) layer[z] = [];
                    while (layer[z].length < width) layer[z].push('');
                }
            }
        }

        this.agent.bot.on('idle', () => {
            if (this.data.goals.length === 0 && !this.data.curr_goal) return;
            // Debounce idle events and hold a lock across the entire autonomous cycle.
            clearTimeout(this.idleTimer);
            this.idleTimer = setTimeout(async () => {
                this.idleTimer = null;
                if (!this.agent.isIdle() || this.agent.actions.resume_func || this.running_next) return;

                // Acquire the lock in the event callback as well as in executeNext().
                // This keeps two queued idle callbacks from overlapping even when executeNext
                // is wrapped, instrumented or replaced by a caller.
                this.running_next = true;
                try {
                    await this.executeNext({ lockHeld: true });
                    await this.agent.history.save();
                } catch (error) {
                    console.error('NPC autonomous goal execution failed:', error);
                } finally {
                    this.running_next = false;
                }
            }, 5000);
        });
    }

    async setGoal(name=null, quantity=1) {
        const past_goals = {...this.last_goals};
        this.last_goals = {};
        this.data.curr_goal = null;
        if (name) {
            this.data.curr_goal = {name: name, quantity: quantity};
            return;
        }

        if (!this.data.do_set_goal) return;

        for (const goal of this.data.goals) {
            if (past_goals[goal.name] === undefined) past_goals[goal.name] = true;
        }
        let res = await this.agent.prompter.promptGoalSetting(this.agent.history.getHistory(), past_goals);
        if (res) {
            this.data.curr_goal = res;
            console.log('Set new goal: ', res.name, ' x', res.quantity);
        } else {
            console.log('Error setting new goal.');
        }
    }

    // The controller can be invoked from idle events and explicit callers. Serialize the
    // complete cycle so sub-actions that temporarily make the bot idle cannot start a second one.
    async executeNext({ lockHeld = false } = {}) {
        if (this.running_next && !lockHeld) return;
        const ownsLock = !lockHeld;
        if (ownsLock) this.running_next = true;
        try {
            await this.executeStep();
        } finally {
            if (ownsLock) this.running_next = false;
        }
    }

    async executeStep() {
        if (!this.agent.isIdle()) return;
        await this.agent.actions.runAction('npc:moveAway', async () => {
            await skills.moveAway(this.agent.bot, 2);
        });

        if (!this.data.do_routine || this.agent.bot.time.timeOfDay < 13000) { 
            // Exit any buildings
            let building = this.currentBuilding();
            if (building !== null) {
                const door_pos = this.getBuildingDoor(building);
                // Never continue the work cycle from inside the home when its
                // recorded doorway is missing or cannot be used.
                const exited = await this.agent.actions.runAction('npc:exitBuilding', async () =>
                    this.exitBuildingThroughDoor(door_pos)
                );
                if (!exited.success) {
                    if (this.agent.isIdle()) this.agent.bot.emit('idle');
                    return;
                }
            }

            // Work towards goals
            await this.executeGoal();

        } else {
            // Reset goal at the end of the day
            this.data.curr_goal = null;

            // Return to home
            let building = this.currentBuilding();
            if (this.data.home !== null && (building === null || building != this.data.home)) {
                const door_pos = this.getBuildingDoor(this.data.home);
                if (!door_pos) {
                    // Do not repeatedly retry an impossible return-home action. The
                    // saved construction/home record remains intact, but its invalid
                    // home pointer is cleared so the normal no-home bedtime routine can recover.
                    console.warn(`NPC home "${this.data.home}" has no recoverable doorway; clearing the stale home reference.`);
                    this.data.home = null;
                } else {
                    const returnedHome = await this.agent.actions.runAction('npc:returnHome', async () =>
                        this.returnHomeThroughDoor(door_pos)
                    );
                    if (!returnedHome.success && this.data.home !== null) {
                        if (this.agent.isIdle()) this.agent.bot.emit('idle');
                        return;
                    }
                }
            }

            // A valid home return must succeed before bed; an invalid stored home
            // is cleared above and follows the normal no-home bedtime behavior.
            await this.agent.actions.runAction('npc:bed', async () => {
                return await skills.goToBed(this.agent.bot);
            });
        }

        if (this.agent.isIdle())
            this.agent.bot.emit('idle');
    }


    inspectOpenPassage(doorPos) {
        if (!doorPos) return null;
        const bot = this.agent.bot;
        const position = new Vec3(doorPos.x, doorPos.y, doorPos.z);
        // Use independent vectors: Vec3.offset() may mutate its receiver.
        const feet = bot.blockAt(position.clone());
        const head = bot.blockAt(new Vec3(position.x, position.y + 1, position.z));
        const support = bot.blockAt(new Vec3(position.x, position.y - 1, position.z));
        if (!feet || !head || !support) return null;

        const isAir = block => ['air', 'cave_air', 'void_air'].includes(block?.name);
        const isOpenDoor = block => {
            if (!block?.name || !(block.name.endsWith('_door') || block.name.endsWith('_fence_gate'))) {
                return false;
            }
            const properties = typeof block.getProperties === 'function'
                ? block.getProperties()
                : block._properties;
            return properties?.open === true;
        };
        const hasClearance = (isAir(feet) || isOpenDoor(feet)) &&
            (isAir(head) || isOpenDoor(head));
        const hasSupport = support.boundingBox !== 'empty' &&
            !['air', 'cave_air', 'void_air', 'water', 'lava'].includes(support.name);
        return hasClearance && hasSupport ? position : null;
    }

    async navigateToRecordedDoorway(doorPos, skillSet = skills) {
        if (!doorPos) return 'missing';
        const bot = this.agent.bot;
        const position = new Vec3(doorPos.x, doorPos.y, doorPos.z);

        if (await skillSet.useDoor(bot, position)) return 'reached';

        // The construction template may still record a doorway coordinate after
        // the door block was removed. Only approach a fully verified, supported
        // opening, and forbid all world-editing and door/parkour interactions.
        const openPassage = this.inspectOpenPassage(position);
        if (!openPassage) return 'blocked';

        const reachedOpening = await skillSet.goToPosition(
            bot,
            position.x,
            position.y,
            position.z,
            0,
            {
                allowDigging: false,
                allowScaffolding: false,
                allowDoorInteraction: false,
                allowParkour: false,
            }
        );
        return reachedOpening ? 'reached' : 'open-unreachable';
    }

    async exitBuildingThroughDoor(doorPos, skillSet = skills) {
        if (!doorPos) return false;
        const reached = await this.navigateToRecordedDoorway(doorPos, skillSet);
        if (reached !== 'reached') return false;
        return skillSet.moveAway(this.agent.bot, 2);
    }

    async returnHomeThroughDoor(doorPos, skillSet = skills) {
        if (!doorPos) return false;
        const reached = await this.navigateToRecordedDoorway(doorPos, skillSet);
        if (reached === 'reached') return true;
        if (reached === 'open-unreachable') {
            console.warn('The saved NPC home has an open but unreachable doorway; clearing the stale home reference.');
            this.data.home = null;
        }
        return false;
    }

    async executeGoal() {
        // If we need more blocks to complete a building, get those first
        let goals = this.temp_goals.concat(this.data.goals);
        if (this.data.curr_goal)
            goals = goals.concat([this.data.curr_goal])
        this.temp_goals = [];

        let acted = false;
        for (let goal of goals) {

            // Obtain goal item or block
            if (this.constructions[goal.name] === undefined) {
                if (!itemSatisfied(this.agent.bot, goal.name, goal.quantity)) {
                    let res = await this.item_goal.executeNext(goal.name, goal.quantity);
                    this.last_goals[goal.name] = res;
                    acted = true;
                    break;
                }
            }

            // Build construction goal
            else {
                let res = null;
                if (this.data.built.hasOwnProperty(goal.name)) {
                    res = await this.build_goal.executeNext(
                        this.constructions[goal.name],
                        this.data.built[goal.name].position,
                        this.data.built[goal.name].orientation
                    );
                } else {
                    res = await this.build_goal.executeNext(this.constructions[goal.name]);
                    if (!res?.position) {
                        console.log(res?.error || `Could not find a build location for ${goal.name}.`);
                        this.last_goals[goal.name] = false;
                        continue;
                    }
                    this.data.built[goal.name] = {
                        name: goal.name,
                        position: res.position,
                        orientation: res.orientation,
                        geometryVersion: 2
                    };
                }
                if (res?.blocked) {
                    console.log(res.error || `Construction progress for ${goal.name} could not be verified.`);
                    this.last_goals[goal.name] = false;
                    acted = true;
                    break;
                }
                if (Object.keys(res.missing).length === 0) {
                    this.data.home = goal.name;
                }
                for (let block_name in res.missing) {
                    this.temp_goals.push({
                        name: block_name,
                        quantity: res.missing[block_name]
                    })
                }
                if (res.acted) {
                    acted = true;
                    this.last_goals[goal.name] = Object.keys(res.missing).length === 0;
                    break;
                }
            }
        }

        if (!acted && this.data.do_set_goal)
            await this.setGoal();
    }

    currentBuilding() {
        let bot_pos = this.agent.bot.entity.position;
        for (let name in this.data.built) {
            const construction = this.constructions[name];
            const pos = this.data.built[name]?.position;
            if (!construction?.blocks?.length || !pos) continue;
            let offset = Number.isSafeInteger(construction.offset) ? construction.offset : 0;
            let sizex = construction.blocks[0][0].length;
            let sizez = construction.blocks[0].length;
            let sizey = construction.blocks.length;
            if (this.data.built[name].orientation % 2 === 1) [sizex, sizez] = [sizez, sizex];
            if (bot_pos.x >= pos.x && bot_pos.x < pos.x + sizex &&
                bot_pos.y >= pos.y + offset && bot_pos.y < pos.y + sizey + offset &&
                bot_pos.z >= pos.z && bot_pos.z < pos.z + sizez) {
                return name;
            }
        }
        return null;
    }

    getBuildingDoor(name) {
        if (name === null || this.data.built[name] === undefined) return null;
        const construction = this.constructions[name];
        if (!construction?.blocks?.length) return null;
        let door_x = null;
        let door_z = null;
        let door_y = null;
        for (let y = 0; y < this.constructions[name].blocks.length; y++) {
            for (let z = 0; z < this.constructions[name].blocks[y].length; z++) {
                for (let x = 0; x < this.constructions[name].blocks[y][z].length; x++) {
                    if (this.constructions[name].blocks[y][z][x] !== null &&
                        this.constructions[name].blocks[y][z][x].includes('door')) {
                        door_x = x;
                        door_z = z;
                        door_y = y;
                        break;
                    }
                }
                if (door_x !== null) break;
            }
            if (door_x !== null) break;
        }
        if (door_x === null) return null;

        let sizex = this.constructions[name].blocks[0][0].length;
        let sizez = this.constructions[name].blocks[0].length;
        let orientation = (4 - this.data.built[name].orientation) % 4; // inverse of the build orientation
        // rotateXZ maps output coordinates back into the source template. For a
        // doorway already in source coordinates, use the rotated output dimensions.
        if (orientation % 2 === 1) [sizex, sizez] = [sizez, sizex];
        [door_x, door_z] = rotateXZ(door_x, door_z, orientation, sizex, sizez);
        door_y += Number.isSafeInteger(construction.offset) ? construction.offset : 0;

        return {
            x: this.data.built[name].position.x + door_x,
            y: this.data.built[name].position.y + door_y,
            z: this.data.built[name].position.z + door_z
        };
    }
}