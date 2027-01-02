// スライムエフェクトの購入確認・復元・旧URLからの引き継ぎ。
// 環境変数 STRIPE_SECRET_KEY が必要（制限付きキー可。読み取り権限だけでよい:
// Checkout Sessions / Payment Intents / Charges / Payment Links）。
const crypto = require('crypto');

const COLORS_BY_LINK = {
  cNi3cv5Yjg747xl1JfgA802: 'green',
  '6oUbJ1dqL1ca04T2NjgA803': 'pink',
  '4gMdR972nf30aJx87DgA804': 'sky',
  '14AcN55Yj4ombNBfA5gA805': 'purple',
  cNieVd2M79IG9Ft87DgA806: 'orange',
  cNi7sLaez3ki3h5cnTgA807: 'lemon',
  '14A14n4Uf7Ay7xl1JfgA809': 'rainbow',
};
const COLORS = Object.values(COLORS_BY_LINK);
const OLD_ORIGIN = 'https://macsgame.vercel.app';
const TRANSFER_TTL_MS = 5 * 60 * 1000;
// 旧URLから引き継ぐ設定（購入した色は別枠で扱う）
const TRANSFER_KEYS = ['macs_player_name', 'othello_name', 'othello_device_id', 'othello_best',
  'othello_voice', 'othello_bgm', 'othello_slime_on', 'othello_slime_color'];

class ApiError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

async function stripeGet(path, params) {
  const res = await fetch('https://api.stripe.com/v1/' + path + '?' + new URLSearchParams(params), {
    headers: { Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 404) throw new ApiError(404, 'not_found');
  if (!res.ok) {
    console.error('stripe error', res.status, path.split('/').slice(0, 2).join('/'));
    throw new ApiError(502, 'stripe_unavailable');
  }
  return res.json();
}

// 支払い済み・未返金のスライム購入なら色を返す。違えば理由付きで投げる。
function paidColor(session) {
  if (process.env.VERCEL_ENV === 'production' && !session.livemode) throw new ApiError(404, 'not_found');
  const link = session.payment_link;
  const color = link && link.url && COLORS_BY_LINK[link.url.split('?')[0].split('/').pop()];
  if (!color) throw new ApiError(404, 'not_found');
  if (session.status !== 'complete') throw new ApiError(404, 'not_found');
  if (session.payment_status === 'unpaid') throw new ApiError(409, 'payment_pending');
  const charge = session.payment_intent && session.payment_intent.latest_charge;
  if (charge && charge.refunded) throw new ApiError(410, 'refunded');
  return color;
}

// 推測できない決済セッションIDから作る復元コード。保存先が要らない。
function restoreCode(sessionId) {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const h = crypto.createHash('sha256').update('slime-restore:' + sessionId).digest();
  let s = '';
  for (let i = 0; i < 10; i++) s += abc[h[i] % 32];
  return 'SL-' + s.slice(0, 5) + '-' + s.slice(5);
}
const normalize = (v) => String(v || '').normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '');

async function claim(body) {
  const id = String(body.session || '');
  if (!/^cs_[A-Za-z0-9_]{10,200}$/.test(id)) throw new ApiError(400, 'bad_request');
  const session = await stripeGet('checkout/sessions/' + id, [
    ['expand[]', 'payment_link'], ['expand[]', 'payment_intent.latest_charge']]);
  return { colors: [paidColor(session)], code: restoreCode(session.id) };
}

async function restore(body) {
  const email = String(body.email || '').normalize('NFKC').trim();
  const code = normalize(body.code);
  if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 254 || code.length < 8 || code.length > 20) {
    throw new ApiError(400, 'bad_request');
  }
  for (const address of new Set([email, email.toLowerCase()])) {
    const list = await stripeGet('checkout/sessions', [
      ['customer_details[email]', address], ['status', 'complete'], ['limit', '100'],
      ['expand[]', 'data.payment_link'], ['expand[]', 'data.payment_intent.latest_charge']]);
    for (const session of list.data) {
      const charge = session.payment_intent && session.payment_intent.latest_charge;
      const receipt = normalize(charge && charge.receipt_number);
      // 購入時のメールは本人確認されていないので、番号が合った購入だけを戻す
      if (code === normalize(restoreCode(session.id)) || (receipt && code === receipt)) {
        return { colors: [paidColor(session)], code: restoreCode(session.id) };
      }
    }
  }
  throw new ApiError(404, 'not_found');
}

const sign = (data) => crypto
  .createHmac('sha256', 'slime-transfer:' + process.env.STRIPE_SECRET_KEY).update(data).digest('base64url');

function cleanTransfer(body) {
  const colors = Array.isArray(body.colors) ? COLORS.filter((c) => body.colors.includes(c)) : [];
  const values = {};
  for (const key of TRANSFER_KEYS) {
    const v = body.values && body.values[key];
    if (typeof v === 'string' && v.length <= 64) values[key] = v;
  }
  return { colors, values };
}

function exportToken(body, req) {
  if (req.headers.origin !== OLD_ORIGIN) throw new ApiError(403, 'forbidden');
  const data = Buffer.from(JSON.stringify({ ...cleanTransfer(body), exp: Date.now() + TRANSFER_TTL_MS }))
    .toString('base64url');
  return { token: data + '.' + sign(data) };
}

function importToken(body) {
  const [data, sig] = String(body.token || '').split('.');
  const expected = Buffer.from(sign(data || ''));
  const actual = Buffer.from(sig || '');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new ApiError(400, 'bad_token');
  }
  const payload = JSON.parse(Buffer.from(data, 'base64url').toString());
  if (!(payload.exp > Date.now())) throw new ApiError(400, 'expired_token');
  return cleanTransfer(payload);
}

const ACTIONS = { claim, restore, export: exportToken, import: importToken };

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method !== 'POST') throw new ApiError(405, 'method_not_allowed');
    let body;
    try { body = req.body; } catch (e) { throw new ApiError(400, 'bad_request'); }
    if (!body || typeof body !== 'object' || !Object.hasOwn(ACTIONS, body.action)) {
      throw new ApiError(400, 'bad_request');
    }
    if (!process.env.STRIPE_SECRET_KEY) throw new ApiError(503, 'not_configured');
    res.status(200).json(await ACTIONS[body.action](body, req));
  } catch (e) {
    if (!(e instanceof ApiError)) console.error('slime-purchase', e.name);
    res.status(e.status || 502).json({ error: e.code && e.status ? e.code : 'unavailable' });
  }
};
