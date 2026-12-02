const http = require('http');
const fs = require('fs');
const path = require('path');
const tiktokConnector = require('tiktok-live-connector');
const TikTokLiveConnection = tiktokConnector.TikTokLiveConnection || tiktokConnector.WebcastPushConnection;
const SignConfig = tiktokConnector.SignConfig;
const WebSocket = require('ws');

// =========================================================================
// CẤU HÌNH CỦA BẠN (Tự động làm sạch dấu @ và khoảng trắng thừa)
// =========================================================================
const TIKTOK_USERNAME = (process.env.TIKTOK_USERNAME || 'ngyndun').replace(/^@+/, '').trim();
const EULER_SIGN_API_KEY = (process.env.EULER_SIGN_API_KEY || process.env.SIGN_API_KEY || '').trim();
if (EULER_SIGN_API_KEY && SignConfig) {
  SignConfig.apiKey = EULER_SIGN_API_KEY;
}
// Dán link Firebase Realtime Database của bạn vào đây (không có dấu / ở cuối)
// 'https://tiktok-pet-live-default-rtdb.asia-southeast1.firebasedatabase.app'
const FIREBASE_DB_URL = (process.env.FIREBASE_DB_URL || '').replace(/\/$/, '');

const PORT = process.env.PORT || 3000;

// Kho lưu trữ dữ liệu trên RAM + Đồng bộ lên Firebase Cloud
let viewerDb = new Map();

async function loadFromFirebase() {
  if (!FIREBASE_DB_URL) {
    console.log('⚠️ Chưa cấu hình FIREBASE_DB_URL: Dữ liệu sẽ lưu tạm trên RAM của Server.');
    return;
  }
  try {
    const res = await fetch(`${FIREBASE_DB_URL}/viewers.json`);
    const data = await res.json();
    if (data && typeof data === 'object') {
      viewerDb.clear();
      Object.values(data).forEach(v => {
        if (v && v.username) {
          v.isOnline = false; // Mặc định offline khi mới khởi động server
          viewerDb.set(v.username, v);
        }
      });
      console.log(`☁️ Đã tải ${viewerDb.size} fan cứng từ Firebase Cloud!`);
    }
  } catch (err) {
    console.error('❌ Lỗi tải dữ liệu từ Firebase:', err.message);
  }
}

let saveTimeout = null;
function scheduleSaveToFirebase() {
  if (!FIREBASE_DB_URL) return;
  if (saveTimeout) clearTimeout(saveTimeout);
  saveTimeout = setTimeout(async () => {
    try {
      const payload = {};
      viewerDb.forEach((v, k) => {
        const safeKey = k.replace(/[.#$\[\]\/]/g, '_');
        payload[safeKey] = v;
      });
      await fetch(`${FIREBASE_DB_URL}/viewers.json`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
    } catch (err) {
      console.error('❌ Lỗi lưu lên Firebase:', err.message);
    }
  }, 2000);
}

// Khởi tạo HTTP Server phục vụ giao diện index.html & API lấy dữ liệu đồng bộ
let isTikTokConnected = false;
let currentRoomId = null;
let lastTikTokError = '';

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('OK');
    return;
  }

  // =========================================================================
  // ENDPOINT NHẬN WEBHOOK MIỄN PHÍ 100% TỪ TIKFINITY (KHÔNG CẦN EULER PAID KEY)
  // Hỗ trợ cả URL query (?type=chat&user=...&text=...) và JSON body
  // =========================================================================
  if (req.url.startsWith('/api/tikfinity')) {
    const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        let data = {};
        if (body && body.trim().startsWith('{')) {
          data = JSON.parse(body);
        }
        const evType = (u.searchParams.get('type') || data.event || data.type || '').toLowerCase();
        const username = (u.searchParams.get('user') || data.nickname || data.uniqueId || data.username || '').trim();
        const avatar = (u.searchParams.get('avatar') || data.profilePictureUrl || data.avatar || '').trim();

        if (username) {
          isTikTokConnected = true;
          lastTikTokError = '';
          const v = getOrCreateViewer(username, avatar);
          v.isOnline = true;

          if (evType === 'chat' || evType === 'comment') {
            const text = u.searchParams.get('text') || data.comment || data.text || 'Hello!';
            v.commentsCount += 1;
            v.commentedInCurrentCycle = true;
            scheduleSaveToFirebase();
            broadcastToOverlays({ type: 'chat', username, text, avatar, tiktokConnected: true });
          } else if (evType === 'gift') {
            const coins = Math.max(1, Number(u.searchParams.get('coins') || data.diamondCount || data.coins || 1));
            const giftName = u.searchParams.get('gift') || data.giftName || 'Quà TikTok';
            v.qualifiedForLeaderboard = true;
            v.giftsCount += 1;
            v.totalPoints += coins * 10;
            scheduleSaveToFirebase();
            broadcastToOverlays({ type: 'gift', username, giftName, coins, avatar, tiktokConnected: true });
          } else {
            scheduleSaveToFirebase();
            broadcastToOverlays({ type: 'join', username, avatar, tiktokConnected: true });
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  if (req.url === '/api/event' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const ev = JSON.parse(body);
        if (ev && ev.type === 'tiktok_status') {
          isTikTokConnected = Boolean(ev.connected);
          if (isTikTokConnected) lastTikTokError = '';
          broadcastToOverlays(ev);
        } else if (ev && ev.username) {
          isTikTokConnected = true;
          lastTikTokError = '';
          const v = getOrCreateViewer(ev.username, ev.avatar || '');
          v.isOnline = true;
          if (ev.type === 'chat') {
            v.commentsCount += 1;
            v.commentedInCurrentCycle = true;
          } else if (ev.type === 'gift') {
            const coins = Math.max(1, Number(ev.coins) || 1);
            v.qualifiedForLeaderboard = true;
            v.giftsCount += 1;
            v.totalPoints += coins * 10;
          }
          scheduleSaveToFirebase();
          broadcastToOverlays(ev);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400);
        res.end('Invalid JSON');
      }
    });
    return;
  }

  // Proxy nhẹ hỗ trợ trình duyệt quán net lấy thông tin phòng Live TikTok bằng IP dân cư
  if (req.url.startsWith('/api/tiktok-web-room')) {
    const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const targetUser = (u.searchParams.get('user') || TIKTOK_USERNAME).replace(/^@+/, '').trim();
    fetch(`https://www.tiktok.com/api-live/user/room/?aid=1988&sourceType=54&uniqueId=${encodeURIComponent(targetUser)}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        'Referer': `https://www.tiktok.com/@${targetUser}/live`
      }
    })
      .then(r => r.text())
      .then(txt => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(txt);
      })
      .catch(err => {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
    return;
  }

  if (req.url === '/api/state') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      viewers: Array.from(viewerDb.values()),
      tiktokConnected: isTikTokConnected,
      roomId: currentRoomId,
      username: TIKTOK_USERNAME,
      lastError: lastTikTokError
    }));
    return;
  }

  if (req.url === '/api/reconnect' && req.method === 'POST') {
    connectToRoom(true);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.url === '/api/reset' && req.method === 'POST') {
    viewerDb.clear();
    scheduleSaveToFirebase();
    broadcastToOverlays({ type: 'sync_all', viewers: [] });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  const filePath = path.join(__dirname, 'index.html');
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(500);
      res.end('Khong tim thay file index.html');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(content);
  });
});

const wss = new WebSocket.Server({ server });

function broadcastToOverlays(payload) {
  const json = JSON.stringify(payload);
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(json);
    }
  });
}

// Khi có Overlay (TikTok Live Studio) mới mở kết nối -> gửi ngay toàn bộ dữ liệu từ Cloud xuống
wss.on('connection', ws => {
  // Đánh thức & ép thử kết nối phòng Live ngay lập tức mỗi khi mở web hoặc TikTok Live Studio
  if (!isTikTokConnected) {
    connectToRoom(true);
  }

  ws.send(JSON.stringify({
    type: 'sync_all',
    viewers: Array.from(viewerDb.values()),
    tiktokConnected: isTikTokConnected,
    username: TIKTOK_USERNAME,
    lastError: lastTikTokError
  }));

  // Nhận lệnh đồng bộ ngược lại từ bảng điều khiển (nếu có chỉnh sửa tay/reset)
  ws.on('message', msg => {
    try {
      const data = JSON.parse(msg);
      if (data.type === 'push_state' && Array.isArray(data.viewers)) {
        viewerDb.clear();
        data.viewers.forEach(v => {
          if (v && v.username) viewerDb.set(v.username, v);
        });
        scheduleSaveToFirebase();
        broadcastToOverlays({ type: 'sync_all', viewers: Array.from(viewerDb.values()) });
      }
    } catch (_) {}
  });
});

function getOrCreateViewer(username, avatar = '') {
  const clean = (username || 'Viewer_TikTok').trim();
  if (!viewerDb.has(clean)) {
    viewerDb.set(clean, {
      username: clean,
      avatar: avatar || '',
      totalPoints: 0,
      totalMinutesWatched: 0,
      qualifiedForLeaderboard: false,
      isOnline: true,
      currentCycleSeconds: 0,
      commentedInCurrentCycle: false,
      giftsCount: 0,
      commentsCount: 0
    });
  } else if (avatar) {
    viewerDb.get(clean).avatar = avatar;
  }
  return viewerDb.get(clean);
}

// Bộ đếm thời gian xem 5 phút chạy trực tiếp trên Server đám mây
setInterval(() => {
  let updated = false;
  viewerDb.forEach(v => {
    if (!v.isOnline) return;
    v.currentCycleSeconds += 1;
    if (v.currentCycleSeconds >= 300) {
      v.currentCycleSeconds -= 300;
      v.totalMinutesWatched += 5;
      v.qualifiedForLeaderboard = true;
      let earned = 5;
      if (v.commentedInCurrentCycle) earned += 5;
      v.totalPoints += earned;
      v.commentedInCurrentCycle = false;
      updated = true;
    }
  });
  if (updated) {
    scheduleSaveToFirebase();
    broadcastToOverlays({ type: 'sync_all', viewers: Array.from(viewerDb.values()) });
  }
}, 1000);

// Kết nối tự động 24/7 tới phòng Live TikTok của bạn
let tiktokLive = null;
let reconnectTimer = null;

function connectToRoom(force = false) {
  if (!TIKTOK_USERNAME || TIKTOK_USERNAME === 'username_tiktok_cua_ban') {
    console.log('⚠️ Vui lòng điền TIKTOK_USERNAME để kết nối phòng live!');
    return;
  }
  if (isTikTokConnected && !force) return;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  try {
    const connOptions = {
      processInitialData: false,
      enableExtendedGiftInfo: true,
      requestPollingIntervalMs: 2000,
      fetchRoomInfoOnConnect: true
    };
    if (EULER_SIGN_API_KEY) {
      connOptions.signApiKey = EULER_SIGN_API_KEY;
    }

    tiktokLive = new TikTokLiveConnection(TIKTOK_USERNAME, connOptions);

    tiktokLive.on('member', data => {
      const name = data.nickname || data.uniqueId;
      const avatar = data.profilePictureUrl || '';
      const v = getOrCreateViewer(name, avatar);
      v.isOnline = true;
      scheduleSaveToFirebase();
      broadcastToOverlays({ type: 'join', username: name, avatar });
    });

    tiktokLive.on('chat', data => {
      const name = data.nickname || data.uniqueId;
      const avatar = data.profilePictureUrl || '';
      const v = getOrCreateViewer(name, avatar);
      v.isOnline = true;
      v.commentsCount += 1;
      v.commentedInCurrentCycle = true;
      scheduleSaveToFirebase();
      broadcastToOverlays({ type: 'chat', username: name, text: data.comment, avatar });
    });

    tiktokLive.on('gift', data => {
      if (data.giftType === 1 && !data.repeatEnd) return;
      const name = data.nickname || data.uniqueId;
      const avatar = data.profilePictureUrl || '';
      const coins = (data.diamondCount || 1) * (data.repeatCount || 1);
      const v = getOrCreateViewer(name, avatar);
      v.isOnline = true;
      v.qualifiedForLeaderboard = true; // Tặng quà -> lên thẳng BXH & triệu hồi Pet ngay!
      v.giftsCount += 1;
      v.totalPoints += coins * 10;
      scheduleSaveToFirebase();
      broadcastToOverlays({ type: 'gift', username: name, giftName: data.giftName || 'Quà tặng', coins, avatar });
    });

    tiktokLive.on('streamEnd', () => {
      console.log('🛑 Phiên live kết thúc. Đánh dấu toàn bộ viewer Offline và lưu Cloud.');
      isTikTokConnected = false;
      currentRoomId = null;
      viewerDb.forEach(v => {
        v.isOnline = false;
        v.currentCycleSeconds = 0;
        v.commentedInCurrentCycle = false;
      });
      scheduleSaveToFirebase();
      broadcastToOverlays({
        type: 'sync_all',
        viewers: Array.from(viewerDb.values()),
        tiktokConnected: false,
        username: TIKTOK_USERNAME
      });
      reconnectTimer = setTimeout(() => connectToRoom(true), 10000);
    });

    tiktokLive.on('disconnected', () => {
      isTikTokConnected = false;
      broadcastToOverlays({ type: 'tiktok_status', connected: false, username: TIKTOK_USERNAME, error: lastTikTokError });
      reconnectTimer = setTimeout(() => connectToRoom(true), 8000);
    });

    tiktokLive.connect().then(state => {
      isTikTokConnected = true;
      currentRoomId = state.roomId;
      lastTikTokError = '';
      console.log(`✅ Đã kết nối phòng Live của @${TIKTOK_USERNAME} (Room ID: ${state.roomId})`);
      broadcastToOverlays({ type: 'tiktok_status', connected: true, username: TIKTOK_USERNAME });
    }).catch(err => {
      isTikTokConnected = false;
      const rawErr = err.message || String(err);
      lastTikTokError = `Chưa bắt được @${TIKTOK_USERNAME}: ${rawErr}`;
      console.log(`⏳ ${lastTikTokError}. Thử lại sau 6s...`);
      broadcastToOverlays({ type: 'tiktok_status', connected: false, username: TIKTOK_USERNAME, error: lastTikTokError });
      reconnectTimer = setTimeout(() => connectToRoom(true), 6000);
    });
  } catch (err) {
    isTikTokConnected = false;
    reconnectTimer = setTimeout(() => connectToRoom(true), 8000);
  }
}

// Chống ngủ đông tự động khi đang có người mở Overlay hoặc đang Live
setInterval(() => {
  const selfUrl = process.env.RENDER_EXTERNAL_URL;
  if (selfUrl && (wss.clients.size > 0 || isTikTokConnected)) {
    fetch(`${selfUrl}/health`).catch(() => {});
  }
}, 240000);

loadFromFirebase().then(() => {
  server.listen(PORT, () => {
    console.log(`🚀 Cloud Server đang chạy tại cổng ${PORT}`);
    connectToRoom(true);
  });
});
