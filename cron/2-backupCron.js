const cron = require('node-cron');
const User = require('../models/User');
const Product = require('../models/Product');
const Sale = require('../models/Sale');
const Customer = require('../models/Customer');
const Backup = require('../models/Backup');

async function runBackup() {
    let saved = 0;
    console.log('☁️ Starting Automated Persistent DB Backup for Pro Users...');
    try {
        // Find all active Pro and Free Trial users
        const proUsers = await User.find({
            subscriptionPlan: { $in: ['Pro Plan', 'Free Trial'] },
            subscriptionEndDate: { $gt: new Date() } // Active only
        });

        for (const user of proUsers) {
            const userId = user._id;

            // Gather all user data
            const products = await Product.find({ userId });
            const sales = await Sale.find({ userId });
            const customers = await Customer.find({ userId });

            const backupData = {
                products,
                sales,
                customers
            };

            // Save to MongoDB collection (Atlas) - Permanent & Free
            await Backup.create({
                userId,
                data: backupData,
                counts: {
                    products: products.length,
                    sales: sales.length,
                    customers: customers.length
                }
            });

            // Keep only last 7 backups per user to save space
            const backups = await Backup.find({ userId }).sort({ createdAt: -1 });
            if (backups.length > 7) {
                const toDelete = backups.slice(7);
                await Backup.deleteMany({ _id: { $in: toDelete.map(b => b._id) } });
            }

            saved += 1;
            console.log(`✅ MongoDB Backup created for ${user.storeName} (${customers.length} customers)`);
        }

        console.log(`✅ Backup process finished. Saved snapshots for ${proUsers.length} Pro accounts in Atlas.`);

        return { users: proUsers.length, saved };
    } catch (err) {
        console.error('❌ Error executing Backup Cron Job:', err.message);
        throw err;
    }
}

// Run every night at 2:00 AM while the process happens to be awake.
if (process.env.INPROCESS_CRON !== 'false') {
    cron.schedule('0 2 * * *', () => { runBackup().catch(() => {}); });
}

module.exports = { cron, runBackup };

// Repair a missed nightly backup when the process wakes up (the free instance sleeps).
require('./backupSelfHeal').start();
