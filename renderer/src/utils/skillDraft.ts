export type SkillDraftMap = Readonly<Record<string, string>>;

export function skillDraftFor(map: SkillDraftMap, draftKey: string): string | null {
  return map[draftKey] ?? null;
}

export function setSkillDraft(
  map: SkillDraftMap,
  draftKey: string,
  skillId: string | null
): SkillDraftMap {
  if (!skillId) {
    if (!(draftKey in map)) return map;
    const next = { ...map };
    delete next[draftKey];
    return next;
  }
  return map[draftKey] === skillId ? map : { ...map, [draftKey]: skillId };
}

export function moveSkillDraft(
  map: SkillDraftMap,
  fromKey: string,
  toKey: string
): SkillDraftMap {
  if (!fromKey || !toKey || fromKey === toKey || !(fromKey in map)) return map;
  const next = { ...map };
  const skillId = next[fromKey];
  delete next[fromKey];
  if (!(toKey in next)) next[toKey] = skillId;
  return next;
}

/** 仅消费本次发送捕获的选择；请求期间改选或取消的新状态保持不变。 */
export function consumeSkillDraft(
  map: SkillDraftMap,
  draftKey: string,
  expectedSkillId: string | null
): SkillDraftMap {
  if (!expectedSkillId || map[draftKey] !== expectedSkillId) return map;
  const next = { ...map };
  delete next[draftKey];
  return next;
}

export function dropSkillDrafts(
  map: SkillDraftMap,
  keys: Iterable<string>
): SkillDraftMap {
  let changed = false;
  const next = { ...map };
  for (const key of keys) {
    if (!(key in next)) continue;
    delete next[key];
    changed = true;
  }
  return changed ? next : map;
}

export function removeSkillFromDrafts(
  map: SkillDraftMap,
  skillIds: Iterable<string>
): SkillDraftMap {
  const removed = new Set(skillIds);
  const entries = Object.entries(map).filter(([, skillId]) => !removed.has(skillId));
  return entries.length === Object.keys(map).length ? map : Object.fromEntries(entries);
}
