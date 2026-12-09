const express = require('express');
const path = require('path');
const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname)));

const PORT = process.env.PORT || 3000;
const FIREBASE_DB_URL = (process.env.FIREBASE_DB_URL || '').replace(/\/$/, '');
const HOST_USERNAME = (process.env.TIKTOK_USERNAME || 'ngyndun').toLowerCase().replace('@', '');

const PET_SPECIES = ['cat', 'bunny', 'bear', 'puppy', 'panda', 'fox', 'duck', 'frog'];

let usersDB = {};
let onlineUsers = new Set();
let welcomedBackThisSession = new Set();
let recentEvents = [];
let eventCounter = 0;

// Cơ chế tăng cấp vô hạn: Lv1=100, Lv2=200, Lv3=400, Lv4=800, Lv5=1600...
function calcLevel(points) {
  const p = Number(points || 0);
  if (p < 100) return 0;
  return Math.floor(Math.log2(p / 100)) + 1;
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
    .filter(u => (u.points || 0) >= 1)
    .sort((a, b) => (b.points || 0) - (a.points || 0))
    .slice(0, 5)
    .map(u => u.id);
}

function normalizeKeyPart(val) {
  return String(val || '')
    .trim()
    .replace(/^@+/, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_.-]/g, '_')
    .replace(/^_+|_+$/g, '');
}

function ensureUser(rawId, nickname, avatar) {
  const rawIdStr = String(rawId || '').trim().replace(/^@+/, '');
  const rawNickStr = String(nickname || '').trim();
  const cleanNick = rawNickStr && !rawNickStr.includes('{') && !rawNickStr.includes('}')
    ? rawNickStr
    : '';

  const keyBase = normalizeKeyPart(rawIdStr) || normalizeKeyPart(cleanNick) || 'guest';
  const key = keyBase;
  const displayId = rawIdStr ? `@${rawIdStr}` : `@${key}`;
  const cleanAvatar = String(avatar || '').trim();
  const validAvatar = /^https?:\/\//i.test(cleanAvatar) && !cleanAvatar.includes('{') && !cleanAvatar.includes('}')
    ? cleanAvatar
    : '';

  if (!usersDB[key]) {
    usersDB[key] = {
      key,
      id: displayId,
      nickname: cleanNick || rawIdStr || 'Khách',
      avatar: validAvatar,
      points: 0,
      likeBuffer: 0,
      watchMinutes: 0,
      species: getSpeciesForUser(key),
      lastSeen: Date.now()
    };
  } else {
    if (cleanNick) {
      usersDB[key].nickname = cleanNick;
    } else if (!usersDB[key].nickname && rawIdStr) {
      usersDB[key].nickname = rawIdStr;
    }
    if (validAvatar) {
      usersDB[key].avatar = validAvatar;
    }
    usersDB[key].lastSeen = Date.now();
  }
  return usersDB[key];
}

// Kiểm tra nếu user nằm trong Top 5 quay lại phiên live và có hành động cộng điểm
function checkTop5WelcomeBackOnPointGain(user, pointsAdded) {
  if (pointsAdded <= 0) return;
  const top5 = getTop5Ids();
  const rankIdx = top5.indexOf(user.id);
  if (rankIdx !== -1 && !welcomedBackThisSession.has(user.key)) {
    welcomedBackThisSession.add(user.key);
    pushEvent({
      type: 'welcome_back',
      user: user.nickname,
      userId: user.id,
      avatar: user.avatar || '',
      level: calcLevel(user.points || 0),
      rank: rankIdx + 1
    });
  }
}

function checkRankPromotion(oldTop5) {
  const newTop5 = getTop5Ids();
  newTop5.forEach((id, idx) => {
    const oldIdx = oldTop5.indexOf(id);
    if (oldIdx === -1 || idx < oldIdx) {
      const user = Object.values(usersDB).find(u => u.id === id);
      if (user) {
        welcomedBackThisSession.add(user.key);
        pushEvent({
          type: 'rank_up',
          user: user.nickname,
          userId: user.id,
          avatar: user.avatar || '',
          level: calcLevel(user.points || 0),
          rank: idx + 1
        });
      }
    }
  });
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
      checkTop5WelcomeBackOnPointGain(u, 5);
      changed = true;
    }
  });

  if (changed) {
    checkRankPromotion(oldTop5);
    scheduleSaveFirebase();
  }
}, 60 * 1000);

app.all('/api/tikfinity', (req, res) => {
  const q = { ...req.query, ...req.body };
  const type = String(q.type || '').toLowerCase();
  let rawUser = String(q.uniqueId || q.user || '').trim();
  if (!rawUser || rawUser.includes('{') || rawUser.includes('}')) {
    rawUser = `sim_${type || 'event'}_${Date.now().toString().slice(-4)}`;
  }

  let nickname = String(q.nickname || '').trim();
  if (!nickname || nickname.includes('{') || nickname.includes('}')) {
    nickname = `Khach_${rawUser}`;
  }

  let avatar = String(q.avatar || q.profilePictureUrl || '').trim();
  if (!avatar || avatar.includes('{') || avatar.includes('}')) {
    avatar = '';
  }
  if (rawUser.toLowerCase().replace('@', '') === HOST_USERNAME) {
    return res.json({ ok: true, hostIgnored: true });
  }

  const oldTop5 = getTop5Ids();
  const user = ensureUser(rawUser, nickname, avatar);
  onlineUsers.add(user.key);

  if (type === 'join') {
    pushEvent({
      type: 'join',
      user: user.nickname,
      userId: user.id
    });
  } else if (type === 'chat') {
    let text = String(q.text || q.comment || '').trim();
if (!text || text.includes('{') || text.includes('}')) {
  text = 'Hello Live!';
}
    pushEvent({
      type: 'chat',
      user: user.nickname,
      userId: user.id,
      text
    });
  } else if (type === 'like') {
    const rawLike = Number(q.count || q.likeCount);
const count = Number.isFinite(rawLike) && rawLike > 0 ? Math.floor(rawLike) : 1;
    user.likeBuffer = (user.likeBuffer || 0) + count;
    let added = 0;
    if (user.likeBuffer >= 50) {
      const blocks = Math.floor(user.likeBuffer / 50);
      user.likeBuffer = user.likeBuffer % 50;
      added = blocks * 10;
      user.points = (user.points || 0) + added;
    }
    checkTop5WelcomeBackOnPointGain(user, added);
    pushEvent({
      type: 'like',
      user: user.nickname,
      userId: user.id,
      count
    });
  } else if (type === 'gift') {
    const coins = Math.max(1, Number(q.coins || q.diamondCount || 1));
    const giftName = String(q.gift || q.giftName || 'Quà tặng');
    const added = coins * 10;
    user.points = (user.points || 0) + added;
    checkTop5WelcomeBackOnPointGain(user, added);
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

const ALLOWED_THEMES = new Set(['theme-grass', 'theme-pitch', 'theme-street']);

let uiConfig = {
  bxhScale: 82,
  arenaTheme: 'theme-street'
};

function sanitizeUiConfig(input = {}) {
  const rawScale = Number(input.bxhScale);
  const bxhScale = Number.isFinite(rawScale)
    ? Math.min(130, Math.max(50, Math.round(rawScale)))
    : uiConfig.bxhScale;

  const arenaTheme = ALLOWED_THEMES.has(input.arenaTheme)
    ? input.arenaTheme
    : uiConfig.arenaTheme;

  const arenaHidden = typeof input.arenaHidden === 'boolean'
    ? input.arenaHidden
    : Boolean(uiConfig.arenaHidden);

  return { bxhScale, arenaTheme, arenaHidden };
}

app.post('/api/ui-config', (req, res) => {
  uiConfig = sanitizeUiConfig({
    ...uiConfig,
    ...req.body
  });
  res.json({ ok: true, uiConfig });
});

app.get('/api/state', (req, res) => {
  const since = Number(req.query.since || 0);
  const allUsers = Object.values(usersDB).map(u => ({
    ...u,
    level: calcLevel(u.points || 0),
    online: onlineUsers.has(u.key)
  }));

  allUsers.sort((a, b) => (b.points || 0) - (a.points || 0));
  const eligibleCount = allUsers.filter(u => (u.points || 0) >= 1).length;

  res.json({
    users: allUsers,
    eligibleCount,
    onlineCount: onlineUsers.size,
    events: recentEvents.filter(e => e.id > since),
    lastEventId: eventCounter,
    uiConfig
  });
});

// Phiên Live mới: reset trạng thái online & đánh dấu chào mừng lại cho phiên mới, giữ nguyên điểm
app.post('/api/new-session', (req, res) => {
  onlineUsers.clear();
  welcomedBackThisSession.clear();
  recentEvents = [];
  res.json({ ok: true });
});

app.post('/api/test-minute', (req, res) => {
  const oldTop5 = getTop5Ids();
  onlineUsers.forEach(key => {
    const u = usersDB[key];
    if (u) {
      u.watchMinutes = (u.watchMinutes || 0) + 1;
      u.points = (u.points || 0) + 5;
      checkTop5WelcomeBackOnPointGain(u, 5);
    }
  });
  checkRankPromotion(oldTop5);
  scheduleSaveFirebase();
  res.json({ ok: true });
});
// Xóa riêng các nick dùng để test (giữ nguyên khán giả thật)
app.post('/api/clear-test', (req, res) => {
  const testKeys = new Set(['be_meo_cute', 's_a', 'phanh', 'l_i', 'giang', 'fan_cung', 'test']);
  Object.keys(usersDB).forEach(key => {
    const u = usersDB[key];
    const isSimulated = !u.avatar || !u.avatar.startsWith('http') || testKeys.has(key);
    if (isSimulated) {
      delete usersDB[key];
      onlineUsers.delete(key);
      welcomedBackThisSession.delete(key);
    }
  });
  recentEvents = [];
  scheduleSaveFirebase();
  res.json({ ok: true });
});

// Reset toàn bộ dữ liệu (kèm cập nhật ngay lên Firebase)
app.post('/api/reset-all', async (req, res) => {
  usersDB = {};
  onlineUsers.clear();
  welcomedBackThisSession.clear();
  recentEvents = [];
  if (FIREBASE_DB_URL) {
    try {
      await fetch(`${FIREBASE_DB_URL}/livepet_users.json`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
    } catch (e) {}
  }
  res.json({ ok: true });
});

loadFromFirebase().then(() => {
  app.listen(PORT, () => {
    console.log(`🐾 @LIVEPET Server v1.1 đang chạy tại cổng ${PORT}`);
  });
});
