/**
 * Policy for builtin tool names the swarm refuses to expose to models.
 *
 * This lives on its own so provider adapters can apply the policy without
 * importing the tool registry, which pulls in the entire builtin catalogue
 * (and with it the Supabase/Qdrant-backed tools) just to answer a name check.
 */
export const BLOCKED_BUILTIN_TOOL_NAMES = new Set<string>([
    'container.exec',
    'shell',
    'bash',
    'python',
    'python_exec',
    'code_interpreter',
    'exec'
]);

export function isBlockedBuiltinTool(name: unknown): boolean {
    if (typeof name !== 'string') return false;
    const norm = name.trim().toLowerCase();
    if (!norm) return false;
    return BLOCKED_BUILTIN_TOOL_NAMES.has(norm) || norm.startsWith('container.') || norm.startsWith('functions.container.');
}
