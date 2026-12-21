/**
 * Host-facing view of group member profiles. The store is resolved lazily so
 * callers that never ask about members never open the archive database.
 */

function invalid(message) {
  return Object.assign(new Error(message), { code: 'group-history-invalid' });
}

function groupRef(ref) {
  if (!ref || typeof ref !== 'object') return {};
  return {
    channel: typeof ref.channel === 'string' ? ref.channel : '',
    chatId: typeof ref.chatId === 'string' ? ref.chatId : '',
    ...(typeof ref.scope === 'string' && ref.scope ? { scope: ref.scope } : {}),
  };
}

export function createGroupMemberService(storeSource) {
  const store = () => (typeof storeSource === 'function' ? storeSource() : storeSource);

  async function resolve(ref) {
    const current = store();
    if (!current || typeof current.resolveGroup !== 'function') return null;
    return current.resolveGroup(groupRef(ref));
  }

  return Object.freeze({
    resolveGroup: (ref) => resolve(ref),

    async listGroupMembers(ref, options = {}) {
      const resolved = await resolve(ref);
      if (!resolved) return null;
      return resolved.store.members(resolved.groupId, options);
    },

    async getGroupMember(ref, memberId) {
      const resolved = await resolve(ref);
      if (!resolved) return null;
      return resolved.store.memberProfile(resolved.groupId, memberId);
    },

    async resolveMemberNames(ref, memberIds) {
      const resolved = await resolve(ref);
      if (!resolved) return {};
      return resolved.store.resolveMemberNames(resolved.groupId, memberIds);
    },

    async annotateGroupMember(ref, memberId, patch = {}) {
      const resolved = await resolve(ref);
      if (!resolved) throw invalid('当前群没有已保存记录。');
      return resolved.store.annotateMember(resolved.groupId, memberId, patch);
    },
  });
}
