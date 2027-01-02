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

const SESSION_RE = /^cs_[A-Za-z0-9_]{10,200}$/;
const MAX_SESSIONS = 10;
const normalize = (v) => String(v || '').normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '');

// 自動復元用Cookie。slime_s は決済セッションID（JSから読めない）、
// slime_has は「復元できるものがある」という印だけ（画面側が無駄な通信をしないため）。
function cookieSessions(req) {
  const m = /(?:^|;\s*)slime_s=([^;]*)/.exec(req.headers.cookie || '');
  return m ? m[1].split('.').filter((id) => SESSION_RE.test(id)) : [];
}
function rememberSessions(req, res, ids) {
  const all = [...new Set([...ids, ...cookieSessions(req)])].slice(0, MAX_SESSIONS);
  const attrs = '; Max-Age=34560000; Secure; SameSite=Lax';
  res.setHeader('Set-Cookie', [
    'slime_s=' + all.join('.') + '; Path=/api/slime-purchase; HttpOnly' + attrs,
    'slime_has=1; Path=/' + attrs,
  ]);
}

// 決済セッションIDをまとめて確認し、有効な購入だけを返す。
async function verify(ids) {
  const results = await Promise.allSettled(ids.map(async (id) => {
    const session = await stripeGet('checkout/sessions/' + id, [
      ['expand[]', 'payment_link'], ['expand[]', 'payment_intent.latest_charge']]);
    return { color: paidColor(session), session: id };
  }));
  const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
  // 一時的な失敗が混じる時は全体をやり直してもらう（一部だけ復元して終わらせない）
  const temporary = errors.find((e) => !(e instanceof ApiError) || e.status >= 500);
  if (temporary) throw temporary;
  const items = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  if (!items.length) throw errors[0];
  return items;
}

// 購入直後の確認。購入ボタンを押した時に画面側が作った推測できない番号(ref)を、
// 支払いリンクの client_reference_id としてStripeに渡してあるので、それで探す。
const REF_RE = /^sl-[a-f0-9]{32}$/;
const DAY = 24 * 60 * 60;
async function purchase(body, req, res) {
  const refs = Array.isArray(body.refs) ? body.refs : [];
  if (!refs.length || refs.length > 20 || !refs.every((r) => typeof r === 'string' && REF_RE.test(r))) {
    throw new ApiError(400, 'bad_request');
  }
  const now = Math.floor(Date.now() / 1000);
  // 端末の時計がずれていても見つかるよう、1日分広めに探す
  const since = Math.max(Math.min(Number(body.since) || now, now) - DAY, now - 8 * DAY);
  const items = [];
  let error = null;
  let after = null;
  for (let page = 0; page < 10; page++) {
    const list = await stripeGet('checkout/sessions', [
      ['created[gte]', String(since)], ['status', 'complete'], ['limit', '100'],
      ['expand[]', 'data.payment_link'], ['expand[]', 'data.payment_intent.latest_charge'],
      ...(after ? [['starting_after', after]] : [])]);
    for (const session of list.data) {
      if (!refs.includes(session.client_reference_id)) continue;
      try {
        items.push({ color: paidColor(session), session: session.id, ref: session.client_reference_id });
      } catch (e) { error = e; }
    }
    if (!list.has_more || !list.data.length) break;
    after = list.data[list.data.length - 1].id;
  }
  if (!items.length) throw error || new ApiError(404, 'not_found');
  rememberSessions(req, res, items.map((i) => i.session));
  return { items };
}

// 復元リンク
async function claim(body, req, res) {
  const ids = Array.isArray(body.sessions) ? [...new Set(body.sessions)] : [];
  if (!ids.length || ids.length > MAX_SESSIONS || !ids.every((id) => typeof id === 'string' && SESSION_RE.test(id))) {
    throw new ApiError(400, 'bad_request');
  }
  const items = await verify(ids);
  rememberSessions(req, res, items.map((i) => i.session));
  return { items };
}

// Cookieからの自動復元
async function auto(body, req, res) {
  const ids = cookieSessions(req);
  if (!ids.length) throw new ApiError(404, 'not_found');
  const items = await verify(ids);
  rememberSessions(req, res, items.map((i) => i.session));
  return { items };
}

// メールアドレス＋領収書番号での復元（リンクがない人の予備）
async function restore(body, req, res) {
  const email = String(body.email || '').normalize('NFKC').trim();
  const receiptNumber = normalize(body.receipt);
  if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 254 || receiptNumber.length < 8 || receiptNumber.length > 20) {
    throw new ApiError(400, 'bad_request');
  }
  for (const address of new Set([email, email.toLowerCase()])) {
    const list = await stripeGet('checkout/sessions', [
      ['customer_details[email]', address], ['status', 'complete'], ['limit', '100'],
      ['expand[]', 'data.payment_link'], ['expand[]', 'data.payment_intent.latest_charge']]);
    for (const session of list.data) {
      const charge = session.payment_intent && session.payment_intent.latest_charge;
      // 購入時のメールは本人確認されていないので、番号が合った購入だけを戻す
      if (charge && charge.receipt_number && normalize(charge.receipt_number) === receiptNumber) {
        const items = [{ color: paidColor(session), session: session.id }];
        rememberSessions(req, res, [session.id]);
        return { items };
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

const ACTIONS = { purchase, claim, auto, restore, export: exportToken, import: importToken };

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
    res.status(200).json(await ACTIONS[body.action](body, req, res));
  } catch (e) {
    if (!(e instanceof ApiError)) console.error('slime-purchase', e.name);
    res.status(e.status || 502).json({ error: e.code && e.status ? e.code : 'unavailable' });
  }
};
