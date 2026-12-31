import path from 'path';

// installDirToRemove decides whether the post step removes the directory
// that the main step downloaded cimon into, and returns it, or ''.
//
// The runner empties its temp directory after a job, as the account its
// service runs as. A job in a container runs the action as another account,
// usually root, and the runner then can't delete what that account left
// there: every run would add a download that stays. The post step still runs
// as the account that made the directory.
//
//   - no install-dir state: the binary came from the release-path input and
//     is the user's own, or the main step failed before it made a directory;
//   - a binary that is not inside the directory: the state and the binary
//     don't belong together, so nothing is removed.
//
// binaryPath is '' when the main step did not get as far as a binary.
export function installDirToRemove(installDir, binaryPath) {
    if (!installDir || !path.isAbsolute(installDir)) {
        return '';
    }
    if (binaryPath) {
        const inside = path.relative(installDir, binaryPath);
        if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) {
            return '';
        }
    }
    return installDir;
}
