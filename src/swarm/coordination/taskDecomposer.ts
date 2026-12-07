import type { StrategicSubtask, TaskDecompositionPlan } from './types.ts';

/**
 * Higher-level agent task decomposition engine breaking macro-tasks into strategic subtasks.
 */
export class HierarchicalTaskDecomposer {
    private static formatConciseLabel(macroTask: string, maxChars: number): string {
        const cleaned = String(macroTask || '')
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => l.length > 0) || 'Swarm Task';
        const singleLine = cleaned.replace(/\s+/g, ' ').trim();
        if (singleLine.length <= maxChars) return singleLine;
        return `${singleLine.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
    }

    public decompose(macroTask: string, availableRoles: string[]): TaskDecompositionPlan {
        const roles = availableRoles.length > 0 ? availableRoles : ['Security Analyst', 'Performance Analyst', 'Infrastructure Analyst'];
        const subtasks: StrategicSubtask[] = [];
        // The fallback list has three entries and the other branch is guarded by length > 0,
        // so roles is never empty.
        const firstRole = roles[0] ?? '';
        const envPrefix = 'Profile environment baselines for ';
        const synthPrefix = 'Synthesize multi-domain findings and mitigation actions for ';
        const conciseEnvLabel = HierarchicalTaskDecomposer.formatConciseLabel(macroTask, 120 - envPrefix.length);
        const conciseSynthLabel = HierarchicalTaskDecomposer.formatConciseLabel(macroTask, 120 - synthPrefix.length);

        // 1. Telemetry and Environment Profiling (prerequisite)
        subtasks.push({
            id: 'sub-env-profile',
            title: `${envPrefix}${conciseEnvLabel}`.slice(0, 120),
            assignedRole: roles.find(r => r.toLowerCase().includes('infra')) || firstRole,
            dependencies: [],
            priority: 1,
            status: 'pending'
        });

        // 2. Domain-Specific In-Depth Audits (dependent on 1)
        const auditRoles = roles.filter(r => !r.toLowerCase().includes('infra'));
        if (auditRoles.length === 0) auditRoles.push(firstRole);

        for (let i = 0; i < auditRoles.length; i++) {
            const role = auditRoles[i];
            if (role === undefined) continue;
            subtasks.push({
                id: `sub-audit-${i + 1}`,
                title: `Execute deep specialist audit: ${role}`.slice(0, 120),
                assignedRole: role,
                dependencies: ['sub-env-profile'],
                priority: 2,
                status: 'pending'
            });
        }

        // 3. Synthesis & Mitigation Formulation (dependent on all audits)
        subtasks.push({
            id: 'sub-synthesis',
            title: `${synthPrefix}${conciseSynthLabel}`.slice(0, 120),
            assignedRole: 'Manager Node',
            dependencies: subtasks.map(s => s.id),
            priority: 3,
            status: 'pending'
        });

        const waves = this.computeWaves(subtasks);

        return {
            macroTask: HierarchicalTaskDecomposer.formatConciseLabel(macroTask, 120),
            strategySummary: `Decomposed into ${subtasks.length} strategic subtasks across ${waves.length} sequential execution waves.`,
            subtasks,
            executionWaves: waves,
            timestamp: Date.now()
        };
    }

    private computeWaves(subtasks: StrategicSubtask[]): string[][] {
        const completed = new Set<string>();
        const remaining = new Map<string, StrategicSubtask>(subtasks.map(s => [s.id, s]));
        const waves: string[][] = [];

        while (remaining.size > 0) {
            const currentWave: string[] = [];
            for (const [id, task] of remaining.entries()) {
                const canExecute = task.dependencies.every(dep => completed.has(dep));
                if (canExecute) {
                    currentWave.push(id);
                }
            }

            if (currentWave.length === 0) {
                // Cycle or unresolvable dependency fallback
                const [fallbackId] = remaining.keys();
                if (fallbackId !== undefined) currentWave.push(fallbackId);
            }

            for (const id of currentWave) {
                completed.add(id);
                remaining.delete(id);
            }
            waves.push(currentWave);
        }

        return waves;
    }
}
