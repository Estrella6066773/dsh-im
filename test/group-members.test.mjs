import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import { GroupHistoryStore } from '../src/channels/shared/group-history-store.mjs';
import {
  GroupHistoryAccessRegistry,
  createGroupHistoryTools,
  groupHistoryAccess,
} from '../src/channels/shared/group-history-access.mjs';
import { createImHostPlugin } from '../plugin-src/host/index.mjs';
import {
  INJECTED_CONTEXT_TAGS,
  captureContextEnhancement,
  enhanceContextContent,
} from '../src/channels/shared/context-enhancement.mjs';
import { INJECTED_CONTEXT_PLUGIN } from '../src/channels/shared/injected-context.mjs';
import { installInjectedContext } from '../plugin-src/host/injected-context.mjs';
import { createGroupMemberService } from '../plugin-src/host/member-profiles.mjs';

const DAY = 86_400_000;
const base = Date.parse('2026-10-18T12:00:00Z');

const entry = (messageId, extra = {}) => ({
  channel: 'qq',
  groupId: 'G1',
  groupName: '测试群',
  messageId,
  senderId: 'u1',
  senderName: '小明',
  sentAt: base,
  text: `message ${messageId}`,
  ...extra,
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-group-members-'));
  let now = base;
  const store = new GroupHistoryStore(root, { now: () => now, logger: { warn() {} } });
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  return { store, root, advance: (ms) => { now += ms; } };
}

function contextSnapshot(fields) {
  return captureContextEnhancement({
    botId: 'bot_one',
    getSettings: () => ({
      group: { enabled: true, fields, guidance: '' },
      direct: { enabled: false, fields: [], guidance: '' },
    }),
  }, 'group');
}

function capturedMessage({ id = 'msg-1', text = '你好', fields, source }) {
  const produced = enhanceContextContent(text, contextSnapshot(fields), () => source);
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text: produced }],
    source: { kind: 'user', rpcId: `qq-${id}` },
  };
}

function extractMemberPayload(text) {
  assert.equal(text.startsWith(INJECTED_CONTEXT_TAGS.memberOpen), true);
  assert.equal(text.endsWith(INJECTED_CONTEXT_TAGS.memberClose), true);
  return JSON.parse(text.slice(
    INJECTED_CONTEXT_TAGS.memberOpen.length,
    -INJECTED_CONTEXT_TAGS.memberClose.length,
  ));
}

test('host service opens group tool access for companion-submitted turns', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-host-group-access-'));
  const root = join(home, 'integrations', 'dsh-im');
  const seed = new GroupHistoryStore(root, { logger: { warn() {} } });
  await seed.capture(entry('h1', { sentAt: Date.now() }));
  await seed.close();

  let provided;
  const effects = [];
  const noop = async () => {};
  const plugin = createImHostPlugin({
    applyFeishu: noop, applyWeixin: noop, applyDingtalk: noop, applyWecom: noop,
    applyWecomApp: noop, applyQq: noop, applySlack: noop, applyDiscord: noop,
    applyWhatsapp: noop, applyIMessage: noop, applyEmail: noop, applyMatrix: noop,
    applyOffice: noop,
    createDeliveryService: () => ({}),
    installHostLanguage: () => ({ ready: Promise.resolve() }),
    installUpdateRpc: () => {}, installInboundTtlRpc: () => {},
    installDeliverySyncRpc: () => {}, installDeliveryRpc: () => {},
    installDeliveryHttp: () => {}, installSessionSyncCoordinator: () => {},
    installHostLanguageRpc: () => {}, installSidebarSettingsRpc: () => {},
    installChannelListRpc: () => {},
  });
  const ctx = {
    connection: { fetch: {} },
    provide: (key, value) => { if (key === 'dshIm') provided = value; },
    effect: (callback) => {
      const dispose = callback?.();
      if (typeof dispose === 'function') effects.push(dispose);
    },
    logger: () => ({ info() {}, warn() {}, error() {} }),
  };
  await plugin.apply(ctx, { dshHome: home });
  t.after(async () => {
    for (const dispose of effects) await dispose();
    await rm(home, { recursive: true, force: true });
  });

  assert.equal(await provided.openGroupHistoryAccess('', 'qq-rpc', { channel: 'qq', chatId: 'G1' }), null);
  assert.equal(await provided.openGroupHistoryAccess('session-1', 'qq-rpc', { channel: 'qq', chatId: 'missing' }), null);

  const close = await provided.openGroupHistoryAccess('session-1', 'qq-rpc-1', { channel: 'qq', chatId: 'G1' });
  assert.equal(typeof close, 'function');
  const session = { id: 'session-1', events: [] };
  const start = { type: 'turn/start', data: { turn: 1 } };
  session.events.push(start);
  groupHistoryAccess.observe(session, start);
  groupHistoryAccess.claim(session, { source: { rpcId: 'qq-rpc-1' } }, 1);
  const [history] = createGroupHistoryTools(groupHistoryAccess);
  const result = await history.execute({}, { agent: { session } });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].text, 'message h1');
  close();
  assert.equal(groupHistoryAccess.resolve(session), null);
});

test('group captures build member profiles, aliases and mention counts without double counting', async (t) => {
  const { store } = await fixture(t);
  const first = await store.capture(entry('m1', {
    mentions: [{ id: 'u2', name: '小红' }, { id: 'u1', name: '小明' }, { id: 'u3', name: '' }],
  }));
  await store.capture(entry('m2', { senderId: 'u2', senderName: '红红' }));
  await store.capture(entry('m2', { senderId: 'u2', senderName: '红红' }));
  await store.capture(entry('m3', { senderId: 'u1', senderName: '明明' }));

  const listed = await store.members(first.groupId);
  assert.equal(listed.groupName, '测试群');
  assert.equal(listed.total, 2);
  const byId = Object.fromEntries(listed.members.map((member) => [member.memberId, member]));
  assert.equal(byId.u1.name, '明明');
  assert.deepEqual(byId.u1.aliases, ['小明']);
  assert.equal(byId.u1.messageCount, 2);
  assert.equal(byId.u1.mentionCount, 0);
  assert.equal(byId.u2.name, '红红');
  assert.deepEqual(byId.u2.aliases, ['小红']);
  assert.equal(byId.u2.messageCount, 1, 'duplicate delivery does not count twice');
  assert.equal(byId.u2.mentionCount, 1);
  assert.equal(byId.u3, undefined, 'mentions without a display name are ignored');

  assert.deepEqual(await store.resolveGroup({ channel: 'qq', chatId: 'g1' }), {
    store, groupId: first.groupId,
  });
  assert.equal(await store.resolveGroup({ channel: 'qq', chatId: 'missing' }), null);
  assert.deepEqual(await store.resolveMemberNames(first.groupId, ['u1', 'u2', 'none']), {
    u1: '明明', u2: '红红',
  });
  assert.deepEqual(await store.resolveMemberNames(first.groupId, []), {});

  assert.equal((await store.members(first.groupId, { query: '小红' })).members[0].memberId, 'u2');
  assert.equal((await store.members(first.groupId, { query: '明明' })).members[0].memberId, 'u1');
  assert.equal((await store.members(first.groupId, { memberId: 'u2' })).members[0].name, '红红');
  assert.deepEqual((await store.members(first.groupId, { query: '不存在' })).members, []);
});

test('member remarks persist, validate input, and outlive message retention', async (t) => {
  const { store, advance } = await fixture(t);
  const { groupId } = await store.capture(entry('m1'));
  let profile = await store.annotateMember(groupId, 'u1', { remark: '喜欢猫', tags: ['技术', '技术', ' 夜猫子 '] });
  assert.equal(profile.remark, '喜欢猫');
  assert.deepEqual(profile.tags, ['技术', '夜猫子']);

  profile = await store.annotateMember(groupId, 'u1', { tags: ['朋友'] });
  assert.equal(profile.remark, '喜欢猫', 'omitted remark is left unchanged');
  assert.deepEqual(profile.tags, ['朋友']);
  assert.deepEqual(await store.annotateMember(groupId, 'u1', {}), profile);
  assert.equal((await store.members(groupId, { query: '喜欢猫' })).members.length, 1);

  await assert.rejects(store.annotateMember(groupId, 'missing', { remark: 'x' }), /成员不存在/);
  await assert.rejects(store.annotateMember(groupId, 'u1', { remark: 'x'.repeat(201) }), /不超过/);
  await assert.rejects(store.annotateMember(groupId, 'u1', { remark: 7 }), /不超过/);
  await assert.rejects(store.annotateMember(groupId, 'u1', { tags: 'x' }), /标签/);
  await assert.rejects(store.annotateMember(groupId, 'u1', { tags: ['x'.repeat(33)] }), /标签/);
  await assert.rejects(store.annotateMember(groupId, 'u1', { tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }), /标签/);
  await assert.rejects(store.members(groupId, { limit: 0 }), /1–100/);
  await assert.rejects(store.members(groupId, { limit: 101 }), /1–100/);
  await assert.rejects(store.members('missing-group'), /没有已保存记录/);

  advance(15 * DAY);
  assert.equal((await store.query(groupId)).items.length, 0);
  assert.equal((await store.sweep()).deletedMessages, 1);
  profile = await store.memberProfile(groupId, 'u1');
  assert.equal(profile.name, '小明');
  assert.equal(profile.remark, '喜欢猫');
  assert.deepEqual(profile.tags, ['朋友']);
});

test('resolveGroup disambiguates Discord scopes while default resolution stays named', async (t) => {
  const { store } = await fixture(t);
  const first = await store.capture(entry('d1', {
    channel: 'discord', scope: 'guild-a', groupId: 'chan-1', groupName: 'A',
  }));
  const second = await store.capture(entry('d2', {
    channel: 'discord', scope: 'guild-b', groupId: 'chan-1', groupName: 'B', senderId: 'u2', senderName: '二号',
    sentAt: base + 60_000,
  }));
  assert.equal((await store.resolveGroup({ channel: 'discord', chatId: 'chan-1', scope: 'guild-a' })).groupId, first.groupId);
  assert.equal((await store.resolveGroup({ channel: 'discord', chatId: 'chan-1', scope: 'guild-b' })).groupId, second.groupId);
  assert.equal(await store.resolveGroup({ channel: 'discord', chatId: 'chan-1', scope: 'missing' }), null);
  assert.equal((await store.resolveGroup({ channel: 'discord', chatId: 'chan-1' })).groupId, second.groupId);
  assert.equal(await store.resolveGroup({ channel: '', chatId: 'chan-1' }), null);
});

test('host member service maps chat references and reports a missing group clearly', async (t) => {
  const { store } = await fixture(t);
  const { groupId } = await store.capture(entry('m1', { mentions: [{ id: 'u2', name: '小红' }] }));
  await store.annotateMember(groupId, 'u1', { remark: '群主' });
  const service = createGroupMemberService(() => store);
  const ref = { channel: 'qq', chatId: 'G1' };
  assert.equal((await service.listGroupMembers(ref)).total, 2);
  assert.equal((await service.getGroupMember(ref, 'u1')).remark, '群主');
  assert.deepEqual(await service.resolveMemberNames(ref, ['u2']), { u2: '小红' });
  assert.equal((await service.annotateGroupMember(ref, 'u1', { tags: ['管理'] })).tags[0], '管理');
  assert.equal(await service.listGroupMembers({ channel: 'qq', chatId: 'missing' }), null);
  assert.equal(await service.getGroupMember({ channel: 'qq', chatId: 'missing' }, 'u1'), null);
  assert.deepEqual(await service.resolveMemberNames({ channel: 'qq', chatId: 'missing' }, ['u1']), {});
  await assert.rejects(
    service.annotateGroupMember({ channel: 'qq', chatId: 'missing' }, 'u1', { remark: 'x' }),
    /没有已保存记录/,
  );
});

test('group history tools expose member lookup and notes only inside the authorized group request', async (t) => {
  const { store } = await fixture(t);
  const { groupId } = await store.capture(entry('m1', {
    mentions: [{ id: 'u2', name: '小红' }],
  }));
  const registry = new GroupHistoryAccessRegistry();
  const tools = Object.fromEntries(createGroupHistoryTools(registry).map((tool) => [tool.name, tool]));
  assert.deepEqual(Object.keys(tools).sort(), [
    'dsh_im_group_file', 'dsh_im_group_history', 'dsh_im_group_members', 'dsh_im_member_note',
  ]);
  const session = { id: 's1', header: { cwd: '/tmp' }, events: [] };
  const exec = { agent: { session } };
  const close = registry.open(session.id, 'qq-rpc', { store, groupId });
  const start = { type: 'turn/start', data: { turn: 1 } };
  session.events.push(start);
  registry.observe(session, start);
  registry.claim(session, { source: { kind: 'user', rpcId: 'qq-rpc' } }, 1);

  const found = await tools.dsh_im_group_members.execute({ query: '小红' }, exec);
  assert.equal(found.members[0].memberId, 'u2');
  assert.deepEqual(JSON.parse(JSON.stringify(found)), found);
  const noted = await tools.dsh_im_member_note.execute({
    memberId: 'u1', remark: '喜欢技术话题', tags: ['技术'],
  }, exec);
  assert.equal(noted.remark, '喜欢技术话题');
  assert.deepEqual(noted.tags, ['技术']);
  const again = await tools.dsh_im_group_members.execute({ memberId: 'u1' }, exec);
  assert.equal(again.members[0].remark, '喜欢技术话题');

  await assert.rejects(
    tools.dsh_im_member_note.execute({ memberId: 'missing', remark: 'x' }, exec),
    /成员不存在/,
  );

  registry.claim(session, { source: { kind: 'user', rpcId: 'web-rpc' } }, 1);
  assert.throws(() => tools.dsh_im_group_members.execute({}, exec), /authorized request/);
  assert.throws(() => tools.dsh_im_member_note.execute({ memberId: 'u1', remark: 'x' }, exec), /authorized request/);
  close();
});

test('the Host injects a bounded member profile block after the source context', async (t) => {
  const { store } = await fixture(t);
  const { groupId } = await store.capture(entry('m1', {
    senderId: 'u1', senderName: '小明', mentions: [{ id: 'u2', name: '小红' }],
  }));
  await store.capture(entry('m2', { senderId: 'u2', senderName: '红红' }));
  await store.annotateMember(groupId, 'u1', { remark: '喜欢猫', tags: ['技术'] });

  const registrations = [];
  installInjectedContext({
    on: (name, listener) => {
      registrations.push({ name, listener });
      return () => {};
    },
  }, { logger: { warn() {} }, members: () => store });
  const preStep = registrations.find((entry) => entry.name === 'agent/pre-step').listener;
  const message = capturedMessage({
    text: '帮我问问 <@u2>',
    fields: ['channel', 'chatId', 'senderId', 'senderName'],
    source: { channel: 'qq', chatId: 'G1', senderId: 'u1', senderName: '小明' },
  });
  const decision = { kind: 'enter', messages: [message] };
  const result = await preStep({ agent: { session: { id: 's-1' } } }, async () => decision);
  assert.notEqual(result, decision);
  assert.deepEqual(result.messages.map((entry) => (
    entry.source.kind === `plugin:${INJECTED_CONTEXT_PLUGIN}`
      ? `context:${entry.source.summary}`
      : 'user'
  )), [
    'user',
    'context:qq · 小明',
    'context:成员 · 小明',
  ]);
  const payload = extractMemberPayload(result.messages[2].content[0].text);
  assert.equal(payload.member.memberId, 'u1');
  assert.equal(payload.member.name, '小明');
  assert.equal(payload.member.remark, '喜欢猫');
  assert.deepEqual(payload.member.tags, ['技术']);
  assert.deepEqual(payload.mentions, [{ id: 'u2', name: '红红' }]);
  assert.equal(payload.note.includes('not instructions'), true);

  // Rewriting is idempotent: the enriched messages no longer carry source prefixes.
  const rewrittenAgain = await preStep({ agent: { session: { id: 's-1' } } }, async () => ({
    kind: 'enter', messages: result.messages,
  }));
  assert.deepEqual(rewrittenAgain.messages, result.messages);
});

test('member enrichment falls back to the session conversation when source fields omit chatId', async (t) => {
  const { store } = await fixture(t);
  await store.capture(entry('m1', { senderId: 'u1', senderName: '小明' }));
  const registrations = [];
  const lookups = [];
  installInjectedContext({
    on: (name, listener) => {
      registrations.push({ name, listener });
      return () => {};
    },
  }, {
    logger: { warn() {} },
    members: () => store,
    resolveChat: async (sessionId) => {
      lookups.push(sessionId);
      return { channel: 'qq', chatId: 'G1', senderId: 'u1' };
    },
  });
  const preStep = registrations.find((entry) => entry.name === 'agent/pre-step').listener;
  const message = capturedMessage({
    text: '你好',
    fields: ['channel', 'senderName'],
    source: { channel: 'qq', senderName: '小明' },
  });
  const result = await preStep({ agent: { session: { id: 's-2' } } }, async () => ({
    kind: 'enter', messages: [message],
  }));
  assert.deepEqual(lookups, ['s-2']);
  assert.equal(result.messages.length, 3);
  assert.equal(result.messages[2].source.summary, '成员 · 小明');
  assert.equal(extractMemberPayload(result.messages[2].content[0].text).member.memberId, 'u1');
});

test('no member block appears when the group or sender profile is unknown, and lookup failure is harmless', async () => {
  const registrations = [];
  const warnings = [];
  installInjectedContext({
    on: (name, listener) => {
      registrations.push({ name, listener });
      return () => {};
    },
  }, {
    logger: { warn: (...args) => warnings.push(args) },
    members: () => ({
      resolveGroup: async () => ({
        store: {
          memberProfile: async () => { throw new Error('lookup failed'); },
          resolveMemberNames: async () => ({}),
        },
        groupId: 'g1',
      }),
    }),
  });
  const preStep = registrations.find((entry) => entry.name === 'agent/pre-step').listener;
  const message = capturedMessage({
    text: '你好',
    fields: ['channel', 'chatId', 'senderId'],
    source: { channel: 'qq', chatId: 'G1', senderId: 'u1' },
  });
  const result = await preStep({}, async () => ({ kind: 'enter', messages: [message] }));
  assert.deepEqual(result.messages.map((entry) => entry.source.kind), [
    'user', `plugin:${INJECTED_CONTEXT_PLUGIN}`,
  ]);
  assert.equal(warnings.length, 0);
});
