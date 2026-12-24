const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const serverDir = path.resolve(__dirname, '..');
const tmpDir = path.resolve(__dirname, '.tmp');
const dbFile = path.join(tmpDir, `upgrade-${process.pid}-${Date.now()}.db`);
const port = 5600 + Math.floor(Math.random() * 300);
const baseUrl = `http://127.0.0.1:${port}`;
const LEGACY_KEY = 'hearthboard-default-key-change-in-production-32bytes';
// Far from real ids: deleting a source also deletes uploads/hearthboard-photos/<id>.
const SOURCE_ID = 987654321;

let server;
let logs = '';

async function start() {
    const env = { ...process.env, PORT: String(port), DB_PATH: dbFile, TZ: 'Europe/Berlin',
        ENCRYPTION_KEY_FILE: `${dbFile}.key`,
        HEARTHBOARD_DISABLE_BACKGROUND_JOBS: '1', HEARTHBOARD_DISABLE_CALENDAR_SYNC: '1' };
    delete env.ENCRYPTION_KEY;
    server = spawn('node', ['index.js'], { cwd: serverDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stdout.on('data', (chunk) => { logs += chunk; });
    server.stderr.on('data', (chunk) => { logs += chunk; });
    for (let i = 0; i < 120; i++) {
        try { if ((await fetch(`${baseUrl}/api/test`)).ok) return; } catch { /* still starting */ }
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`Server did not start:\n${logs}`);
}

async function stop() {
    const closed = new Promise((resolve) => server.once('close', resolve));
    server.kill('SIGTERM');
    await closed;
}

function withDb(fn) {
    const db = new Database(dbFile);
    try { return fn(db); } finally { db.close(); }
}

async function api(pathname, method = 'GET', body) {
    const response = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body && JSON.stringify(body),
    });
    const text = await response.text();
    try { return { status: response.status, body: JSON.parse(text) }; } catch { return { status: response.status, body: text }; }
}

function legacyEncrypt(text) {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-cbc', crypto.scryptSync(LEGACY_KEY, 'salt', 32), iv);
    return `${iv.toString('hex')}:${cipher.update(text, 'utf8', 'hex')}${cipher.final('hex')}`;
}

const readApiKey = () => withDb((db) => db.prepare('SELECT api_key FROM photo_sources WHERE id = ?').get(SOURCE_ID).api_key);

test.before(async () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    await start();
    withDb((db) => {
        db.prepare("INSERT INTO photo_sources (id, name, type, api_key) VALUES (?, 'Family', 'HearthboardPhotos', ?)")
            .run(SOURCE_ID, legacyEncrypt('immich-secret'));
        db.prepare("INSERT INTO hearthboard_photos (source_id, filename) VALUES (?, 'a.png')").run(SOURCE_ID);
        db.prepare("INSERT INTO google_picked_media (source_id, google_media_id, local_path) VALUES (?, 'g1', '/tmp/none')").run(SOURCE_ID);
    });
    await stop();
    await start();
});

test.after(async () => {
    await stop();
    for (const suffix of ['', '-shm', '-wal', '-journal', '.key']) fs.rmSync(`${dbFile}${suffix}`, { force: true });
});

test('secrets stored with the old public key are re-encrypted at startup', async () => {
    assert.ok(!readApiKey().includes(':'));
    const exported = await api('/api/config/export', 'POST', {});
    assert.equal(exported.body.data.photo_sources[0].api_key, 'immich-secret');
});

test('importing a backup keeps the photo lists, also from older exports', async () => {
    const file = (await api('/api/config/export', 'POST', {})).body;
    assert.equal(file.data.google_picked_media, undefined);
    const older = structuredClone(file);
    delete older.data.hearthboard_photos;

    for (const backup of [file, older]) {
        assert.equal((await api('/api/config/import', 'POST', { file: backup })).status, 200);
        assert.equal((await api(`/api/photo-sources/${SOURCE_ID}/uploaded`)).body.length, 1);
        assert.equal(withDb((db) => db.prepare('SELECT COUNT(*) AS c FROM google_picked_media').get().c), 1);
    }

    file.data.hearthboard_photos[0].filename = '../../../data/tasks.db';
    assert.equal((await api('/api/config/import', 'POST', { file })).status, 400);
});

test('deleting a photo source cannot remove other folders', async () => {
    const canary = path.join(serverDir, 'uploads', `canary-${process.pid}`);
    fs.mkdirSync(canary, { recursive: true });
    try {
        const res = await api(`/api/photo-sources/..%2F${path.basename(canary)}`, 'DELETE');
        assert.equal(res.status, 404);
        assert.ok(fs.existsSync(canary));
    } finally {
        fs.rmSync(canary, { recursive: true, force: true });
    }
});

test('the calendar feed returns iCalendar data', async () => {
    const res = await api('/api/calendar/ics');
    assert.equal(res.status, 200);
    assert.match(res.body, /^BEGIN:VCALENDAR/);
});

test('until-completed chores trigger east of UTC', async () => {
    const { body: { id } } = await api('/api/chores', 'POST', { title: 'Dishes' });
    await api('/api/chore-schedules', 'POST', { chore_id: id, crontab: '0 0 * * *', duration: 'until-completed' });
    assert.equal((await api('/api/system/backgroundTasks')).body.triggeredSchedulesCount, 1);
});

test('uploaded widgets are stored in the persisted data folder', async () => {
    const name = `test-widget-${process.pid}.html`;
    const form = new FormData();
    form.append('file', new Blob(['<html><head></head><body>hi</body></html>']), name);
    assert.equal((await fetch(`${baseUrl}/api/widgets/upload`, { method: 'POST', body: form })).status, 200);
    assert.ok(fs.existsSync(path.join(serverDir, 'data', 'widgets', name)));
    assert.match((await api(`/widgets/${name}`)).body, /hi/);
    assert.equal((await api(`/api/widgets/${name}`, 'DELETE')).status, 200);
});

test('settings values never reach the log, and the debug key route is gone', async () => {
    await api('/api/settings', 'POST', { key: 'WEATHER_API_KEY', value: 'LOGCANARY' });
    await api('/api/settings');
    assert.ok(!logs.includes('LOGCANARY'));
    assert.equal((await api('/api/test-api-key', 'POST', { apiKey: 'x' })).status, 404);
});
