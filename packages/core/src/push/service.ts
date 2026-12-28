import fs from 'fs';
import os from 'os';
import path from 'path';
import webpush from 'web-push';
import type Database from 'better-sqlite3';
import * as pushDb from '../db/push.js';
import * as apnsDb from '../db/apns-devices.js';
import { APNS_HOSTS, collapseIdOf, type ApnsEnvironment, type ApnsKey, type ApnsSend } from './apns.js';
import { apnsPayload, pushTagPrefix, webPayload, type PushNote } from './note.js';
import { isAllowedPushEndpoint } from './endpoints.js';
import { maxPushSubscriptions } from '../caps.js';
import { createNoticeLimits, type NoticeLimits } from './notice-limits.js';
import { cleanNoticeLine } from './thread-notify.js';
import { threadPushTitle } from './notify.js';

export type Sender = (sub: pushDb.PushSub, payload: string) => Promise<void>;

/** What the fan-out needs for the iPhone app (design 6.1). Absent: no APNs device gets anything. */
export interface ApnsDeps {
  /** The saved key, or null: then no APNs device gets anything. */
  key: () => ApnsKey | null;
  send: ApnsSend;
  /** False for a device that the device store does not know any more (a revoke or a rotate): its row goes. */
  deviceKnown?: (deviceId: string) => boolean;
  /** The app icon badge: the Inbox unread total at the time of the send. */
  badge?: () => number;
  /** apns-from-v1: the tag of a device's pairing (`pushFromTag`), or undefined (no access token). */
  fromTag?: (deviceId: string) => string | undefined;
}
const PRESENCE_TTL_MS = 90_000;
/** A "Chat replied" body: the first 140 code points of the reply (design 6.2). */
const CHAT_BODY_MAX = 140;
/**
 * A reply's Markdown as the text a notification shows: a link or a picture is its text (never its target), and the
 * marks of code, bold and a heading go. A notification shows plain text only, so `[the thread](/p/1/t/2)` must read
 * "the thread". Not a Markdown parser: text that is not Markdown stays as it is.
 */
export function replyAsPlainText(text: string): string {
  return text
    .replace(/!?\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
    .replace(/`+([^`\n]+)`+/g, '$1')
    .replace(/(\*\*|__)(?=\S)([^\n]*?\S)\1/g, '$2')
    .replace(/^ {0,3}#{1,6}\s+/gm, '');
}
/** The first `max` code points of `text`, never half of a surrogate pair. */
function clipCodePoints(text: string, max: number): string {
  const cps = Array.from(text);
  return cps.length <= max ? text : cps.slice(0, max).join('');
}
/** The most presence entries kept at one time. */
const PRESENCE_MAX = 200;

/**
 * The VAPID `sub` claim identifying this push sender. Apple validates it and
 * rejects a non-routable subject with 403 BadJwtToken — the previous
 * 'mailto:dispatch@localhost' silently broke EVERY notification to an iPhone
 * (403 is not 404/410, so the dead sends didn't even prune). Chrome/FCM accepts
 * anything, which is how it shipped unnoticed. Operators running their own
 * instance can point it at their own contact.
 */
export function vapidSubject(): string {
  return process.env.DISPATCH_VAPID_SUBJECT?.trim() || 'https://github.com/davidwebber10/dispatch';
}

/** The stored-subscription cap was reached by a new device. The message is safe to show the caller. */
export class PushLimitError extends Error {
  constructor(readonly limit: number) {
    super(`Dispatch already stores ${limit} push subscriptions (the maximum). Remove an old device in Settings > Notifications, or raise DISPATCH_MAX_PUSH_SUBSCRIPTIONS.`);
  }
}

/** One stored subscription for the owner's list. The push address and keys never leave the daemon; only its host does. */
export interface PushSubscriptionView { deviceId: string; label: string; host: string; createdAt: string; lastSentAt: string | null }

export class PushService {
  private db: Database.Database;
  private vapid: { publicKey: string; privateKey: string };
  private send: Sender;
  private apns: ApnsDeps | null;
  private showText: () => boolean;
  /** Which kinds Web Push gets (final review D1). Read per send; a reader that throws keeps both on. */
  private readonly browserKindsOf: () => { chat: boolean; inbox: boolean };
  /** "Alert me when Chat replies to a thread report" (`chatReportAlerts`). Read per send; a reader that throws keeps it on. */
  private readonly reportAlertsOf: () => boolean;
  /** The limits of Inbox notifications and the daemon-wide limit that `notify` shares (review B2). */
  readonly noticeLimits: NoticeLimits;
  /** `webPushId`: the Web Push subscription of a signed-in browser whose entry is keyed by its device cookie (security review S8). */
  private presence = new Map<string, { foreground: boolean; activeTerminalId: string | null; view: 'chat' | null; ts: number; webPushId: string | null }>();

  /**
   * `showText`: the owner's switch "Show message text in notifications" (`notificationText`, D7 and D15). False:
   * a Chat reply says "Chat replied" and a notice says "Sent you a notice". Default: on.
   */
  constructor(db: Database.Database, opts: { vapidDir?: string; send?: Sender; apns?: ApnsDeps; showText?: () => boolean; noticeLimits?: NoticeLimits; browserKinds?: () => { chat: boolean; inbox: boolean }; reportAlerts?: () => boolean } = {}) {
    this.db = db;
    this.browserKindsOf = opts.browserKinds ?? (() => ({ chat: true, inbox: true }));
    this.reportAlertsOf = opts.reportAlerts ?? (() => true);
    this.noticeLimits = opts.noticeLimits ?? createNoticeLimits();
    this.apns = opts.apns ?? null;
    this.showText = opts.showText ?? (() => true);
    const dir = opts.vapidDir ?? path.join(os.homedir(), '.dispatch');
    this.vapid = this.loadOrCreateVapid(dir);
    webpush.setVapidDetails(vapidSubject(), this.vapid.publicKey, this.vapid.privateKey);
    this.send = opts.send ?? (async (sub, payload) => {
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload);
    });
  }

  private loadOrCreateVapid(dir: string): { publicKey: string; privateKey: string } {
    const file = path.join(dir, 'push.json');
    try { const j = JSON.parse(fs.readFileSync(file, 'utf-8')); if (j.publicKey && j.privateKey) return j; } catch { /* create below */ }
    const keys = webpush.generateVAPIDKeys();
    try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(keys, null, 2), { mode: 0o600 }); try { fs.chmodSync(file, 0o600); } catch { /* best effort */ } } catch { /* ephemeral if unwritable */ }
    return keys;
  }

  getPublicKey(): string { return this.vapid.publicKey; }

  /** Store or refresh a device's subscription. A NEW device past the cap throws PushLimitError; a known device always updates. */
  subscribe(deviceId: string, subscription: { endpoint: string; keys: { p256dh: string; auth: string } }, label?: string | null): void {
    const limit = maxPushSubscriptions();
    // A new device id that arrives with an address already stored replaces that row, so it adds nothing to the count.
    if (limit > 0 && !pushDb.has(this.db, deviceId) && !pushDb.hasEndpoint(this.db, subscription.endpoint) && pushDb.count(this.db) >= limit) throw new PushLimitError(limit);
    pushDb.upsert(this.db, { deviceId, endpoint: subscription.endpoint, p256dh: subscription.keys.p256dh, auth: subscription.keys.auth, label });
  }
  unsubscribe(deviceId: string): void { pushDb.remove(this.db, deviceId); this.presence.delete(deviceId); }

  /**
   * Store or refresh the APNs token of a signed-in device (the iPhone app). The caller has checked the token
   * (routes/push-apns.ts `normalizeApnsToken`) and took `deviceId` from the device cookie, never from a body.
   */
  registerApnsDevice(deviceId: string, token: string, environment: ApnsEnvironment, label: string | null = null): void {
    apnsDb.upsert(this.db, { deviceId, token, environment, label });
  }

  /** Remove the APNs row of a device (its own DELETE, a revoke of the device, Apple's 410). Also its presence. */
  removeApnsDevice(deviceId: string): boolean {
    this.presence.delete(deviceId);
    return apnsDb.remove(this.db, deviceId);
  }

  /**
   * The subscriptions for Settings: label, push-service host, created, last sent. Web Push rows first, then one
   * row for each APNs device with Apple's host for its environment. Never an address, a key or a token.
   */
  listSubscriptions(): PushSubscriptionView[] {
    const web = pushDb.listInfo(this.db).map((r) => {
      let host = 'unknown';
      try { host = new URL(r.endpoint).hostname; } catch { /* keep unknown */ }
      return { deviceId: r.deviceId, label: r.label || 'Unknown device', host, createdAt: r.createdAt, lastSentAt: r.lastSentAt };
    });
    const apns = apnsDb.list(this.db).map((r) => ({
      deviceId: r.deviceId, label: r.label || 'Unknown device', host: APNS_HOSTS[r.environment] ?? 'unknown', createdAt: r.createdAt, lastSentAt: r.lastSentAt,
    }));
    return [...web, ...apns];
  }

  /** Owner revoke. True when a Web Push row or an APNs row went; false when there is no such subscription. */
  revoke(deviceId: string): boolean {
    this.presence.delete(deviceId);
    const web = pushDb.remove(this.db, deviceId);
    const apns = apnsDb.remove(this.db, deviceId);
    return web || apns;
  }

  /**
   * A device's report: in the foreground or not, the thread it views, and `view: 'chat'` while Chat is on its
   * screen. Each report drops the entries older than the TTL, and the map keeps at most PRESENCE_MAX entries
   * (the oldest report goes first), so a caller that invents device ids cannot grow it. `webPushId`: the entry
   * also stands for that Web Push subscription (a signed-in browser reports under its device cookie's id).
   */
  setPresence(deviceId: string, foreground: boolean, activeTerminalId: string | null = null, view: 'chat' | null = null, webPushId: string | null = null): void {
    const now = Date.now();
    for (const [id, p] of this.presence) if (now - p.ts > PRESENCE_TTL_MS) this.presence.delete(id);
    // Delete first, so the Map's insertion order is the order of the last report.
    this.presence.delete(deviceId);
    this.presence.set(deviceId, { foreground, activeTerminalId, view: view === 'chat' ? 'chat' : null, ts: now, webPushId });
    while (this.presence.size > PRESENCE_MAX) {
      const oldest = this.presence.keys().next().value;
      if (oldest === undefined) break;
      this.presence.delete(oldest);
    }
  }

  /** Design 6.2 rule 1: some device reported Chat in the foreground in the last 90 seconds. */
  chatInForeground(): boolean {
    const now = Date.now();
    for (const p of this.presence.values()) {
      if (p.foreground && p.view === 'chat' && now - p.ts <= PRESENCE_TTL_MS) return true;
    }
    return false;
  }

  /**
   * The owner's switches "Chat replies" and "Inbox items" for browsers (final review D1): Web Push subscriptions
   * get those two kinds only while their switch is on. APNs devices, thread bells and notices are not affected.
   */
  browserKinds(): { chat: boolean; inbox: boolean } {
    try { const k = this.browserKindsOf(); return { chat: k.chat !== false, inbox: k.inbox !== false }; } catch { return { chat: true, inbox: true }; }
  }

  /** The switch of Chat replies to thread reports, for Web Push and APNs alike. */
  private reportAlerts(): boolean {
    try { return this.reportAlertsOf() !== false; } catch { return true; }
  }

  /** The text switch. A reader that throws (the database closed) keeps the default: on. */
  private textShown(): boolean {
    try { return this.showText() !== false; } catch { return true; }
  }

  /** True when some device can get a notification: a stored Web Push subscription or an APNs device (final review D2). */
  hasNotificationDevice(): boolean {
    return pushDb.count(this.db) > 0 || apnsDb.list(this.db).length > 0;
  }

  /** True when a Web Push subscription with this device id is stored. */
  hasWebPushDevice(deviceId: string): boolean { return pushDb.has(this.db, deviceId); }

  /**
   * "Notify unless viewing it": suppress only a fresh, foregrounded report of THIS thread, by the device itself
   * or by the signed-in browser whose entry stands for this Web Push subscription.
   */
  private isViewing(deviceId: string, terminalId: string): boolean {
    const now = Date.now();
    const viewing = (p: { foreground: boolean; activeTerminalId: string | null; ts: number } | undefined) =>
      !!p && now - p.ts <= PRESENCE_TTL_MS && p.foreground && p.activeTerminalId === terminalId;
    if (viewing(this.presence.get(deviceId))) return true;
    for (const p of this.presence.values()) if (p.webPushId === deviceId && viewing(p)) return true;
    return false;
  }

  /**
   * A push about one thread: the bell (`push/notify.ts`), a role (`kind: 'role'`) or a share request
   * (`kind: 'share'`). A device that views this thread in the foreground is skipped. A role push with no
   * thread (an empty `terminalId`) has the group `account`.
   */
  async notifyThread(input: { terminalId: string; sessionId: string; title: string; body: string; kind?: 'thread' | 'role' | 'share' }): Promise<void> {
    const note: PushNote = {
      kind: input.kind ?? 'thread', title: input.title, body: input.body,
      group: input.terminalId ? `thread:${input.terminalId}` : 'account',
      terminalId: input.terminalId, sessionId: input.sessionId,
    };
    await this.fanOut(note, (deviceId) => this.isViewing(deviceId, input.terminalId));
  }

  /**
   * A push about the account, not one thread (the usage warning, #127). Every device gets it,
   * foreground or not. `tag` coalesces repeats on the device; a tap opens `/`.
   */
  async notifyAccount(input: { title: string; body: string; tag: string }): Promise<void> {
    await this.fanOut({ kind: 'account', title: input.title, body: input.body, group: 'account', tag: input.tag }, () => false);
  }

  /**
   * A plugin's push (`notify:push`, coach spec section 9a.5): every device, tagged by the plugin so
   * a repeat replaces the last one. `url` is an app path a tap opens.
   */
  async notifyPlugin(input: { pluginId: string; title: string; body: string; url?: string }): Promise<void> {
    const tag = `plugin:${input.pluginId}`;
    await this.fanOut({ kind: 'plugin', title: input.title, body: input.body, group: tag, tag, ...(input.url ? { url: input.url } : {}) }, () => false);
  }

  /**
   * A thread's notice (the `notify` tool, design 6.2 rule 3; push/thread-notify.ts checked it). Kind `notify`,
   * the group of its thread, the body is the text, no tag. A device that views this thread in the foreground
   * is skipped (the thread bell rule). `i`: the notice's row in Chat's log, when Chat logged one. With the text
   * switch off, the body is "Sent you a notice" (the Chat log row keeps its text).
   */
  async notifyNotice(t: { terminalId: string; sessionId: string; title: string; text: string; i?: number }): Promise<void> {
    const note: PushNote = {
      kind: 'notify', title: t.title, body: this.textShown() ? t.text : 'Sent you a notice', group: `thread:${t.terminalId}`,
      terminalId: t.terminalId, sessionId: t.sessionId, ...(typeof t.i === 'number' ? { i: t.i } : {}),
    };
    await this.fanOut(note, (deviceId) => this.isViewing(deviceId, t.terminalId));
  }

  /**
   * "Chat replied" (design 6.2 rule 1). A stopped turn sends nothing, and so does a turn with no reply and no
   * error. While some device reported Chat in the foreground in the last 90 s, no device gets it. Else title
   * `Chat`, and the body is "Chat stopped with an error" for a failure (never the error text), or the reply
   * as plain text (`replyAsPlainText`) with each run of white space as one space, clipped to 140 code points ("Chat replied" with the text switch
   * off). Its tag is `chat`: the newest one replaces the one before on each device. Never rejects.
   * `quiet` (endless/turn-runner.ts TurnDone): the turn only answered thread reports and needs nothing from the
   * owner. With the switch `chatReportAlerts` off its reply sends nothing; its failure still does, because then the
   * report has no answer.
   */
  async notifyChat(t: { stopped: boolean; error?: string; reply: { i: number; text: string } | null; quiet?: boolean }): Promise<void> {
    try {
      if (t.stopped) return;
      if (!t.error && (!t.reply || (t.quiet && !this.reportAlerts()))) return;
      if (this.chatInForeground()) return;
      let body: string;
      if (t.error) body = 'Chat stopped with an error';
      else {
        body = clipCodePoints(replyAsPlainText(t.reply!.text).replace(/\s+/g, ' ').trim(), CHAT_BODY_MAX);
        if (!body) return;
        if (!this.textShown()) body = 'Chat replied';
      }
      await this.fanOut({ kind: 'chat', title: 'Chat', body, group: 'chat', tag: 'chat', renotify: true, url: '/chat', ...(t.reply ? { i: t.reply.i } : {}) }, () => false);
    } catch (err) {
      console.warn('[push] the Chat notification failed:', err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * A tool in Chat waits for the person's approval (Claude Code's auto mode, 2026-12-28). It is not a "Chat reply":
   * the turn stands still until they answer, so no switch and no open page holds it back. The iPhone app has no card
   * yet, and it shows a `chat` alert in no banner while Chat is on its screen: this one is kind `account`, which it
   * always shows, and the body says where to answer. Never rejects.
   */
  async notifyChatApproval(t: { title: string }): Promise<void> {
    try {
      const what = this.textShown() ? `${cleanNoticeLine(t.title, CHAT_BODY_MAX) || 'Wants to use a tool'}. ` : '';
      await this.fanOut({ kind: 'account', title: 'Chat needs your approval', body: `${what}Answer in Chat on the Dispatch web page.`, group: 'chat', tag: 'chat-approval', renotify: true, url: '/chat' }, () => false);
    } catch (err) {
      console.warn('[push] the Chat approval notification failed:', err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * A new Inbox item (design 6.2 rule 4; routes/plugins.ts calls it for a new, unseen item that a thread key or
   * a plugin key wrote). The body is the item's title as one clean line (the notice cleaner), clipped to 140
   * code points, or `New item` when that is empty or the text switch is off. Never the item's text or note.
   * Every device gets it (no skip), kind `inbox`, group `inbox`, no tag. Over a limit nothing is sent (the
   * item is saved as before). Never rejects.
   * - `thread:<terminalId>` (security review S3): the title is the daemon's own title of that thread
   *   (`composeThreadTitle`, as `notify` has), never the thread's text, and the send uses the thread's ONE
   *   budget with its `notify` notices (6 in a rolling hour).
   * - `plugin:<id>`: title `Inbox`, 12 in a rolling hour for the plugin.
   * Both are inside the daemon-wide limit.
   */
  async notifyInbox(t: { dropId: string; title: string; source: string }): Promise<void> {
    try {
      const terminalId = t.source.startsWith('thread:') ? t.source.slice('thread:'.length) : null;
      let title = 'Inbox';
      if (terminalId !== null) {
        if (this.noticeLimits.allowThread(terminalId) !== 'ok') return;
        title = threadPushTitle(this.db, terminalId)?.title ?? 'Inbox';
      } else if (!this.noticeLimits.allowInbox(t.source)) return;
      const body = (this.textShown() && cleanNoticeLine(t.title, CHAT_BODY_MAX)) || 'New item';
      await this.fanOut({ kind: 'inbox', title, body, group: 'inbox', ...(t.dropId ? { dropId: t.dropId } : {}) }, () => false);
    } catch (err) {
      console.warn('[push] the Inbox notification failed:', err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Settings > Notifications > "Send a test": one notification to every APNs device, presence ignored, and
   * not to Web Push. Null when no key is saved. The answer names a device by its id and Apple's reason only.
   */
  async sendApnsTest(): Promise<{ sent: number; failed: { deviceId: string; reason: string }[] } | null> {
    const key = this.apns?.key() ?? null;
    if (!this.apns || !key) return null;
    const results = await this.sendApns(key, { kind: 'account', title: 'Dispatch', body: 'Test notification', group: 'account' }, () => false);
    const failed = results.filter((r) => !r.ok).map((r) => ({ deviceId: r.deviceId, reason: r.reason ?? 'unknown' }));
    return { sent: results.filter((r) => r.ok).length, failed };
  }

  /** Web Push and APNs in parallel. A slow or broken send of one kind does not hold the other. */
  private async fanOut(note: PushNote, skip: (deviceId: string) => boolean): Promise<void> {
    const key = this.apns?.key() ?? null;
    const browser = this.browserKinds();
    const webOff = (note.kind === 'chat' && !browser.chat) || (note.kind === 'inbox' && !browser.inbox);
    await Promise.all([
      webOff ? Promise.resolve() : this.sendWeb(webPayload(note), skip),
      key ? this.sendApns(key, note, skip) : Promise.resolve([]),
    ]);
  }

  private async sendWeb(payload: string, skip: (deviceId: string) => boolean): Promise<void> {
    for (const sub of pushDb.list(this.db)) {
      // A subscription stored before the host check may point anywhere. Keep it, but never send to it.
      if (!isAllowedPushEndpoint(sub.endpoint)) continue;
      if (skip(sub.deviceId)) continue;
      // The list was read before the earlier sends were awaited; a device the owner revoked meanwhile gets nothing.
      if (!pushDb.has(this.db, sub.deviceId)) continue;
      try { await this.send(sub, payload); pushDb.markSent(this.db, sub.deviceId); }
      catch (e: any) {
        const code = e?.statusCode;
        if (code === 404 || code === 410) pushDb.removeByEndpoint(this.db, sub.endpoint);
        // Keep the provider's reason (e.g. Apple's {"reason":"BadJwtToken"}) — a bare
        // status code left a silent, undiagnosable failure for the whole 2.3.x line.
        else console.error('PushService: send failed', code ?? e?.message, String(e?.body ?? '').slice(0, 200));
      }
    }
  }

  /**
   * One APNs send to each device, all at once. In order: a skipped device gets nothing; a device that the
   * device store does not know loses its row; then the send. Apple's 410 and BadDeviceToken remove the row;
   * any other failure logs Apple's reason only (never the token or the key). A send that throws is a
   * failure with the reason `error`. Never rejects.
   */
  private async sendApns(key: ApnsKey, note: PushNote, skip: (deviceId: string) => boolean): Promise<{ deviceId: string; ok: boolean; reason?: string }[]> {
    const apns = this.apns!;
    let devices: apnsDb.ApnsDevice[];
    try { devices = apnsDb.list(this.db); } catch { return []; }
    let badge = 0;
    try { badge = apns.badge?.() ?? 0; } catch { badge = 0; }
    // apns-from-v1: each device gets its own payload with the tag of its pairing (`dispatch.from`); its thread-id and
    // its collapse id start with the tag's prefix, so one daemon never replaces or groups another daemon's notifications.
    const tagOf = (deviceId: string): string | undefined => { try { return apns.fromTag?.(deviceId); } catch { return undefined; } };
    const one = async (d: apnsDb.ApnsDevice): Promise<{ deviceId: string; ok: boolean; reason?: string } | null> => {
      try {
        if (skip(d.deviceId)) return null;
        if (apns.deviceKnown && !apns.deviceKnown(d.deviceId)) { this.removeApnsDevice(d.deviceId); return null; }
        let reason: string;
        let status = 0;
        try {
          const from = tagOf(d.deviceId);
          const payload = apnsPayload(note, badge, from);
          const collapseId = note.tag ? collapseIdOf(from ? `${pushTagPrefix(from)}:${note.tag}` : note.tag) : undefined;
          const r = await apns.send(key, { token: d.token, environment: d.environment, payload, ...(collapseId ? { collapseId } : {}) });
          if (r.ok) { apnsDb.markSent(this.db, d.deviceId); return { deviceId: d.deviceId, ok: true }; }
          reason = r.reason; status = r.status;
        } catch {
          reason = 'error';
        }
        if (status === 410 || reason === 'BadDeviceToken') this.removeApnsDevice(d.deviceId);
        else console.warn('[push] APNs send failed:', reason);
        return { deviceId: d.deviceId, ok: false, reason };
      } catch {
        // The database closed under a send (a shutdown): nothing to record.
        return { deviceId: d.deviceId, ok: false, reason: 'error' };
      }
    };
    const out = await Promise.all(devices.map(one));
    return out.filter((r): r is { deviceId: string; ok: boolean; reason?: string } => r !== null);
  }
}
