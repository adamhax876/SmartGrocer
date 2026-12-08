const express = require('express');
const router = express.Router();
const Setting = require('../models/Setting');

// Jobs that used to live only inside the Node process. The free instance sleeps, so an
// external scheduler calls this endpoint to wake it and run the job.
const JOBS = {
    backup: { label: 'backup', minHours: 20, run: () => require('../cron/backupCron').runBackup() },
    subscriptions: { label: 'subscriptions', minHours: 0.5, run: () => require('../cron/subscriptionCron').runSubscriptionCheck() },
    'ai-report': { label: 'ai-report', minHours: 144, run: () => require('../cron/aiReporterCron').runAIReport() }
};

// POST /api/cron/:job — requires the x-cron-secret header. No secret configured means no access.
router.post('/:job', async (req, res) => {
    const expected = process.env.CRON_SECRET;
    const provided = req.header('x-cron-secret');

    if (!expected || !provided || provided !== expected) {
        return res.status(401).json({ success: false, message: 'unauthorized' });
    }

    const job = JOBS[req.params.job];
    if (!job) {
        return res.status(404).json({ success: false, message: 'unknown job' });
    }

    const settingKey = 'cron_last_run_' + job.label;

    try {
        // Skip if it already ran inside its window, so the in-process schedule and the
        // external scheduler cannot double-run the same job.
        const last = await Setting.findOne({ key: settingKey });
        const lastAt = last && last.value ? new Date(last.value) : null;
        if (lastAt && !isNaN(lastAt) && Date.now() - lastAt.getTime() < job.minHours * 3600 * 1000) {
            return res.json({ success: true, skipped: true, job: job.label, lastRun: lastAt.toISOString() });
        }

        const startedAt = new Date();
        const result = await job.run();

        await Setting.findOneAndUpdate(
            { key: settingKey },
            { key: settingKey, value: startedAt.toISOString(), description: 'Last successful run of the ' + job.label + ' job' },
            { upsert: true }
        );

        return res.json({ success: true, ran: true, job: job.label, at: startedAt.toISOString(), result: result || null });
    } catch (error) {
        return res.status(500).json({ success: false, job: job.label, error: error.message });
    }
});

module.exports = router;
