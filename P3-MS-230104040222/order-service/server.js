// order-service.js - MS6 FIX
// Pola keamanan: Trust Gateway via x-user-id, fallback ke Auth /verify
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const http = require('http');
const axios = require('axios');
const { randomUUID } = require('crypto');

const app = express();
app.use(cors());
app.use(express.json());

// ===== Konfigurasi =====
const PORT = process.env.PORT || 5002;
const AUTH_URL = process.env.AUTH_URL || 'http://localhost:4001';
const PRODUCT_URL = process.env.PRODUCT_URL || 'http://localhost:5001';

const keepAliveAgent = new http.Agent({ keepAlive: true });

const axiosAuth = axios.create({
  baseURL: AUTH_URL,
  timeout: 12000,
  httpAgent: keepAliveAgent,
  validateStatus: () => true,
});

const axiosProd = axios.create({
  baseURL: PRODUCT_URL,
  timeout: 12000,
  httpAgent: keepAliveAgent,
  validateStatus: () => true,
});

// ===== Logger =====
app.use((req, _res, next) => {
  console.log(`[ORDER REQ] ${req.method} ${req.url}, auth='${req.headers.authorization || ''}', x-user-id='${req.headers['x-user-id'] || ''}'`);
  next();
});

// ===== In-memory store (demo) =====
// @type {Record<string, any>}
const ORDERS = {};

// ===== Auth middleware: trust gateway -> fallback verify ke auth-service =====
async function authVerify(req, res, next) {
  // 1) Trust Gateway (paling cepat)
  const userIdFromGateway = req.headers['x-user-id'];
  if (userIdFromGateway) {
    req.user = { id: String(userIdFromGateway), via: 'gateway' };
    return next();
  }

  // 2) Fallback: verifikasi ke Auth-Service (delegasi)
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) {
    return res.status(401).json({ message: 'Authorization Bearer <token> wajib' });
  }
  try {
    const r = await axiosAuth.get('/verify', { headers: { Authorization: auth } });
    if (r.status >= 200 && r.status < 300) {
      req.user = { ...r.data?.user || { id: 'unknown' }, via: 'auth-verify' };
      return next();
    }
    return res.status(401).json({ message: 'Token tidak valid/expired (verify failed)', detail: r.data });
  } catch (e) {
    return res.status(401).json({ message: 'Token tidak valid/expired (auth-service unreachable)', error: e.response?.data || e.message });
  }
}

// ===== Health =====
app.get('/', (_req, res) => res.json({ service: 'order-service', ok: true }));

// ===== Helper: Ambil produk (opsional) =====
async function getProduct(productId, authHeader, userHeaders) {
  try {
    const r = await axiosProd.get(`/products/${encodeURIComponent(productId)}`, {
      headers: {
        ...(authHeader ? { Authorization: authHeader } : {}),
        ...(userHeaders || {}),
      },
    });
    if (r.status >= 200 && r.status < 300) return r.data;
    return null;
  } catch (_e) {
    return null;
  }
}

// ===== Create Order =====
app.post('/orders', authVerify, async (req, res) => {
  const { productId, quantity, notes } = req.body || {};

  if (!productId || (typeof productId !== 'string' && typeof productId !== 'number')) {
    return res.status(400).json({ message: 'productId wajib' });
  }
  const qty = Number(quantity);
  if (!Number.isFinite(qty) || qty <= 0) {
    return res.status(400).json({ message: 'quantity wajib (angka > 0)' });
  }

  // (opsional) lookup produk untuk price
  const product = await getProduct(
    String(productId),
    req.headers.authorization || '',
    {
      'x-user-id': req.headers['x-user-id'] || '',
      'x-user-role': req.headers['x-user-role'] || '',
    }
  );

  const price = product?.price ?? null;
  const amount = price != null ? price * qty : null;
  
  const id = randomUUID();
  const now = new Date().toISOString();

  const order = {
    id,
    userId: req.user?.id || 'unknown',
    productId: String(productId),
    quantity: qty,
    notes: notes || null,
    price,

    amount,
    status: 'CREATED',
    createdAt: now,
    updatedAt: now,
    verifiedBy: req.user?.via || 'unknown',
  };

  ORDERS[id] = order;
  return res.status(201).json(order);
});

// ===== List own orders =====
app.get('/orders', authVerify, (req, res) => {
  const userId = req.user?.id || 'unknown';
  const list = Object.values(ORDERS).filter((o) => o.userId === userId);
  return res.json({ data: list });
});

// ===== Detail order =====
app.get('/orders/:id', authVerify, (req, res) => {
  const o = ORDERS[req.params.id];
  if (!o) return res.status(404).json({ message: 'Order tidak ditemukan' });
  if (o.userId !== (req.user?.id || 'unknown')) return res.status(403).json({ message: 'Forbidden' });
  return res.json(o);
});

// ===== Cancel =====
app.patch('/orders/:id/cancel', authVerify, (req, res) => {
  const o = ORDERS[req.params.id];
  if (!o) return res.status(404).json({ message: 'Order tidak ditemukan' });
  if (o.userId !== (req.user?.id || 'unknown')) return res.status(403).json({ message: 'Forbidden' });
  o.status = 'CANCELED';
  o.updatedAt = new Date().toISOString();
  return res.json(o);
});

// ===== 404 & Error handler =====
app.use((req, res, _next) => {
  res.status(404).json({ message: 'Route tidak ditemukan di order-service', path: req.originalUrl });
});
app.use((err, _req, res, _next) => {
  console.error('[ORDER] Error:', err);
  if (!res.headersSent) res.status(500).json({ message: 'Kesalahan internal order-service', error: err.message || String(err) });
});

// ===== Start =====
app.listen(PORT, () => console.log(`🚀 order-service listening on http://localhost:${PORT} (AUTH_URL=${AUTH_URL})`));