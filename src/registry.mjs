// Generated from packages/agent-core/registry.mjs in Trunks820/grow. Run npm run sync.
// User-owned registrations are the only source of executable ACP routes.
// Discovery and project files can name a registration but cannot supply its arguments.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { agents, isDiscoveryId } from './catalog.mjs';

const directory = () => path.join(os.homedir(), '.grow', 'agents');
const names = new Set(agents.flatMap(agent => [agent.tool, ...agent.aliases]));
const valid = id => isDiscoveryId(id) && !names.has(id) && !id.endsWith('.') &&
  !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(id);
const fileFor = id => {
  if (!valid(id)) throw Error('请换一个不与内置工具冲突的小写 ID，例如 my-agent。');
  return path.join(directory(), id + '.json');
};

// Stable across aliases and hard links. Only the digest is written to the delivery ledger.
export function programIdentity(executable) {
  if (!executable) return null;
  try {
    const file = fs.realpathSync.native(executable);
    const stat = fs.statSync(file, { bigint: true });
    return createHash('sha256').update(stat.ino ? stat.dev + ':' + stat.ino : file).digest('hex');
  } catch { return null; }
}

export function describeRegistration(id, executable, args, acp, review) {
  fileFor(id);
  if (typeof executable !== 'string' || !path.isAbsolute(executable) || /^[/\\]{2}/.test(executable) ||
      /[\0\r\n*]/.test(executable) || !Array.isArray(args) || args.length > 64 ||
      args.some(s => typeof s !== 'string' || s.length > 2048 || /[\0\r\n]|(?:api[-_]?key|password|bearer |access[-_]?token|--token\b)/i.test(s))) {
    throw Error('请使用本机绝对路径和独立的参数，不要传入密钥。');
  }
  if (typeof acp !== 'boolean' || typeof review !== 'boolean' || (!acp && (review || args.length))) {
    throw Error('只登记位置时不接受启动参数，--review 需要同时指定 --acp。');
  }
  const cmd = path.normalize(executable);
  let real, stat;
  try {
    real = fs.realpathSync.native(cmd);
    stat = fs.statSync(real, { bigint: true });
    if (!stat.isFile() || /^[/\\]{2}/.test(real)) throw Error();
    if (acp && process.platform !== 'win32') fs.accessSync(real, fs.constants.X_OK);
    if (acp && process.platform === 'win32' && !/\.(cmd|exe|bat|com)$/i.test(cmd)) throw Error();
  } catch { throw Error('本机程序不存在或无法执行，请检查路径。'); }
  const identity = programIdentity(real);
  const stamp = createHash('sha256').update(JSON.stringify([id, cmd, real, identity, String(stat.size),
    String(stat.mtimeNs), args, acp, review])).digest('hex');
  return { id, cmd, args, acp, review, stamp, identity };
}

export function readRegistration(id) {
  const file = fileFor(id);
  let data;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 128 * 1024) throw Error();
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { throw Error('本机未登记该工具，或登记文件不可读。'); }
  const route = describeRegistration(id, data.cmd, data.args, data.acp, data.review);
  if (route.stamp !== data.stamp) throw Error('本机程序或参数已变化，请重新核对并登记。');
  return { ...route, resumable: data.resumable === true };
}

export function registrations() {
  let files;
  try { files = fs.readdirSync(directory()); } catch { return []; }
  return files.filter(f => f.endsWith('.json') && valid(f.slice(0, -5))).slice(0, 128).flatMap(f => {
    const id = f.slice(0, -5);
    try { return [readRegistration(id)]; } catch { return [{ id, unavailable: true }]; }
  });
}

export function saveRegistration(route, replace) {
  const { id, cmd, args, acp, review, stamp } = route;
  const dst = fileFor(id);
  if (describeRegistration(id, cmd, args, acp, review).stamp !== stamp) throw Error('登记期间程序发生变化。');
  if (registrations().some(item => item.id !== id && item.identity === route.identity)) {
    throw Error('同一程序已经登记，不允许用另一名字重复登记。');
  }
  fs.mkdirSync(directory(), { recursive: true, mode: 0o700 });
  const temp = replace ? dst + '.' + randomUUID() + '.tmp' : dst;
  fs.writeFileSync(temp, JSON.stringify({ cmd, args, acp, review, stamp, resumable: route.resumable === true }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  if (replace) fs.renameSync(temp, dst);
}

export function forgetRegistration(id) {
  fs.unlinkSync(fileFor(id));
}
