/**
 * myjd4u 웹메일 백엔드
 * - Zoho IMAP(받기) + SMTP(보내기, www.myjd4u.com/api/smtp-relay 중계)
 * - 받은편지함 / 보낸편지함, 메일 읽기, 첨부 다운로드, 첨부 보내기
 * 필요: Zoho Mail Lite 이상(IMAP/SMTP) + 앱 전용 비밀번호
 */
const path = require('path');
const express = require('express');
const session = require('express-session');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const MailComposer = require('nodemailer/lib/mail-composer');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

const IMAP_HOST = 'imap.zoho.com', IMAP_PORT = 993;
// 보내기: Cloudflare Worker 중계 → smtp.zoho.com:465 (Render 무료 플랜 SMTP 차단 회피)
// www.myjd4u.com 은 Bot Fight Mode 가 서버 호출을 막으므로 pages.dev 주소로 호출한다.
const RELAY_URL = process.env.SMTP_RELAY_URL || 'https://myjd4u.pages.dev/api/smtp-relay';

app.set('trust proxy', 1);
app.use(express.json({ limit: '30mb' }));
app.use(express.urlencoded({ extended: true, limit: '30mb' }));
app.use(session({
  secret: process.env.SESSION_SECRET || 'please-change-this-secret',
  resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 1000*60*60*8 }
}));

function newImap(creds) {
  return new ImapFlow({ host: IMAP_HOST, port: IMAP_PORT, secure: true,
    auth: { user: creds.email, pass: creds.password }, logger: false });
}
// ---- 로그인 유지: 서버가 재시작하거나 잠들어도 풀리지 않게 로그인 정보를 암호화(AES-256-GCM)한 쿠키로 보관 ----
// 키는 Render 환경변수 SESSION_SECRET(무작위 12자 이상, 길수록 안전)에서 만든다. 없거나 짧으면 로그인 유지 기능을 끈다.
const KEEP_COOKIE = 'mj_wm', KEEP_DAYS = 365; // 웹메일을 열 때마다 1년씩 다시 연장된다
const KEEP_KEY = (process.env.SESSION_SECRET || '').length >= 12 && process.env.SESSION_SECRET !== 'please-change-this-secret'
  ? crypto.createHash('sha256').update('webmail-keep:' + process.env.SESSION_SECRET).digest() : null;
if (!KEEP_KEY) console.log('SESSION_SECRET 이 없거나 짧아 로그인 유지 쿠키를 쓰지 않습니다.');
function sealCreds(c) {
  const iv = crypto.randomBytes(12), ci = crypto.createCipheriv('aes-256-gcm', KEEP_KEY, iv);
  const body = Buffer.concat([ci.update(JSON.stringify({ e: c.email, p: c.password, t: Date.now() }), 'utf8'), ci.final()]);
  return Buffer.concat([iv, ci.getAuthTag(), body]).toString('base64url');
}
function openCreds(tok) {
  try {
    const b = Buffer.from(String(tok), 'base64url');
    const de = crypto.createDecipheriv('aes-256-gcm', KEEP_KEY, b.subarray(0, 12));
    de.setAuthTag(b.subarray(12, 28));
    const o = JSON.parse(Buffer.concat([de.update(b.subarray(28)), de.final()]).toString('utf8'));
    if (!o.e || !o.p || Date.now() - o.t > KEEP_DAYS * 864e5) return null;
    return { email: o.e, password: o.p };
  } catch (_) { return null; }
}
function readCookie(req, name) {
  const m = (req.headers.cookie || '').split(/;\s*/).find(x => x.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}
const keepOpts = () => ({ httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', maxAge: KEEP_DAYS * 864e5, path: '/' });
function restore(req) {
  if (req.session && req.session.creds) return true;
  if (!KEEP_KEY) return false;
  const c = openCreds(readCookie(req, KEEP_COOKIE));
  if (c) { req.session.creds = c; return true; }
  return false;
}
// 저장된 로그인 정보가 더 이상 맞지 않으면(주소 변경·비밀번호 변경) 쿠키와 세션을 지우고 401 → 화면이 로그인 창으로 돌아간다.
function dropLogin(req, res) {
  res.clearCookie(KEEP_COOKIE, { path: '/' });
  if (req.session) req.session.creds = null;
}
function authFail(e, req, res) {
  if (!(e && (e.authenticationFailed || /AUTHENTICATIONFAILED|Invalid credentials|authentication failed/i.test(String(e.responseText || e.message))))) return false;
  dropLogin(req, res);
  res.status(401).json({ error: '로그인 정보가 바뀌었습니다. 다시 로그인해 주십시오.' });
  return true;
}
function requireAuth(req, res, next) {
  if (restore(req)) return next();
  return res.status(401).json({ error: '로그인이 필요합니다.' });
}
// 메일함 경로 찾기 (special-use \Sent / \Trash 우선)
async function resolveBox(client, which) {
  if (which === 'SENT') {
    try {
      const list = await client.list();
      const s = list.find(m => m.specialUse === '\\Sent') || list.find(m => /^sent/i.test(m.path));
      return s ? s.path : 'Sent';
    } catch (_) { return 'Sent'; }
  }
  if (which === 'TRASH') {
    try {
      const list = await client.list();
      const t = list.find(m => m.specialUse === '\\Trash')
        || list.find(m => /^(trash|deleted|휴지통)/i.test(m.path));
      return t ? t.path : 'Trash';
    } catch (_) { return 'Trash'; }
  }
  return 'INBOX';
}

app.post('/api/login', async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: '이메일과 앱 전용 비밀번호를 입력하세요.' });
  const client = newImap({ email, password });
  try {
    await client.connect(); await client.logout();
    req.session.creds = { email, password };
    if (KEEP_KEY) res.cookie(KEEP_COOKIE, sealCreds(req.session.creds), keepOpts());
    res.json({ ok: true, email });
  } catch (e) {
    res.status(401).json({ error: '로그인 실패. 앱 전용 비밀번호/IMAP 설정/플랜(Mail Lite 이상)을 확인하세요.' });
  }
});
app.get('/api/health', (req, res) => res.json({ ok: true, keepLogin: !!KEEP_KEY }));
app.post('/api/logout', (req, res) => { res.clearCookie(KEEP_COOKIE, { path: '/' }); req.session.destroy(() => res.json({ ok: true })); });
app.get('/api/me', (req, res) => {
  if (restore(req)) {
    if (KEEP_KEY) res.cookie(KEEP_COOKIE, sealCreds(req.session.creds), keepOpts()); // 열 때마다 유지 기간 연장
    return res.json({ email: req.session.creds.email });
  }
  res.status(401).json({ error: 'no session' });
});

// 목록 (받은/보낸)
app.get('/api/messages', requireAuth, async (req, res) => {
  const which = (req.query.box || 'INBOX').toUpperCase();
  const client = newImap(req.session.creds);
  try {
    await client.connect();
    const box = await resolveBox(client, which);
    const lock = await client.getMailboxLock(box);
    try {
      const total = client.mailbox.exists || 0;
      const out = [];
      if (total > 0) {
        const start = Math.max(1, total - 24);
        for await (const msg of client.fetch(`${start}:*`, { envelope: true, uid: true, flags: true })) {
          const from = msg.envelope.from && msg.envelope.from[0];
          const to = msg.envelope.to && msg.envelope.to[0];
          out.push({
            uid: msg.uid,
            fromName: from ? (from.name || from.address) : '',
            toName: to ? (to.name || to.address) : '',
            subject: msg.envelope.subject || '(제목 없음)',
            date: msg.envelope.date,
            seen: msg.flags ? msg.flags.has('\\Seen') : true
          });
        }
      }
      out.reverse();
      res.json({ box: which, total, messages: out });
    } finally { lock.release(); }
    await client.logout();
  } catch (e) { if (authFail(e, req, res)) return; res.status(500).json({ error: '목록을 불러오지 못했습니다: ' + e.message }); }
});

// 메일 읽기
app.get('/api/message/:uid', requireAuth, async (req, res) => {
  const which = (req.query.box || 'INBOX').toUpperCase();
  const client = newImap(req.session.creds);
  try {
    await client.connect();
    const box = await resolveBox(client, which);
    const lock = await client.getMailboxLock(box);
    try {
      const msg = await client.fetchOne(req.params.uid, { source: true, uid: true }, { uid: true });
      if (!msg) return res.status(404).json({ error: '메일을 찾을 수 없습니다.' });
      const parsed = await simpleParser(msg.source);
      if (which === 'INBOX') { try { await client.messageFlagsAdd(req.params.uid, ['\\Seen'], { uid: true }); } catch (_) {} }
      const atts = (parsed.attachments || [])
        .filter(a => !a.related)
        .map((a, i) => ({ idx: i, filename: a.filename || ('attachment-' + i), type: a.contentType, size: a.size }));
      res.json({
        uid: req.params.uid,
        from: parsed.from ? parsed.from.text : '',
        to: parsed.to ? parsed.to.text : '',
        subject: parsed.subject || '(제목 없음)',
        date: parsed.date,
        html: parsed.html || null,
        text: parsed.text || '',
        attachments: atts
      });
    } finally { lock.release(); }
    await client.logout();
  } catch (e) { if (authFail(e, req, res)) return; res.status(500).json({ error: '메일을 불러오지 못했습니다: ' + e.message }); }
});

// 첨부 다운로드
app.get('/api/attachment/:uid', requireAuth, async (req, res) => {
  const which = (req.query.box || 'INBOX').toUpperCase();
  const idx = parseInt(req.query.idx, 10) || 0;
  const client = newImap(req.session.creds);
  try {
    await client.connect();
    const box = await resolveBox(client, which);
    const lock = await client.getMailboxLock(box);
    try {
      const msg = await client.fetchOne(req.params.uid, { source: true, uid: true }, { uid: true });
      if (!msg) return res.status(404).end();
      const parsed = await simpleParser(msg.source);
      const list = (parsed.attachments || []).filter(a => !a.related);
      const att = list[idx];
      if (!att) return res.status(404).end();
      res.setHeader('Content-Type', att.contentType || 'application/octet-stream');
      res.setHeader('Content-Disposition',
        `attachment; filename*=UTF-8''${encodeURIComponent(att.filename || 'file')}`);
      res.send(att.content);
    } finally { lock.release(); }
    await client.logout();
  } catch (e) { if (authFail(e, req, res)) return; res.status(500).json({ error: e.message }); }
});

// 보내기 (첨부 포함)
app.post('/api/send', requireAuth, async (req, res) => {
  const { to, subject, text, attachments } = req.body || {};
  if (!to) return res.status(400).json({ error: '받는 사람을 입력하세요.' });
  const creds = req.session.creds;
  try {
    const mailAtt = (attachments || []).map(a => ({
      filename: a.filename,
      content: Buffer.from(a.dataBase64 || '', 'base64'),
      contentType: a.contentType || undefined
    }));
    // Render 무료 플랜은 SMTP 포트(465)를 막으므로, 완성된 메일(MIME)을 Cloudflare 중계로 넘겨 Zoho SMTP 로 보낸다.
    const mail = new MailComposer({ from: creds.email, to, subject: subject || '', text: text || '', attachments: mailAtt }).compile();
    const envelope = mail.getEnvelope();
    const raw = await mail.build();
    const r = await fetch(RELAY_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: creds.email, pass: creds.password, from: creds.email, to: envelope.to, raw: raw.toString('base64') })
    });
    const out = await r.json().catch(() => ({}));
    if (r.status === 401) { dropLogin(req, res); return res.status(401).json({ error: '로그인 정보가 바뀌었습니다. 다시 로그인해 주십시오.' }); }
    if (!r.ok) return res.status(502).json({ error: out.error || ('전송 실패 (중계 ' + r.status + ')') });
    res.json({ ok: true });
  } catch (e) { if (authFail(e, req, res)) return; res.status(500).json({ error: '전송 실패: ' + e.message }); }
});

// 삭제 → 휴지통으로 이동 (받은/보낸편지함에서). 휴지통에서 호출하면 영구 삭제.
app.post('/api/delete/:uid', requireAuth, async (req, res) => {
  const which = (req.query.box || 'INBOX').toUpperCase();
  const client = newImap(req.session.creds);
  try {
    await client.connect();
    const box = await resolveBox(client, which);
    const lock = await client.getMailboxLock(box);
    try {
      if (which === 'TRASH') {
        await client.messageDelete(req.params.uid, { uid: true }); // 영구 삭제
        res.json({ ok: true, purged: true });
      } else {
        const trash = await resolveBox(client, 'TRASH');
        await client.messageMove(req.params.uid, trash, { uid: true }); // 휴지통으로
        res.json({ ok: true, movedTo: trash });
      }
    } finally { lock.release(); }
    await client.logout();
  } catch (e) { if (authFail(e, req, res)) return; res.status(500).json({ error: '삭제하지 못했습니다: ' + e.message }); }
});

// 여러 통 삭제 → 휴지통으로 이동. 휴지통에서 호출하면 영구 삭제.
function uidSet(body) {
  const uids = (Array.isArray(body && body.uids) ? body.uids : []).map(u => String(u).trim()).filter(u => /^\d+$/.test(u));
  return uids.length && uids.length <= 500 ? uids.join(',') : null;
}
app.post('/api/delete-many', requireAuth, async (req, res) => {
  const which = String((req.body && req.body.box) || 'INBOX').toUpperCase();
  const set = uidSet(req.body);
  if (!set) return res.status(400).json({ error: '선택한 메일이 없습니다.' });
  const client = newImap(req.session.creds);
  try {
    await client.connect();
    const box = await resolveBox(client, which);
    const lock = await client.getMailboxLock(box);
    try {
      if (which === 'TRASH') await client.messageDelete(set, { uid: true });
      else await client.messageMove(set, await resolveBox(client, 'TRASH'), { uid: true });
    } finally { lock.release(); }
    await client.logout();
    res.json({ ok: true });
  } catch (e) { if (authFail(e, req, res)) return; res.status(500).json({ error: '삭제하지 못했습니다: ' + e.message }); }
});
// 여러 통 복원 (휴지통 → 받은편지함)
app.post('/api/restore-many', requireAuth, async (req, res) => {
  const set = uidSet(req.body);
  if (!set) return res.status(400).json({ error: '선택한 메일이 없습니다.' });
  const client = newImap(req.session.creds);
  try {
    await client.connect();
    const trash = await resolveBox(client, 'TRASH');
    const lock = await client.getMailboxLock(trash);
    try { await client.messageMove(set, 'INBOX', { uid: true }); } finally { lock.release(); }
    await client.logout();
    res.json({ ok: true });
  } catch (e) { if (authFail(e, req, res)) return; res.status(500).json({ error: '복원하지 못했습니다: ' + e.message }); }
});

// 휴지통 → 받은편지함으로 복원
app.post('/api/restore/:uid', requireAuth, async (req, res) => {
  const client = newImap(req.session.creds);
  try {
    await client.connect();
    const trash = await resolveBox(client, 'TRASH');
    const lock = await client.getMailboxLock(trash);
    try {
      await client.messageMove(req.params.uid, 'INBOX', { uid: true });
      res.json({ ok: true });
    } finally { lock.release(); }
    await client.logout();
  } catch (e) { if (authFail(e, req, res)) return; res.status(500).json({ error: '복원하지 못했습니다: ' + e.message }); }
});

// 휴지통 비우기 (전체 영구 삭제)
app.post('/api/empty-trash', requireAuth, async (req, res) => {
  const client = newImap(req.session.creds);
  try {
    await client.connect();
    const trash = await resolveBox(client, 'TRASH');
    const lock = await client.getMailboxLock(trash);
    try {
      const total = client.mailbox.exists || 0;
      if (total > 0) await client.messageDelete('1:*');
      res.json({ ok: true, removed: total });
    } finally { lock.release(); }
    await client.logout();
  } catch (e) { if (authFail(e, req, res)) return; res.status(500).json({ error: '휴지통을 비우지 못했습니다: ' + e.message }); }
});

app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'webmail.html')));
app.listen(PORT, () => console.log('webmail running on :' + PORT));
