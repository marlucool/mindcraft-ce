import { readFileSync, mkdirSync, writeFileSync} from 'fs';
import { Examples } from '../utils/examples.js';
import { getCommandDocs } from '../agent/commands/index.js';
import { SkillLibrary } from "../agent/library/skill_library.js";
import { stringifyTurns, stripThinking } from '../utils/text.js';
import { getCommand } from '../agent/commands/index.js';
import settings from '../agent/settings.js';
import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { selectAPI, createModel } from './_model_map.js';
import { sendToolRequest, supportsNativeTools, compactBuildingInspections } from './_tool_request.js';
import { visionSettings } from '../agent/vision/vision_settings.js';
import { layoutPrompt, freshParts, withFresh as appendFresh } from './prompt_layout.js';
import { getToolDefinitions } from '../agent/commands/tool_registry.js';
import { responseFormatSchema } from './_response_format.js';
import { narrationInstructions, narrationConfig } from '../agent/narration.js';
import { UsageMeter } from './usage.js';
import { fetchPerception, pushPosition, isOverworld } from '../agent/topography/service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Native-tool prompts always supply live stats and inventory in their fresh message.
const TOOL_STATE = ['$STATS', '$INVENTORY'];

const PROVIDER_FAILURE_RESPONSES = new Set([
    'my brain disconnected, try again.',
    'my brain disconnected, please try again.',
    'an unexpected error occurred, please try again.',
    'no response received.',
    'no response data.',
    'no response from claude.',
    'i thought too hard, sorry, try again.'
]);

export function resolveBackupModelPurposes(profile = {}) {
    const purposes = profile.backup_model_purposes ?? [];
    if (!Array.isArray(purposes) || purposes.some(p => typeof p !== 'string' || !p.trim())) {
        throw new Error('backup_model_purposes must be an array of non-empty purpose names');
    }
    return new Set(purposes);
}

function isProviderFailureResponse(value) {
    return typeof value === 'string' && PROVIDER_FAILURE_RESPONSES.has(value.trim().toLowerCase());
}

export class Prompter {
    constructor(agent, profile) {
        this.agent = agent;
        this.profile = profile;
        const defaults_dir = path.join(__dirname, '../../profiles/defaults');
        this.use_tools = profile.use_function_calling ?? settings.use_function_calling ?? true;
        this.use_brain = profile.use_brain_agent ?? settings.use_brain_agent ?? false;
        this.profile.use_rp_agent = profile.use_rp_agent ?? settings.use_rp_agent ?? true;
        if (this.use_brain && !this.use_tools) throw new Error('use_brain_agent requires use_function_calling=true');
        const format = profile.prompt_format ?? settings.prompt_format ?? 'auto';
        if (!['auto', 'xml'].includes(format)) throw new Error('prompt_format must be auto or xml');
        const xml = format === 'xml' || (profile.use_xml_prompts ?? settings.use_xml_prompts ?? false);
        narrationConfig(profile);
        const promptType = this.use_tools ? 'tools' : 'commands';
        let default_profile = JSON.parse(readFileSync(path.join(defaults_dir, '_default.json'), 'utf8'));
        const promptOverrides = {};
        if (xml || this.use_tools) {
            for (const key of ['conversing', 'coding', 'saving_memory', 'bot_responder', 'image_analysis'])
                promptOverrides[key] = readFileSync(path.join(defaults_dir, promptType, `${key}.xml`), 'utf8');
        }
        if (this.use_brain) {
            for (const key of ['brain_agent', 'rp_agent', 'task_agent', 'executor_agent', 'code_agent'])
                promptOverrides[key] = readFileSync(path.join(defaults_dir, 'tools', `${key}.xml`), 'utf8');
        }
        Object.assign(default_profile, promptOverrides);
        let base_fp = '';
        if (settings.base_profile.includes('survival')) {
            base_fp = path.join(defaults_dir, 'survival.json');
        } else if (settings.base_profile.includes('assistant')) {
            base_fp = path.join(defaults_dir, 'assistant.json');
        } else if (settings.base_profile.includes('creative')) {
            base_fp = path.join(defaults_dir, 'creative.json');
        } else if (settings.base_profile.includes('god_mode')) {
            base_fp = path.join(defaults_dir, 'god_mode.json');
        }
        let base_profile = JSON.parse(readFileSync(base_fp, 'utf8'));

        Object.assign(base_profile, promptOverrides);

        // first use defaults to fill in missing values in the base profile
        for (let key in default_profile) {
            if (base_profile[key] === undefined)
                base_profile[key] = default_profile[key];
        }
        // then use base profile to fill in missing values in the individual profile
        for (let key in base_profile) {
            if (this.profile[key] === undefined)
                this.profile[key] = base_profile[key];
        }
        // base overrides default, individual overrides base

        this.convo_examples = null;
        this.coding_examples = null;
        
        let name = this.profile.name;
        this.cooldown = this.profile.cooldown ? this.profile.cooldown : 0;
        this.last_prompt_time = 0;
        this.awaiting_coding = false;

        // for backwards compatibility, move max_tokens to params
        let max_tokens = null;
        if (this.profile.max_tokens)
            max_tokens = this.profile.max_tokens;

        // Model constructors may normalize their params in place (Azure removes apiVersion
        // after moving it into the SDK config). Keep an immutable source for role-specific
        // instances so explicit pricing does not try to construct from a mutated profile.
        const chat_model_profile = structuredClone(selectAPI(this.profile.model));
        this.chat_model = createModel(structuredClone(chat_model_profile));

        // Optional production backup model. Keep the configured primary model untouched.
        this.backup_model = null;
        if (this.profile.backup_model) {
            try {
                this.backup_model = createModel(selectAPI(structuredClone(this.profile.backup_model)));
            } catch (error) {
                console.warn('Could not load configured backup model:', error?.message || error);
            }
        }
        // A backup endpoint is a separate trust boundary. Conversation and bot-responder
        // prompts can contain saved summaries and player-provided data, so sharing is off
        // unless the operator explicitly allows each purpose in the profile.
        this.backup_model_purposes = resolveBackupModelPurposes(this.profile);
        // A shared model keeps the primary rates captured by its usage wrappers.
        // Explicit role rates need their own instance of the same model.
        const defaultModelFor = role =>
            (this.profile[`${role}_pricing`] ?? this.profile[`${role}_model_pricing`]) != null
                ? createModel(structuredClone(chat_model_profile)) : this.chat_model;
        for (const role of ['brain','task','rp']) {
            const configured = this.profile[`${role}_model`] ?? settings[`${role}_model`];
            this[`${role}_model`] = configured ? createModel(selectAPI(structuredClone(configured))) : defaultModelFor(role);
        }
        this.model_selection = this.profile.model_selection ?? settings.model_selection ?? {enabled:false};
        if (this.model_selection.enabled) {
            if (!Array.isArray(this.model_selection.models) || !this.model_selection.models.length)
                throw new Error('model_selection.models must contain a configured task-model roster');
            const ids = new Set();
            for (const entry of this.model_selection.models) {
                if (!entry || typeof entry.id !== 'string' || !entry.id.trim() || !entry.model || ids.has(entry.id))
                    throw new Error('Task model roster requires unique IDs and a model for every entry');
                ids.add(entry.id);
                if (entry.scores && (typeof entry.scores !== 'object' || Array.isArray(entry.scores) ||
                    Object.values(entry.scores).some(n => !Number.isFinite(n)))) throw new Error(`Invalid scores for task model '${entry.id}'`);
            }
            if (this.model_selection.default_task_model && !this.model_selection.models.some(m => m.id === this.model_selection.default_task_model && m.enabled !== false))
                throw new Error('default_task_model must name an enabled roster entry');
        }
        this.task_models = new Map();
        this.pendingControllers = new Set();
        this.cancelEpoch = 0;
        this.roleEpochs = new Map();
        this.usage = new UsageMeter(this.profile.usage_budget ?? settings.usage_budget,
            {file:`./bots/${this.profile.name}/usage.json`});
        const pricingFor = (role, modelConfig) => {
            const nested = modelConfig && typeof modelConfig === 'object' && !Array.isArray(modelConfig)
                ? modelConfig.pricing : null;
            if (role === 'backup') {
                // A backup can be a different provider with different rates. Never
                // price it using the primary/global rates unless the operator explicitly
                // configured backup pricing; otherwise USD caps must fail closed.
                return nested ?? this.profile.backup_pricing ?? this.profile.backup_model_pricing ?? null;
            }
            return nested ?? this.profile[`${role}_pricing`] ??
                this.profile[`${role}_model_pricing`] ??
                this.profile.model_pricing ?? settings.model_pricing;
        };
        for (const [role, model, modelConfig] of [
            ['model', this.chat_model, this.profile.model],
            ['brain', this.brain_model, this.profile.brain_model ?? settings.brain_model],
            ['task', this.task_model, this.profile.task_model ?? settings.task_model],
            ['rp', this.rp_model, this.profile.rp_model ?? settings.rp_model],
            ['backup', this.backup_model, this.profile.backup_model]
        ]) {
            if (model) this.usage.instrument(model, pricingFor(role, modelConfig));
        }
        if (this.use_tools && !supportsNativeTools(this.chat_model))
            throw new Error(`Provider '${this.chat_model.constructor.prefix}' does not support native tools; select a tool-capable provider or set use_function_calling=false.`);
        if (this.use_brain && [this.brain_model,this.task_model,this.rp_model].some(model => !supportsNativeTools(model)))
            throw new Error('Brain, Task and RP models must support the native tool request interface');

        if (this.profile.code_model) {
            let code_model_profile = selectAPI(this.profile.code_model);
            this.code_model = createModel(code_model_profile);
        }
        else {
            this.code_model = defaultModelFor('code');
        }

        if (this.profile.vision_model) {
            let vision_model_profile = selectAPI(this.profile.vision_model);
            this.vision_model = createModel(vision_model_profile);
        }
        else {
            this.vision_model = defaultModelFor('vision');
        }
        this.usage.instrument(this.code_model, pricingFor('code', this.profile.code_model));
        this.usage.instrument(this.vision_model, pricingFor('vision', this.profile.vision_model));

        
        let embedding_model_profile = null;
        if (this.profile.embedding) {
            try {
                embedding_model_profile = selectAPI(this.profile.embedding);
            } catch (e) {
                embedding_model_profile = null;
            }
        }
        const budget = this.usage.config;
        const hasUsageBudget = ['usd_per_session', 'usd_per_day', 'tokens_per_hour'].some(key => budget[key] != null);
        if (this.profile.embedding === false) {
            this.embedding_model = null;
        }
        else if (hasUsageBudget && (embedding_model_profile?.api ?? chat_model_profile.api) === 'google') {
            // Gemini embeddings do not reliably report billable token counts.
            // Skip optional requests before they can leave a budget with unknown usage.
            this.embedding_model = null;
        }
        else if (embedding_model_profile) {
            this.embedding_model = createModel(embedding_model_profile);
        }
        else if (typeof this.chat_model.embed === 'function' &&
            this.chat_model.constructor?.name !== 'Claude') {
            this.embedding_model = createModel({api: chat_model_profile.api});
        }
        else {
            // Optional embeddings are not supported by every chat provider (notably Claude).
            // Disable them rather than recording a local capability error as provider usage.
            this.embedding_model = null;
        }
        if (this.embedding_model?.supportsEmbeddings === false ||
            this.embedding_model?.constructor?.name === 'Claude') {
            // These adapters expose embed() only as a local unsupported-capability error.
            // Disable them before instrumentation so a local failure cannot poison the
            // budget ledger as unknown provider usage.
            this.embedding_model = null;
        }
        this.usage.instrument(this.embedding_model, pricingFor('embedding', this.profile.embedding));

        // One chat line per bot session, whichever Andy model hits the anonymous limit.
        let andyLimitAnnounced = false;
        const announceAndyLimit = (message) => {
            if (andyLimitAnnounced) return true;
            const bot = this.agent?.bot;
            if (!bot || typeof bot.chat !== 'function') return false;
            bot.chat(message);
            andyLimitAnnounced = true;
            return true;
        };
        for (const model of [this.chat_model, this.brain_model, this.task_model, this.rp_model, this.backup_model, this.code_model, this.vision_model, this.embedding_model]) {
            if (typeof model?.setRateLimitNotice === 'function') model.setRateLimitNotice(announceAndyLimit);
        }

        this.skill_libary = new SkillLibrary(agent, this.embedding_model);
        mkdirSync(`./bots/${name}`, { recursive: true });
        writeFileSync(`./bots/${name}/last_profile.json`, JSON.stringify(this.profile, null, 4), 'utf8');
        console.log("Copy profile saved.");
    }

    getName() {
        return this.profile.name;
    }

    getInitModes() {
        return this.profile.modes;
    }

    async initExamples() {
        try {
            this.convo_examples = new Examples(this.embedding_model, settings.num_examples);
            this.coding_examples = new Examples(this.embedding_model, settings.num_examples);
            
            // Wait for both examples to load before proceeding
            await Promise.all([
                this.convo_examples.load(this.profile.conversation_examples),
                this.coding_examples.load(this.profile.coding_examples),
                this.skill_libary.initSkillLibrary()
            ]).catch(error => {
                // Preserve error details
                console.error('Failed to initialize examples. Error details:', error);
                console.error('Stack trace:', error.stack);
                throw error;
            });

            console.log('Examples initialized.');
        } catch (error) {
            console.error('Failed to initialize examples:', error);
            console.error('Stack trace:', error.stack);
            throw error; // Re-throw with preserved details
        }
    }

    async replaceStrings(prompt, messages, examples=null, to_summarize=[], last_goals=null) {
        prompt = prompt.replaceAll('$NARRATION_RULES', narrationInstructions(this.profile));
        prompt = prompt.replaceAll('$NAME', this.agent.name);

        if (prompt.includes('$STATS')) {
            let stats = await getCommand('!stats').perform(this.agent) + '\n';
            stats += await getCommand('!entities').perform(this.agent) + '\n';
            stats += await getCommand('!nearbyBlocks').perform(this.agent);
            prompt = prompt.replaceAll('$STATS', stats);
        }
        if (prompt.includes('$INVENTORY')) {
            let inventory = await getCommand('!inventory').perform(this.agent);
            prompt = prompt.replaceAll('$INVENTORY', inventory);
        }
        const topographyEnabled = this.profile?.cartography_enabled ?? settings.cartography_enabled ?? false;
        const perceptionEnabled = topographyEnabled && (this.profile?.topography_perception ?? settings.topography_perception ?? true);
        const topographyDebug = this.profile?.topography_debug ?? settings.topography_debug ?? false;
        if (prompt.includes('$TOPOGRAPHY')) {
            let perception = '';
            if (perceptionEnabled) {
                try {
                    perception = await fetchPerception(this.agent, { enabled: perceptionEnabled, debug: topographyDebug });
                } catch (error) {
                    console.warn('Failed to build topography perception:', error);
                    perception = '';
                }
            }
            prompt = prompt.replaceAll('$TOPOGRAPHY', perception);
            if (perceptionEnabled)
                pushPosition(this.agent, { enabled: perceptionEnabled, debug: topographyDebug });
        }
        if (prompt.includes('$TOPO_GUIDE')) {
            prompt = prompt.replaceAll(
                '$TOPO_GUIDE',
                perceptionEnabled && isOverworld(this.agent)
                    ? 'When a TOPOGRAPHY block is present, prefer it for nearby terrain and water before scanning. North is -Z, south is +Z. For highest/lowest ground or area/direction questions, use its highest ground, highest by direction, and built lines, or !area_composition. !topography is a 1D line profile for bridges and roads, not an area search. For places beyond the TOPOGRAPHY block, or that you saw earlier, use !overview.'
                    : ''
            );
        }
        if (prompt.includes('$ACTION')) {
            prompt = prompt.replaceAll('$ACTION', this.agent.actions.currentActionLabel);
        }
        // With native tools the same definitions already go in the request's tools field. Pasting them here
        // as well sent the whole list twice (about 7,000 tokens a call) and made the system prompt change
        // whenever the tool set did. The help tool still prints the full list on request.
        if (prompt.includes('$COMMAND_DOCS'))
            prompt = prompt.replaceAll('$COMMAND_DOCS', this.use_tools
                ? 'Every available tool is given to you through the native function interface.'
                : getCommandDocs(this.agent));
        if (prompt.includes('$CODE_DOCS')) {
            const code_task_content = (messages || []).slice().reverse().find(msg =>
                msg.role !== 'system' && msg.content.includes('!newAction(')
            )?.content?.match(/!newAction\((.*?)\)/)?.[1] || '';

            prompt = prompt.replaceAll(
                '$CODE_DOCS',
                await this.skill_libary.getRelevantSkillDocs(code_task_content, settings.relevant_docs_count)
            );
        }
        if (prompt.includes('$EXAMPLES') && examples !== null)
            prompt = prompt.replaceAll('$EXAMPLES', await examples.createExampleMessage(messages));
        if (prompt.includes('$MEMORY'))
            prompt = prompt.replaceAll('$MEMORY', this.agent.history.memory);
        if (prompt.includes('$TO_SUMMARIZE'))
            prompt = prompt.replaceAll('$TO_SUMMARIZE', stringifyTurns(to_summarize));
        if (prompt.includes('$CONVO'))
            prompt = prompt.replaceAll('$CONVO', 'Recent conversation:\n' + stringifyTurns(messages));
        if (prompt.includes('$SELF_PROMPT')) {
            // if active or paused, show the current goal
            let self_prompt = !this.agent.self_prompter.isStopped() ? `YOUR CURRENT ASSIGNED GOAL: "${this.agent.self_prompter.prompt}"\n` : '';
            prompt = prompt.replaceAll('$SELF_PROMPT', self_prompt);
        }
        if (prompt.includes('$LAST_GOALS')) {
            let goal_text = '';
            for (let goal in last_goals) {
                if (last_goals[goal])
                    goal_text += `You recently successfully completed the goal ${goal}.\n`;
                else
                    goal_text += `You recently failed to complete the goal ${goal}.\n`;
            }
            prompt = prompt.replaceAll('$LAST_GOALS', goal_text.trim());
        }
        if (prompt.includes('$BLUEPRINTS')) {
            if (this.agent.npc.constructions) {
                let blueprints = '';
                for (let blueprint in this.agent.npc.constructions) {
                    blueprints += blueprint + ', ';
                }
                prompt = prompt.replaceAll('$BLUEPRINTS', blueprints.slice(0, -2));
            }
        }

        // check if there are any remaining placeholders with syntax $<word>
        let remaining = prompt.match(/\$[A-Z_]+/g);
        if (remaining !== null) {
            console.warn('Unknown prompt placeholders:', remaining.join(', '));
        }
        return prompt;
    }

    // Keep stable instructions in the system prompt and move changing state into a fresh turn.
    async layoutRequest(template, messages, examples = null, { keep = [] } = {}) {
        const { system, fresh } = layoutPrompt(template, { keep });
        return { system: await this.replaceStrings(system, messages, examples), fresh };
    }

    // Fill the template's changing sections at request time, only reading world state once spawned.
    withFresh(messages, parts, examples = null) {
        const inWorld = Boolean(this.agent.bot?.entity?.position && this.agent.bot?.inventory);
        return appendFresh(messages, parts, part => this.replaceStrings(part, messages, examples), { inWorld });
    }

    async checkCooldown() {
        let elapsed = Date.now() - this.last_prompt_time;
        if (elapsed < this.cooldown && this.cooldown > 0) {
            await new Promise(r => setTimeout(r, this.cooldown - elapsed));
        }
        this.last_prompt_time = Date.now();
    }
    
    async _sendWithFallback(messages, prompt, primaryModel = this.chat_model, purpose = 'chat', shouldContinue = null, requestOptions = {}) {
        const primaryName = primaryModel === this.code_model
            ? (this.profile.code_model?.model || this.profile.model?.model)
            : this.profile.model?.model;
        const models = [{ model: primaryModel, name: primaryName || 'primary model' }];

        if (this.backup_model && this.backup_model !== primaryModel &&
            this.backup_model_purposes?.has(purpose)) {
            models.push({
                model: this.backup_model,
                name: this.profile.backup_model?.model || 'backup model'
            });
        }

        const errors = [];
        for (const candidate of models) {
            const maxAttempts = candidate.model.maxPrompterAttempts ?? 3;
            for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                if (shouldContinue && !shouldContinue()) return '';
                try {
                    const hasRequestOptions = requestOptions && Object.keys(requestOptions).length > 0;
                    const request = () => hasRequestOptions
                        ? candidate.model.sendRequest(messages, prompt, undefined, requestOptions)
                        : candidate.model.sendRequest(messages, prompt);
                    // Keep backup-provider accounting separate from the prompt purpose.
                    // UsageMeter uses this role to enforce explicit backup pricing before dispatch.
                    const usageRole = candidate.model === this.backup_model ? 'backup' : purpose;
                    const rawGeneration = this.usage?.run
                        ? await this.usage.run(usageRole, request)
                        : await request();
                    // The default conversation template defines a literal tab as a
                    // deliberate quiet turn. Preserve it; it is not a failed completion.
                    if (purpose === 'conversation' && rawGeneration === '\t') return '\t';
                    const generation = stripThinking(rawGeneration);
                    const normalizedGeneration = generation.trim().toLowerCase();
                    if (!normalizedGeneration || isProviderFailureResponse(normalizedGeneration)) {
                        throw new Error(`Model returned no usable ${purpose} response`);
                    }
                    console.log(`Generated ${purpose} response (${candidate.name}):`, generation);
                    return generation;
                } catch (error) {
                    errors.push(error);
                    console.error(
                        `Model request failed (${candidate.name}, ${purpose}, attempt ${attempt}/${maxAttempts}):`,
                        error?.message || error
                    );
                    // A local budget rejection is deterministic for this request.
                    // Do not repeat an inference that the meter has refused.
                    if (String(error?.code || '').startsWith('budget_')) break;
                }
            }

            if (candidate.model === primaryModel && this.backup_model && this.backup_model !== primaryModel) {
                console.warn(`Primary model exhausted its retries; switching to backup model ${this.profile.backup_model?.model || ''}.`);
            }
        }

        const message = `No configured model could complete the ${purpose} request.`;
        console.error(message);
        if (errors.length) throw new AggregateError(errors, message);
        throw new Error(message);
    }

    // Only experimental callers use the structured contract. Text/vision/memory callers
    // retain develop's string return value and provider behavior.
    async handleRequest(source, messages = [], tools = [], response_format = null, modelOverride = null, requestOptions = {}) {
        const templates = { brain: 'brain_agent', rp: 'rp_agent', conversation: 'conversing' };
        const key = templates[source];
        if (!key) throw new Error(`Unknown request source: ${source}`);
        const examples = this.use_tools ? {createExampleMessage: () => Promise.resolve('Use the native function interface, not inline !commands.')} : this.convo_examples;
        const model = modelOverride || (source === 'brain' ? this.brain_model : source === 'rp' ? this.rp_model : this.chat_model);
        // Examples are static for this native-tool request, so keep that one section in the system prompt.
        const layout = await this.layoutRequest(this.profile[key] || '', messages, examples,
            { keep: this.use_tools ? ['$EXAMPLES'] : [] });
        let prompt = layout.system;
        if (source === 'brain') {
            const taskTools = getToolDefinitions(this.agent);
            prompt += '\nExact Task tool names available for grants (omit tools to grant the normal set): ' +
                taskTools.map(t => t.function.name).join(', ');
            if (taskTools.some(t => ['observePosition', 'observeFrom', 'observePlayer'].includes(t.function.name))) {
                const visualNames = new Set(['observePosition', 'observeFrom', 'observePlayer']);
                prompt += '\nAvailable Task vision tool descriptions: ' + JSON.stringify(
                    taskTools.filter(t => visualNames.has(t.function.name)).map(t => ({
                        name: t.function.name, description: t.function.description
                    }))
                );
            }
        }
        if (source === 'brain' && this.model_selection.enabled) prompt += '\nTask model choices: ' + JSON.stringify(
            (this.model_selection.models || []).filter(m => m.enabled !== false).map(m => ({id:m.id,notes:m.notes,scores:m.scores})));
        return await this.requestTools(messages, prompt, tools, response_format, model, source,
            { fresh: layout.fresh, examples, ...requestOptions });
    }

    selectTaskModel(id) {
        const selection = this.model_selection;
        if (!selection.enabled || !id) return this.task_model;
        const entry = selection.models?.find(m => m.id === id && m.enabled !== false);
        if (!entry) throw new Error(`Unknown or disabled task model '${id}'`);
        if (!this.task_models.has(id)) {
            const model = createModel(selectAPI(structuredClone(entry.model)));
            if (!supportsNativeTools(model)) throw new Error(`Task model '${id}' does not support native tools`);
            this.task_models.set(id, this.usage.instrument(model, entry.pricing));
        }
        return this.task_models.get(id);
    }

    async requestTools(messages, prompt, tools = [], response_format = null, model = this.chat_model, role = 'task',
        { fresh = [], examples = null, allowFallback = true, cancelRole = role } = {}) {
        const epoch = this.cancelEpoch, roleEpoch = this.roleEpochs.get(cancelRole) || 0;
        await this.checkCooldown();
        const requestMessages = await this.withFresh(messages, freshParts(fresh, TOOL_STATE), examples);
        if (epoch !== this.cancelEpoch || roleEpoch !== (this.roleEpochs.get(cancelRole) || 0)) throw Object.assign(new Error('Request cancelled'), {code: 'cancelled'});
        const seconds = this.profile.request_timeout_seconds ?? settings.request_timeout_seconds ?? 120;
        if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('request_timeout_seconds must be positive');
        const controller = new AbortController();
        controller.role = cancelRole;
        this.pendingControllers.add(controller);
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(seconds * 1000)]);
        let text, calls, selectedModel = null;
        const candidates = [{model, name: 'primary model'}];
        if (allowFallback && this.backup_model && this.backup_model !== model &&
            this.backup_model_purposes?.has(role) && supportsNativeTools(this.backup_model)) {
            candidates.push({model: this.backup_model, name: 'backup model'});
        }
        const errors = [];
        const vision = visionSettings(this.profile, settings);
        try {
            for (const candidate of candidates) {
                if (!supportsNativeTools(candidate.model)) {
                    errors.push(new Error(`${candidate.name} does not support native tool calling`));
                    continue;
                }
                const maxAttempts = candidate.model.maxPrompterAttempts ?? 3;
                for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                    if (signal.aborted || epoch !== this.cancelEpoch ||
                        roleEpoch !== (this.roleEpochs.get(cancelRole) || 0)) {
                        throw Object.assign(new Error('Request cancelled'), {code: 'cancelled'});
                    }
                    let abort;
                    try {
                        const response = await this.usage.run(candidate.model === this.backup_model ? 'backup' : role, () => Promise.race([
                            sendToolRequest(candidate.model, requestMessages, prompt, tools, response_format, { signal, role, nativeVision: vision.nativeVision, buildingTools: vision.buildingTools, maxContextImages: vision.maxContextImages, maxContextBuildingInspections: vision.maxContextBuildingInspections }),
                            new Promise((_, reject) => {
                                abort = () => reject(signal.reason);
                                signal.addEventListener('abort', abort, {once:true});
                                if (signal.aborted) abort();
                            }),
                        ]));
                        const [responseText, responseCalls] = response;
                        const cleanText = stripThinking(responseText);
                        if (!cleanText.trim() && !responseCalls?.length) {
                            throw new Error('Native-tool provider returned no usable response');
                        }
                        text = responseText;
                        calls = responseCalls;
                        selectedModel = candidate.model;
                        break;
                    } catch (error) {
                        if (signal.aborted || epoch !== this.cancelEpoch ||
                            roleEpoch !== (this.roleEpochs.get(cancelRole) || 0) ||
                            String(error?.code || '').startsWith('budget_')) {
                            throw error;
                        }
                        errors.push(error);
                        console.warn(`Native-tool request failed (${candidate.name}, ${role}, attempt ${attempt}/${maxAttempts}):`,
                            error?.message || error);
                    } finally {
                        signal.removeEventListener('abort', abort);
                    }
                }
                if (selectedModel) break;
                if (candidate.model === model && candidates.length > 1) {
                    console.warn(`Primary model exhausted native-tool retries; switching to backup model for ${role}.`);
                }
            }
            if (!selectedModel) {
                throw new AggregateError(errors, `No configured model could complete the native-tool ${role} request.`);
            }
        } finally {
            this.pendingControllers.delete(controller);
        }
        const logMessages = vision.buildingTools
            ? compactBuildingInspections(structuredClone(messages), 0, { summaries: true })
            : messages;
        await this._saveLog(prompt, logMessages, JSON.stringify({ text, calls }), 'tools');
        return [stripThinking(text), calls, selectedModel];
    }

    async promptTools(messages, tools, model = this.chat_model, options = {}) {
        return await this.handleRequest('conversation', messages, tools, null, model, options);
    }

    cancelPending(role = null) {
        if (role) this.roleEpochs.set(role, (this.roleEpochs.get(role) || 0) + 1);
        else this.cancelEpoch++;
        for (const controller of this.pendingControllers) {
            if (role && controller.role !== role) continue;
            controller.abort(new Error('Request cancelled'));
            this.pendingControllers.delete(controller);
        }
    }

    async promptConvo(messages, from_player = false, shouldContinue = null) {
        this.most_recent_msg_time = Date.now();
        let current_msg_time = this.most_recent_msg_time;
        const superseded = () => (shouldContinue && !shouldContinue()) ||
            (!from_player && current_msg_time !== this.most_recent_msg_time);

        for (let i = 0; i < 3; i++) { // try 3 times to avoid hallucinations
            await this.checkCooldown();
            if (superseded()) {
                return '';
            }

            const layout = await this.layoutRequest(this.profile.conversing, messages, this.convo_examples);
            const requestMessages = await this.withFresh(messages, layout.fresh, this.convo_examples);
            let generation;

            try {
                generation = await this._sendWithFallback(requestMessages, layout.system, this.chat_model, 'conversation', () => !superseded());
                if (typeof generation !== 'string') {
                    console.error('Error: Generated response is not a string', generation);
                    throw new Error('Generated response is not a string');
                }
                console.log("Generated response:", generation);
                await this._saveLog(layout.system, requestMessages, generation, 'conversation');

            } catch (error) {
                console.error('Error during message generation or file writing:', error);
                if (superseded()) return '';
                // _sendWithFallback already exhausted its per-model attempt budget.
                // Do not repeat the complete provider sequence in the outer loop.
                if (error instanceof AggregateError) break;
                continue;
            }

            // Check for hallucination or invalid output
            if (generation?.includes('(FROM OTHER BOT)')) {
                console.warn('LLM hallucinated message as another bot. Trying again...');
                continue;
            }

            if (superseded()) {
                console.warn(`${this.agent.name} received new message while generating, discarding old response.`);
                return '';
            }

            if (generation?.includes('</think>')) {
                const [_, afterThink] = generation.split('</think>');
                generation = afterThink;
            }

            return generation;
        }

        // Failure is not assistant output: the caller should end this turn quietly
        // rather than persisting/routing an application-generated error as model text.
        return '';
    }

    async promptCoding(messages) {
        if (this.awaiting_coding) {
            console.warn('Already awaiting coding response, returning no response.');
            return '```//no response```';
        }
        this.awaiting_coding = true;
        try {
            await this.checkCooldown();
            const layout = await this.layoutRequest(this.profile.coding, messages, this.coding_examples);
            const requestMessages = await this.withFresh(messages, layout.fresh, this.coding_examples);
            const resp = await this._sendWithFallback(requestMessages, layout.system, this.code_model, 'coding');
            await this._saveLog(layout.system, requestMessages, resp, 'coding');
            return resp;
        } finally {
            // Prompt preparation, quota checks, provider calls and logging can all fail.
            this.awaiting_coding = false;
        }
    }

    async promptMemSaving(to_summarize) {
        await this.checkCooldown();
        let prompt = this.profile.saving_memory;
        prompt = await this.replaceStrings(prompt, null, null, to_summarize);
        let resp = await this._sendWithFallback([], prompt, this.chat_model, 'memory summary', null, { throwOnEmpty: true });
        await this._saveLog(prompt, to_summarize, resp, 'memSaving');
        if (resp?.includes('</think>')) {
            const [_, afterThink] = resp.split('</think>');
            resp = afterThink;
        }
        return resp;
    }

    async promptShouldRespondToBot(new_message) {
        try {
            await this.checkCooldown();
            let prompt = this.profile.bot_responder;
            let messages = this.agent.history.getHistory();
            messages.push({role: 'user', content: new_message});
            prompt = await this.replaceStrings(prompt, null, null, messages);
            let res = await this._sendWithFallback([], prompt, this.chat_model, 'bot responder');
            return res.trim().toLowerCase() === 'respond';
        } catch (error) {
            // A failed classification must not escape an event/socket callback as an
            // unhandled rejection. Fail closed and leave the incoming bot message queued.
            console.warn('Bot-response classification failed; defaulting to not responding:', error?.message || error);
            return false;
        }
    }

    async requestVision(messages, systemMessage, imageBuffer, role = 'vision') {
        const cancelEpoch = this.cancelEpoch;
        const roleEpoch = this.roleEpochs.get(role) || 0;
        const controller = new AbortController();
        controller.role = role;
        this.pendingControllers.add(controller);
        let timeout = null;
        let abortListener = null;
        const aborted = new Promise((_, reject) => {
            abortListener = () => reject(controller.signal.reason
                ?? Object.assign(new Error('Vision request cancelled'), { name: 'AbortError' }));
            controller.signal.addEventListener('abort', abortListener, { once: true });
            if (controller.signal.aborted) abortListener();
        });
        try {
            await Promise.race([this.checkCooldown(), aborted]);
            if (cancelEpoch !== this.cancelEpoch || roleEpoch !== (this.roleEpochs.get(role) || 0)) {
                throw Object.assign(new Error('Vision request cancelled'), { name: 'AbortError' });
            }
            if (!this.vision_model || typeof this.vision_model.sendVisionRequest !== 'function') {
                throw new Error('No vision-capable model is configured for this profile.');
            }
            const timeoutSeconds = Number(this.profile.request_timeout_seconds ?? settings.request_timeout_seconds ?? 120);
            if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
                throw new Error('request_timeout_seconds must be a positive finite number.');
            }
            timeout = setTimeout(() => {
                const error = new Error(`Vision request exceeded its ${timeoutSeconds}s timeout.`);
                error.name = 'TimeoutError';
                controller.abort(error);
            }, timeoutSeconds * 1000);
            const request = Promise.resolve().then(() =>
                this.usage.run(role, () =>
                    this.vision_model.sendVisionRequest(messages, systemMessage, imageBuffer, controller.signal)
                )
            );
            request.catch(() => {});
            const response = await Promise.race([request, aborted]);
            if (cancelEpoch !== this.cancelEpoch || roleEpoch !== (this.roleEpochs.get(role) || 0)) {
                throw Object.assign(new Error('Vision request cancelled'), { name: 'AbortError' });
            }
            const cleanResponse = stripThinking(response);
            if (!cleanResponse || isProviderFailureResponse(cleanResponse)) {
                throw new Error('Vision provider returned no usable response.');
            }
            return cleanResponse;
        } finally {
            if (timeout) clearTimeout(timeout);
            if (abortListener) controller.signal.removeEventListener('abort', abortListener);
            this.pendingControllers.delete(controller);
        }
    }

    async promptVision(messages, imageBuffer) {
        let prompt = this.profile.image_analysis;
        prompt = await this.replaceStrings(prompt, messages, null, null, null);
        return await this.requestVision(messages, prompt, imageBuffer, 'vision');
    }

    async promptGoalSetting(messages, last_goals) {
        // deprecated
        let system_message = this.profile.goal_setting;
        system_message = await this.replaceStrings(system_message, messages);

        let user_message = 'Use the below info to determine what goal to target next\n\n';
        user_message += '$LAST_GOALS\n$STATS\n$INVENTORY\n$CONVO';
        user_message = await this.replaceStrings(user_message, messages, null, null, last_goals);
        let user_messages = [{role: 'user', content: user_message}];

        let res = await this._sendWithFallback(user_messages, system_message, this.chat_model, 'goal setting');

        let goal = null;
        try {
            let data = res.split('```')[1].replace('json', '').trim();
            goal = JSON.parse(data);
        } catch (err) {
            console.log('Failed to parse goal:', res, err);
        }
        if (!goal || !goal.name || !goal.quantity || isNaN(parseInt(goal.quantity))) {
            console.log('Failed to set goal:', res);
            return null;
        }
        goal.quantity = parseInt(goal.quantity);
        return goal;
    }

    async _saveLog(prompt, messages, generation, tag) {
        if (!settings.log_all_prompts)
            return;
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        let logEntry;
        let task_id = this.agent.task.task_id;
        if (task_id == null) {
            logEntry = `[${timestamp}] \nPrompt:\n${prompt}\n\nConversation:\n${JSON.stringify(messages, null, 2)}\n\nResponse:\n${generation}\n\n`;
        } else {
            logEntry = `[${timestamp}] Task ID: ${task_id}\nPrompt:\n${prompt}\n\nConversation:\n${JSON.stringify(messages, null, 2)}\n\nResponse:\n${generation}\n\n`;
        }
        const logFile = `${tag}_${timestamp}.txt`;
        await this._saveToFile(logFile, logEntry);
    }

    async _saveToFile(logFile, logEntry) {
        let task_id = this.agent.task.task_id;
        let logDir;
        if (task_id == null) {
            logDir = path.join(__dirname, `../../bots/${this.agent.name}/logs`);
        } else {
            logDir = path.join(__dirname, `../../bots/${this.agent.name}/logs/${task_id}`);
        }

        await fs.mkdir(logDir, { recursive: true });

        logFile = path.join(logDir, logFile);
        await fs.appendFile(logFile, String(logEntry), 'utf-8');
    }
}
