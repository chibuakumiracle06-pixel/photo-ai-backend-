require("dotenv").config();

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const path = require("path");

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);

const PORT = Number(process.env.PORT || 3000);
const FRONTEND_URL = (process.env.FRONTEND_URL || "").trim();
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const GROQ_MODEL = process.env.GROQ_MODEL || "llama-3.3-70b-versatile";
const IMAGE_MODEL = process.env.IMAGE_MODEL || "gpt-image-1";

app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
  contentSecurityPolicy: false
}));

const allowedOrigins = new Set(
  [FRONTEND_URL, "http://localhost:3000", "http://127.0.0.1:3000"]
    .filter(Boolean)
    .map(value => value.replace(/\/$/, ""))
);

app.use(cors({
  origin(origin, callback) {
    // Same-origin browser requests and command-line health checks may omit Origin.
    if (!origin || allowedOrigins.has(origin.replace(/\/$/, ""))) {
      return callback(null, true);
    }
    return callback(new Error("Origin not allowed by CORS"));
  }
}));

app.use(express.json({ limit: "64kb" }));

const chatLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  limit: Number(process.env.CHAT_DAILY_LIMIT || 30),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Daily chat limit reached. Please try again tomorrow." }
});

const imageLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  limit: Number(process.env.IMAGE_DAILY_LIMIT || 5),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Daily image limit reached. Please try again tomorrow." }
});

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    service: "photo-ai",
    chatConfigured: Boolean(GROQ_API_KEY),
    imageConfigured: Boolean(OPENAI_API_KEY)
  });
});

function cleanMessages(input) {
  if (!Array.isArray(input)) return null;
  const allowedRoles = new Set(["user", "assistant"]);
  const messages = input.slice(-12).map(item => {
    if (!item || !allowedRoles.has(item.role) || typeof item.content !== "string") {
      return null;
    }
    const content = item.content.trim().slice(0, 4000);
    if (!content) return null;
    return { role: item.role, content };
  });
  if (messages.some(item => item === null)) return null;
  if (!messages.length || messages[messages.length - 1].role !== "user") return null;
  return messages;
}

app.post("/api/chat", chatLimiter, async (req, res) => {
  if (!GROQ_API_KEY) {
    return res.status(503).json({ error: "Chat is temporarily unavailable because the service is not configured." });
  }

  const messages = cleanMessages(req.body && req.body.messages);
  if (!messages) {
    return res.status(400).json({ error: "Please send a valid message." });
  }

  try {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${GROQ_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        messages: [
          {
            role: "system",
            content: "You are PHOTO AI, a helpful assistant in a photo-focused app. Be clear, respectful, and honest. Do not claim to remember information unless it is present in the conversation. Do not infer hidden traits, diagnose emotions, or pressure users to share personal information. Keep ordinary answers concise; provide detail when asked."
          },
          ...messages
        ],
        temperature: 0.7,
        max_tokens: 900
      }),
      signal: AbortSignal.timeout(45000)
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error("Groq request failed:", response.status, data.error?.message || "No provider message");
      return res.status(502).json({ error: "The chat service could not complete that request. Please try again." });
    }

    const reply = data.choices?.[0]?.message?.content;
    if (typeof reply !== "string" || !reply.trim()) {
      return res.status(502).json({ error: "The chat service returned an empty reply. Please try again." });
    }
    return res.json({ reply: reply.trim() });
  } catch (error) {
    console.error("Chat error:", error.message);
    return res.status(504).json({ error: "The chat service timed out. Please try again." });
  }
});

app.post("/api/generate", imageLimiter, async (req, res) => {
  if (!OPENAI_API_KEY) {
    return res.status(503).json({ error: "Image generation is temporarily unavailable because the service is not configured." });
  }

  const prompt = req.body && req.body.prompt;
  if (typeof prompt !== "string" || prompt.trim().length < 3) {
    return res.status(400).json({ error: "Describe the image you want to create." });
  }
  if (prompt.length > 1000) {
    return res.status(400).json({ error: "Please keep image descriptions under 1,000 characters." });
  }

  const allowedSizes = new Set(["1024x1024", "1024x1536", "1536x1024"]);
  const size = allowedSizes.has(req.body.size) ? req.body.size : "1024x1024";

  try {
    const response = await fetch("https://api.openai.com/v1/images/generations", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${OPENAI_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: IMAGE_MODEL,
        prompt: prompt.trim(),
        size,
        n: 1
      }),
      signal: AbortSignal.timeout(120000)
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error("OpenAI image request failed:", response.status, data.error?.message || "No provider message");
      return res.status(502).json({ error: "Image generation failed. Please try again later." });
    }

    const image = data.data?.[0]?.b64_json;
    if (!image) {
      console.error("Image response did not contain b64_json");
      return res.status(502).json({ error: "The image service returned no image. Please try again." });
    }

    return res.json({ image: `data:image/png;base64,${image}` });
  } catch (error) {
    console.error("Image generation error:", error.message);
    return res.status(504).json({ error: "Image generation timed out. Please try again." });
  }
});

// Serve the website and API from the same Render service.
app.use(express.static(path.join(__dirname, "public"), {
  extensions: ["html"],
  maxAge: "1h"
}));

app.get("*", (req, res) => {
  if (req.path.startsWith("/api/")) {
    return res.status(404).json({ error: "API route not found." });
  }
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.use((err, _req, res, _next) => {
  console.error("Request error:", err.message);
  if (err.message === "Origin not allowed by CORS") {
    return res.status(403).json({ error: "This website origin is not allowed." });
  }
  return res.status(500).json({ error: "Unexpected server error." });
});

app.listen(PORT, () => {
  console.log(`PHOTO AI server listening on port ${PORT}`);
});
