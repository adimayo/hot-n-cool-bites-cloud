const express = require('express');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'hnc.db');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true });

app.use(express.json({ limit: '15mb' }));
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
const staticDir = fs.existsSync(path.join(__dirname, '..', 'www'))
  ? path.join(__dirname, '..', 'www')
  : (fs.existsSync(path.join(__dirname, 'www'))
      ? path.join(__dirname, 'www')
      : path.join(__dirname, 'public'));
app.use(express.static(staticDir));

// ═══════════════════════════════════════
// DATABASE SETUP (SQLite WAL)
// ═══════════════════════════════════════
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS stalls (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    location TEXT DEFAULT '',
    active INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('owner', 'staff')),
    pin_hash TEXT NOT NULL,
    stall_id TEXT,
    active INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (stall_id) REFERENCES stalls(id)
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS stall_data (
    stall_id TEXT NOT NULL,
    data_key TEXT NOT NULL,
    data_json TEXT NOT NULL,
    updated_at TEXT DEFAULT (datetime('now')),
    updated_by TEXT,
    PRIMARY KEY (stall_id, data_key),
    FOREIGN KEY (stall_id) REFERENCES stalls(id)
  );

  CREATE TABLE IF NOT EXISTS activity_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    stall_id TEXT,
    user_id TEXT,
    user_name TEXT,
    action TEXT NOT NULL,
    details TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now'))
  );
`);

function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pin), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPin(pin, stored) {
  const parts = String(stored).split(':');
  if (parts.length !== 2) return false;
  const [salt, hash] = parts;
  const derived = crypto.scryptSync(String(pin), salt, 64);
  const expected = Buffer.from(hash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

// Seed initial stalls & users if empty
const userCount = db.prepare('SELECT COUNT(*) as c FROM users').get().c;
if (userCount === 0) {
  const insertStall = db.prepare('INSERT INTO stalls (id, name, location) VALUES (?, ?, ?)');
  insertStall.run('stall_1', 'Stall 1 - Adda Plot', 'Adda Plot');
  insertStall.run('stall_2', 'Stall 2 - Branch 2', 'Branch 2');

  const insertUser = db.prepare(
    'INSERT INTO users (id, username, name, role, pin_hash, stall_id, active) VALUES (?, ?, ?, ?, ?, ?, 1)'
  );
  insertUser.run('owner_1', 'admin', 'Owner (Admin)', 'owner', hashPin('1234'), null);
  insertUser.run('staff_1', 'staff1', 'Staff Stall 1', 'staff', hashPin('1111'), 'stall_1');
  insertUser.run('staff_2', 'staff2', 'Staff Stall 2', 'staff', hashPin('2222'), 'stall_2');
}

const VALID_KEYS = new Set([
  'stocks',
  'txns',
  'expenses',
  'audits',
  'bills',
  'stockCorrections',
  'cashWallet',
  'rawPurchases',
  'rawItems'
]);

const DEFAULT_RAW_ITEMS = [
  'Sugar','Maida','Oil','Petrol','Bike Repair','Corn Flour','Sauce',
  'Chicken Sausages','Cheese','Eggs','Salt','Mint','Spirit',
  'Water Bottle','Pine Apple','Condense Milk','Black Pepper',
  'Cheese Powder','Sweet Corn','Butter','Lemon Juice','Tatri',
  'Straw Gola','Suppons','Glass','Tissue','Milk','Chat Masala',
  'Ketchup','Chili Sauce','Mayo','Mustard Sauce','Food Color',
  'Vanilla Essence','Strawberry Essence','Mango Essence',
  'Rose Syrup','Lemon Syrup','Mint Syrup','Crushed Ice','Ice Block',
  'Sticks','Skewers','Napkins','Gloves','Plastic Bags',
  'Corn Dog Box','Sweet Corn Cup','Popcorn Box',
  'Gas Cylinder','Electricity','Labour','Rent','Miscellaneous'
];

function getDefaultData() {
  return {
    stocks: {},
    txns: [],
    expenses: [],
    audits: [],
    bills: [],
    stockCorrections: [],
    cashWallet: { balance: 0, log: [] },
    rawPurchases: [],
    rawItems: DEFAULT_RAW_ITEMS
  };
}

function logActivity(stallId, user, action, details = '') {
  try {
    db.prepare(
      'INSERT INTO activity_log (stall_id, user_id, user_name, action, details) VALUES (?, ?, ?, ?, ?)'
    ).run(stallId || null, user ? user.id : null, user ? user.name : 'System', action, details);
  } catch (e) {
    console.error('Activity log error:', e.message);
  }
}

// Daily automatic file backup (throttled per stall/day)
function writeDailyAutoBackup(stallId) {
  try {
    const day = new Date().toISOString().slice(0, 10);
    const file = path.join(BACKUP_DIR, `auto_${stallId}_${day}.json`);
    const rows = db.prepare('SELECT data_key, data_json, updated_at FROM stall_data WHERE stall_id = ?').all(stallId);
    const payload = { stall_id: stallId, date: day, exported_at: new Date().toISOString(), data: {} };
    for (const r of rows) {
      try { payload.data[r.data_key] = JSON.parse(r.data_json); } catch (_) {}
    }
    fs.writeFileSync(file, JSON.stringify(payload, null, 2));
  } catch (e) {
    console.error('Auto backup error:', e.message);
  }
}

// ═══════════════════════════════════════
// AUTH MIDDLEWARE
// ═══════════════════════════════════════
function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : (req.query.token || '');
  if (!token) return res.status(401).json({ error: 'Login required' });

  const row = db.prepare(`
    SELECT s.token, s.expires_at, u.id, u.username, u.name, u.role, u.stall_id, u.active
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token = ?
  `).get(token);

  if (!row) return res.status(401).json({ error: 'Session expired. Please login again.' });
  if (new Date(row.expires_at) < new Date()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return res.status(401).json({ error: 'Session expired. Please login again.' });
  }
  if (!row.active) {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.id);
    return res.status(403).json({ error: 'Account disabled by Owner.' });
  }

  req.user = {
    id: row.id,
    username: row.username,
    name: row.name,
    role: row.role,
    stall_id: row.stall_id
  };
  req.token = token;
  next();
}

function ownerOnly(req, res, next) {
  if (req.user.role !== 'owner') {
    return res.status(403).json({ error: 'Owner access required' });
  }
  next();
}

function getAccessibleStalls(user) {
  if (user.role === 'owner') {
    return db.prepare('SELECT id, name, location, active FROM stalls WHERE active = 1 ORDER BY created_at ASC').all();
  }
  return db.prepare('SELECT id, name, location, active FROM stalls WHERE id = ? AND active = 1').all(user.stall_id);
}

// ═══════════════════════════════════════
// ROUTES
// ═══════════════════════════════════════
app.get('/api/health', (req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

app.post('/api/auth/login', (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const pin = String(req.body.pin || '').trim();
  if (!username || !pin) {
    return res.status(400).json({ error: 'Username aur PIN dono darj karein.' });
  }

  const user = db.prepare('SELECT * FROM users WHERE LOWER(username) = ?').get(username);
  if (!user || !verifyPin(pin, user.pin_hash)) {
    return res.status(401).json({ error: 'Galat Username ya PIN!' });
  }
  if (!user.active) {
    return res.status(403).json({ error: 'Aap ka account Owner ne band (disable) kar diya hai.' });
  }

  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, user.id, expiresAt);

  const stalls = getAccessibleStalls(user);
  logActivity(user.stall_id, user, 'LOGIN', `${user.name} logged in`);

  res.json({
    token,
    user: {
      id: user.id,
      username: user.username,
      name: user.name,
      role: user.role,
      stall_id: user.stall_id
    },
    stalls
  });
});

app.post('/api/auth/logout', authMiddleware, (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(req.token);
  res.json({ ok: true });
});

app.get('/api/auth/me', authMiddleware, (req, res) => {
  res.json({
    user: req.user,
    stalls: getAccessibleStalls(req.user)
  });
});

app.post('/api/auth/change-pin', authMiddleware, (req, res) => {
  const { oldPin, newPin } = req.body;
  if (!newPin || String(newPin).trim().length < 4) {
    return res.status(400).json({ error: 'Naya PIN kam az kam 4 digits ka hona chahiye.' });
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!verifyPin(oldPin, user.pin_hash)) {
    return res.status(400).json({ error: 'Purana PIN galat hai.' });
  }
  db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(hashPin(String(newPin).trim()), req.user.id);
  logActivity(req.user.stall_id, req.user, 'CHANGE_PIN', 'Changed own PIN');
  res.json({ ok: true });
});

// Stalls Management
app.get('/api/stalls', authMiddleware, (req, res) => {
  res.json({ stalls: getAccessibleStalls(req.user) });
});

app.post('/api/stalls', authMiddleware, ownerOnly, (req, res) => {
  const name = String(req.body.name || '').trim();
  const location = String(req.body.location || '').trim();
  if (!name) return res.status(400).json({ error: 'Stall ka naam zaroori hai.' });

  const id = 'stall_' + Date.now().toString(36) + '_' + crypto.randomBytes(2).toString('hex');
  db.prepare('INSERT INTO stalls (id, name, location, active) VALUES (?, ?, ?, 1)').run(id, name, location);
  logActivity(id, req.user, 'CREATE_STALL', `Added stall: ${name}`);
  res.json({ stall: { id, name, location, active: 1 } });
});

app.patch('/api/stalls/:id', authMiddleware, ownerOnly, (req, res) => {
  const stall = db.prepare('SELECT * FROM stalls WHERE id = ?').get(req.params.id);
  if (!stall) return res.status(404).json({ error: 'Stall not found' });
  const name = req.body.name !== undefined ? String(req.body.name).trim() : stall.name;
  const location = req.body.location !== undefined ? String(req.body.location).trim() : stall.location;
  if (!name) return res.status(400).json({ error: 'Stall name cannot be empty' });
  db.prepare('UPDATE stalls SET name = ?, location = ? WHERE id = ?').run(name, location, stall.id);
  logActivity(stall.id, req.user, 'UPDATE_STALL', `Renamed stall to: ${name}`);
  res.json({ ok: true });
});

// Staff Management (Owner Only)
app.get('/api/staff', authMiddleware, ownerOnly, (req, res) => {
  const rows = db.prepare(`
    SELECT u.id, u.username, u.name, u.role, u.stall_id, u.active, u.created_at, s.name as stall_name
    FROM users u
    LEFT JOIN stalls s ON s.id = u.stall_id
    ORDER BY u.role ASC, u.created_at ASC
  `).all();
  res.json({ users: rows });
});

app.post('/api/staff', authMiddleware, ownerOnly, (req, res) => {
  const name = String(req.body.name || '').trim();
  const username = String(req.body.username || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '');
  const pin = String(req.body.pin || '').trim();
  const stallId = String(req.body.stall_id || '').trim();

  if (!name || !username || pin.length < 4 || !stallId) {
    return res.status(400).json({ error: 'Naam, Username, 4+ digit PIN aur Stall select karein.' });
  }
  const existing = db.prepare('SELECT id FROM users WHERE LOWER(username) = ?').get(username);
  if (existing) {
    return res.status(400).json({ error: 'Yeh username pehle se maujood hai.' });
  }
  const stall = db.prepare('SELECT id FROM stalls WHERE id = ? AND active = 1').get(stallId);
  if (!stall) {
    return res.status(400).json({ error: 'Valid stall select karein.' });
  }

  const id = 'staff_' + Date.now().toString(36) + '_' + crypto.randomBytes(2).toString('hex');
  db.prepare(
    'INSERT INTO users (id, username, name, role, pin_hash, stall_id, active) VALUES (?, ?, ?, ?, ?, ?, 1)'
  ).run(id, username, name, 'staff', hashPin(pin), stallId);

  logActivity(stallId, req.user, 'CREATE_STAFF', `Added staff ${name} (${username})`);
  res.json({ ok: true, id });
});

app.patch('/api/staff/:id', authMiddleware, ownerOnly, (req, res) => {
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (target.role === 'owner' && req.body.active === 0) {
    return res.status(400).json({ error: 'Owner account disable nahi ho sakta.' });
  }

  const active = req.body.active !== undefined ? (req.body.active ? 1 : 0) : target.active;
  const stallId = req.body.stall_id !== undefined ? req.body.stall_id : target.stall_id;
  const name = req.body.name !== undefined ? String(req.body.name).trim() : target.name;
  const pinHash = req.body.pin && String(req.body.pin).trim().length >= 4
    ? hashPin(String(req.body.pin).trim())
    : target.pin_hash;

  db.prepare('UPDATE users SET active = ?, stall_id = ?, name = ?, pin_hash = ? WHERE id = ?')
    .run(active, stallId, name, pinHash, target.id);

  if (!active) {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
  }
  logActivity(stallId, req.user, 'UPDATE_STAFF', `Updated ${target.username}: active=${active}`);
  res.json({ ok: true });
});

// Stall Data Sync
function loadStallPayload(stallId) {
  const rows = db.prepare('SELECT data_key, data_json, updated_at FROM stall_data WHERE stall_id = ?').all(stallId);
  const data = getDefaultData();
  let lastUpdated = null;
  for (const r of rows) {
    if (VALID_KEYS.has(r.data_key)) {
      try {
        data[r.data_key] = JSON.parse(r.data_json);
        if (!lastUpdated || r.updated_at > lastUpdated) lastUpdated = r.updated_at;
      } catch (_) {}
    }
  }
  return { data, lastUpdated };
}

app.get('/api/data', authMiddleware, (req, res) => {
  const requestedStall = req.query.stall_id || req.user.stall_id || 'stall_1';
  if (req.user.role !== 'owner' && requestedStall !== req.user.stall_id) {
    return res.status(403).json({ error: 'Access denied to this stall' });
  }
  const stall = db.prepare('SELECT id, name, location FROM stalls WHERE id = ? AND active = 1').get(requestedStall);
  if (!stall) return res.status(404).json({ error: 'Stall not found' });

  const payload = loadStallPayload(requestedStall);
  res.json({ stall, ...payload });
});

app.put('/api/data', authMiddleware, (req, res) => {
  const stallId = req.body.stall_id || req.user.stall_id;
  if (!stallId) return res.status(400).json({ error: 'stall_id required' });
  if (req.user.role !== 'owner' && stallId !== req.user.stall_id) {
    return res.status(403).json({ error: 'Access denied to this stall' });
  }

  const incoming = req.body.data || {};
  const upsert = db.prepare(`
    INSERT INTO stall_data (stall_id, data_key, data_json, updated_at, updated_by)
    VALUES (?, ?, ?, datetime('now'), ?)
    ON CONFLICT(stall_id, data_key) DO UPDATE SET
      data_json = excluded.data_json,
      updated_at = datetime('now'),
      updated_by = excluded.updated_by
  `);

  const tx = db.transaction(() => {
    for (const [k, v] of Object.entries(incoming)) {
      if (VALID_KEYS.has(k) && v !== undefined) {
        upsert.run(stallId, k, JSON.stringify(v), req.user.name);
      }
    }
  });
  tx();

  if (req.body.action) {
    logActivity(stallId, req.user, req.body.action, req.body.details || '');
  }
  writeDailyAutoBackup(stallId);
  res.json({ ok: true, saved_at: new Date().toISOString() });
});

// Owner: Combined Summary Across All Stalls
app.get('/api/owner/overview', authMiddleware, ownerOnly, (req, res) => {
  const dateFilter = req.query.date || new Date().toISOString().slice(0, 10);
  const stalls = getAccessibleStalls(req.user);
  const summary = stalls.map((s) => {
    const { data } = loadStallPayload(s.id);
    const dayBills = (data.bills || []).filter((b) => b.date === dateFilter && !b.isComp);
    const dayComp = (data.bills || []).filter((b) => b.date === dateFilter && b.isComp);
    const dayExp = (data.expenses || []).filter((e) => e.date === dateFilter);
    const sale = dayBills.reduce((sum, b) => sum + (b.total || b.final || 0), 0);
    const cash = dayBills.filter((b) => b.pay === 1 || b.pay === 'Cash').reduce((sum, b) => sum + (b.total || b.final || 0), 0);
    const online = dayBills.filter((b) => b.pay === 0 || b.pay === 'Online').reduce((sum, b) => sum + (b.total || b.final || 0), 0);
    const exp = dayExp.reduce((sum, e) => sum + (e.amount || e.amt || 0), 0);
    return {
      stall_id: s.id,
      stall_name: s.name,
      bills_count: dayBills.length,
      comp_count: dayComp.length,
      sale,
      cash,
      online,
      expense: exp,
      net_cash: cash - exp,
      wallet_balance: (data.cashWallet && data.cashWallet.balance) || 0,
      total_all_time_bills: (data.bills || []).length
    };
  });

  const recentActivity = db.prepare(`
    SELECT a.id, a.stall_id, s.name as stall_name, a.user_name, a.action, a.details, a.created_at
    FROM activity_log a
    LEFT JOIN stalls s ON s.id = a.stall_id
    ORDER BY a.id DESC
    LIMIT 40
  `).all();

  res.json({ date: dateFilter, stalls: summary, activity: recentActivity });
});

// Backup & Restore
app.get('/api/backup', authMiddleware, (req, res) => {
  const stallId = req.query.stall_id || req.user.stall_id || 'stall_1';
  if (req.user.role !== 'owner' && stallId !== req.user.stall_id) {
    return res.status(403).json({ error: 'Access denied' });
  }
  const stall = db.prepare('SELECT id, name FROM stalls WHERE id = ?').get(stallId);
  const { data } = loadStallPayload(stallId);
  const payload = {
    app: 'Hot n Cool Bites Cloud',
    stall_id: stallId,
    stall_name: stall ? stall.name : stallId,
    exported_at: new Date().toISOString(),
    ...data
  };
  res.setHeader('Content-Disposition', `attachment; filename="HnC_Backup_${stallId}_${new Date().toISOString().slice(0, 10)}.json"`);
  res.json(payload);
});

app.post('/api/restore', authMiddleware, ownerOnly, (req, res) => {
  const stallId = req.body.stall_id;
  const bkp = req.body.backup;
  if (!stallId || !bkp) return res.status(400).json({ error: 'stall_id aur backup data zaroori hai.' });

  const upsert = db.prepare(`
    INSERT INTO stall_data (stall_id, data_key, data_json, updated_at, updated_by)
    VALUES (?, ?, ?, datetime('now'), ?)
    ON CONFLICT(stall_id, data_key) DO UPDATE SET
      data_json = excluded.data_json,
      updated_at = datetime('now'),
      updated_by = excluded.updated_by
  `);

  const keyMap = {
    stocks: bkp.stocks,
    txns: bkp.txns,
    expenses: bkp.expenses,
    audits: bkp.audits,
    bills: bkp.bills,
    stockCorrections: bkp.stockCorrections,
    cashWallet: bkp.cashWallet,
    rawPurchases: bkp.rawPurchases,
    rawItems: bkp.rawItems || bkp.RAW_ITEMS
  };

  const tx = db.transaction(() => {
    for (const [k, v] of Object.entries(keyMap)) {
      if (v !== undefined) {
        upsert.run(stallId, k, JSON.stringify(v), req.user.name);
      }
    }
  });
  tx();

  logActivity(stallId, req.user, 'RESTORE_BACKUP', `Restored backup (${(bkp.bills || []).length} bills)`);
  writeDailyAutoBackup(stallId);
  res.json({ ok: true });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Hot n Cool Bites Cloud running on http://0.0.0.0:${PORT}`);
});
