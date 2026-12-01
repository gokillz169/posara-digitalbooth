import crypto from 'node:crypto';
import 'dotenv/config';
import compression from 'compression';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { PLAN_META, getCurrentCycleKey, getPlanPriceInfo } from './src/utils/subscription.ts';
import type { BillingCycle, PlanTier } from './src/utils/subscription.ts';
import {
  POSARA_DEFAULT_QRIS_STATIC,
  POSARA_OFFICIAL_MERCHANT,
  buildDynamicQrisPayload,
  validateQrisPayload
} from './src/utils/qris.ts';
import {
  SlidingWindowRateLimiter,
  TtlLruCache
} from './src/utils/rateLimit.ts';
import {
  calculateFulfillmentQuota,
  createMidtransSnapTransaction,
  verifyMidtransSignature,
} from './src/utils/midtrans.ts';
import { createClient } from '@supabase/supabase-js';
import { generateOrderInvoiceNumber } from './src/utils/invoice.ts';

const supabaseAdmin = process.env.SUPABASE_SERVICE_ROLE_KEY && process.env.SUPABASE_PROJECT_URL
  ? createClient(process.env.SUPABASE_PROJECT_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { autoRefreshToken: false, persistSession: false } })
  : null; 

function getBearerToken(req: express.Request): string {
  const value = req.headers.authorization || '';
  return value.startsWith('Bearer ') ? value.slice(7) : '';
} 

async function getAuthenticatedCustomer(req: express.Request) {
  if (!supabaseAdmin) return null;
  const token = getBearerToken(req);
  if (!token) return null;
  const { data } = await supabaseAdmin.auth.getUser(token);
  return data.user || null;
} 

async function fulfillMidtransPayment(body: Record<string, unknown>): Promise<boolean> {
  if (!supabaseAdmin || !verifyMidtransSignature(body as any)) return false;
  const orderId = String(body.order_id || '');
  const status = String(body.transaction_status || '');
  const fraud = String(body.fraud_status || '');
  const paid = ['settlement', 'capture'].includes(status) && (fraud === '' || fraud === 'accept');
  if (!paid || !orderId) return true;
  const { data: request } = await supabaseAdmin.from('upgrade_requests').select('*').eq('request_id', orderId).maybeSingle();
  if (!request || request.status === 'paid') return true;
  if (Number(body.gross_amount) !== Number(request.amount_idr)) return false;
  const { data: existingPlan } = await supabaseAdmin
    .from('user_plans')
    .select('credits_remaining')
    .eq('id', request.uid)
    .maybeSingle();
  const nextQuota = calculateFulfillmentQuota(
    request.requested_plan,
    typeof existingPlan?.credits_remaining === 'number' ? existingPlan.credits_remaining : 0
  );
  const currentCycle = getCurrentCycleKey();
  const { error } = await supabaseAdmin.from('upgrade_requests').update({
    status: 'paid',
    payment_method: 'midtrans',
    payment_note: `Midtrans ${body.payment_type || 'payment'}`,
    midtrans_transaction_id: String(body.transaction_id || ''),
    midtrans_payment_type: String(body.payment_type || ''),
    updated_at: new Date().toISOString()
  }).eq('request_id', orderId).eq('status', 'pending');
  if (error) return false;
  const { error: planError } = await supabaseAdmin.from('user_plans').upsert({
    id: request.uid,
    user_id: request.uid,
    email: request.email,
    plan: nextQuota.plan,
    credits_total: nextQuota.creditsTotal,
    credits_remaining: nextQuota.creditsRemaining,
    cycle_key: currentCycle,
    updated_at: new Date().toISOString()
  });
  if (planError) {
    // Allow Midtrans retry to finish fulfillment when Supabase plan write fails.
    await supabaseAdmin.from('upgrade_requests').update({ status: 'pending', updated_at: new Date().toISOString() }).eq('request_id', orderId).eq('status', 'paid');
    return false;
  }
  return true;
} 

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const isProduction = process.env.NODE_ENV === 'production';
const PORT = isProduction ? Number(process.env.PORT) || 3000 : 3000;

// Anti-DoS per-IP rate limiters (calibrated for shared venue Wi-Fi + viral spikes)
const apiGlobalLimiter = new SlidingWindowRateLimiter({
  maxRequests: 300,
  windowMs: 60_000,
  maxEntries: 5000
});
const qrisGenerateLimiter = new SlidingWindowRateLimiter({
  maxRequests: 45,
  windowMs: 60_000,
  maxEntries: 5000
});
const qrisValidateLimiter = new SlidingWindowRateLimiter({
  maxRequests: 30,
  windowMs: 60_000,
  maxEntries: 5000
});
const midtransCreateLimiter = new SlidingWindowRateLimiter({
  maxRequests: 10,
  windowMs: 60_000,
  maxEntries: 5000
});
const kioskPinLimiter = new SlidingWindowRateLimiter({
  maxRequests: 8,
  windowMs: 15 * 60_000,
  maxEntries: 2000
});
const qrCodeCache = new TtlLruCache<{
  dynamicPayload: string;
  qrDataUrl: string;
}>({ maxEntries: 600, ttlMs: 15 * 60_000 });

function isPaidTier(tier: unknown): tier is Exclude<PlanTier, 'free'> {
  return tier === 'weekend' || tier === 'creator' || tier === 'studio';
}

function isValidBillingCycle(cycle: unknown): cycle is BillingCycle {
  return cycle === 'once' || cycle === 'monthly' || cycle === 'yearly';
}

function resolveAuthoritativeMerchantQris(): string {
  const envQris = (process.env.POSARA_QRIS_STATIC || '').trim();
  if (envQris && validateQrisPayload(envQris).valid) {
    return envQris;
  }
  return POSARA_DEFAULT_QRIS_STATIC;
}

const AUTHORITATIVE_MERCHANT_QRIS = resolveAuthoritativeMerchantQris();
const AUTHORITATIVE_MERCHANT_VALIDATION = validateQrisPayload(AUTHORITATIVE_MERCHANT_QRIS);

let cachedPlansCycleKey = '';
let cachedPlansPayloadJson = '';

function getSerializedPlansPayload(): string {
  const cycleKey = getCurrentCycleKey();
  if (cachedPlansCycleKey !== cycleKey || !cachedPlansPayloadJson) {
    cachedPlansCycleKey = cycleKey;
    cachedPlansPayloadJson = JSON.stringify({
      plans: PLAN_META,
      pricingMatrix: {
        weekendOnce: getPlanPriceInfo('weekend', 'monthly'),
        creatorMonthly: getPlanPriceInfo('creator', 'monthly'),
        creatorYearly: getPlanPriceInfo('creator', 'yearly'),
        studioMonthly: getPlanPriceInfo('studio', 'monthly'),
        studioYearly: getPlanPriceInfo('studio', 'yearly')
      },
      serverCycleKey: cycleKey
    });
  }
  return cachedPlansPayloadJson;
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  // Trust forwarded headers only when explicitly enabled by deployment configuration.
  // Never let arbitrary clients rotate their apparent IP to bypass rate limits.
  app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);
  app.use(compression());

  // Security headers (preserve iFrame embeddability inside studio preview)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=()');
    if (isProduction) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    const scriptSrc = isProduction
      ? "script-src 'self' https://app.midtrans.com https://app.sandbox.midtrans.com; "
      : "script-src 'self' 'unsafe-inline' https://app.midtrans.com https://app.sandbox.midtrans.com; ";
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; " +
      scriptSrc +
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
      "font-src 'self' https://fonts.gstatic.com; " +
      "img-src 'self' data: blob: https: *.supabase.co *.googleusercontent.com; " +
      "connect-src 'self' ws: wss: https://*.supabase.co https://app.midtrans.com https://app.sandbox.midtrans.com https://api.midtrans.com https://api.sandbox.midtrans.com; " +
      "frame-src 'self' https://accounts.google.com https://app.midtrans.com https://app.sandbox.midtrans.com; " +
      "object-src 'none'; " +
      "base-uri 'self'; " +
      "media-src 'self' blob:; " +
      "worker-src 'self' blob:;"
    );
    next();
  });

  // Strict tight payload cap (16kb) + rate limit across all /api routes to block DoS / billing spikes
  app.use('/api', express.json({ limit: '16kb' }), (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const verdict = apiGlobalLimiter.consume(clientIp);
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      res.status(429).json({
        error: `Terlalu banyak permintaan dari IP Anda. Coba lagi dalam ${verdict.retryAfterSeconds} detik.`
      });
      return;
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'posara-backend',
      timestamp: new Date().toISOString(),
      serverCycleKey: getCurrentCycleKey(),
      qrisReady: AUTHORITATIVE_MERCHANT_VALIDATION.valid,
      merchant: {
        name: AUTHORITATIVE_MERCHANT_VALIDATION.merchantName || POSARA_OFFICIAL_MERCHANT.name,
        city: AUTHORITATIVE_MERCHANT_VALIDATION.merchantCity || POSARA_OFFICIAL_MERCHANT.city,
        nmid: AUTHORITATIVE_MERCHANT_VALIDATION.nmid || POSARA_OFFICIAL_MERCHANT.nmid
      }
    });
  });

  app.post('/api/midtrans/notification', async (req, res) => {
    const ok = await fulfillMidtransPayment(req.body || {});
    res.status(ok ? 200 : 400).json({ ok });
  });

  app.post('/api/kiosk/verify-pin', async (req, res) => {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const verdict = kioskPinLimiter.consume(clientIp);
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      res.status(429).json({
        valid: false,
        error: `Terlalu banyak percobaan PIN. Coba lagi dalam ${verdict.retryAfterSeconds} detik.`
      });
      return;
    }

    const inputPin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    if (!/^[0-9]{4,6}$/.test(inputPin)) {
      res.status(400).json({ valid: false, error: 'Format PIN tidak valid.' });
      return;
    }

    if (!supabaseAdmin) {
      res.status(503).json({ valid: false, error: 'Verifikasi PIN server belum dikonfigurasi.' });
      return;
    }

    const { data, error } = await supabaseAdmin
      .from('booth_settings')
      .select('kiosk_pin')
      .eq('id', 'main')
      .maybeSingle();

    if (error || typeof data?.kiosk_pin !== 'string' || !/^[0-9]{4,6}$/.test(data.kiosk_pin)) {
      res.status(503).json({ valid: false, error: 'PIN Kiosk belum dikonfigurasi secara aman.' });
      return;
    }

    const expectedPin = String(data.kiosk_pin).trim();
    const a = Buffer.from(inputPin, 'utf8');
    const b = Buffer.from(expectedPin, 'utf8');
    const valid = a.length === b.length && crypto.timingSafeEqual(a, b);
    res.status(valid ? 200 : 403).json({ valid });
  });

  app.post('/api/midtrans/create', async (req, res) => {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const verdict = midtransCreateLimiter.consume(clientIp);
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      res.status(429).json({
        error: `Terlalu banyak permintaan transaksi. Tunggu ${verdict.retryAfterSeconds} detik.`
      });
      return;
    }

    const user = await getAuthenticatedCustomer(req);
    if (!user || !user.email) {
      res.status(401).json({ error: 'Login diperlukan sebelum pembayaran.' });
      return;
    }
    const { tier, billingCycle } = req.body || {};
    if (!isPaidTier(tier) || !isValidBillingCycle(billingCycle)) {
      res.status(400).json({ error: 'Paket atau siklus pembayaran tidak valid.' });
      return;
    }
    const price = getPlanPriceInfo(tier, billingCycle === 'once' ? 'monthly' : billingCycle);
    const orderId = generateOrderInvoiceNumber(tier);
    const request = {
      request_id: orderId,
      uid: user.id,
      email: user.email,
      display_name: user.user_metadata?.full_name || user.email,
      requested_plan: tier,
      billing_cycle: price.billingCycle,
      amount_idr: price.amountIdr,
      reference_code: orderId,
      invoice_number: orderId,
      payment_note: '',
      payment_method: 'midtrans',
      status: 'pending'
    };
    if (!supabaseAdmin) {
      res.status(503).json({ error: 'Supabase server belum dikonfigurasi.' });
      return;
    }
    const { error } = await supabaseAdmin.from('upgrade_requests').insert(request);
    if (error) {
      res.status(409).json({ error: 'Gagal membuat order pembayaran.' });
      return;
    }
    try {
      const transaction = await createMidtransSnapTransaction({ orderId, grossAmount: price.amountIdr, planTier: tier, billingCycle: price.billingCycle, customerName: request.display_name, customerEmail: user.email, appBaseUrl: process.env.APP_URL });
      res.json({ ...transaction, orderId });
    } catch (error) {
      console.error('Midtrans /api/midtrans/create failed:', error);
      await supabaseAdmin.from('upgrade_requests').delete().eq('request_id', orderId);
      res.status(502).json({ error: 'Layanan pembayaran Midtrans sedang tidak tersedia. Silakan coba beberapa saat lagi.' });
    }
  });

  app.get('/api/plans', (_req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(getSerializedPlansPayload());
  });

  app.post('/api/qris/validate', (req, res) => {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const verdict = qrisValidateLimiter.consume(clientIp);
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      res.status(429).json({
        valid: false,
        error: `Terlalu banyak validasi. Tunggu ${verdict.retryAfterSeconds} detik.`
      });
      return;
    }

    const qrisString = typeof req.body?.qrisString === 'string' ? req.body.qrisString : '';
    const validation = validateQrisPayload(qrisString);
    if (!validation.valid) {
      res.status(400).json(validation);
      return;
    }
    res.json(validation);
  });

  app.post('/api/qris/generate', async (req, res) => {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const verdict = qrisGenerateLimiter.consume(clientIp);
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      res.status(429).json({
        configured: false,
        error: `Terlalu sering membuat kode QRIS. Tunggu ${verdict.retryAfterSeconds} detik.`
      });
      return;
    }

    const { tier, billingCycle, referenceCode } = req.body ?? {};

    if (!isPaidTier(tier)) {
      res.status(400).json({ error: 'Paket langganan tidak valid.' });
      return;
    }
    if (!isValidBillingCycle(billingCycle)) {
      res.status(400).json({ error: 'Siklus tagihan tidak valid.' });
      return;
    }
    if (
      (tier === 'weekend' && billingCycle !== 'once') ||
      (tier !== 'weekend' && billingCycle === 'once')
    ) {
      res.status(400).json({ error: 'Kombinasi paket dan siklus tagihan tidak valid.' });
      return;
    }

    const cycleInput = billingCycle === 'yearly' ? 'yearly' : 'monthly';
    const priceInfo = getPlanPriceInfo(tier, cycleInput);

    const safeRef =
      typeof referenceCode === 'string'
        ? referenceCode.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 25)
        : '';

    // Server-authoritative merchant QRIS prevents client-side merchant swapping (quishing defense)
    if (!AUTHORITATIVE_MERCHANT_VALIDATION.valid) {
      res.status(500).json({
        configured: false,
        error: 'Konfigurasi QRIS merchant bermasalah.'
      });
      return;
    }

    try {
      const cacheKey = `${tier}:${priceInfo.billingCycle}:${safeRef}:${AUTHORITATIVE_MERCHANT_QRIS.slice(-12)}`;
      let cached = qrCodeCache.get(cacheKey);
      if (!cached) {
        const dynamicPayload = buildDynamicQrisPayload(
          AUTHORITATIVE_MERCHANT_QRIS,
          priceInfo.amountIdr,
          safeRef
        );
        const svgMarkup = await QRCode.toString(dynamicPayload, {
          type: 'svg',
          margin: 2,
          errorCorrectionLevel: 'M',
          color: {
            dark: '#001632',
            light: '#ffffff'
          }
        });
        const qrDataUrl = `data:image/svg+xml;base64,${Buffer.from(svgMarkup, 'utf8').toString('base64')}`;
        cached = { dynamicPayload, qrDataUrl };
        qrCodeCache.set(cacheKey, cached);
      }

      res.json({
        configured: true,
        tier,
        billingCycle: priceInfo.billingCycle,
        amountIdr: priceInfo.amountIdr,
        referenceCode: safeRef,
        merchantName: AUTHORITATIVE_MERCHANT_VALIDATION.merchantName || POSARA_OFFICIAL_MERCHANT.name,
        merchantCity: AUTHORITATIVE_MERCHANT_VALIDATION.merchantCity || POSARA_OFFICIAL_MERCHANT.city,
        nmid: AUTHORITATIVE_MERCHANT_VALIDATION.nmid || POSARA_OFFICIAL_MERCHANT.nmid,
        acquirerDomain:
          AUTHORITATIVE_MERCHANT_VALIDATION.acquirerDomain || POSARA_OFFICIAL_MERCHANT.acquirerDomain,
        dynamicPayload: cached.dynamicPayload,
        qrDataUrl: cached.qrDataUrl
      });
    } catch {
      res.status(500).json({
        configured: false,
        error: 'Gagal membuat QRIS dinamis. Silakan ulangi beberapa saat lagi.'
      });
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Endpoint API tidak ditemukan.' });
  });

  app.use(
    '/api',
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      const status =
        typeof err === 'object' &&
        err !== null &&
        'status' in err &&
        typeof (err as { status?: unknown }).status === 'number'
          ? (err as { status: number }).status
          : 400;
      if (status === 413) {
        res.status(413).json({ error: 'Ukuran payload melebihi batas aman (maksimal 16KB).' });
        return;
      }
      res.status(status >= 400 && status < 600 ? status : 400).json({
        error: 'Format permintaan JSON tidak valid.'
      });
    }
  );

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        watch: null
      },
      appType: 'spa'
    });

    // Prevent Vite 8's client script from attempting an unused HMR WebSocket connection in Cloud Run / iframe preview
    app.get('/@vite/client', async (_req, res, next) => {
      try {
        const transformed = await vite.transformRequest('/@vite/client');
        if (!transformed) {
          next();
          return;
        }
        const safeClientCode = transformed.code
          .replace('console.debug("[vite] connecting...");', '/* [vite] HMR disabled */')
          .replace('transport.connect(createHMRHandler(handleMessage));', '/* [vite] HMR WebSocket disabled */')
          .replace('setupForwardConsoleHandler(transport, forwardConsole);', '/* [vite] console forwarding disabled */');

        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(safeClientCode);
      } catch (err) {
        next(err);
      }
    });

    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    const indexPath = path.join(distDir, 'index.html');
    const cachedIndexHtml = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, 'utf8') : null;

    app.use(
      express.static(distDir, {
        index: false,
        maxAge: '7d',
        setHeaders: (res, filePath) => {
          if (filePath.includes(`${path.sep}assets${path.sep}`) && /\.[a-f0-9]{8}\./i.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        }
      })
    );

    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      if (cachedIndexHtml) {
        res.type('html').send(cachedIndexHtml);
        return;
      }
      res.sendFile(indexPath);
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`POSARA server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start POSARA server:', err);
  process.exit(1);
});
