// SPDX-License-Identifier: CC0-1.0
/**
 * Apply compatibility options for local OpenAI-compatible model servers.
 * Qwen instruct models may otherwise emit their reasoning channel instead of
 * the assistant content Mindcraft expects to parse as commands.
 *
 * @param {string} model
 * @param {object} request
 * @returns {object}
 */
export function applyLocalModelOptions(model, request) {
    if (/qwen/i.test(model)) {
        request.chat_template_kwargs = {
            ...(request.chat_template_kwargs || {}),
            enable_thinking: false,
        };
    }
    return request;
}
