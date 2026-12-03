const express = require('express');
const path = require('path');
const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname)));

const PORT = process.env.PORT || 3000;
const FIREBASE_DB_URL = (process.env.FIREBASE_DB_URL || '').replace(/\/$/, '');
const HOST_USERNAME = (process.env.TIKTOK_USERNAME || 'ngyndun').toLowerCase().replace('@', '');

// Danh sách loài thú cưng chibi phong cách Mochi
const PET_SPECIES = ['cat', 'bunny', 'bear', 'puppy', 'panda', 'fox', 'duck', 'frog'];

// Kho lưu trữ dữ liệu user trong RAM (đồng bộ 2 chiều với Firebase)
let usersDB = {};
let onlineUsers = new Set();
let recentEvents = [];
let eventCounter = 0;

function calcLevel(points) {
  if (points >= 1600) return 5;
  if (points >= 800) return 4;
  if (points >= 400) return 3;
  if (points >= 200) return 2;
  if (points >= 100) return 1;
  return 0;
}

function getSpeciesForUser(id) {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }
  return PET_SPECIES[hash % PET_SPECIES.length];
}

function pushEvent(evt) {
  eventCounter++;
  recentEvents.push({ id: eventCounter, time: Date.now(), ...evt });
  if (recentEvents.length > 60) recentEvents.shift();
}

// Tải dữ liệu vĩnh viễn từ Firebase khi khởi động server
async function loadFromFirebase() {
  if (!FIREBASE_DB_URL) return;
  try {
    const res = await fetch(`${FIREBASE_DB_URL}/livepet_users.json`);
    const data = await res.json();
    if (data && typeof data === 'object') {
      usersDB = data;
      console.log(`✅ Đã tải ${Object.keys(usersDB).length} user từ Firebase.`);
    }
  } catch (err) {
    console.error('⚠️ Lỗi tải Firebase:', err.message);
  }
}

// Lưu dữ liệu user lên Firebase (không làm mất điểm giữa các phiên live)
let saveTimeout = null;
function scheduleSaveFirebase() {
  if (!FIREBASE_DB_URL) return;
  if (saveTimeout) clearTimeout(saveTimeout);
  saveTimeout = setTimeout(async () => {
    try {
      await fetch(`${FIREBASE_DB_URL}/livepet_users.json`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(usersDB)
      });
    } catch (err) {
      console.error('⚠️ Lỗi lưu Firebase:', err.message);
    }
  }, 2000);
}

function getTop5Ids() {
  return Object.values(usersDB)
    .filter(u => (u.points || 0) > 0)
    .sort((a, b) => (b.points || 0) - (a.points || 0))
    .slice(0, 5)
    .map(u => u.id);
}

function ensureUser(rawId, nickname, avatar) {
  const cleanId = String(rawId || nickname || 'guest').trim();
  const key = cleanId.toLowerCase().replace(/[^a-z0-9_.-]/g, '_');
  if (!usersDB[key]) {
    usersDB[key] = {
      key,
      id: cleanId.startsWith('@') ? cleanId : `@${cleanId}`,
      nickname: nickname || cleanId,
      avatar: avatar || '',
      points: 0,
      likeBuffer: 0,
      watchMinutes: 0,
      species: getSpeciesForUser(key),
      lastSeen: Date.now()
    };
  } else {
    if (nickname && !nickname.includes('{')) usersDB[key].nickname = nickname;
    if (avatar && avatar.startsWith('http')) usersDB[key].avatar = avatar;
    usersDB[key].lastSeen = Date.now();
  }
  return usersDB[key];
}

// Cộng 5 điểm mỗi phút cho người đang xem trong phiên live
setInterval(() => {
  if (onlineUsers.size === 0) return;
  const oldTop5 = getTop5Ids();
  let changed = false;

  onlineUsers.forEach(key => {
    const u = usersDB[key];
    if (u) {
      u.watchMinutes = (u.watchMinutes || 0) + 1;
      u.points = Math.round(((u.points || 0) + 5) * 10) / 10;
      changed = true;
    }
  });

  if (changed) {
    checkRankPromotion(oldTop5);
    scheduleSaveFirebase();
  }
}, 60 * 1000);

function checkRankPromotion(oldTop5) {
  const newTop5 = getTop5Ids();
  newTop5.forEach((id, idx) => {
    const oldIdx = oldTop5.indexOf(id);
    if (oldIdx === -1 || idx < oldIdx) {
      const user = Object.values(usersDB).find(u => u.id === id);
      if (user) {
        pushEvent({
          type: 'rank_up',
          user: user.nickname,
          userId: user.id,
          rank: idx + 1
        });
      }
    }
  });
}

// Endpoint nhận Webhook từ TikFinity (hỗ trợ cả GET và POST)
app.all('/api/tikfinity', (req, res) => {
  const q = { ...req.query, ...req.body };
  const type = String(q.type || '').toLowerCase();
  const rawUser = String(q.uniqueId || q.user || '').trim();
  const nickname = String(q.nickname || rawUser || 'Khán giả').trim();
  const avatar = String(q.avatar || q.profilePictureUrl || '').trim();

  if (!rawUser || rawUser.includes('{')) {
    return res.json({ ok: true, ignored: true });
  }

  // Bỏ qua chủ phòng để nhường BXH cho khán giả
  if (rawUser.toLowerCase().replace('@', '') === HOST_USERNAME) {
    return res.json({ ok: true, hostIgnored: true });
  }

  const oldTop5 = getTop5Ids();
  const user = ensureUser(rawUser, nickname, avatar);
  onlineUsers.add(user.key);

  if (type === 'join') {
    const isTop5 = oldTop5.includes(user.id);
    pushEvent({
      type: 'join',
      user: user.nickname,
      userId: user.id,
      isTop5
    });
  } else if (type === 'chat') {
    const text = String(q.text || q.comment || '').trim();
    pushEvent({
      type: 'chat',
      user: user.nickname,
      userId: user.id,
      text
    });
  } else if (type === 'like') {
    // 50 tim = 10 điểm => 1 tim = 0.2 điểm
    const count = Math.max(1, Number(q.count || q.likeCount || 1));
    user.likeBuffer = (user.likeBuffer || 0) + count;
    if (user.likeBuffer >= 50) {
      const blocks = Math.floor(user.likeBuffer / 50);
      user.likeBuffer = user.likeBuffer % 50;
      user.points = (user.points || 0) + blocks * 10;
    }
    pushEvent({
      type: 'like',
      user: user.nickname,
      userId: user.id,
      count
    });
  } else if (type === 'gift') {
    // Gift = giá trị gift (xu) x 10
    const coins = Math.max(1, Number(q.coins || q.diamondCount || 1));
    const giftName = String(q.gift || q.giftName || 'Quà tặng');
    const added = coins * 10;
    user.points = (user.points || 0) + added;
    pushEvent({
      type: 'gift',
      user: user.nickname,
      userId: user.id,
      giftName,
      coins,
      added
    });
  }

  checkRankPromotion(oldTop5);
  scheduleSaveFirebase();
  res.json({ ok: true, user });
});

// API trả trạng thái cho giao diện @LIVEPET
app.get('/api/state', (req, res) => {
  const since = Number(req.query.since || 0);
  const allUsers = Object.values(usersDB).map(u => ({
    ...u,
    level: calcLevel(u.points || 0),
    online: onlineUsers.has(u.key)
  }));

  allUsers.sort((a, b) => (b.points || 0) - (a.points || 0));

  res.json({
    users: allUsers,
    events: recentEvents.filter(e => e.id > since),
    lastEventId: eventCounter
  });
});

// Reset danh sách online khi bắt đầu phiên live mới (GIỮ NGUYÊN ĐIỂM TÍCH LŨY)
app.post('/api/new-session', (req, res) => {
  onlineUsers.clear();
  recentEvents = [];
  res.json({ ok: true });
});

// Tua nhanh 1 phút test (cộng 5 điểm cho người đang online)
app.post('/api/test-minute', (req, res) => {
  const oldTop5 = getTop5Ids();
  onlineUsers.forEach(key => {
    if (usersDB[key]) {
      usersDB[key].watchMinutes = (usersDB[key].watchMinutes || 0) + 1;
      usersDB[key].points = (usersDB[key].points || 0) + 5;
    }
  });
  checkRankPromotion(oldTop5);
  scheduleSaveFirebase();
  res.json({ ok: true });
});

loadFromFirebase().then(() => {
  app.listen(PORT, () => {
    console.log(`🐾 @LIVEPET Server đang chạy tại cổng ${PORT}`);
  });
});
