import settings from '../settings.js';
import { toolResult } from '../tool_result.js';

async function performNewAction(agent, _prompt, structured = false) {
    // The prompt is already in chat history; generation uses that context.
    if (!settings.allow_insecure_coding) {
        const message = "newAction not allowed! Code writing is disabled in settings. Notify the user.";
        agent.openChat('newAction is disabled. Enable with allow_insecure_coding=true in settings.js');
        return structured ? toolResult('blocked', message, 'disabled') : message;
    }

    let result = "";
    const actionFn = async () => {
        try {
            result = await agent.coder.generateCode(agent.history);
        } catch (error) {
            result = 'Error generating code: ' + error.toString();
        }
    };
    const codeReturn = await agent.actions.runAction('action:newAction', actionFn, { timeout: settings.code_timeout_mins });

    // A late result may look successful even though ActionManager has already classified the action as timed out.
    if (!codeReturn.success) return structured ? codeReturn : (codeReturn.message || 'Code generation failed.');
    const generationFailed = typeof result === 'string' && (
        result.startsWith('Error generating code:') ||
        result.startsWith('Action failed, agent would not write code.') ||
        /^Code generation failed after \\d+ attempts\\./.test(result)
    );
    if (generationFailed) {
        const failure = toolResult('failed', result, 'code_generation');
        return structured ? failure : failure.text;
    }
    const success = toolResult('ok', result || codeReturn.message || 'Code generation completed.');
    return structured ? success : success.text;
}

export const newActionPerform = (agent, prompt) => performNewAction(agent, prompt, false);
newActionPerform.structured = (agent, prompt) => performNewAction(agent, prompt, true);
