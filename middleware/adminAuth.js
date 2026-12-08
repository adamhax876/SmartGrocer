const jwt = require('jsonwebtoken');
const User = require('../models/User');

const isAdmin = async (req, res, next) => {
    try {
        const token = req.header('Authorization')?.replace('Bearer ', '');

        if (!token) {
            return res.status(401).json({ success: false, message: 'مطلوب تسجيل الدخول' }); // Login required
        }

        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const user = await User.findById(decoded.id);

        if (!user) {
            return res.status(401).json({ success: false, message: 'المستخدم غير موجود' }); // User not found
        }

        if (user.role === 'support') {
            // Allow access ONLY to /api/admin/tickets routes
            if (!req.originalUrl.startsWith('/api/admin/tickets')) {
                return res.status(403).json({ success: false, message: 'غير مصرح لك بالدخول، هذه الصفحة للإدارة العليا فقط' });
            }
        } else if (user.role !== 'admin' && user.role !== 'superadmin') {
            return res.status(403).json({ success: false, message: 'غير مصرح لك بالدخول، هذه الصفحة للإدارة' });
        }

        req.admin = user;
        next();
    } catch (error) {
        res.status(401).json({ success: false, message: 'جلسة غير صالحة', error: error.message }); // Invalid session
    }
};

// Server-side guard for the static admin pages (public/admin/*.html).
// The admin UI keeps its JWT in localStorage, and the login page mirrors it into an
// `adminToken` cookie so the server can verify it before any admin page is served.
const adminPageGuard = async (req, res, next) => {
    const pagePath = req.path || '/';
    if (pagePath === '/login.html' || pagePath === '/' || pagePath === '') {
        return next();
    }

    const match = (req.headers.cookie || '').match(/(?:^|;\s*)adminToken=([^;]*)/);
    const token = match ? decodeURIComponent(match[1]) : '';

    const bounce = () => {
        res.setHeader('Set-Cookie', 'adminToken=; Path=/; Max-Age=0; SameSite=Lax');
        return res.redirect('/admin/login.html');
    };

    if (!token) return bounce();

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const user = await User.findById(decoded.id);
        if (!user) return bounce();

        if (user.role === 'support') {
            return pagePath.startsWith('/tickets') ? next() : res.redirect('/admin/tickets.html');
        }
        if (user.role !== 'admin' && user.role !== 'superadmin') return bounce();
        return next();
    } catch (error) {
        return bounce();
    }
};

module.exports = isAdmin;
module.exports.adminPageGuard = adminPageGuard;
