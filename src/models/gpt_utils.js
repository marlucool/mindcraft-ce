/**
 * Apply options for local OpenAI-compatible model servers.
 *
 * LM Studio accepts chat_template_kwargs for Qwen models. Disabling thinking
 * keeps the response focused on the command-oriented output expected by the
 * agent loop.
 */
export function applyLocalModelOptions(model, request) {
    if (typeof model === 'string' && model.toLowerCase().includes('qwen')) {
        request.chat_template_kwargs = {
            ...(request.chat_template_kwargs || {}),
            enable_thinking: false,
        };
    }
    return request;
}

/**
 * Extract only user-facing text from a chat completion. Do not fall back to
 * reasoning_content: it is not a substitute for an agent-visible answer.
 */
export function extractCompletionText(completion) {
    const content = completion?.choices?.[0]?.message?.content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';

    return content
        .map(part => typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : ''))
        .filter(Boolean)
        .join('\n');
}
