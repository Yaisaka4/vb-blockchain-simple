// MỘT NODE CỦA MẠNG. Chạy: node server/node.js data/node1
// Thư mục data/node1 chứa config.json (tên, cổng, khóa, peer, genesis) và chain.json (bản sao chain).
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const bc = require('./chain');

// ---------- 1. Đọc cấu hình ----------
const dir = process.argv[2];
if (!dir) { console.log('Cách chạy: node server/node.js <thư mục node>, ví dụ data/node1'); process.exit(1); }
const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
const name = config.name || os.hostname(); // node chỉ đọc lấy tên máy làm tên
const chainFile = path.join(dir, 'chain.json');
const genesis = config.genesis;
const myKey = config.privateKey ? bc.publicKeyOf(config.privateKey) : null;

// ---------- 2. Trạng thái của node ----------
let chain = fs.existsSync(chainFile) ? JSON.parse(fs.readFileSync(chainFile, 'utf8')) : [genesis];
if (chain[0].hash !== genesis.hash) chain = [genesis]; // chain.json của lần cài trước → bỏ
let mempool = [];      // giao dịch đang chờ vào block
let status, state;     // kết quả kiểm tra chain + chỉ mục dựng lại từ chain
let invalidSince = null;

function refresh() {
  const r = bc.validateChain(chain, genesis);
  status = { valid: r.valid, error: r.error };
  state = r.state;
  invalidSince = r.valid ? null : invalidSince || Date.now();
}
function save() { fs.writeFileSync(chainFile, JSON.stringify(chain, null, 2)); }
refresh();
save();
const tip = () => chain[chain.length - 1];

// Ai đó sửa tay chain.json khi node đang chạy (kịch bản 5) → đọc lại và kiểm tra ngay
fs.watchFile(chainFile, { interval: 1000 }, () => {
  const text = fs.readFileSync(chainFile, 'utf8');
  if (text === JSON.stringify(chain, null, 2)) return; // chính node vừa ghi file
  try { chain = JSON.parse(text); } catch { return; } // đang lưu dở, lần sau đọc lại
  console.log('chain.json vừa bị sửa tay → kiểm tra lại chain');
  refresh();
});

// ---------- 3. Mempool và tạo block ----------

// Nhận giao dịch: thử áp lên "state + các giao dịch đang chờ", sai thì ném lỗi
function addTx(tx) {
  if (mempool.some((t) => t.signature === tx.signature)) return false;
  const s = structuredClone(state);
  for (const t of [...mempool, tx]) bc.applyTx(s, t, tip().index + 1);
  mempool.push(tx);
  return true;
}

// Bỏ khỏi mempool giao dịch đã vào chain hoặc không còn hợp lệ
function cleanMempool() {
  const inChain = new Set(chain.flatMap((b) => b.transactions.map((t) => t.signature)));
  const s = structuredClone(state);
  mempool = mempool.filter((tx) => {
    if (inChain.has(tx.signature)) return false;
    try { bc.applyTx(s, tx, tip().index + 1); return true; } catch { return false; }
  });
}

// Nhận block từ chính mình hoặc từ node khác; chỉ nối nếu đúng là block kế tiếp và hợp lệ
function receiveBlock(block) {
  if (block.index !== tip().index + 1) return false;
  const s = structuredClone(state);
  try { bc.applyBlock(s, block, tip()); } catch (e) { console.log('Từ chối block:', e.message); return false; }
  chain.push(block);
  state = s;
  cleanMempool();
  save();
  return true;
}

// Mỗi giây: nếu tới lượt mình (PoA), có giao dịch chờ và đã qua 5 giây từ block trước → tạo block
function tick() {
  if (config.readonly || !status.valid || !mempool.length) return;
  if (bc.turnOf(state, tip().index + 1) !== myKey) return;
  if (Date.now() - tip().timestamp < 5000) return;
  const block = bc.createBlock(tip(), mempool, config.privateKey);
  if (receiveBlock(block)) {
    console.log(`Tạo block #${block.index} (${block.transactions.length} giao dịch)`);
    broadcast('/blocks', block);
  }
}

// ---------- 4. Đồng bộ với các node khác qua HTTP ----------

function broadcast(urlPath, body) {
  for (const peer of config.peers) {
    fetch(peer + urlPath, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(2000) }).catch(() => {});
  }
}

// Mỗi 3 giây hỏi chain của từng peer: lấy chain dài nhất hợp lệ; chain mình bị sửa quá 6 giây thì lấy chain hợp lệ
// (chờ 6 giây để người xem demo kịp thấy màu đỏ)
async function sync() {
  for (const peer of config.peers) {
    try {
      const res = await fetch(peer + '/chain', { signal: AbortSignal.timeout(2000) });
      const other = await res.json();
      const healTime = invalidSince && Date.now() - invalidSince > 6000;
      if (other.chain.length > chain.length || (healTime && other.chain.length >= chain.length)) {
        if (bc.validateChain(other.chain, genesis).valid) {
          console.log(`Đồng bộ chain từ ${peer} (độ cao ${other.chain.length - 1})`);
          chain = other.chain;
          refresh();
          save();
        }
      }
      // nhận luôn giao dịch đang chờ của peer (phòng khi mình lỡ lúc mất mạng)
      for (const tx of other.mempool) { try { addTx(tx); } catch {} }
      cleanMempool();
      // Peer tụt lại hoặc hỏng → đẩy chain của mình cho nó. Cần cho node backup trên VPS:
      // nó ở ngoài Internet nên không tự gọi vào được mạng riêng của các trường để kéo chain về.
      if (status.valid && (other.chain.length < chain.length || !other.valid)) {
        fetch(peer + '/chain', { method: 'POST', body: JSON.stringify(chain), signal: AbortSignal.timeout(5000) }).catch(() => {});
      }
    } catch { /* peer đang tắt: bỏ qua */ }
  }
}

// Nhận chain do node khác đẩy tới: chỉ thay khi chain đó HỢP LỆ và dài hơn (hoặc chain của mình đang hỏng)
function receiveChain(other) {
  const healTime = invalidSince && Date.now() - invalidSince > 6000; // giống sync(): để người xem kịp thấy màu đỏ
  if (!Array.isArray(other) || !(other.length > chain.length || (healTime && other.length >= chain.length))) return false;
  if (!bc.validateChain(other, genesis).valid) return false;
  console.log(`Nhận chain được đẩy tới (độ cao ${other.length - 1})`);
  chain = other;
  refresh();
  cleanMempool();
  save();
  return true;
}

// ---------- 5. Các hàm phục vụ API ----------

function findCert(by, value) {
  const cert = Object.values(state.certs).find((c) => c[by] === value);
  if (cert) return { ...cert, status: cert.revoked ? 'revoked' : 'valid' };
  const pending = mempool.find((t) => t.type === 'ISSUE' && t[by] === value);
  if (pending) return { certId: pending.certId, status: 'pending' };
  return { [by]: value, status: 'not_found' };
}

function pdfHash(pdfBase64) {
  const buf = Buffer.from(pdfBase64 || '', 'base64');
  if (buf.subarray(0, 5).toString() !== '%PDF-') throw httpError(400, 'File tải lên không phải PDF');
  return bc.sha256(buf);
}

function httpError(code, message) { return Object.assign(new Error(message), { code }); }

function needKey(key, what) {
  if (config.readonly) throw httpError(403, 'Đây là node chỉ đọc, không cấp/thu hồi được');
  if (!key) throw httpError(403, `Node này không giữ ${what}`);
  return key;
}

// Tạo giao dịch tại node này rồi gửi cho các node khác
function submit(tx) {
  try { addTx(tx); } catch (e) { throw httpError(403, e.message); }
  broadcast('/tx', tx);
  return { ok: true, message: 'Đã nhận, chờ tới lượt trường tạo block (khoảng 5 giây)' };
}

// ---------- 5b. Xác thực tài khoản (JWT Access Token + Refresh Token Rotation) ----------
const jwtSecret = bc.sha256('vb-auth-jwt:' + (config.salt || '') + ':' + genesis.hash);
const revokedRefreshJtis = new Set();
const ACCESS_TTL_SEC = 15 * 60;       // 15 phút
const REFRESH_TTL_SEC = 7 * 24 * 3600; // 7 ngày
const DEFAULT_PASSWORD_HASH = bc.sha256('vb-pwd:' + 'Password@123');

function signJwt(payload, ttlSec) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ ...payload, jti: crypto.randomUUID(), iat: now, exp: now + ttlSec })).toString('base64url');
  const sig = crypto.createHmac('sha256', jwtSecret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function verifyJwt(token, expectedUse) {
  if (typeof token !== 'string') throw httpError(401, 'Thiếu mã xác thực JWT');
  const parts = token.split('.');
  if (parts.length !== 3) throw httpError(401, 'Định dạng JWT không hợp lệ');
  const [header, body, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', jwtSecret).update(`${header}.${body}`).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw httpError(401, 'Chữ ký JWT không hợp lệ');
  }
  let payload;
  try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); }
  catch { throw httpError(401, 'Nội dung JWT bị hỏng'); }
  if (!payload.exp || payload.exp <= Math.floor(Date.now() / 1000)) {
    throw httpError(401, expectedUse === 'refresh' ? 'Refresh Token đã hết hạn, vui lòng đăng nhập lại' : 'Access Token đã hết hạn');
  }
  if (expectedUse && payload.tokenUse !== expectedUse) {
    throw httpError(401, 'Loại token không hợp lệ');
  }
  return payload;
}

function resolveAccount(rawUsername) {
  const uname = String(rawUsername || '').trim().toLowerCase();
  const validators = genesis.transactions[0].validators || [];
  const fixed = {
    'bo.gddt': { id: 'usr-ministry', username: 'bo.gddt', role: 'ministry', displayName: 'Bộ Giáo dục và Đào tạo', subtitle: 'Cơ quan Quản lý Nhà nước · Khóa Admin' },
    'admin': { id: 'usr-ministry', username: 'bo.gddt', role: 'ministry', displayName: 'Bộ Giáo dục và Đào tạo', subtitle: 'Cơ quan Quản lý Nhà nước · Khóa Admin' },
    'daihoc.a': { id: 'usr-school-0', username: 'daihoc.a', role: 'university', schoolIndex: 0, displayName: validators[0]?.name || 'Đại học A', subtitle: 'Hội đồng Cấp phát Văn bằng · Node 1' },
    'daihoc.b': { id: 'usr-school-1', username: 'daihoc.b', role: 'university', schoolIndex: 1, displayName: validators[1]?.name || 'Đại học B', subtitle: 'Hội đồng Cấp phát Văn bằng · Node 2' },
    'daihoc.c': { id: 'usr-school-2', username: 'daihoc.c', role: 'university', schoolIndex: 2, displayName: validators[2]?.name || 'Đại học C', subtitle: 'Hội đồng Cấp phát Văn bằng · Node 3' },
    'sv001': { id: 'usr-sv001', username: 'sv001', role: 'student', studentId: 'SV001', displayName: 'Nguyễn Văn An', subtitle: 'Sinh viên · Mã SV: SV001' },
    'sv002': { id: 'usr-sv002', username: 'sv002', role: 'student', studentId: 'SV002', displayName: 'Trần Thị Bình', subtitle: 'Sinh viên · Mã SV: SV002' },
  };
  if (fixed[uname]) return fixed[uname];
  if (/^sv[a-z0-9_-]{2,20}$/i.test(uname)) {
    const code = uname.toUpperCase();
    return { id: 'usr-' + uname, username: uname, role: 'student', studentId: code, displayName: 'Sinh viên ' + code, subtitle: 'Sinh viên · Mã SV: ' + code };
  }
  return null;
}

function issueTokenPair(user, accessTtl = ACCESS_TTL_SEC) {
  const accessToken = signJwt({ sub: user.id, tokenUse: 'access', user }, accessTtl);
  const refreshToken = signJwt({ sub: user.id, tokenUse: 'refresh', user }, REFRESH_TTL_SEC);
  return { accessToken, refreshToken, tokenType: 'Bearer', expiresIn: accessTtl, refreshExpiresIn: REFRESH_TTL_SEC, user };
}

function bearerToken(req) {
  const header = (req && req.headers && req.headers.authorization) || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) throw httpError(401, 'Thiếu header Authorization Bearer');
  return match[1].trim();
}

// Chỉ đúng vai trò mới được ký bằng khóa của node; tài khoản trường chỉ dùng được node của chính trường đó
const mySchool = genesis.transactions[0].validators.findIndex((v) => v.publicKey === myKey);
function requireRole(req, role) {
  const { user } = verifyJwt(bearerToken(req), 'access');
  if (user.role !== role || (role === 'university' && user.schoolIndex !== mySchool)) {
    throw httpError(403, 'Tài khoản này không có quyền thực hiện thao tác trên node ' + name);
  }
}

// Bảng định tuyến: [phương thức, đường dẫn (regex), hàm xử lý(body, tham số trong URL)]
const routes = [
  ['POST', /^\/auth\/login$/, (b) => {
    const user = resolveAccount(b.username);
    const pwdHash = bc.sha256('vb-pwd:' + String(b.password || ''));
    const a = Buffer.from(pwdHash);
    const e = Buffer.from(DEFAULT_PASSWORD_HASH);
    if (!user || a.length !== e.length || !crypto.timingSafeEqual(a, e)) {
      throw httpError(401, 'Tên đăng nhập hoặc mật khẩu không chính xác');
    }
    const ttl = b.shortLived ? 20 : ACCESS_TTL_SEC;
    return issueTokenPair(user, ttl);
  }],
  ['POST', /^\/auth\/refresh$/, (b) => {
    const payload = verifyJwt(b.refreshToken, 'refresh');
    if (revokedRefreshJtis.has(payload.jti)) {
      throw httpError(401, 'Refresh Token đã được sử dụng hoặc bị thu hồi');
    }
    revokedRefreshJtis.add(payload.jti);
    const ttl = b.shortLived ? 20 : ACCESS_TTL_SEC;
    return issueTokenPair(payload.user, ttl);
  }],
  ['GET', /^\/auth\/me$/, (b, req) => {
    const payload = verifyJwt(bearerToken(req), 'access');
    return { user: payload.user, issuedAt: payload.iat * 1000, expiresAt: payload.exp * 1000 };
  }],
  ['POST', /^\/auth\/logout$/, (b) => {
    if (b.refreshToken) {
      try {
        const payload = verifyJwt(b.refreshToken, 'refresh');
        revokedRefreshJtis.add(payload.jti);
      } catch { /* token đã hết hạn thì bỏ qua */ }
    }
    return { ok: true, message: 'Đã đăng xuất thành công' };
  }],
  ['GET', /^\/info$/, () => ({ name, readonly: !!config.readonly, height: tip().index, ...status,
    isIssuer: !!state.issuers[myKey], hasAdminKey: !!config.adminKey })],
  ['GET', /^\/chain$/, () => ({ name, readonly: !!config.readonly, height: tip().index, ...status, chain, mempool })],
  ['POST', /^\/tx$/, (tx) => ({ ok: addTx(tx) })],
  ['POST', /^\/blocks$/, (block) => ({ ok: receiveBlock(block) })],
  ['POST', /^\/chain$/, (other) => ({ ok: receiveChain(other) })],
  ['POST', /^\/certificates$/, (b, req) => {
    requireRole(req, 'university');
    if (!b.certId || !b.studentId) throw httpError(400, 'Cần mã văn bằng và mã sinh viên');
    const key = needKey(config.privateKey, 'khóa của trường');
    return submit(bc.signTx({ type: 'ISSUE', certId: b.certId.trim(), docHash: pdfHash(b.pdfBase64),
      studentRef: bc.sha256(b.studentId.trim() + config.salt), issuer: myKey, issuedAt: Date.now() }, key));
  }],
  // Yêu cầu thu hồi: file bằng chứng lưu NGOÀI chain, tại máy của trường gửi yêu cầu; chain chỉ giữ hash của file
  ['POST', /^\/certificates\/([^/]+)\/revoke$/, (b, id, req) => {
    requireRole(req, 'university');
    if (!b.reason) throw httpError(400, 'Cần nhập lý do thu hồi');
    if (!b.evidenceBase64) throw httpError(400, 'Cần tải lên file bằng chứng (PDF hoặc ảnh)');
    const key = needKey(config.privateKey, 'khóa của trường');
    const file = Buffer.from(b.evidenceBase64, 'base64');
    const evidenceHash = bc.sha256(file);
    const r = submit(bc.signTx({ type: 'REVOKE_REQUEST', certId: id, reason: b.reason, evidenceHash,
      evidenceName: String(b.evidenceName || 'bang-chung').slice(0, 100), issuer: myKey, requestedAt: Date.now() }, key));
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, evidenceHash), file);
    return { ...r, message: 'Đã gửi yêu cầu thu hồi, chờ các trường khác xem bằng chứng và chấp nhận' };
  }],
  // Trường khác chấp nhận yêu cầu thu hồi (ký bằng khóa của chính trường đó)
  ['POST', /^\/certificates\/([^/]+)\/approve-revoke$/, (b, id, req) => {
    requireRole(req, 'university');
    const key = needKey(config.privateKey, 'khóa của trường');
    const r = submit(bc.signTx({ type: 'REVOKE_APPROVE', certId: id, issuer: myKey, approvedAt: Date.now() }, key));
    return { ...r, message: 'Đã chấp nhận yêu cầu thu hồi ' + id };
  }],
  // Các yêu cầu thu hồi đang chờ duyệt (số thứ tự trường = vị trí trong genesis, để giao diện biết hỏi máy nào lấy bằng chứng)
  ['GET', /^\/revoke-requests$/, () => Object.values(state.certs).filter((c) => c.revokeRequest && !c.revoked).map((c) => ({
    certId: c.certId, issuerName: c.issuerName, ...c.revokeRequest,
    requester: state.validators.indexOf(c.revokeRequest.requester),
    approvals: c.revokeRequest.approvals.map((k) => state.validators.indexOf(k)),
    needed: Math.floor(state.validators.length / 2) + 1,
  }))],
  ['POST', /^\/verify$/, (b) => findCert('docHash', pdfHash(b.pdfBase64))],
  ['GET', /^\/certificates\/([^/]+)$/, (b, id) => findCert('certId', id)],
  ['GET', /^\/students\/([^/]+)\/certificates$/, (b, sv) => {
    const ref = bc.sha256(sv.trim() + config.salt);
    return Object.values(state.certs).filter((c) => c.studentRef === ref).map((c) => findCert('certId', c.certId));
  }],
  ['GET', /^\/issuers$/, () => ({ issuers: state.issuers, schools: genesis.transactions[0].validators })],
  ['POST', /^\/issuers$/, (b, req) => {
    requireRole(req, 'ministry');
    return submit(bc.signTx({ type: 'ADD_ISSUER', publicKey: b.publicKey, name: b.name, timestamp: Date.now() },
      needKey(config.adminKey, 'khóa Admin — chỉ node 1 (máy của Bộ GD&ĐT) cấp/gỡ quyền được')));
  }],
  ['DELETE', /^\/issuers\/([^/]+)$/, (b, key, req) => {
    requireRole(req, 'ministry');
    return submit(bc.signTx({ type: 'REMOVE_ISSUER', publicKey: key, timestamp: Date.now() },
      needKey(config.adminKey, 'khóa Admin — chỉ node 1 (máy của Bộ GD&ĐT) cấp/gỡ quyền được')));
  }],
  // Giả lập tấn công cho tools/check.js: sửa dữ liệu block cuối ngay trong file chain.json của node này
  // (khi demo thì sửa tay file chain.json — giao diện không có nút này)
  ['POST', /^\/debug\/tamper$/, (b, req) => {
    if (config.noDebug) throw httpError(403, 'Node này tắt chức năng giả lập tấn công'); // node trên Internet
    if (verifyJwt(bearerToken(req), 'access').user.role === 'student') throw httpError(403, 'Sinh viên không dùng được chức năng này');
    if (chain.length < 2) throw httpError(400, 'Chưa có block nào ngoài genesis để sửa');
    const tx = tip().transactions[0];
    tx.docHash = bc.sha256('bằng giả ' + Date.now());
    save();
    refresh();
    return { ok: true, ...status };
  }],
];

// File bằng chứng thu hồi: lưu theo hash, trả về nguyên file (PDF/ảnh) để các trường khác mở xem
const evidenceDir = path.join(dir, 'evidence');
function serveEvidence(hash, res) {
  const file = path.join(evidenceDir, hash);
  if (!fs.existsSync(file)) {
    res.writeHead(404);
    return res.end('Không có file bằng chứng này trên máy này');
  }
  const req = Object.values(state.certs).map((c) => c.revokeRequest || c.revoked).find((r) => r && r.evidenceHash === hash);
  const name = (req && req.evidenceName) || '';
  const ext = path.extname(name).toLowerCase();
  const type = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' }[ext] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': type });
  fs.createReadStream(file).pipe(res);
}

// Phục vụ giao diện: bản build React ở web/dist (sau `npm run build`), config.js và samples/ ở web/
const webDir = path.join(__dirname, '..', 'web');
const distDir = path.join(webDir, 'dist');
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.pdf': 'application/pdf',
  '.png': 'image/png', '.svg': 'image/svg+xml' };
const isFile = (f) => fs.existsSync(f) && fs.statSync(f).isFile();
function serveWeb(url, res) {
  const rel = path.normalize(url === '/' ? '/index.html' : url);
  let file = [distDir, webDir].map((d) => path.join(d, rel)).find((f) => f.startsWith(webDir) && isFile(f));
  // Trang của React (/verify, /student...) không có file riêng: trả index.html để React tự định tuyến
  if (!file && !path.extname(rel) && isFile(path.join(distDir, 'index.html'))) file = path.join(distDir, 'index.html');
  if (!file) {
    res.writeHead(404);
    return res.end('Not found');
  }
  res.writeHead(200, { 'Content-Type': (types[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8' });
  fs.createReadStream(file).pipe(res);
}

// ---------- 6. HTTP server ----------
const server = http.createServer(async (req, res) => {
  // Cho phép trang web ở địa chỉ khác gọi API (CORS)
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.end();

  let code = 200, result;
  try {
    const url = new URL(req.url, 'http://x').pathname.replace(/^\/(api|n\d+|r\d+)(?=\/)/, '');
    const route = routes.find(([m, re]) => m === req.method && re.test(url));
    const evidence = url.match(/^\/evidence\/([0-9a-f]{64})$/);
    if (evidence && req.method === 'GET') return serveEvidence(evidence[1], res);
    if (!route && req.method === 'GET') return serveWeb(url, res);
    if (!route) throw httpError(404, 'Không có đường dẫn ' + req.method + ' ' + url);
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 15e6) throw httpError(413, 'File quá lớn');
    }
    const params = url.match(route[1]).slice(1).map(decodeURIComponent);
    result = route[2](raw ? JSON.parse(raw) : {}, ...params, req);
  } catch (e) {
    code = e.code || 500;
    result = { error: e.message };
  }
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(result));
});

server.listen(config.port, config.host, () => { // host bỏ trống = nghe mọi địa chỉ
  console.log(`${name} chạy ở cổng ${config.port} | ${config.readonly ? 'node chỉ đọc' : 'node trường'} | độ cao ${tip().index} | chain ${status.valid ? 'hợp lệ' : 'KHÔNG hợp lệ: ' + status.error}`);
});
setInterval(tick, 1000);
setInterval(sync, 3000);
