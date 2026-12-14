import type { MemoryCortex } from '../../memory/index.ts';
import type { AppProfileBackend } from '../appProfileStore.ts';

export interface ServerRouteContext {
    defaultSettings: Record<string, any>;
    defaultAi?: any;
    defaultCortex?: MemoryCortex;
    /** Boot-selected profile store; routes never construct their own. */
    profileStore?: AppProfileBackend;
    swarmBodyLimit: any;
}
