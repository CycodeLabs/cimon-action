import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';

import { installDirToRemove } from './install-dir.js';

describe('installDirToRemove', () => {
    const dir = path.resolve('/runner/_temp/cimon-a1B2c3');
    const binary = path.join(dir, 'cimon', 'cimon');

    it('removes the directory that the main step installed into', () => {
        assert.equal(installDirToRemove(dir, binary), dir);
    });

    it('removes it when the main step did not get as far as a binary', () => {
        assert.equal(installDirToRemove(dir, ''), dir);
    });

    it('leaves a binary that the release-path input named', () => {
        assert.equal(installDirToRemove('', path.resolve('/opt/cimon/cimon')), '');
        assert.equal(installDirToRemove(undefined, binary), '');
    });

    it('removes nothing when the binary is not in the directory', () => {
        assert.equal(installDirToRemove(dir, path.resolve('/opt/cimon/cimon')), '');
        assert.equal(installDirToRemove(dir, path.resolve('/runner/_temp/cimon-other/cimon/cimon')), '');
        assert.equal(installDirToRemove(dir, dir), '');
        assert.equal(installDirToRemove(path.join(dir, 'cimon'), binary.replace('cimon-a1B2c3', 'cimon-a1B2c3x')), '');
    });

    it('needs a full path', () => {
        assert.equal(installDirToRemove('cimon-a1B2c3', ''), '');
    });
});
