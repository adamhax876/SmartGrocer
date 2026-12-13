require('dotenv').config();

// Global Override: Force the new custom domain everywhere, intercepting the old Render domain if set.
if (process.env.APP_URL && process.env.APP_URL.includes('onrender.com')) {
    process.env.APP_URL = 'https://smartgrocer.me';
}

const express = require('express');
const mongoose = require('mongoose');
// Triggering redeploy for POS mobile fixes
const cors = require('cors');
const path = require('path');

const app = express();

const helmet = require('helmet');
const mongoSanitize = require('express-mongo-sanitize');
const rateLimit = require('express-rate-limit');

// Security Middleware
app.set('trust proxy', 1); // Trust the first proxy to get real IP
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", "https://cdn.jsdelivr.net", "https://cdn.tailwindcss.com"],
            scriptSrcAttr: ["'unsafe-inline'"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://cdnjs.cloudflare.com", "https://cdn.jsdelivr.net"],
            fontSrc: ["'self'", "https://fonts.gstatic.com", "https://cdnjs.cloudflare.com"],
            imgSrc: ["'self'", "data:", "blob:", "https:"],
            connectSrc: ["'self'", "https://api.resend.com", "https://generativelanguage.googleapis.com", "https://api.groq.com"],
            workerSrc: ["'self'", "blob:"],
            frameSrc: ["'self'"]
        }
    }
})); // OWASP 2026: Content Security Policy
app.use(mongoSanitize()); // Prevent NoSQL injection globally

// Global Rate Limiting (100 requests per 15 minutes)
const globalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 1000,
    skip: (req, res) => process.env.DISABLE_RATE_LIMIT === 'true',
    message: { success: false, message: 'Too many requests, please try again later.' }
});
app.use(globalLimiter);

// Middleware
const defaultOrigins = [process.env.APP_URL, 'http://localhost:3000', 'https://smartgrocer.me', 'https://www.smartgrocer.me'];
const allowedOrigins = process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',').concat(defaultOrigins) : defaultOrigins;
app.use(cors({
    origin: function(origin, callback) {
        // Allow requests with no origin (like mobile apps or curl requests)
        // or allowed origins.
        if (!origin || allowedOrigins.includes(origin) || process.env.NODE_ENV !== 'production') {
            callback(null, true);
        } else {
            console.error(`CORS BLOCKED ORIGIN: ${origin}`);
            callback(new Error('CORS policy violation'));
        }
    },
    credentials: true
}));
app.use(express.json({ limit: '10mb' }));

// OWASP 2026: Block Prototype Pollution attempts directly in JSON body
app.use((req, res, next) => {
    if (req.body && typeof req.body === 'object') {
        // Use Object.prototype.hasOwnProperty to avoid checking the prototype chain!
        const hasProto = Object.prototype.hasOwnProperty.call(req.body, '__proto__');
        const hasConstructor = Object.prototype.hasOwnProperty.call(req.body, 'constructor');
        
        if (hasProto || hasConstructor) {
             console.warn('⚠️ [SECURITY] Blocked Prototype Pollution Attempt from:', req.ip);
             return res.status(400).json({ success: false, message: 'Invalid payload structure (OWASP Mitigation)' });
        }
    }
    next();
});

// Maintenance Mode Middleware MUST run before serving any files/APIs
const maintenance = require('./middleware/maintenance');
app.use(maintenance);

// Traffic Tracker Middleware: Track unique visits to the landing page
app.get(['/', '/index.html'], async (req, res, next) => {
    try {
        const Setting = require('./models/Setting');
        const cookies = req.headers.cookie || '';
        if (!cookies.includes('sg_visited=true')) {
            // Set 30-minute session cookie to avoid refresh spamming
            res.setHeader('Set-Cookie', 'sg_visited=true; Max-Age=1800; Path=/; HttpOnly');
            await Setting.findOneAndUpdate(
                { key: 'website_visits' },
                { $inc: { value: 1 } },
                { upsert: true }
            );
        }
    } catch (e) {
        console.error("Traffic tracker error:", e.message);
    }
    next();
});

// Block the static admin pages before anything is served: signed-out visitors
// get bounced to the login page instead of the admin markup.
const { adminPageGuard } = require('./middleware/adminAuth');
app.use('/admin', adminPageGuard);

app.use(express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, path) => {
        if (path.endsWith('.html')) {
            // Force aggressive cache bursting to prevent PWA / Cloudflare stalling
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        }
    }
}));

// MongoDB Connection
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/smartgrocer';
mongoose.connect(MONGODB_URI)
  .then(() => console.log('✅ Connected to MongoDB'))
  .catch(err => console.error('❌ MongoDB connection error:', err.message));

let cachedUsdRate = null;
let lastRateFetch = 0;

// Public Settings Route
app.get('/api/settings/public', async (req, res) => {
  const { getSettings } = require('./utils/settings');
  const settings = await getSettings();

  // Fetch exchange rate on backend securely
  try {
      if (Date.now() - lastRateFetch > 1000 * 60 * 60 * 1) { // Cache for 1 hour to stay closer to live
          const axios = require('axios');
          const xr = await axios.get('https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json');
          if (xr.data && xr.data.usd && xr.data.usd.egp) {
              cachedUsdRate = xr.data.usd.egp;
              lastRateFetch = Date.now();
          }
      }
  } catch (e) {
      console.warn("Backend exchange rate fetch failed:", e.message);
  }

  res.json({
    success: true,
    currency: settings.currency || '$',
    siteName: settings.site_name || 'Smart Grocer',
    paymentMethods: settings.paymentMethods || null,
    socialLinks: settings.social_links || '[]',
    usdEgpRate: cachedUsdRate || 50.85, // Secure fallback
    basicPriceUsd: parseFloat(settings.basic_plan_price) || 10,
    proPriceUsd: parseFloat(settings.pro_plan_price) || 25,
    // Pinned EGP prices: shown to Egyptian visitors as fixed values, independent of the live rate
    basicPriceEgp: parseFloat(settings.basic_plan_egp) || 199,
    proPriceEgp: parseFloat(settings.pro_plan_egp) || 599
  });
});

// Public Stats Route (used by homepage)
app.get('/api/stats/public', async (req, res) => {
  try {
    const User = require('./models/User');
    const Sale = require('./models/Sale');

    const totalUsers = await User.countDocuments({ role: 'store_owner' });
    const totalSales = await Sale.countDocuments();

    res.json({
      success: true,
      data: {
        users: totalUsers,
        sales: totalSales
      }
    });
  } catch (err) {
    res.json({ success: false, data: { users: 0, sales: 0 } });
  }
});

// Real-time Push Notifications SSE
const { setupSSE } = require('./utils/sse');
setupSSE(app);

// Initialize Cron Jobs
require('./cron/subscriptionCron');
require('./cron/backupCron');
require('./cron/aiReporterCron');

app.use('/api/auth', require('./routes/auth'));
app.use('/api/products', require('./routes/products'));
app.use('/api/sales', require('./routes/sales'));
app.use('/api/customers', require('./routes/customers'));
app.use('/api/branches', require('./routes/branches'));
app.use('/api/reports', require('./routes/reports'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/messages', require('./routes/messages'));
app.use('/api/payments', require('./routes/payments'));
app.use('/api/subscription', require('./routes/subscription'));
app.use('/api/cron', require('./routes/cron'));
app.use('/api/support', require('./routes/support'));

// Serve frontend: home page for "/", existing .html files, real 404 page for everything else
app.get('*', (req, res) => {
  const notFound = () => res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
  if (req.path === '/' ) {
    return res.sendFile(path.join(__dirname, 'public', 'index.html'));
  }
  if (req.path.endsWith('.html')) {
    const htmlFile = path.join(__dirname, 'public', req.path);
    return res.sendFile(htmlFile, err => {
        if (err && err.code === 'ENOENT') {
            if (!res.headersSent) notFound();
        } else if (err) {
            console.error('File send error:', err.message);
            if (!res.headersSent) res.status(500).end();
        }
    });
  }
  notFound();
});
// Global JSON Error Handler (Prevents returning HTML on API errors like CORS)
app.use((err, req, res, next) => {
    console.error('⚠️ [Express Error]:', err.message);
    if (!res.headersSent) {
        res.status(err.status || 500).json({ success: false, message: err.message || 'Internal Server Error' });
    }
});

// Start server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 SmartGrocer server running on http://localhost:${PORT}`);
});

// OWASP 2026: Mishandling of Exceptional Conditions (Fail-Safe global catchers)
process.on('uncaughtException', (err) => {
    console.error('🔥 [CRITICAL] Uncaught Exception Detected:', err);
    // Keeps process alive despite uncaught synchronous errors (DoS prevention)
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('🔥 [CRITICAL] Unhandled Promise Rejection at:', promise, 'reason:', reason);
    // Keeps process alive despite unhandled async errors
});
