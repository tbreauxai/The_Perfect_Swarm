import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MemoryCortex } from './cortex.ts';

describe('MemoryCortex wipeCollection', () => {
    let tempDir: string | null = null;

    afterEach(() => {
        vi.restoreAllMocks();
        if (tempDir) {
            fs.rmSync(tempDir, { recursive: true, force: true });
            tempDir = null;
        }
    });

    it('reports failure when removing the persist file throws', async () => {
        // A directory at persistPath exists, but fs.unlinkSync throws EISDIR/EPERM on it.
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-wipe-'));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const cortex = new MemoryCortex({
            collectionName: 'test_cortex_wipe_failure',
            defaultAppId: 'duelodds',
            isolatedStore: true,
            persistPath: tempDir
        });

        const result = await cortex.wipeCollection();

        expect(result).toBe(false);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Failed to remove persist file'));
    });
});
