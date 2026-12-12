const express = require('express');
const router = express.Router();
const Sale = require('../models/Sale');
const Product = require('../models/Product');
const Customer = require('../models/Customer');
const auth = require('../middleware/auth');
const { enforceLockout, enforceLimits } = require('../middleware/subscription');

// Revenue a sale actually earned: subtotal minus discount, never the VAT-inclusive total.
function revenueOf(sale) {
    const gross = (sale.subtotal === undefined || sale.subtotal === null) ? sale.total : sale.subtotal;
    return Math.max(0, gross - (sale.discount || 0));
}


router.use(auth);
router.use(enforceLockout);

// POST /api/sales — record a new sale
router.post('/', enforceLimits('sales'), async (req, res) => {
    try {
        const { items, discount, tax, paymentMethod, customerName, customerPhone, usePoints } = req.body;

        if (!items || items.length === 0) {
            return res.status(400).json({ message: 'يجب إضافة منتج واحد على الأقل' });
        }

        if (discount < 0) {
            return res.status(400).json({ message: 'الخصم لا يمكن أن يكون قيمة سالبة' });
        }

        let subtotal = 0;
        const saleItems = [];

        for (const item of items) {
            if (item.quantity <= 0) {
                return res.status(400).json({ message: 'يجب أن تكون الكمية أكبر من صفر' });
            }
            const product = await Product.findOne({ _id: item.productId, userId: req.user._id });
            if (!product) {
                return res.status(404).json({ message: `المنتج غير موجود: ${item.productId}` });
            }
            if (product.quantity < item.quantity) {
                return res.status(400).json({ message: `الكمية غير كافية للمنتج: ${product.name}` });
            }

            const total = product.price * item.quantity;
            subtotal += total;

            saleItems.push({
                productId: product._id,
                productName: product.name,
                quantity: item.quantity,
                unitPrice: product.price,
                total
            });

            // Decrease stock using FIFO (First In First Out) for Batches
            let qtyToDeduct = item.quantity;
            
            if (product.batches && product.batches.length > 0) {
                // Sort batches by expiry date (earliest first), items without date at the end
                product.batches.sort((a, b) => {
                    if (!a.expiryDate) return 1;
                    if (!b.expiryDate) return -1;
                    return a.expiryDate - b.expiryDate;
                });

                for (let i = 0; i < product.batches.length && qtyToDeduct > 0; i++) {
                    const batch = product.batches[i];
                    if (batch.quantity >= qtyToDeduct) {
                        batch.quantity -= qtyToDeduct;
                        qtyToDeduct = 0;
                    } else {
                        qtyToDeduct -= batch.quantity;
                        batch.quantity = 0;
                    }
                }
                // Filter out empty batches
                product.batches = product.batches.filter(b => b.quantity > 0);
            } else {
                // Fallback for products without batches
                product.quantity = Math.max(0, product.quantity - qtyToDeduct);
            }

            // The pre-save hook in Product.js will handle summing total qty for batch-based products
            await product.save();
        }

        let finalDiscount = discount || 0;
        let finalTax = tax || 0;
        let finalTotal = subtotal + finalTax - finalDiscount;
        let appliedLoyalty = false;

        // --- CUSTOMER LOYALTY LOGIC (Pro Plan) ---
        const plan = req.user.subscriptionPlan || 'Free Trial';
        let customer = null;

        if ((plan === 'Pro Plan' || plan === 'Free Trial') && customerPhone) {
            customer = await Customer.findOne({ userId: req.user._id, phone: customerPhone });
            if (!customer) {
                customer = new Customer({
                    userId: req.user._id,
                    phone: customerPhone,
                    name: customerName || 'عميل محترم',
                });
            }

            if (usePoints && customer.points > 0) {
                // Redeem Points: 10 points = 1 EGP discount
                const pointsValue = customer.points / 10;

                if (pointsValue >= finalTotal) {
                    // Points cover the whole bill
                    const pointsUsed = finalTotal * 10;
                    finalDiscount += finalTotal;
                    finalTotal = 0;
                    customer.points -= pointsUsed;
                } else {
                    // Points cover part of the bill
                    finalDiscount += pointsValue;
                    finalTotal -= pointsValue;
                    customer.points = 0;
                }
                appliedLoyalty = true;
            }

            // Accumulate Points for final total paid (1 point for every 10 EGP spent)
            if (finalTotal > 0) {
                const earnedPoints = Math.floor(finalTotal / 10);
                customer.points += earnedPoints;
            }

            customer.totalSpent += finalTotal;
            await customer.save();
        }

        const sale = await Sale.create({
            items: saleItems,
            subtotal,
            discount: finalDiscount,
            tax: finalTax,
            total: finalTotal,
            paymentMethod: paymentMethod || 'cash',
            customerName: customer ? customer.name : (customerName || 'عميل'),
            userId: req.user._id
        });

        res.status(201).json({ sale, customerPoints: customer ? customer.points : 0, appliedLoyalty });
    } catch (error) {
        res.status(500).json({ message: 'حدث خطأ', error: error.message });
    }
});


// Restore stock for a returned/voided quantity, respecting batch-tracked products.
function restoreStock(product, qty) {
    if (product.batches && product.batches.length > 0) {
        product.batches.push({ quantity: qty, expiryDate: null });
    } else {
        product.quantity = (product.quantity || 0) + qty;
    }
}

// POST /api/sales/:id/void — cancel a completed sale and put all stock back
router.post('/:id/void', async (req, res) => {
    try {
        const sale = await Sale.findOne({ _id: req.params.id, userId: req.user._id });
        if (!sale) return res.status(404).json({ message: 'الفاتورة غير موجودة' });
        if (sale.status !== 'completed') return res.status(400).json({ message: 'لا يمكن إلغاء هذه الفاتورة' });

        for (const item of sale.items) {
            const product = await Product.findOne({ _id: item.productId, userId: req.user._id });
            if (!product) continue;
            restoreStock(product, item.quantity);
            await product.save();
        }

        sale.status = 'voided';
        sale.voidedAt = new Date();
        await sale.save();

        res.json({ success: true, sale });
    } catch (error) {
        res.status(500).json({ message: 'حدث خطأ', error: error.message });
    }
});

// POST /api/sales/:id/return — record a return, put stock back and adjust the totals
router.post('/:id/return', async (req, res) => {
    try {
        const sale = await Sale.findOne({ _id: req.params.id, userId: req.user._id });
        if (!sale) return res.status(404).json({ message: 'الفاتورة غير موجودة' });
        if (sale.status === 'voided') return res.status(400).json({ message: 'الفاتورة ملغاة' });
        if (sale.status === 'returned') return res.status(400).json({ message: 'تم إرجاع هذه الفاتورة من قبل' });

        const requested = Array.isArray(req.body.items) && req.body.items.length > 0
            ? req.body.items
            : sale.items.map(i => ({ productId: String(i.productId), quantity: i.quantity }));

        let refundTotal = 0;
        const returnItems = [];

        for (const reqItem of requested) {
            const item = sale.items.find(i => String(i.productId) === String(reqItem.productId));
            if (!item) return res.status(400).json({ message: 'منتج غير موجود في الفاتورة' });
            const qty = Number(reqItem.quantity);
            if (!qty || qty <= 0 || qty > item.quantity) {
                return res.status(400).json({ message: 'كمية الإرجاع غير صحيحة' });
            }

            const product = await Product.findOne({ _id: item.productId, userId: req.user._id });
            if (product) {
                restoreStock(product, qty);
                await product.save();
            }

            const lineTotal = item.unitPrice * qty;
            refundTotal += lineTotal;
            returnItems.push({
                productId: item.productId,
                productName: item.productName,
                quantity: qty,
                unitPrice: item.unitPrice,
                total: lineTotal
            });
        }

        const returnedAll = returnItems.reduce((n, i) => n + i.quantity, 0) ===
            sale.items.reduce((n, i) => n + i.quantity, 0);

        sale.status = returnedAll ? 'returned' : 'completed';
        sale.returnedAt = new Date();
        sale.refundTotal = refundTotal;
        sale.returnItems = returnItems;
        await sale.save();

        res.json({ success: true, sale, refundTotal });
    } catch (error) {
        res.status(500).json({ message: 'حدث خطأ', error: error.message });
    }
});

// GET /api/sales — list sales
router.get('/', async (req, res) => {
    try {
        const { from, to, limit } = req.query;
        const filter = { userId: req.user._id };

        if (from || to) {
            filter.createdAt = {};
            if (from) filter.createdAt.$gte = new Date(from);
            if (to) filter.createdAt.$lte = new Date(to);
        }

        const sales = await Sale.find(filter)
            .sort('-createdAt')
            .limit(parseInt(limit) || 50);

        const totalRevenue = sales.filter(s => s.status === 'completed').reduce((sum, s) => sum + revenueOf(s), 0);

        res.json({
            count: sales.length,
            totalRevenue,
            sales
        });
    } catch (error) {
        res.status(500).json({ message: 'حدث خطأ', error: error.message });
    }
});

// GET /api/sales/stats — sales statistics
router.get('/stats', async (req, res) => {
    try {
        const userId = req.user._id;
        const now = new Date();

        // Today
        const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const todaySales = await Sale.find({ userId, status: 'completed', createdAt: { $gte: todayStart } });
        const todayRevenue = todaySales.reduce((sum, s) => sum + revenueOf(s), 0);

        // This month
        const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        const monthSales = await Sale.find({ userId, status: 'completed', createdAt: { $gte: monthStart } });
        const monthRevenue = monthSales.reduce((sum, s) => sum + revenueOf(s), 0);

        // Last month
        const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        const lastMonthEnd = new Date(now.getFullYear(), now.getMonth(), 0);
        const lastMonthSales = await Sale.find({ userId, status: 'completed', createdAt: { $gte: lastMonthStart, $lte: lastMonthEnd } });
        const lastMonthRevenue = lastMonthSales.reduce((sum, s) => sum + revenueOf(s), 0);

        // Growth
        const growth = lastMonthRevenue > 0
            ? ((monthRevenue - lastMonthRevenue) / lastMonthRevenue * 100).toFixed(1)
            : 0;

        // Daily sales for current month (for chart)
        const dailySales = {};
        monthSales.forEach(sale => {
            const day = sale.createdAt.getDate();
            dailySales[day] = (dailySales[day] || 0) + revenueOf(sale);
        });

        // Top products
        const productSales = {};
        const allSales = await Sale.find({ userId });
        allSales.forEach(sale => {
            sale.items.forEach(item => {
                if (!productSales[item.productName]) {
                    productSales[item.productName] = { quantity: 0, revenue: 0 };
                }
                productSales[item.productName].quantity += item.quantity;
                productSales[item.productName].revenue += item.total;
            });
        });

        const topProducts = Object.entries(productSales)
            .map(([name, data]) => ({ name, ...data }))
            .sort((a, b) => b.revenue - a.revenue)
            .slice(0, 5);

        res.json({
            today: { count: todaySales.length, revenue: todayRevenue },
            month: { count: monthSales.length, revenue: monthRevenue },
            lastMonth: { count: lastMonthSales.length, revenue: lastMonthRevenue },
            growth: parseFloat(growth),
            dailySales,
            topProducts,
            totalSales: allSales.length,
            totalRevenue: allSales.filter(s => s.status === 'completed').reduce((sum, s) => sum + revenueOf(s), 0)
        });
    } catch (error) {
        res.status(500).json({ message: 'حدث خطأ', error: error.message });
    }
});

// GET /api/sales/customer/:phone — check customer points
router.get('/customer/:phone', async (req, res) => {
    try {
        const phone = req.params.phone;
        const customer = await Customer.findOne({ userId: req.user._id, phone });
        
        if (customer) {
            res.json({ success: true, stats: { points: customer.points || 0, totalSpent: customer.totalSpent || 0 } });
        } else {
            res.json({ success: true, stats: null });
        }
    } catch (error) {
        res.status(500).json({ message: 'حدث خطأ', error: error.message });
    }
});

module.exports = router;
