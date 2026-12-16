import { History } from './history.js';
import { Coder } from './coder.js';
import { VisionInterpreter } from './vision/vision_interpreter.js';
import { Prompter } from '../models/prompter.js';
import { initModes } from './modes.js';
import { initBot } from '../utils/mcdata.js';
import { escapeSpawnWater } from '../utils/spawn_safety.js';
import { containsCommand, commandExists, executeCommand, truncCommandMessage, isAction, blacklistCommands } from './commands/index.js';
import { ActionManager } from './action_manager.js';
import { NPCContoller } from './npc/controller.js';
import { MemoryBank } from './memory_bank.js';
import { SelfPrompter } from './self_prompter.js';
import convoManager from './conversation.js';
import { handleTranslation, handleEnglishTranslation } from '../utils/translator.js';
import { keepChatPiecesPlain } from '../utils/text.js';
import { addBrowserViewer } from './vision/browser_viewer.js';
import { serverProxy, sendOutputToServer } from './mindserver_proxy.js';
import settings from './settings.js';
import { Task } from './tasks/tasks.js';
import { speak } from './speak.js';
import { AgentSystem } from './agents/system.js';
import { DecisionService } from './decisions.js';
import { log, validateNameFormat, handleDisconnection } from './connection_handler.js';
import { pushPositionIfMoved } from './topography/service.js';
import { Feed } from './topography/feed.js';
import { installFairPlay } from './fairplay/install.js';

/** The chat command that applies a profile's skin, or null when the profile doesn't set one. */
export function skinCommand(profile) {
    return profile?.skin ? `/skin set URL ${profile.skin.model} ${profile.skin.path}` : null;
}

export class Agent {
    legacyStopGeneration = 0;

    async start(load_mem=false, init_message=null, count_id=0) {
        this.last_sender = null;
        this.count_id = count_id;
        this._disconnectHandled = false;

        // Initialize components
        this.actions = new ActionManager(this);
        this.prompter = new Prompter(this, settings.profile);
        this.name = (this.prompter.getName() || '').trim();
        console.log(`Initializing agent ${this.name}...`);
        console.log(`${this.name} action interface: ${this.prompter.use_tools ? 'native tool calling' : 'text !commands'}${this.prompter.use_brain ? ' (Brain/RP/Task agents)' : ''}`);
        
        // Validate Name Format
        // connection_handler now ensures the message has [LoginGuard] prefix
        const nameCheck = validateNameFormat(this.name);
        if (!nameCheck.success) {
            log(this.name, nameCheck.msg);
            process.exit(1);
            return;
        }
        
        this.history = new History(this);
        this.coder = new Coder(this);
        this.npc = new NPCContoller(this);
        this.memory_bank = new MemoryBank();
        this.self_prompter = new SelfPrompter(this);
        this.decisions = new DecisionService(this, this.prompter.profile.decisions ?? settings.decisions);
        convoManager.initAgent(this);
        if (this.prompter.use_tools) this.agentSystem = new AgentSystem(this);
        await this.prompter.initExamples();

        // load mem first before doing task
        let save_data = null;
        if (load_mem) {
            save_data = this.history.load();
        }
        let taskStart = null;
        if (save_data) {
            taskStart = save_data.taskStart;
        } else {
            taskStart = Date.now();
        }
        this.task = new Task(this, settings.task, taskStart);
        this.blocked_actions = settings.blocked_actions.concat(this.task.blocked_actions || []);
        blacklistCommands(this.blocked_actions);

        console.log(this.name, 'logging into minecraft...');
        this.bot = initBot(this.name);
        this.bot.on('mining_progress', ({message}) => this.actions.reportProgress(message));
        this.bot.on('skill_progress', ({message}) => this.actions.reportProgress(message));
        // The feed owns the chunk events and the seen ledger (see topography/feed.js).
        this.feed = new Feed(this);
        this.seen = this.feed.seen;
        try { this.feed.attach(this.bot); } catch (e) { console.warn('[topography] chunk feed:', e?.message || e); }
        
        // Process the first connection termination once. cleanKill persists history before exiting.
        this.bot.once('kicked', reason => this.onDisconnect('Kicked', reason));
        this.bot.once('end', reason => this.onDisconnect('Disconnected', reason));
        this.bot.on('error', (err) => {
            if (String(err).includes('Duplicate') || String(err).includes('ECONNREFUSED')) {
                 this.onDisconnect('Error', err);
            } else {
                 log(this.name, `[LoginGuard] Connection Error: ${String(err)}`);
            }
        });

        initModes(this);
        installFairPlay(this);

        this.bot.on('login', () => {
            console.log(this.name, 'logged in!');
            serverProxy.login();
            
            // Set skin for profile, requires Fabric Tailor. (https://modrinth.com/mod/fabrictailor)
            // With no skin configured nothing is sent: "/skin clear" is an unknown command on every
            // server without that mod, and shows up in its log at each login.
            const skin = skinCommand(this.prompter.profile);
            if (skin) this.bot.chat(skin);
        });
		const spawnTimeoutDuration = settings.spawn_timeout;
        const spawnTimeout = setTimeout(() => {
            const msg = `Bot has not spawned after ${spawnTimeoutDuration} seconds. Exiting.`;
            log(this.name, msg);
            process.exit(1);
        }, spawnTimeoutDuration * 1000);
        // Recover underwater only during initial spawn or respawn. Do not interrupt
        // intentional underwater navigation during ordinary gameplay.
        this.bot.on('spawn', () => {
            this.bot.interrupt_code = false;
            if (!this._agentInitialized) return;
            void this.recoverUnsafeSpawn('respawn').catch(error => {
                console.error('[spawn-safety] ' + this.name + ' could not recover after respawning:', error);
                this.cleanKill('Unable to recover from unsafe respawn: ' + (error?.message || error), 1);
            });
        });
        this.bot.once('spawn', async () => {
            try {
                clearTimeout(spawnTimeout);
                addBrowserViewer(this.bot, count_id);
                console.log('Initializing vision intepreter...');
                this.vision_interpreter = new VisionInterpreter(this, settings.allow_vision);

                await new Promise((resolve) => setTimeout(resolve, 1000));
                await this.recoverUnsafeSpawn('initial spawn');

                console.log(`${this.name} spawned.`);
                this.clearBotLogs();

                this._setupEventHandlers(save_data, init_message);
                this.startEvents();
                this._agentInitialized = true;

                if (!load_mem) {
                    if (settings.task) {
                        this.task.initBotTask();
                        this.task.setAgentGoal();
                    }
                } else {
                    if (settings.task) {
                        this.task.setAgentGoal();
                    }
                }

                // A profile startup goal is a fallback only; saved self-prompts and
                // explicit task configuration retain precedence.
                const startupGoal = this.prompter.profile?.startup_goal;
                if (!save_data?.self_prompt && !settings.task
                    && typeof startupGoal === 'string' && startupGoal.trim()) {
                    await this.self_prompter.start(startupGoal.trim());
                }

                await new Promise((resolve) => setTimeout(resolve, 10000));
                this.checkAllPlayersPresent();
            } catch (error) {
                console.error('Error in spawn event:', error);
                process.exit(0);
            }
        });
    }

    async recoverUnsafeSpawn(context = 'spawn') {
        // Coalesce a spawn event and any overlapping startup recovery into one operation.
        if (this._spawnRecoveryPromise) return this._spawnRecoveryPromise;

        const recovery = (async () => {
            const result = await escapeSpawnWater(this.bot, {
                timeoutMs: 8000,
                pollIntervalMs: 100
            });
            if (result.recovered) {
                const pos = this.bot.entity.position;
                console.warn(
                    '[spawn-safety] ' + this.name + ' surfaced during ' + context
                    + ' after ' + result.elapsedMs + 'ms at '
                    + '(' + pos.x.toFixed(1) + ', ' + pos.y.toFixed(1) + ', ' + pos.z.toFixed(1) + ').'
                );
            }
            return result;
        })();

        this._spawnRecoveryPromise = recovery;
        try {
            return await recovery;
        } finally {
            if (this._spawnRecoveryPromise === recovery) this._spawnRecoveryPromise = null;
        }
    }

    async _setupEventHandlers(save_data, init_message) {
        this.agentSystem?.onSpawn();
        const ignore_messages = [
            "Set own game mode to",
            "Set the time to",
            "Set the difficulty to",
            "Teleported ",
            "Set the weather to",
            "Gamerule "
        ];
        
        const respondFunc = async (username, message) => {
            if (message === "") return;
            if (username === this.name) return;
            if (settings.only_chat_with.length > 0 && !settings.only_chat_with.includes(username)) return;
            try {
                if (ignore_messages.some((m) => message.startsWith(m))) return;

                this.shut_up = false;

                console.log(this.name, 'received message from', username, ':', message);

                if (convoManager.isOtherAgent(username)) {
                    console.warn('received whisper from other bot??')
                }
                else {
                    // handleMessage owns translation and the full async response pipeline.
                    // Await it so this boundary catches rejected work instead of leaking an
                    // unhandled rejection from the event callback.
                    await this.handleMessage(username, message);
                }
            } catch (error) {
                console.error('Error handling message:', error);
            }
        }

		this.respondFunc = respondFunc;

        this.bot.on('whisper', respondFunc);
        
        this.bot.on('chat', (username, message) => {
            if (serverProxy.getNumOtherAgents() > 0) return;
            // only respond to open chat messages when there are no other agents
            respondFunc(username, message);
        });

        // Set up auto-eat
        this.bot.autoEat.setOpts({
            priority: 'foodPoints',
            minHunger: 14,
            bannedFood: ["rotten_flesh", "spider_eye", "poisonous_potato", "pufferfish", "chicken"]
        });
        this.bot.autoEat.enableAuto();

        if (save_data?.self_prompt) {
            if (init_message) {
                await this.history.add('system', init_message);
            }
            await this.self_prompter.handleLoad(save_data.self_prompt, save_data.self_prompting_state);
        }
        if (save_data?.last_sender) {
            this.last_sender = save_data.last_sender;
            if (convoManager.otherAgentInGame(this.last_sender)) {
                const msg_package = {
                    message: `You have restarted and this message is auto-generated. Continue the conversation with me.`,
                    start: true
                };
                void convoManager.receiveFromBot(this.last_sender, msg_package).catch(error => {
                    console.warn('Failed to resume the previous bot conversation:', error?.message || error);
                });
            }
        }
        else if (init_message) {
            await this.handleMessage('system', init_message, 2);
        }
        else {
            await this.openChat("Hello world! I am "+this.name).catch(error => {
                console.warn('Failed to send startup greeting:', error?.message || error);
            });
        }
    }

    checkAllPlayersPresent() {
        if (!this.task || !this.task.agent_names) {
          return;
        }

        const missingPlayers = this.task.agent_names.filter(name => !this.bot.players[name]);
        if (missingPlayers.length > 0) {
            console.log(`Missing players/bots: ${missingPlayers.join(', ')}`);
            this.cleanKill('Not all required players/bots are present in the world. Exiting.', 4);
        }
    }

    requestInterrupt() {
        this.bot.interrupt_code = true;
        for (const stop of [() => this.bot.stopDigging(), () => this.bot.collectBlock.cancelTask(),
            () => this.bot.pathfinder.setGoal(null), () => this.bot.clearControlStates(),
            () => this.bot.pvp.stop(), () => this.bot.stopFishing?.(),
            () => this.bot.currentWindow ? this.bot.closeWindow(this.bot.currentWindow) : null]) {
            try { Promise.resolve(stop()).catch(error => console.warn('Action cleanup:', error.message)); }
            catch (error) { console.warn('Action cleanup:', error.message); }
        }
    }

    clearBotLogs() {
        this.bot.output = '';
        this.bot.interrupt_code = false;
    }

    shutUp() {
        this.agentSystem?.cancelTask();
        this.shut_up = true;
        if (this.self_prompter.isActive()) {
            this.self_prompter.stop(false);
        }
        convoManager.endAllConversations();
    }

    async handleMessage(source, message, max_responses=null, externalInterrupt=null, externalInputGuard=externalInterrupt) {
        const legacyStopGeneration = this.legacyStopGeneration;
        const historyClearEpoch = this.history?.clearEpoch;
        const directPlayerStop = Boolean(source) && typeof message === 'string' &&
            source !== 'system' && source !== this.name &&
            !convoManager.isOtherAgent(source) && containsCommand(message) === '!stop';
        await this.checkTaskDone();
        // A valid direct stop outranks a concurrent history clear: clearing history
        // must never suppress the user's request to halt an active action.
        if ((!directPlayerStop && this.history?.clearEpoch !== historyClearEpoch) ||
            (externalInputGuard && !externalInputGuard())) return false;
        if (!source || !message) {
            console.warn('Received empty message from', source);
            return false;
        }

        let used_command = false;
        if (max_responses === null) {
            max_responses = settings.max_commands === -1 ? Infinity : settings.max_commands;
        }
        if (max_responses === -1) {
            max_responses = Infinity;
        }

        const self_prompt = source === 'system' || source === this.name;
        const from_other_bot = convoManager.isOtherAgent(source);

        if (!self_prompt && !from_other_bot) { // from user, check for forced commands
            const user_command_name = containsCommand(message);
            if (user_command_name) {
                if (!commandExists(user_command_name)) {
                    await this.routeResponse(source, `Command '${user_command_name}' does not exist.`);
                    return false;
                }
                if (['!stop', '!restart', '!clearChat'].includes(user_command_name)) {
                    if (this.agentSystem) this.agentSystem.cancelTask();
                    else this.legacyStopGeneration++;
                }
                // Capture after this command's own cancellation, then make sure no newer
                // stop/restart/clear superseded it while its chat announcement was pending.
                const commandSystemGeneration = this.agentSystem?.generation;
                const commandLegacyGeneration = this.legacyStopGeneration;
                const commandHistoryEpoch = this.history?.clearEpoch;
                const commandStillCurrent = () => {
                    const generationCurrent = this.agentSystem
                        ? this.agentSystem.generation === commandSystemGeneration
                        : this.legacyStopGeneration === commandLegacyGeneration;
                    // A legacy model-selected !clearChat does not advance the stop
                    // generation. Do not let a delayed !newAction write its pre-clear
                    // input into the replacement conversation after its announcement.
                    const historyCurrent = user_command_name !== '!newAction' ||
                        this.history?.clearEpoch === commandHistoryEpoch;
                    return generationCurrent && historyCurrent;
                };
                let execute_res;
                let commandExecuted = false;
                // Commit !clearChat before awaiting chat output: a concurrent !stop must not cancel the clear.
                if (user_command_name === '!clearChat') {
                    execute_res = await executeCommand(this, message);
                    commandExecuted = true;
                }
                const announce = async () => {
                    try {
                        await this.routeResponse(source, `*${source} used ${user_command_name.substring(1)}*`);
                    } catch (error) {
                        console.warn('Could not announce forced command:', error?.message || error);
                    }
                };
                if (user_command_name === '!stop') void announce();
                else await announce();
                if (user_command_name !== '!stop' && !commandStillCurrent()) return false;
                if (user_command_name === '!newAction') {
                    // All user-initiated commands are ignored except this one; persist the
                    // preceding request before code generation reads the conversation.
                    await this.history.add(source, message);
                    try {
                        await this.history.save();
                    } catch (error) {
                        // The request is already present in in-memory history. Storage failure
                        // must not prevent an explicitly requested new coding action from running.
                        console.warn('Could not persist new-action context; continuing with in-memory history:', error?.message || error);
                    }
                    if (!commandStillCurrent()) return false;
                }
                if (!commandExecuted) execute_res = await executeCommand(this, message);
                if (execute_res && commandStillCurrent()) {
                    await this.routeResponse(source, execute_res);
                }
                return true;
            }
        }

        if (from_other_bot)
            this.last_sender = source;

        // Now translate the message
        message = await handleEnglishTranslation(message);
        console.log('received message from', source, ':', message);

        const checkInterrupt = () => legacyStopGeneration !== this.legacyStopGeneration ||
            this.history?.clearEpoch !== historyClearEpoch ||
            (externalInterrupt && !externalInterrupt()) ||
            this.self_prompter.shouldInterrupt(self_prompt) || this.shut_up || convoManager.responseScheduledFor(source);
        // A clear or explicit conversation end while translation was pending invalidates
        // the input. A newer ordinary message supersedes only the reply, not this input.
        if (this.history?.clearEpoch !== historyClearEpoch ||
            (externalInputGuard && !externalInputGuard())) return false;

        let behavior_log = this.bot.modes.flushBehaviorLog().trim();
        if (behavior_log.length > 0) {
            const MAX_LOG = 500;
            if (behavior_log.length > MAX_LOG) {
                behavior_log = '...' + behavior_log.substring(behavior_log.length - MAX_LOG);
            }
            behavior_log = 'Recent behaviors log: \n' + behavior_log;
            await this.history.add('system', behavior_log);
        }
        // A conversation may end while behavior-log compaction is awaiting the model.
        // Recheck the lifecycle boundary before recording the drained inbound message.
        if (this.history?.clearEpoch !== historyClearEpoch ||
            (externalInputGuard && !externalInputGuard())) return false;

        // Handle other user messages
        await this.history.add(source, message);
        try {
            await this.history.save();
        } catch (error) {
            // Persistence is best-effort here: a disk failure must not prevent the model
            // from processing an operational request such as !stop.
            console.warn('Conversation transcript could not be saved; continuing with in-memory history:', error?.message || error);
        }
        if (checkInterrupt()) return false;

        if (!self_prompt && this.self_prompter.isActive()) // message is from user during self-prompting
            max_responses = 1; // force only respond to this message, then let self-prompting take over
        if (this.agentSystem) {
            return await this.agentSystem.handleMessage(source, message, checkInterrupt, max_responses);
        }
        for (let i=0; i<max_responses; i++) {
            if (checkInterrupt()) break;
            let history = this.history.getHistory();
            let res = await this.prompter.promptConvo(
                history,
                !self_prompt && !from_other_bot,
                () => !checkInterrupt()
            );
            if (checkInterrupt()) break;

            console.log(`${this.name} full response to ${source}: ""${res}""`);

            if (res.trim().length === 0) {
                console.warn('no response')
                break; // empty response ends loop
            }

            let command_name = containsCommand(res);

            if (command_name) { // contains query or command
                res = truncCommandMessage(res); // everything after the command is ignored
                // Capture ActionRuntime ownership before the first await. If a player starts
                // a replacement action while this model-selected stop is being announced,
                // the stale stop must not cancel the replacement.
                const stopOwner = command_name === '!stop' ? this.actions?.owner : undefined;
                await this.history.add(this.name, res, { compact: command_name !== '!stop' });
                // A stop is an operational safety command, not a transcript write. Do not
                // make dispatch depend on a potentially failing disk save.
                if (command_name !== '!stop') await this.history.save();
                
                if (!commandExists(command_name)) {
                    if (checkInterrupt()) break;
                    await this.history.add('system', `Command ${command_name} does not exist.`);
                    await this.history.save();
                    console.warn('Agent hallucinated command:', command_name)
                    continue;
                }

                if (checkInterrupt()) break;
                this.self_prompter.handleUserPromptedCmd(self_prompt, isAction(command_name));

                // A stop is an operational safety command. Dispatch it before any
                // optional announcement/translation so chat delivery cannot delay or
                // prevent cancellation. Other model-selected commands retain their
                // existing announce-before-execute behaviour.
                if (checkInterrupt()) break;
                let execute_res;
                if (command_name === '!stop') {
                    if (this.actions?.owner !== stopOwner) {
                        console.warn('Ignoring stale model-selected !stop because a replacement action now owns ActionRuntime.');
                        break;
                    }
                    // Stop this command chain as well as any legacy turn awaiting a reply.
                    this.legacyStopGeneration++;
                    execute_res = await executeCommand(this, res);
                    try {
                        if (settings.show_command_syntax === "full") {
                            await this.routeResponse(source, res);
                        }
                        else if (settings.show_command_syntax === "shortened") {
                            let pre_message = res.substring(0, res.indexOf(command_name)).trim();
                            let chat_message = `*used ${command_name.substring(1)}*`;
                            if (pre_message.length > 0)
                                chat_message = `${pre_message}  ${chat_message}`;
                            await this.routeResponse(source, chat_message);
                        }
                        else {
                            const pre_message = res.substring(0, res.indexOf(command_name)).trim();
                            if (pre_message.length > 0)
                                await this.routeResponse(source, pre_message);
                        }
                    } catch (error) {
                        console.warn('Stop was dispatched but its optional announcement failed:', error?.message || error);
                    }
                }
                else {
                    try {
                        if (settings.show_command_syntax === "full") {
                            await this.routeResponse(source, res);
                        }
                        else if (settings.show_command_syntax === "shortened") {
                            // show only "used !commandname"
                            let pre_message = res.substring(0, res.indexOf(command_name)).trim();
                            let chat_message = `*used ${command_name.substring(1)}*`;
                            if (pre_message.length > 0)
                                chat_message = `${pre_message}  ${chat_message}`;
                            await this.routeResponse(source, chat_message);
                        }
                        else {
                            // no command at all
                            let pre_message = res.substring(0, res.indexOf(command_name)).trim();
                            if (pre_message.trim().length > 0)
                                await this.routeResponse(source, pre_message);
                        }
                    } catch (error) {
                        // Announcement failure must not suppress an authorised command.
                        // The interruption check below still prevents a stale command from running.
                        console.warn('Could not announce model-selected command; continuing execution:', error?.message || error);
                    }
                }
                if (command_name !== '!stop') {
                    // A player stop or other interruption may arrive while the command
                    // announcement is being translated or delivered. Revalidate authority
                    // immediately before starting the world action.
                    if (checkInterrupt()) break;
                    execute_res = await executeCommand(this, res);
                }

                console.log('Agent executed:', command_name, 'and got:', execute_res);
                used_command = true;

                if (execute_res) {
                    if (command_name === '!stop') {
                        // Persist the result after the stop has completed; storage failure
                        // must not prevent or undo the stop itself.
                        try {
                            await this.history.add('system', execute_res, { compact: false });
                            await this.history.save();
                        } catch (error) {
                            console.warn('Stop completed but its transcript could not be saved:', error?.message || error);
                        }
                        break;
                    }
                    await this.history.add('system', execute_res);
                } else {
                    await this.history.save();
                    break;
                }
            }
            else { // conversation response
                // Append without compaction so an interruption cannot strand an unsent
                // assistant turn inside a pending summary. Keep its identity for rollback.
                let responseTurn = null;
                if (typeof this.history.append === 'function') {
                    responseTurn = this.history.append(this.name, res);
                } else {
                    await this.history.add(this.name, res, { compact: false });
                }
                if (checkInterrupt()) {
                    if (responseTurn) this.history.remove(responseTurn);
                    break;
                }
                try {
                    await this.history.save();
                } catch (error) {
                    if (responseTurn) this.history.remove(responseTurn);
                    throw error;
                }
                if (checkInterrupt()) {
                    if (responseTurn) {
                        this.history.remove(responseTurn);
                        try {
                            await this.history.save();
                        } catch (error) {
                            console.error('Could not persist rollback of an interrupted reply:', error?.message || error);
                        }
                    }
                    break;
                }
                await this.routeResponse(source, res);
                const compacted = await this.history.compactHistory?.();
                if (compacted) await this.history.save();
                break;
            }

            await this.history.save();
        }

        return used_command;
    }

    async routeResponse(to_player, message) {
        if (this.shut_up) return;
        let self_prompt = to_player === 'system' || to_player === this.name;
        if (self_prompt && this.last_sender) {
            // this is for when the agent is prompted by system while still in conversation
            // so it can respond to events like death but be routed back to the last sender
            to_player = this.last_sender;
        }

        if (convoManager.isOtherAgent(to_player) && convoManager.inConversation(to_player)) {
            // if we're in an ongoing conversation with the other bot, send the response to it
            convoManager.sendToBot(to_player, message);
        }
        else {
            // otherwise, use open chat; propagate transport/translation failures to the caller.
            await this.openChat(message);
            // note that to_player could be another bot, but if we get here the conversation has ended
        }
    }

    async openChat(message) {
        let to_translate = message;
        let remaining = '';
        let command_name = containsCommand(message);
        let translate_up_to = command_name ? message.indexOf(command_name) : -1;
        if (translate_up_to != -1) { // don't translate the command
            to_translate = to_translate.substring(0, translate_up_to);
            remaining = message.substring(translate_up_to);
        }
        message = (await handleTranslation(to_translate)).trim() + " " + remaining;
        // newlines are interpreted as separate chats, which triggers spam filters. replace them with spaces
        message = message.replaceAll('\n', ' ');
        // Prevent a long reply from being split into a server command.
        message = keepChatPiecesPlain(message, this.bot.supportFeature?.('lessCharsInChat') ? 100 : 256);

        if (settings.only_chat_with.length > 0) {
            for (let username of settings.only_chat_with) {
                this.bot.whisper(username, message);
            }
        }
        else {
            if (settings.speak) {
                speak(to_translate, this.prompter.profile.speak_model);
            }
            if (settings.chat_ingame) {this.bot.chat(message);}
            sendOutputToServer(this.name, message);
        }
    }

    startEvents() {
        // Custom events
        this.bot.on('time', () => {
            if (this.bot.time.timeOfDay == 0)
            this.bot.emit('sunrise');
            else if (this.bot.time.timeOfDay == 6000)
            this.bot.emit('noon');
            else if (this.bot.time.timeOfDay == 12000)
            this.bot.emit('sunset');
            else if (this.bot.time.timeOfDay == 18000)
            this.bot.emit('midnight');
        });

        let prev_health = this.bot.health;
        this.bot.lastDamageTime = 0;
        this.bot.lastDamageTaken = 0;
        this.bot.on('health', () => {
            if (this.bot.health < prev_health) {
                this.bot.lastDamageTime = Date.now();
                this.bot.lastDamageTaken = prev_health - this.bot.health;
            }
            prev_health = this.bot.health;
        });
        // Logging callbacks
        this.bot.on('error' , (err) => {
            console.error('Error event!', err);
        });
        // Use connection handler for runtime disconnects
        this.bot.on('end', (reason) => {
            if (!this._disconnectHandled) {
                const { msg } = handleDisconnection(this.name, reason);
                this.cleanKill(msg);
            }
        });
        this.bot.on('death', () => {
            this.bot.lastDamageTime = 0;
            this.bot.lastDamageTaken = 0;
            this.agentSystem?.cancelTask();
            this.actions.cancelResume();
            this.actions.stop().catch(error => console.error('Error stopping after death:', error));
        });
        this.bot.on('kicked', (reason) => {
            if (!this._disconnectHandled) {
                const { msg } = handleDisconnection(this.name, reason);
                this.cleanKill(msg);
            }
        });
        this.bot.on('messagestr', async (message, _, jsonMsg) => {
            if (jsonMsg.translate && jsonMsg.translate.startsWith('death') && message.startsWith(this.name)) {
                console.log('Agent died: ', message);
                let death_pos = this.bot.entity.position;
                this.memory_bank.rememberPlace('last_death_position', death_pos.x, death_pos.y, death_pos.z);
                let death_pos_text = null;
                if (death_pos) {
                    death_pos_text = `x: ${death_pos.x.toFixed(2)}, y: ${death_pos.y.toFixed(2)}, z: ${death_pos.z.toFixed(2)}`;
                }
                const dimension = this.bot.game.dimension;
                const note = `You died at position ${death_pos_text || "unknown"} in the ${dimension} dimension with the final message: '${message}'. Your place of death is saved as 'last_death_position'. Previous actions were stopped.`;
                try {
                    if (this.agentSystem) await this.agentSystem.recordWorldEvent(note);
                    else await this.handleMessage('system', `${note} You have respawned and can return if needed.`);
                } catch (error) {
                    console.error('Error handling death message:', error);
                }
            }
        });
        this.bot.on('idle', () => {
            this.bot.clearControlStates();
            this.bot.pathfinder.stop(); // clear any lingering pathfinder
            this.bot.modes.unPauseAll();
            setTimeout(() => {
                if (this.isIdle()) {
                    this.actions.resumeAction();
                }
            }, 1000);
        });

        // Init NPC controller
        this.npc.init();

        // This update loop ensures that each update() is called one at a time, even if it takes longer than the interval
        const INTERVAL = 300;
        let last = Date.now();
        setTimeout(async () => {
            while (true) {
                let start = Date.now();
                await this.updateSafely(start - last);
                let remaining = INTERVAL - (Date.now() - start);
                if (remaining > 0) {
                    await new Promise((resolve) => setTimeout(resolve, remaining));
                }
                last = start;
            }
        }, INTERVAL);

        this.bot.emit('idle');
    }

    async update(delta) {
        this.agentSystem?.tick();
        await this.bot.modes.update();
        this.self_prompter.update(delta);
        pushPositionIfMoved(this);
        await this.checkTaskDone();
    }

    async updateSafely(delta) {
        try {
            await this.update(delta);
            this._consecutiveUpdateFailures = 0;
            return true;
        } catch (error) {
            this._consecutiveUpdateFailures = (this._consecutiveUpdateFailures || 0) + 1;
            // Avoid flooding logs if a mode remains unavailable across several ticks.
            if (this._consecutiveUpdateFailures === 1 || this._consecutiveUpdateFailures % 10 === 0) {
                console.error(
                    `Agent ${this.name} update failed; the periodic loop will continue (failure ${this._consecutiveUpdateFailures}):`,
                    error?.stack || error
                );
            }
            return false;
        }
    }

    isIdle() {
        return !this.taskAgent?.is_running && !this.actions.executing;
    }
    

    onDisconnect(event, reason) {
        if (this._disconnectHandled) return;
        this._disconnectHandled = true;
        let message = `Minecraft connection ended (${event}).`;
        try {
            const result = handleDisconnection(this.name, reason);
            if (result?.msg) message = result.msg;
        } catch (error) {
            console.error(`[onDisconnect] ${this.name}: could not classify disconnect`, error?.message || error);
        }
        void this.cleanKill(message, 1).catch(error => {
            console.error(`[onDisconnect] ${this.name}: shutdown failed`, error?.stack || error);
            process.exit(1);
        });
    }

    cleanKill(msg='Killing agent process...', code=1) {
        if (this._cleanKillPromise) return this._cleanKillPromise;
        this._cleanKillPromise = (async () => {
            this.agentSystem?.cancelTask();
            console.error(`[cleanKill] ${this.name}: ${msg} (exit code ${code})`);
            try {
                await this.history?.add('system', msg, { compact: false });
            } catch (error) {
                console.error(`[cleanKill] ${this.name}: failed to append shutdown history`, error?.message || error);
            }
            try {
                if (typeof this.bot?.chat === 'function') {
                    this.bot.chat(code > 1 ? 'Restarting.' : 'Exiting.');
                }
            } catch (error) {
                console.error(`[cleanKill] ${this.name}: failed to send exit message`, error?.message || error);
            }
            try {
                await this.history?.save();
            } catch (error) {
                console.error(`[cleanKill] ${this.name}: failed to persist shutdown history`, error?.stack || error);
            }
            process.exit(code);
        })();
        return this._cleanKillPromise;
    }

    async checkTaskDone() {
        if (this.task.data) {
            let res = this.task.isDone();
            if (res) {
                await this.history.add('system', `Task ended with score : ${res.score}`);
                await this.history.save();
                // await new Promise(resolve => setTimeout(resolve, 3000)); // Wait 3 second for save to complete
                console.log('Task finished:', res.message);
                this.killAll();
            }
        }
    }

    killAll() {
        serverProxy.shutdown();
    }
}
