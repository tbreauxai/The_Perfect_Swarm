import type { MemoryCortex } from '../../memory/index.ts';

export interface ServerRouteContext {
    defaultSettings: Record<string, any>;
    defaultAi?: any;
    defaultCortex?: MemoryCortex;
    /** Per-request cortex resolver. Falls back to defaultCortex for direct route tests. */
    cortexForApp?: (appId: string) => MemoryCortex;
    swarmBodyLimit: any;
}
