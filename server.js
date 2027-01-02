require('dotenv').config();
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');


const app = express();
app.set('trust proxy', 1);


const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-change-me-on-render';
if (!process.env.JWT_SECRET) console.warn('WARNING: JWT_SECRET not set, using dev fallback');


function signToken(payload){
  const body = Buffer.from(JSON.stringify({...payload, exp: Date.now() + 30*24*60*60*1000})).toString("base64url");
  const sig = crypto.createHmac("sha256", JWT_SECRET).update(body).digest("base64url");
  return body + "." + sig;
}
function verifyToken(token){
  try{
    if (!token) return null;
    const parts = token.split(".");
    if(parts.length !== 2) return null;
    const expSig = crypto.createHmac("sha256", JWT_SECRET).update(parts[0]).digest("base64url");
    const a = Buffer.from(parts[1]); const b = Buffer.from(expSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const data = JSON.parse(Buffer.from(parts[0], "base64url").toString());
    if(data.exp < Date.now()) return null;
    return data;
  }catch(e){ return null; }
}
function isPremiumReq(req){
  const auth = req.headers.authorization || "";
  const token = auth.replace("Bearer ", "");
  return !!verifyToken(token);
}


const allowedOrigins = [
  (process.env.FRONTEND_URL || "").replace(/\/$/, ""),
  'http://localhost:3000',
  'http://127.0.0.1:5500'
].filter(Boolean);


app.use(cors({
  origin: function (origin, callback) {
    if (!origin) return callback(null, true);
    const clean = origin.replace(/\/$/, "");
    if (allowedOrigins.includes(clean)) return callback(null, true);
    if (clean.endsWith('.github.io')) return callback(null, true);
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(clean)) return callback(null, true);
    if (clean === 'capacitor://localhost' || clean === 'https://localhost') return callback(null, true);
    console.log("Blocked CORS origin:", clean);
    return callback(new Error('Not allowed by CORS'));
  }
}));


app.use(express.json({ limit: '1mb' }));


const chatLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => isPremiumReq(req),
  message: { error: 'Daily chat limit reached. Try again tomorrow or go Premium.' }
});


const imageLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => isPremiumReq(req),
  message: { error: 'Daily image limit reached. Try again tomorrow or go Premium.' }
});


const GROQ_MODEL = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';
const IMAGE_MODEL = process.env.IMAGE_MODEL || 'gpt-image-1';


function serverError(res, err, where) {
  console.error(where, err);
  return res.status(500).json({ error: 'Server error. Please try again.' });
}


app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'photo-ai-backend' });
});
app.get('/', (req, res) => res.json({ ok: true, service: 'photo-ai-backend' }));


app.post('/api/chat', chatLimiter, async (req, res) => {
  try {
    const messages = req.body && req.body.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'No messages' });
    }
    if (!process.env.GROQ_API_KEY) {
      return res.status(500).json({ error: 'Chat service not configured' });
    }
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`
      },
      body: JSON.stringify({ model: GROQ_MODEL, messages: messages })
    });
    const data = await r.json();
    if (!r.ok) {
      console.error('Groq error', r.status, data);
      return res.status(r.status).json({ error: 'Chat service failed' });
    }
    const reply = data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content
      : 'No reply';
    return res.json({ reply: reply });
  } catch (e) {
    return serverError(res, e, 'chat');
  }
});


app.post('/api/generate', imageLimiter, async (req, res) => {
  try {
    const prompt = req.body && req.body.prompt;
    if (!prompt || typeof prompt !== 'string' || prompt.trim().length < 2) {
      return res.status(400).json({ error: 'No prompt' });
    }
    if (!process.env.OPENAI_API_KEY) {
      return res.status(500).json({ error: 'Image service not configured' });
    }
    const size = req.body.size || '1024x1024';
    const allowedSizes = ['1024x1024', '1024x1536', '1536x1024'];
    const finalSize = allowedSizes.includes(size) ? size : '1024x1024';
    const r = await fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`
      },
      body: JSON.stringify({
        model: IMAGE_MODEL,
        prompt: prompt.trim().slice(0, 1000),
        size: finalSize,
        n: 1
      })
    });
    const data = await r.json();
    if (!r.ok) {
      console.error('OpenAI error', r.status, data);
      return res.status(r.status).json({ error: 'Image service failed' });
    }
    const first = data.data && data.data[0];
    if (!first) return res.status(500).json({ error: 'Image service failed' });
    if (first.b64_json) return res.json({ image: `data:image/png;base64,${first.b64_json}` });
    if (first.url) return res.json({ image: first.url });
    return res.status(500).json({ error: 'Image service failed' });
  } catch (e) {
    return serverError(res, e, 'generate');
  }
});


const PAYSTACK_PRICES = { NGN: 150000, USD: 500, EUR: 500, GBP: 400, KES: 65000, GHS: 6000, ZAR: 9500 };


app.post('/api/verify-premium', async (req, res) => {
  try {
    const reference = req.body && req.body.reference;
    const currency = req.body && req.body.currency;
    if (!reference) return res.status(400).json({ premium: false, error: 'No reference' });
    if (!process.env.PAYSTACK_SECRET_KEY) {
      return res.status(500).json({ premium: false, error: 'Payment not configured' });
    }
    const r = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { 'Authorization': `Bearer ${process.env.PAYSTACK_SECRET_KEY}` }
    });
    const data = await r.json();
    const cur = data.data && data.data.currency;
    const amt = data.data && Number(data.data.amount);
    const expected = PAYSTACK_PRICES[cur];
    const ok = data.data
      && data.data.status === 'success'
      && data.data.reference === reference
      && expected !== undefined
      && amt === expected
      && (!currency || currency === cur);
    if (ok) {
      const email = data.data.customer && data.data.customer.email ? data.data.customer.email : "unknown";
      const token = signToken({ email: email, plan: "premium" });
      return res.json({ premium: true, token: token });
    }
    console.error('Paystack verify mismatch', { cur, amt, expected, reference });
    return res.status(400).json({ premium: false, error: 'Not verified' });
  } catch (e) {
    return serverError(res, e, 'verify-premium');
  }
});


app.post('/api/verify-flutterwave', async (req, res) => {
  try {
    const transaction_id = req.body && req.body.transaction_id;
    const tx_ref = req.body && req.body.tx_ref;
    if (!transaction_id || !tx_ref) {
      return res.status(400).json({ premium: false, error: 'Missing transaction details' });
    }
    if (!process.env.FLUTTERWAVE_SECRET_KEY) {
      return res.status(500).json({ premium: false, error: 'Payment not configured' });
    }
    const r = await fetch(`https://api.flutterwave.com/v3/transactions/${encodeURIComponent(transaction_id)}/verify`, {
      headers: { 'Authorization': `Bearer ${process.env.FLUTTERWAVE_SECRET_KEY}` }
    });
    const data = await r.json();
    const ok = data.data
      && data.data.status === 'successful'
      && data.data.tx_ref === tx_ref
      && Number(data.data.amount) === 5
      && data.data.currency === 'USD';
    if (ok) {
      const email = data.data.customer && data.data.customer.email ? data.data.customer.email : "unknown";
      const token = signToken({ email: email, plan: "premium" });
      return res.json({ premium: true, token: token });
    }
    return res.status(400).json({ premium: false, error: 'Not verified' });
  } catch (e) {
    return serverError(res, e, 'verify-flutterwave');
  }
});


const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Backend running on port', PORT));