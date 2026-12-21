export function groupHistoryAttachments(message) {
  const attachments = [];
  for (const [type, sources] of [['image', message?.images], ['file', message?.files]]) {
    for (const [index, source] of (sources ?? []).entries()) {
      attachments.push({ ...source, key: `${type}:${index}`,
        name: source.name ?? source.fileName ?? `${type}-${index + 1}`,
        mediaType: source.mediaType ?? source.mimeType,
        load: source.loadStream ?? source.load,
      });
    }
  }
  return attachments;
}

/**
 * Mention evidence the platform delivered alongside one message. Only ids with
 * a display name are useful for member aliases; bot self-mentions are skipped.
 */
export function groupHistoryMentions(message) {
  const mentions = [];
  const seen = new Set();
  for (const raw of Array.isArray(message?.mentions) ? message.mentions : []) {
    if (!raw || typeof raw !== 'object' || raw.is_you === true) continue;
    const id = [raw.id, raw.member_openid, raw.user_openid, raw.open_id, raw.user_id]
      .find((value) => typeof value === 'string' && value.trim());
    const name = [raw.nickname, raw.username, raw.name, raw.user_name]
      .find((value) => typeof value === 'string' && value.trim());
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    mentions.push({ id: id.slice(0, 512), name: name.slice(0, 256).trim() });
    if (mentions.length >= 100) break;
  }
  return mentions;
}

export function groupHistoryEntry(channel, raw, message, { scope = '', groupName } = {}) {
  const common = { channel, scope, groupName, senderId: message.senderId,
    senderName: message.contextSource?.()?.senderName, attachments: groupHistoryAttachments(message),
    mentions: groupHistoryMentions(message) };
  if (channel === 'whatsapp') return { ...common, groupId: raw.key?.remoteJid,
    messageId: raw.key?.id, sentAt: Number(raw.messageTimestamp) * 1000, text: message.content,
    type: message.files?.length ? 'file' : message.images?.length ? 'image' : 'text' };
  if (channel === 'telegram') {
    const item = raw.message;
    return { ...common, groupId: String(item.chat.id), groupName: item.chat.title,
      messageId: String(item.message_id), sentAt: item.date * 1000, text: item.text ?? item.caption ?? '',
      threadId: item.message_thread_id === undefined ? undefined : String(item.message_thread_id),
      replyToMessageId: item.reply_to_message?.message_id === undefined ? undefined : String(item.reply_to_message.message_id),
      type: item.document ? 'file' : item.photo ? 'image' : 'text',
      capability: '关闭 Privacy Mode 或设为群管理员后才能接收普通群消息；只保存平台实际投递的消息。' };
  }
  if (channel === 'discord') return { ...common, scope: String(raw.guild_id ?? ''), groupId: raw.channel_id,
    messageId: raw.id, sentAt: raw.timestamp, text: raw.content ?? '', type: raw.attachments?.length ? 'file' : 'text',
    replyToMessageId: raw.message_reference?.message_id,
    capability: '需要频道访问权限及 MESSAGE_CONTENT；未授权时正文和附件可能为空。' };
  if (channel === 'slack') return { ...common, scope: raw.team_id ?? scope, groupId: raw.event.channel,
    messageId: raw.event.ts, sentAt: Math.floor(Number(raw.event.ts) * 1000), text: raw.event.text ?? '',
    type: raw.event.files?.length ? 'file' : 'text', threadId: raw.event.thread_ts,
    capability: '需订阅 message.channels / message.groups，并已加入目标频道。' };
  return null;
}

/** Record received groups before the response gate, without requiring a mention or an AI session. */
export async function captureGroupHistory(store, message, entry, { logger = console } = {}) {
  if (!store || !entry || message?.kind !== 'group') return message;
  try {
    const context = await store.capture({ ...entry,
      senderId: entry.senderId ?? message.senderId,
      text: entry.text ?? message.content ?? '',
      attachments: entry.attachments ?? groupHistoryAttachments(message),
      mentions: entry.mentions ?? groupHistoryMentions(message),
    });
    // A context is a live service reference, not a model-controlled group selector.
    if (context) message.groupHistory = context;
  } catch (error) {
    logger.warn?.('[dsh-im] unable to save group message:', error?.message ?? 'archive unavailable');
  }
  return message;
}
