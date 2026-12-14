import type { MemoryCortex } from '../../memory/index.ts';
import type { AppProfileBackend } from '../appProfileStore.ts';

export interface ServerRouteContext {
    defaultSettings: Record<string, any>;
    defaultAi?: any;
    defaultCortex?: MemoryCortex;
    /** Per-request cortex resolver. Falls back to defaultCortex for direct route tests. */
    cortexForApp?: (appId: string) => MemoryCortex;
    /** Boot-selected profile store; routes never construct their own. */
    profileStore?: AppProfileBackend;
    swarmBodyLimit: any;
}
