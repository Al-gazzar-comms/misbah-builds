'use strict';

/**
 * One-time Telegram login. Run this ONCE, on a machine you control, after the
 * owner has created an app at https://my.telegram.org (API development tools)
 * and can read the code Telegram sends inside the app.
 *
 *   TELEGRAM_API_ID=123456 TELEGRAM_API_HASH=abcdef TELEGRAM_PHONE=+2010... \
 *     node tools/tg-login.js
 *
 * It writes the session string to /tmp/tg-session.txt (mode 0600) and never
 * prints it. That string is the account: treat it like a password, put it in the
 * relay's TELEGRAM_SESSION env var, and delete the file.
 *
 * Optional: pass --create-channel to create the private storage channel and
 * print its id for TELEGRAM_CHANNEL.
 */

const fs = require('node:fs');
const readline = require('node:readline/promises');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');

const CHANNEL_TITLE = 'مصباح — أرشيف التصاميم';
const CHANNEL_ABOUT = 'أرشيف تصاميم تطبيق مصباح الجرافيك ديزاين. مشفّر عند التخزين.';

async function main() {
  const args = new Set(process.argv.slice(2));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  const apiId = Number(process.env.TELEGRAM_API_ID || (await rl.question('api_id: ')));
  const apiHash = process.env.TELEGRAM_API_HASH || (await rl.question('api_hash: '));
  const phone = process.env.TELEGRAM_PHONE || (await rl.question('phone (+20…): '));
  const password = process.env.TELEGRAM_2FA || '';

  if (!Number.isInteger(apiId) || !apiHash || !phone) {
    throw new Error('api_id, api_hash and phone are all required');
  }

  const client = new TelegramClient(new StringSession(''), apiId, apiHash, {
    connectionRetries: 5,
    useWSS: true,
  });

  await client.start({
    phoneNumber: async () => phone,
    password: async () => password || (await rl.question('2FA password (blank if none): ')),
    phoneCode: async () => rl.question('code from inside Telegram: '),
    onError: (err) => console.error(`login error: ${err.message}`),
  });

  const me = await client.getMe();
  console.log(`logged in as ${me.username ? '@' + me.username : me.id}`);

  if (args.has('--create-channel')) {
    const { Api } = require('telegram');
    const created = await client.invoke(
      new Api.channels.CreateChannel({
        title: CHANNEL_TITLE,
        about: CHANNEL_ABOUT,
        megagroup: false,
        broadcast: true,
        forImport: false,
      })
    );
    const rawId = created.chats && created.chats[0] ? created.chats[0].id : null;
    if (rawId) console.log(`TELEGRAM_CHANNEL=${'-100' + rawId}`);
  }

  const session = client.session.save();
  const out = process.env.SESSION_OUT || '/tmp/tg-session.txt';
  fs.writeFileSync(out, session, { mode: 0o600 });
  console.log(`session written to ${out} (never printed). Put it in TELEGRAM_SESSION, then delete the file.`);

  await client.disconnect();
  rl.close();
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
