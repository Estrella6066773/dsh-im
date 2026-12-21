# Private Use and Information Collection Notice

## Positioning

This repository is a private-use fork of [xmanrui/dsh-im](https://github.com/xmanrui/dsh-im), positioned as a **private simulated group friend**: a bot that remembers group members and keeps up with topics in private chats, participating more like a fellow group member.

This fork is not an official upstream release and is not affiliated with the upstream author. Added capabilities (the QQ exclusive text consumer, member profiles and remarks, member context injection, and related changes) are personal customizations outside upstream support. The upstream license and attribution continue to apply.

## What Is Collected

Once a bot is connected on a channel that supports group history and receives group messages, this fork collects the following on the machine running DSH:

1. **Group messages and attachments**
   - Group identity, platform message ID, sender identity, send time, text, thread/reply relations
   - Attachment metadata and downloaded original group files
   - Only messages and attachments actually received and recognized by the plugin; full history before connection is not backfilled

2. **Member profiles**
   For each group message actually received, the fork records the sender and any mentioned members:
   - Platform member ID (for example QQ OpenID, Feishu open_id, Discord user ID)
   - Latest display name and former names (nickname history)
   - Message count, mention count, first seen time, last seen time
   - Remarks and tags written by the model through `dsh_im_member_note`

3. **Scope of data subjects**
   Ordinary group members are included whenever the bot receives their messages or mentions, even if they never talk to the bot directly.

4. **Use in model context**
   Before replying, the plugin attaches the sender's member profile and mentioned members' latest names after the source context; the model can also query member profiles and group history through tools such as `dsh_im_group_members`. These profiles and message excerpts are sent to the model provider configured in DSH.

## Storage and Retention

Data is stored locally under `<DSH_HOME>/integrations/dsh-im/` (default `~/.dsh/integrations/dsh-im/`):

```text
<DSH_HOME>/integrations/dsh-im/
  general-settings.json    # Group history retention in days
  group-history.sqlite     # Groups, messages, attachment metadata, member profiles and remarks
  group-files/             # Downloaded original group files
```

- Data is shared per group and independent of bots, AI Sessions, and workspaces. Deleting a bot, switching Sessions, or changing workspaces does not delete the group archive or member profiles, and data is not synchronized across machines.
- Group messages and files are cleaned up according to the group history retention setting (default 14 days). **Member profiles and remarks are not deleted by that cleanup** and remain until removed manually.
- The settings page currently has no separate control for deleting member profiles. To remove them completely, quit DSH and back up first, then delete `group-history.sqlite` (which removes all groups' archives and remarks), or remove the relevant rows with an SQLite tool while DSH is stopped.
- The member-profile code added by this fork only writes to the local SQLite database and adds no third-party upload path. What a model provider receives depends on the provider you configure and its privacy policy.

## Recommendations

- **Private group chats only**: use it only in small groups you trust, such as close-friend groups or test groups.
- **Inform and obtain consent first**: before enabling it, tell group members that the bot saves group messages, builds member profiles, and may write model remarks; respect requests to opt out or delete data.
- **Avoid sensitive content**: do not send or process passwords, identity documents, home addresses, financial data, health data, or similar sensitive information. Model remarks may contain subjective or inaccurate statements; avoid `dsh_im_member_note` unless needed, and review and clean existing remarks periodically.
- **Limit retention**: shorten the group history retention period under General settings → General to reduce long-term storage; member profiles still need manual management as described above.
- **Not for public or work groups**: this fork is not intended for public groups, large communities, or organizational compliance scenarios. Use upstream or evaluate the applicable requirements separately for those cases.
