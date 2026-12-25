'use strict';

/**
 * Telegram MTProto transport.
 *
 * This is the whole reason the backend can offer 100 GB, 1 TB and beyond for
 * free: Telegram keeps an unlimited number of files, each up to 2 GB on a free
 * account (4 GB with Premium), and charges nothing for storage.
 * Source: https://telegram.org/faq — "share an unlimited number of photos,
 * videos and files ... of up to 2 GB each".
 *
 * Files go into one private channel owned by the account. Nothing else about
 * that account is used, and the session string never leaves the server.
 */

const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { CustomFile } = require('telegram/client/uploads');

function peerFromId(channel) {
  if (typeof channel === 'number' && channel < 0) return channel;
  if (typeof channel === 'string' && /^-100\d+$/.test(channel)) return Number(channel);
  return channel;
}

class TelegramStorage {
  constructor({ apiId, apiHash, session, channel, logger = console, downloadPartSize = 512 * 1024 }) {
    if (!apiId || !apiHash) throw new Error('TELEGRAM_API_ID and TELEGRAM_API_HASH are required');
    if (!session) throw new Error('TELEGRAM_SESSION is required (run tools/tg-login.js once)');
    if (!channel) throw new Error('TELEGRAM_CHANNEL is required');
    this.apiId = Number(apiId);
    this.apiHash = apiHash;
    this.session = session;
    this.channel = peerFromId(channel);
    this.logger = logger;
    this.downloadPartSize = downloadPartSize;
    this.client = null;
    this.entity = null;
  }

  async connect() {
    if (this.client && this.entity) return;
    this.client = new TelegramClient(new StringSession(this.session), this.apiId, this.apiHash, {
      connectionRetries: 5,
      useWSS: true,
      autoReconnect: true,
      retryDelay: 1000,
    });
    await this.client.connect();
    this.entity = await this.client.getInputEntity(this.channel);
    this.logger.info?.(`telegram: connected to ${this.channel}`);
  }

  async close() {
    if (this.client) await this.client.disconnect();
    this.client = null;
    this.entity = null;
  }

  async ping() {
    await this.connect();
    await this.client.getMe();
    return true;
  }

  /** Upload one already-prepared blob as a document in the storage channel. */
  async uploadPart({ buffer, filename, caption }) {
    await this.connect();
    const file = new CustomFile(filename, buffer.length, '', buffer);
    const message = await this.client.sendFile(this.entity, {
      file,
      caption: caption || filename,
      forceDocument: true,
      workers: 1,
      supportsStreaming: true,
    });
    const document = message && message.media ? message.media.document : null;
    return {
      messageId: message.id,
      fileId: document ? String(document.id) : null,
      bytes: document ? Number(document.size) : buffer.length,
    };
  }

  /** Stream one stored document back out, piece by piece. */
  async *downloadPart({ messageId }) {
    await this.connect();
    const [message] = await this.client.getMessages(this.entity, { ids: [messageId] });
    if (!message || !message.media) {
      const err = new Error(`telegram message ${messageId} has no media`);
      err.status = 502;
      err.code = 'part_missing';
      throw err;
    }
    for await (const chunk of this.client.iterDownload({
      file: message.media,
      requestSize: this.downloadPartSize,
      offset: 0,
    })) {
      yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    }
  }

  async deleteParts(messageIds) {
    const ids = (messageIds || []).filter((id) => Number.isInteger(id) && id > 0);
    if (!ids.length) return;
    await this.connect();
    await this.client.deleteMessages(this.entity, ids, { revoke: true });
  }

  /** Free-form self check used by the health endpoint. */
  async describe() {
    await this.connect();
    const me = await this.client.getMe();
    return { user: me && me.username ? `@${me.username}` : String(me && me.id), channel: String(this.channel) };
  }
}

module.exports = { TelegramStorage, peerFromId };
