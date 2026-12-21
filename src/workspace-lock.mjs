import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

function identity(dir) {
  let parent = path.resolve(dir);
  while (!fs.existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent);
  const key = path.resolve(fs.realpathSync.native(parent), path.relative(parent, dir));
  return createHash('sha256').update(process.platform === 'win32' ? key.toLowerCase() : key).digest('hex');
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

// Publish before checking competitors. Two simultaneous writers can both back
// off, but cannot both enter. Never reclaim an occupied name by age alone.
export function workspaceLock(dir) {
  const user = process.getuid?.() ?? 'user';
  const root = path.join(os.tmpdir(), 'grow-loop-locks-' + user);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== user || (stat.mode & 0o077)))) {
    throw Error('Unsafe lock directory');
  }
  const prefix = identity(dir) + '-';
  const name = prefix + process.pid + '-' + randomUUID();
  const ticket = path.join(root, name);
  let held = false;
  function release() {
    if (!held) return;
    fs.rmdirSync(ticket);
    held = false;
  }
  function acquire() {
    if (held) return;
    const end = Date.now() + 2000;
    do {
      fs.mkdirSync(ticket);
      held = true;
      let busy = false;
      try {
        for (const entry of fs.readdirSync(root)) {
          if (entry === name || !entry.startsWith(prefix)) continue;
          const owner = entry.slice(prefix.length).match(/^(\d+)-[a-f0-9-]{36}$/);
          if (!owner) continue;
          const pid = Number(owner[1]);
          if (pid !== process.pid && alive(pid)) { busy = true; break; }
          // Orphan with a unique name. Never remove another live owner's ticket.
          try { fs.rmdirSync(path.join(root, entry)); } catch {}
        }
        if (!busy) return;
      } finally {
        if (busy) release();
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 + Math.random() * 35);
    } while (Date.now() < end);
    throw Error('工作区正在写入，请稍后重试。可用 grow-loop status 查看进度。');
  }
  return { acquire, release };
}
