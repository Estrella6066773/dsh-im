import { getImHostLanguage } from '../../src/channels/shared/i18n.mjs';
import { INJECTED_CONTEXT_TAGS } from '../../src/channels/shared/context-enhancement.mjs';
import {
  MEMBER_CONTEXT_NOTE,
  readInjectedSourceBlocks,
  rewriteInjectedContextMessages,
} from '../../src/channels/shared/injected-context.mjs';
import {
  IM_SOURCE_GUIDANCE_CONTEXT,
  IM_SOURCE_GUIDANCE_ORDER,
  imSourceGuidance,
} from '../../src/channels/shared/im-source-guidance.mjs';

/** Row label for a quoted reply, in the mirrored Host interface language. */
const REPLY_LABELS = Object.freeze({ zh: '\u5f15\u7528', en: 'Quoted' });

/** Row label for a source block that names no readable field of its own. */
const SOURCE_LABELS = Object.freeze({ zh: '\u6765\u6e90', en: 'Source' });

/** Row label prefix for one collected conversation-context block. */
const CONTEXT_LABELS = Object.freeze({ zh: '\u4e0a\u4e0b\u4e0b', en: 'Context' });

/** Row label prefix for a derived member-profile block. */
const MEMBER_LABELS = Object.freeze({ zh: '\u6210\u5458', en: 'Member' });

const MAX_MEMBER_ALIASES = 10;

/** Read the current reply-row label; an unknown language falls back to English. */
function replyLabel() {
  try {
    return getImHostLanguage() === 'en' ? REPLY_LABELS.en : REPLY_LABELS.zh;
  } catch {
    return REPLY_LABELS.en;
  }
}

/** Read the current nameless-source-row label; unknown languages fall back. */
function sourceLabel() {
  try {
    return getImHostLanguage() === 'en' ? SOURCE_LABELS.en : SOURCE_LABELS.zh;
  } catch {
    return SOURCE_LABELS.en;
  }
}

/** Read the current context-row label; unknown languages fall back. */
function contextLabel() {
  try {
    return getImHostLanguage() === 'en' ? CONTEXT_LABELS.en : CONTEXT_LABELS.zh;
  } catch {
    return CONTEXT_LABELS.en;
  }
}

/** Read the current member-row label; unknown languages fall back. */
function memberLabel() {
  try {
    return getImHostLanguage() === 'en' ? MEMBER_LABELS.en : MEMBER_LABELS.zh;
  } catch {
    return MEMBER_LABELS.en;
  }
}

function encodeBlockJson(payload) {
  return JSON.stringify(payload).replace(/[<>&]/g, (character) => ({
    '<': '\\u003c', '>': '\\u003e', '&': '\\u0026',
  })[character]);
}

function memberPayload(member) {
  const aliases = Array.isArray(member.aliases) ? member.aliases.slice(0, MAX_MEMBER_ALIASES) : [];
  const tags = Array.isArray(member.tags) ? member.tags.slice(0, MAX_MEMBER_ALIASES) : [];
  return {
    memberId: member.memberId,
    name: member.name,
    ...(aliases.length ? { aliases } : {}),
    messageCount: member.messageCount,
    mentionCount: member.mentionCount,
    firstSeenAt: member.firstSeenAt,
    lastSeenAt: member.lastSeenAt,
    ...(member.remark ? { remark: member.remark } : {}),
    ...(tags.length ? { tags } : {}),
  };
}

function mentionIdsIn(text) {
  const ids = [];
  for (const match of String(text ?? '').matchAll(/<@!?([^<>\s]+)>/gu)) {
    const id = match[1];
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * Prefetch the member profiles and mention names referenced by source blocks,
 * then return the synchronous enricher the rewriter calls per source.
 */
async function prepareMemberEnrichment(members, messages, { sessionId, resolveChat } = {}) {
  if (!members || typeof members.resolveGroup !== 'function') return null;
  const sources = readInjectedSourceBlocks(messages);
  if (sources.length === 0) return null;
  let fallback = null;
  let fallbackLoaded = false;
  const loadFallback = async () => {
    if (fallbackLoaded) return fallback;
    fallbackLoaded = true;
    if (typeof resolveChat !== 'function' || typeof sessionId !== 'string' || !sessionId) return null;
    try {
      const described = await resolveChat(sessionId);
      if (described && typeof described.channel === 'string' && typeof described.chatId === 'string'
        && described.channel && described.chatId) {
        fallback = {
          channel: described.channel,
          chatId: described.chatId,
          ...(typeof described.senderId === 'string' ? { senderId: described.senderId } : {}),
        };
      }
    } catch {
      // The source block or none is used when the session lookup is unavailable.
    }
    return fallback;
  };
  const fieldsFor = async (source) => {
    let channel = typeof source?.channel === 'string' ? source.channel : '';
    let chatId = typeof source?.chatId === 'string' ? source.chatId : '';
    let senderId = typeof source?.senderId === 'string' ? source.senderId.trim() : '';
    if (!channel || !chatId || !senderId) {
      const known = await loadFallback();
      channel ||= known?.channel ?? '';
      chatId ||= known?.chatId ?? '';
      senderId ||= known?.senderId ?? '';
    }
    return {
      channel: channel.trim(),
      chatId: chatId.trim(),
      senderId,
      key: channel.trim() && chatId.trim() ? `${channel.trim()}\u0000${chatId.trim()}` : '',
    };
  };
  const groups = new Map();
  const profiles = new Map();
  const mentionIds = new Map();
  const mentionNames = new Map();
  for (const entry of sources) {
    const fields = await fieldsFor(entry.source);
    if (!fields.key) continue;
    if (!groups.has(fields.key)) {
      try {
        groups.set(fields.key, await members.resolveGroup({
          channel: fields.channel, chatId: fields.chatId,
        }) ?? null);
      } catch {
        groups.set(fields.key, null);
      }
    }
    const resolved = groups.get(fields.key);
    if (!resolved?.store || !resolved.groupId) continue;
    const profileKey = `${fields.key}\u0000${fields.senderId}`;
    if (fields.senderId && !profiles.has(profileKey)) {
      try {
        profiles.set(profileKey, await resolved.store.memberProfile(resolved.groupId, fields.senderId));
      } catch {
        profiles.set(profileKey, null);
      }
    }
    const ids = mentionIds.get(fields.key) ?? new Set();
    for (const id of mentionIdsIn(entry.text)) {
      if (id !== fields.senderId) ids.add(id);
    }
    if (ids.size) mentionIds.set(fields.key, ids);
  }
  for (const [key, ids] of mentionIds) {
    const resolved = groups.get(key);
    if (!resolved?.store || !resolved.groupId) continue;
    try {
      mentionNames.set(key, await resolved.store.resolveMemberNames(resolved.groupId, [...ids]) ?? {});
    } catch {
      // An unavailable lookup only omits mention labels; the profile still works.
    }
  }
  return (source, { text: userText } = {}) => {
    const channel = (typeof source?.channel === 'string' ? source.channel : '') || fallback?.channel || '';
    const chatId = (typeof source?.chatId === 'string' ? source.chatId : '') || fallback?.chatId || '';
    const key = channel.trim() && chatId.trim() ? `${channel.trim()}\u0000${chatId.trim()}` : '';
    const resolved = key ? groups.get(key) : null;
    if (!resolved?.store || !resolved.groupId) return [];
    const senderId = (typeof source?.senderId === 'string' ? source.senderId.trim() : '')
      || fallback?.senderId || '';
    const profile = senderId ? profiles.get(`${key}\u0000${senderId}`) : null;
    const names = mentionNames.get(key) ?? {};
    const mentions = [];
    for (const id of mentionIdsIn(userText)) {
      if (id === senderId || !names[id]) continue;
      mentions.push({ id, name: names[id] });
    }
    if (!profile && mentions.length === 0) return [];
    const payload = {
      note: MEMBER_CONTEXT_NOTE,
      ...(profile ? { member: memberPayload(profile) } : {}),
      ...(mentions.length ? { mentions } : {}),
    };
    return [{
      summary: profile ? `${memberLabel()} \u00b7 ${profile.name}` : memberLabel(),
      text: `${INJECTED_CONTEXT_TAGS.memberOpen}${encodeBlockJson(payload)}${INJECTED_CONTEXT_TAGS.memberClose}`,
    }];
  };
}

/**
 * Pair every injected context block with the user message that carried it, and
 * materialize the source guidance as session-level prompt context.
 *
 * The prompt RPC cannot carry a message source, so a channel writes its source
 * block, guidance and quoted reply into the prompt text. `agent/pre-step` is
 * the one point where the claimed messages are already known and nothing is
 * committed yet: splitting the blocks there records each as its own
 * plugin-sourced message next to exactly the user message it belongs to,
 * whatever the inbox interleaved meanwhile. A Host without the Agent loop never
 * dispatches the event, and the prompt then keeps its inline blocks.
 *
 * Guidance is not per message but per conversation, so it is registered as
 * dynamic prompt context instead: the Host appends one durable snapshot per
 * Session and only re-renders it when a channel publishes different guidance.
 * Deployment policy still decides whether such snapshots exist at all, which is
 * why the message-side copy is kept until a channel has published a matching
 * value for that Session.
 *
 * @param ctx - owning Host context.
 * @param options.logger - Host logger for a rewrite that could not be trusted.
 * @param options.registry - guidance registry; tests inject their own.
 * @returns the Cordis disposer, or null when the context cannot listen.
 */
export function installInjectedContext(ctx, {
  logger, registry = imSourceGuidance, members, resolveChat,
} = {}) {
  if (typeof ctx?.on !== 'function') return null;

  const startGuidanceContext = (promptCtx) => {
    if (typeof promptCtx?.systemPrompt?.context !== 'function') return null;
    return promptCtx.systemPrompt.context({
      name: IM_SOURCE_GUIDANCE_CONTEXT,
      order: IM_SOURCE_GUIDANCE_ORDER,
      text: (assembly) => registry.get(assembly?.agent?.session?.id) ?? '',
    });
  };
  if (typeof ctx.inject === 'function') {
    // Same gating the outbound artifact tool uses: register once the service
    // exists instead of requiring it at load time.
    ctx.inject(['systemPrompt'], startGuidanceContext);
  } else {
    startGuidanceContext(ctx);
  }

  const disposeDisposed = ctx.on('agent/disposed', ({ agent }) => {
    const sessionId = agent?.session?.id;
    if (typeof sessionId === 'string') registry.forget(sessionId);
  }, { global: true });

  const listener = async ({ agent }, next) => {
    const decision = await next();
    if (decision === null || typeof decision !== 'object' || decision.kind !== 'enter') {
      return decision;
    }
    try {
      let enrichSource = null;
      try {
        const memberStore = typeof members === 'function' ? members() : members;
        enrichSource = await prepareMemberEnrichment(memberStore, decision.messages, {
          sessionId: agent?.session?.id,
          resolveChat,
        });
      } catch (error) {
        // Member enrichment is additive; a lookup failure never blocks the split.
        logger?.warn?.('[dsh-im] unable to enrich member profiles:', error?.message ?? error);
      }
      const rewritten = rewriteInjectedContextMessages(decision.messages, {
        labels: {
          reply: replyLabel(), source: sourceLabel(), context: contextLabel(),
          ...(enrichSource ? { member: memberLabel() } : {}),
        },
        ownedGuidance: registry.get(agent?.session?.id),
        ...(enrichSource ? { enrichSource } : {}),
      });
      return rewritten === null ? decision : { ...decision, messages: rewritten };
    } catch (error) {
      // A failed split must never cost the user their message: the blocks then
      // stay inline, which is the same fallback a Host without Agents uses.
      logger?.warn?.('[dsh-im] unable to split the injected context blocks:', error?.message ?? error);
      return decision;
    }
  };
  const disposePreStep = ctx.on('agent/pre-step', listener, { global: true });
  return () => {
    disposePreStep?.();
    disposeDisposed?.();
  };
}
