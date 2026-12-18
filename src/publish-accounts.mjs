// Stored task IDs distinguish accounts; the publish assistant only knows platform IDs.
export const isBilibiliAccount = id => /^bilibili@[a-z0-9][a-z0-9_-]{0,47}$/.test(id);
export const basePlatform = id => isBilibiliAccount(id) ? 'bilibili' : id;
export const accountBound = (id, entry) => isBilibiliAccount(id) || (id === 'bilibili' && Object.hasOwn(entry || {}, 'accountUid'));
export const uidValid = uid => typeof uid === 'string' && /^[1-9]\d{0,19}$/.test(uid);
export const taskName = (id, entry, fallback) => entry?.accountName || (isBilibiliAccount(id) ? `B站 · ${id.split('@')[1]}` : fallback || id);

export function assistantProject(project, id) {
  const { accountUid, accountName, ...entry } = project.platforms[id];
  return { ...project, platforms: { [basePlatform(id)]: entry } };
}

export function resolvePublishAccount(targets, id, uid, mode) {
  const target = targets.find(t => t.platform === 'bilibili' && t.id === id);
  if (mode !== 'direct' || !target || !uidValid(uid) || (target.uid && target.uid !== uid)) {
    throw new Error('B站账号配置已变更或不可用；不会切换到默认账号');
  }
  return target;
}
