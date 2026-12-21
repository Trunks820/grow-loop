// Generated from packages/agent-core/workspace.mjs in Trunks820/grow. Run npm run sync.
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

// Keep worktrees separate, but resolve symlinks and Windows drive aliases before hashing.
export function projectWorkspace(repo = process.cwd()) {
  const repoDir = realpathSync.native(path.resolve(repo));
  const identity = process.platform === 'win32' ? repoDir.toLowerCase() : repoDir;
  const name = Array.from(path.basename(identity).replace(/[^\p{L}\p{N}._-]+/gu, '-')).slice(0, 48).join('') || 'project';
  const digest = createHash('sha256').update(identity).digest('hex').slice(0, 16);
  const home = process.env.GROW_HOME || path.join(homedir(), '.grow');
  const workspaceDir = path.resolve(home, 'workspaces', name + '-' + digest);
  return {
    repoDir, workspaceDir,
    loopDir: path.join(workspaceDir, 'loop'),
    meDir: path.join(workspaceDir, 'me'),
    lessonsDir: path.join(workspaceDir, 'lessons')
  };
}
