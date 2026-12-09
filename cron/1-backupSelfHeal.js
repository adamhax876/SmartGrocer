const mongoose = require('mongoose');
const Backup = require('../models/Backup');
const Setting = require('../models/Setting');

// The free Render instance sleeps, so a nightly job can be missed entirely (no process,
// no timer, and the external scheduler proved unreliable). Repair it when the process
// wakes: if the newest snapshot is older than the window, take one now. At most one
// attempt per wake, and it stands down when a backup already exists inside the window.
const WINDOW_HOURS = 20;
const MARKER_KEY = 'cron_last_run_backup';
const START_DELAY_MS = 20000;

let attempted = false;

function waitForDb(timeoutMs) {
    return new Promise(resolve => {
        const startedAt = Date.now();
        const tick = () => {
            if (mongoose.connection.readyState === 1) return resolve(true);
            if (Date.now() - startedAt > timeoutMs) return resolve(false);
            setTimeout(tick, 1000);
        };
        tick();
    });
}

async function newestBackupAt() {
    const newest = await Backup.findOne({}).sort({ createdAt: -1 }).select('createdAt').lean();
    if (!newest || !newest.createdAt) return null;
    const at = new Date(newest.createdAt);
    return isNaN(at) ? null : at;
}

async function lastMarkedRunAt() {
    const row = await Setting.findOne({ key: MARKER_KEY }).lean();
    if (!row || !row.value) return null;
    const at = new Date(row.value);
    return isNaN(at) ? null : at;
}

async function healIfOverdue() {
    if (attempted) return { ran: false, reason: 'already checked this wake' };
    attempted = true;

    const ready = await waitForDb(90000);
    if (!ready) return { ran: false, reason: 'database not connected' };

    const cutoff = WINDOW_HOURS * 3600 * 1000;
    const now = Date.now();
    const [newest, marked] = await Promise.all([newestBackupAt(), lastMarkedRunAt()]);

    if (newest && now - newest.getTime() < cutoff) {
        return { ran: false, reason: 'newest backup is inside the window', newest: newest.toISOString() };
    }
    if (marked && now - marked.getTime() < cutoff) {
        return { ran: false, reason: 'a run is already recorded inside the window', lastRun: marked.toISOString() };
    }

    // Required lazily: backupCron requires this module at startup, so a top-level
    // require here would be circular.
    const { runBackup } = require('./backupCron');

    const startedAt = new Date();
    console.log('🩹 Backup is overdue. Newest snapshot: ' + (newest ? newest.toISOString() : 'none') + '. Running one now.');
    const result = await runBackup();

    await Setting.findOneAndUpdate(
        { key: MARKER_KEY },
        { key: MARKER_KEY, value: startedAt.toISOString(), description: 'Last successful run of the backup job' },
        { upsert: true }
    );

    console.log('🩹 Self-heal backup finished: ' + JSON.stringify(result || {}));
    return { ran: true, at: startedAt.toISOString(), result: result || null };
}

// Called once at startup. Delayed so the first visitor is not kept waiting.
function start() {
    setTimeout(() => {
        healIfOverdue().catch(err => console.error('❌ Backup self-heal failed:', err.message));
    }, START_DELAY_MS);
}

module.exports = { start, healIfOverdue, WINDOW_HOURS };
