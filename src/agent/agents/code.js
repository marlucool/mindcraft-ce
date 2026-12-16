import { readFileSync } from 'fs';
import { writeFile, mkdir } from 'fs/promises';
import { fileURLToPath, pathToFileURL } from 'url';
import path from 'path';
import { codeAgentResponseFormat } from './responseFormat.js';
import settings from '../settings.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('CodeAgent');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const augmentsPath = path.join(__dirname, '..', 'commands', 'tools', 'augments');

const augmentRegistries = new WeakMap();

export function getAugment(name, agent) {
    return getAugmentRegistry(agent).get(name);
}

export function getAugmentRegistry(agent) {
    if (!agent) return new Map();
    if (!augmentRegistries.has(agent)) augmentRegistries.set(agent, new Map());
    return augmentRegistries.get(agent);
}

export function listAugments(agent) {
    return Array.from(getAugmentRegistry(agent).values()).map(({name, description, parameters}) => ({name, description, parameters}));
}

export function validateAugmentSpec(spec) {
    const identifier = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;
    if (!identifier.test(spec.augment_name) || !Array.isArray(spec.parameters) || typeof spec.description !== 'string')
        throw new Error('Invalid augment specification');
    const names = new Set();
    for (const p of spec.parameters) {
        if (!identifier.test(p.name) || names.has(p.name) || ['agent', 'bot', 'args', 'log', 'skills', 'world', 'Vec3', 'actionFn', 'code_return'].includes(p.name)
            || !['string', 'number', 'integer', 'boolean'].includes(p.type) || typeof p.description !== 'string')
            throw new Error('Invalid augment parameter');
        names.add(p.name);
    }
    // Parse identifiers to reject reserved words before writing executable source.
    new Function(...names, '');
}

let codeAgentPromptTemplate = '';
try {
    codeAgentPromptTemplate = readFileSync(new URL('../../../profiles/defaults/tools/code_agent.xml', import.meta.url), 'utf8');
} catch (e) {
    log.warn('Could not load code_agent.xml:', e.message);
}

export class CodeAgent {
    constructor(agent) {
        this.agent = agent;
        this.maxAttempts = 3;
    }

    async generateAugment(spec) {
        if (!settings.allow_insecure_coding) throw new Error('Code generation is disabled');
        validateAugmentSpec(spec);
        const { augment_name, description, parameters, task_context } = spec;
        log.info(`Generating augment: ${augment_name}`);

        const taskAgent = this.agent.taskAgent;
        const taskGeneration = taskAgent?.operationGeneration;
        const isCancelled = () => this.agent.bot.interrupt_code || Boolean(taskAgent && (
            taskAgent.cancelJob === true ||
            this.agent.taskAgent !== taskAgent ||
            taskAgent.operationGeneration !== taskGeneration
        ));

        const isCancellationError = error => Boolean(error && (
            error.name === 'AbortError' || error.code === 'ABORT_ERR' || error.code === 'cancelled' ||
            /request cancelled|operation cancelled/i.test(error.message || '') ||
            (error instanceof AggregateError && [...error.errors].some(isCancellationError))
        ));

        for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
            if (isCancelled()) {
                log.info('Interrupted.');
                return null;
            }

            log.info(`Attempt ${attempt}/${this.maxAttempts}`);

            let response;
            try {
                const messages = await this._buildMessages(spec);
                // Prompt preparation can await skill-document retrieval. Task cancellation
                // during that wait must prevent admission of a new primary/backup request.
                if (isCancelled()) {
                    log.info('Generation cancelled during prompt preparation.');
                    return null;
                }
                const model = this.agent.prompter.code_model || this.agent.prompter.chat_model;
                const [generation] = await this.agent.prompter.requestTools(
                    messages.slice(1), messages[0].content, [], codeAgentResponseFormat, model, 'coding', {cancelRole: 'task'}
                );
                if (isCancelled()) {
                    log.info('Generation cancelled.');
                    return null;
                }
                response = this._parseResponse(generation);
            } catch (error) {
                if (isCancelled() || isCancellationError(error)) {
                    log.info('Generation cancelled.');
                    return null;
                }
                log.error(`LLM call failed (attempt ${attempt}):`, error.message);
                // requestTools already exhausted its bounded provider/backup attempts.
                // Retrying it here multiplies provider dispatches; only invalid generated
                // output should consume another augment-correction attempt.
                if (error instanceof AggregateError) return null;
                continue;
            }

            if (!response?.is_complete || !response.function_body) {
                log.warn(`Incomplete response: ${response?.error_analysis || 'unknown'}`);
                continue;
            }

            const source = this._buildAugmentFile(
                augment_name, description, parameters, response.function_body
            );

            try {
                if (isCancelled()) {
                    log.info('Generation cancelled before augment registration.');
                    return null;
                }
                const tool = await this._saveAndRegister(augment_name, source);
                log.info(`Generated augment: ${augment_name}`);
                return tool;
            } catch (error) {
                log.error(`Save failed (attempt ${attempt}):`, error.message);
                continue;
            }
        }

        log.error(`Failed to generate ${augment_name} after ${this.maxAttempts} attempts.`);
        return null;
    }

    async _buildMessages(spec) {
        const { augment_name, description, parameters, task_context, _lastError } = spec;

        let systemPrompt = this.agent.prompter?.profile?.code_agent || codeAgentPromptTemplate;

        if (systemPrompt.includes('$CODE_DOCS') && this.agent.prompter?.skill_libary) {
            const codeDocs = await this.agent.prompter.skill_libary.getRelevantSkillDocs(
                task_context, settings.relevant_docs_count
            );
            systemPrompt = systemPrompt.replace('$CODE_DOCS', codeDocs);
        }

        const paramDescriptions = parameters.map(p =>
            `  - ${p.name} (${p.type})${p.required ? ' [required]' : ''}: ${p.description}`
        ).join('\n');

        let userContent = `Generate an augment tool function body for:\n\n` +
            `Name: ${augment_name}\nDescription: ${description}\n` +
            `Parameters:\n${paramDescriptions}\n\nTask context: ${task_context}`;

        if (_lastError)
            userContent += `\n\nPREVIOUS ATTEMPT FAILED:\n${_lastError}\nPlease fix and try again.`;

        return [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent }
        ];
    }

    _buildAugmentFile(name, description, parameters, functionBody) {
        const className = name.charAt(0).toUpperCase() + name.slice(1) + 'Tool';

        const paramConstructors = parameters.map(p =>
            `            new CommandProperty(${JSON.stringify(p.name)}, ${JSON.stringify(p.description)}, ${JSON.stringify(p.type)}, ${!!p.required})`
        ).join(',\n');

        const paramNames = parameters.map(p => p.name).join(', ');
        const argsObj = parameters.map(p => p.name).join(', ');

        return `import BaseTool from "../../base_tool.js";
import CommandProperty from "../../property.js";
import * as skills from "../../../library/skills.js";
import * as world from "../../../library/world.js";
import { Vec3 } from "vec3";

class ${className} extends BaseTool {
    constructor() {
        super(${JSON.stringify(name)}, ${JSON.stringify(description)}, [
${paramConstructors}
        ]);
    }

    async execute(agent, ${paramNames}) {
        const bot = agent.bot;
        const args = { ${argsObj} };
        const log = skills.log;
        const actionFn = async () => {
${functionBody.split('\n').map(line => '            ' + line).join('\n')}
        };
        const code_return = await agent.actions.runAction('action:${name}', actionFn, { timeout: ${settings.code_timeout_mins} });
        return code_return.message;
    }
}

export default ${className};
`;
    }

    async _saveAndRegister(fileName, source) {
        await mkdir(augmentsPath, { recursive: true });

        if (!/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(fileName)) throw new Error("Invalid augment name");
        const filePath = path.join(augmentsPath, `${this.agent.name}-${fileName}.js`);
        await writeFile(filePath, source, 'utf8');
        log.info(`Saved to ${filePath}`);

        const fileUrl = pathToFileURL(filePath).href;
        const module = await import(`${fileUrl}?t=${Date.now()}`);
        const ToolClass = module.default;

        if (!ToolClass || typeof ToolClass !== 'function')
            throw new Error(`${fileName}.js did not export a valid class`);

        const toolInstance = new ToolClass();
        getAugmentRegistry(this.agent).set(toolInstance.name, toolInstance);
        log.info(`Registered augment: ${toolInstance.name}`);
        return toolInstance;
    }

    _parseResponse(response) {
        let clean = response.trim();
        if (clean.startsWith('```json')) clean = clean.slice(7);
        else if (clean.startsWith('```')) clean = clean.slice(3);
        if (clean.endsWith('```')) clean = clean.slice(0, -3);
        return JSON.parse(clean.trim());
    }
}
