import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
let activePort = PORT;

loadDotEnv();

const { geminiApiKey, sarvamApiKey } = resolveApiKeys();

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon"
};

const server = createServer(async (req, res) => {
  try {
    addCorsHeaders(res);

    const routePath = getRoutePath(req);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (routePath === "/api/campaign") {
      if (req.method !== "POST") {
        redirectHome(res);
        return;
      }

      await handleCampaign(req, res);
      return;
    }

    if (routePath === "/api/speech") {
      if (req.method !== "POST") {
        redirectHome(res);
        return;
      }

      await handleSpeech(req, res);
      return;
    }

    if (req.method === "GET" || req.method === "HEAD") {
      await serveStatic(req, res);
      return;
    }

    redirectHome(res);
  } catch (error) {
    console.error(error);
    sendJson(res, 500, {
      error: error.message || "Something went wrong on the local server. Please try again."
    });
  }
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    const fallbackPort = activePort + 1;
    console.error(`Port ${activePort} is already in use. Trying port ${fallbackPort} instead.`);
    activePort = fallbackPort;
    server.listen(fallbackPort);
    return;
  }

  throw error;
});

server.listen(activePort, () => {
  console.log(`AI Campaign Generator running at http://localhost:${activePort}`);
});

async function handleCampaign(req, res) {
  if (!geminiApiKey) {
    sendJson(res, 500, { error: "Gemini API key is missing. Add it to .env as GEMINI_API_KEY or VITE_GEMINI_API_KEY." });
    return;
  }

  const { businessName, targetAudience } = await readJsonBody(req);
  const cleanBusinessName = cleanInput(businessName);
  const cleanTargetAudience = cleanInput(targetAudience);

  if (!cleanBusinessName || !cleanTargetAudience) {
    sendJson(res, 400, { error: "Please enter both the business name and target audience." });
    return;
  }

  const prompt = [
    `Write a polished 150-word business campaign for "${cleanBusinessName}".`,
    `Target audience: "${cleanTargetAudience}".`,
    "Make it persuasive, specific, easy to read aloud, and suitable for a short audio ad.",
    "Return only the campaign text."
  ].join(" ");

  let data;

  try {
    data = await postVendorJson(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${geminiApiKey}`,
      {},
      {
        contents: [
          {
            parts: [
              {
                text: prompt
              }
            ]
          }
        ]
      },
      "Google Gemini"
    );
  } catch (error) {
    sendJson(res, 200, {
      campaign: buildFallbackCampaign(cleanBusinessName, cleanTargetAudience),
      warning: friendlyGeminiMessage(error)
    });
    return;
  }

  const campaign = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";

  if (!campaign) {
    sendJson(res, 502, { error: "Gemini returned an empty campaign. Please try again." });
    return;
  }

  sendJson(res, 200, { campaign });
}

async function handleSpeech(req, res) {
  if (!sarvamApiKey) {
    sendJson(res, 500, { error: "Sarvam API key is missing. Add it to .env as SARVAM_API_KEY." });
    return;
  }

  const { text } = await readJsonBody(req);
  const cleanText = cleanInput(text);

  if (!cleanText) {
    sendJson(res, 400, { error: "There is no campaign text to convert to speech." });
    return;
  }

  const inputs = splitTextForSarvam(cleanText);

  const data = await postVendorJson(
    "https://api.sarvam.ai/text-to-speech",
    {
      "api-subscription-key": sarvamApiKey,
      "Content-Type": "application/json"
    },
    {
      inputs,
      target_language_code: "en-IN",
      speaker: "priya",
      model: "bulbul:v3"
    },
    "Sarvam AI text-to-speech"
  );

  const audioBase64 = Array.isArray(data.audios) ? data.audios[0] : "";

  if (!audioBase64) {
    sendJson(res, 502, { error: "Sarvam AI did not return audio. Check the speaker/model settings and try again." });
    return;
  }

  sendJson(res, 200, {
    audioBase64,
    audios: data.audios
  });
}

async function serveStatic(req, res) {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }

  const requestedPath = url.pathname === "/" ? "/ai-campaign-generator.html" : url.pathname;
  const decodedPath = decodeURIComponent(requestedPath);
  const filePath = normalize(join(__dirname, decodedPath));

  if (!filePath.startsWith(normalize(__dirname))) {
    sendJson(res, 403, { error: "Forbidden." });
    return;
  }

  try {
    const body = await readFile(filePath);
    res.writeHead(200, {
      "Content-Type": mimeTypes[extname(filePath)] || "application/octet-stream"
    });

    if (req.method === "HEAD") {
      res.end();
      return;
    }

    res.end(body);
  } catch {
    redirectHome(res);
  }
}

async function postVendorJson(url, headers, body, serviceName) {
  let response;

  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body)
    });
  } catch {
    throw new Error(`${serviceName} could not be reached from the local server. Check internet access and try again.`);
  }

  const rawText = await response.text();
  let data = {};

  if (rawText) {
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new Error(`${serviceName} returned a response the local server could not read.`);
    }
  }

  if (!response.ok) {
    const detail = data.error?.message || data.error || data.message || response.statusText || "request failed";
    throw new Error(`${serviceName} error: ${detail}`);
  }

  return data;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";

    req.on("data", (chunk) => {
      body += chunk;

      if (body.length > 1_000_000) {
        req.destroy();
        reject(new Error("Request body is too large."));
      }
    });

    req.on("end", () => {
      if (!body) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error("Request body must be valid JSON."));
      }
    });

    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET,HEAD,POST,OPTIONS",
    "Access-Control-Allow-Origin": "*",
    "Content-Type": "application/json; charset=utf-8"
  });
  res.end(JSON.stringify(payload));
}

function addCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,HEAD,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function redirectHome(res) {
  res.writeHead(302, {
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET,HEAD,POST,OPTIONS",
    "Access-Control-Allow-Origin": "*",
    Location: "/"
  });
  res.end();
}

function getRoutePath(req) {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname.replace(/\/+$/, "");
  return path || "/";
}

function cleanInput(value) {
  return typeof value === "string" ? value.trim() : "";
}

function splitTextForSarvam(text) {
  const maxLength = 500;
  const words = text.split(/\s+/);
  const chunks = [];
  let current = "";

  for (const word of words) {
    if (word.length > maxLength) {
      if (current) {
        chunks.push(current);
        current = "";
      }

      for (let index = 0; index < word.length; index += maxLength) {
        chunks.push(word.slice(index, index + maxLength));
      }

      continue;
    }

    const next = current ? `${current} ${word}` : word;

    if (next.length > maxLength) {
      chunks.push(current);
      current = word;
    } else {
      current = next;
    }
  }

  if (current) {
    chunks.push(current);
  }

  return chunks;
}

function buildFallbackCampaign(businessName, targetAudience) {
  return `${businessName} is ready to make every day easier, smarter, and more memorable for ${targetAudience}. Discover a business built around what people actually need: clear value, dependable service, and a warm experience from the first interaction. Whether customers are choosing something new, solving a daily challenge, or looking for a brand they can trust, ${businessName} brings quality and care together in one simple promise. Every detail is designed to save time, spark confidence, and create a reason to come back. For ${targetAudience}, this is more than another option. It is a better way to choose, connect, and move forward. Try ${businessName} today and feel the difference a thoughtful business can make.`;
}

function friendlyGeminiMessage(error) {
  const message = error.message || "";

  if (/quota|billing|credit/i.test(message)) {
    return "Gemini could not generate because the account quota is exceeded, so a local fallback campaign was used.";
  }

  if (/api key|authentication|unauthorized/i.test(message)) {
    return "Gemini could not generate because the API key needs attention, so a local fallback campaign was used.";
  }

  return "Gemini could not generate right now, so a local fallback campaign was used.";
}

function loadDotEnv() {
  const envPath = join(__dirname, ".env");

  if (!existsSync(envPath)) {
    return;
  }

  const lines = readFileSync(envPath, "utf8").split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();

    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) {
      continue;
    }

    const [key, ...valueParts] = trimmed.split("=");
    const value = valueParts.join("=").trim().replace(/^["']|["']$/g, "");

    if (!process.env[key.trim()]) {
      process.env[key.trim()] = value;
    }
  }
}

function resolveApiKeys() {
  let geminiKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY || "";
  let sarvamKey = process.env.SARVAM_API_KEY || process.env.VITE_SARVAM_API_KEY || "";

  return {
    geminiApiKey: geminiKey,
    sarvamApiKey: sarvamKey
  };
}
