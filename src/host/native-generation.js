// 只读解析酒馆连接管理器的方案，不执行其中的命令，也不导入盒子方案库。
import { readNativeApiProfiles } from '../features/api/api-manager.js';
import { createIdentifier } from '../features/preset/core.js';
import { libraryFingerprint } from '../shared/library-folders.js';
import { assertSourceAvailable, readSourceConnection } from './api-source-switch.js';

const versions = new Map();
function readEntries(env, keys, id) {
  const all = env.extensions.extension_settings.connectionManager?.profiles ?? [];
  if (!Array.isArray(all)) throw Error('酒馆连接方案格式无效');
  const profiles = id === undefined ? all : all.filter(item => item?.id === id);
  return readNativeApiProfiles(profiles, keys, source => {
    assertSourceAvailable(source);
    return readSourceConnection(env.openai, source);
  });
}

// 导入工具每次都会为副本生成新 ID 和时间戳。只比较实际用于连接的字段。
function fingerprint({ name, source, model, connection, secretId }) {
  return libraryFingerprint({ name, source, model, connection, secretId });
}

export function nativeGenerationProfiles(env, keys) {
  const ids = new Set();
  const profiles = readEntries(env, keys).map(({ id, name, profile, error }) => {
    if (error) return { id, name, error };
    ids.add(id);
    const current = fingerprint(profile);
    let entry = versions.get(id);
    if (entry?.fingerprint !== current) {
      entry = { version: createIdentifier(), fingerprint: current };
      versions.set(id, entry);
    }
    return { id, name, version: entry.version };
  });
  for (const id of versions.keys()) if (!ids.has(id)) versions.delete(id);
  return { profiles, folders: [] };
}

export function readNativeGenerationProfile(env, keys, id, version) {
  const rows = readEntries(env, keys, id);
  if (!rows.length) throw Error('酒馆连接方案已删除，请重新选择');
  if (rows.length !== 1 || rows[0].error) throw Error(rows[0].error || '酒馆连接方案标识重复');
  const entry = versions.get(id), profile = rows[0].profile;
  if (!entry || entry.version !== version || entry.fingerprint !== fingerprint(profile)) {
    throw Error('酒馆连接方案已变化，请重新选择并核对后再使用');
  }
  return profile;
}
