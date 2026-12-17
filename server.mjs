import { createServer } from "node:http";
import { readFile, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { classify as mockClassify } from "./mock-ai.mjs";

const MODEL_TIMEOUT_MS = 300;
const TOPICS = ["delivery", "pricing", "other"];
const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };

const html = await readFile(new URL("./index.html", import.meta.url));

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

// Возвращает текст заявки или null, если ввод не подходит.
function parseInput(body) {
  try {
    const text = JSON.parse(body)?.text;
    return typeof text === "string" && text.trim() ? text : null;
  } catch {
    return null;
  }
}

// Ответ модели не считается надёжным: проверяем формат, тему и черновик.
function parseModelOutput(output) {
  const { topic, draft } = JSON.parse(output);
  if (!TOPICS.includes(topic)) throw new Error("Unexpected topic");
  if (typeof draft !== "string" || !draft.trim()) throw new Error("Empty draft");
  return { status: "ready", topic, draft };
}

// Signal отменяет работу модели, а race ограничивает ожидание,
// даже если модель игнорирует signal.
async function classifyWithTimeout(classify, text) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("Model timeout"));
      controller.abort();
    }, MODEL_TIMEOUT_MS);
  });
  try {
    return await Promise.race([classify(text, { signal: controller.signal }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function triage(classify, text) {
  try {
    return parseModelOutput(await classifyWithTimeout(classify, text));
  } catch (error) {
    console.error("Manual review:", error.message);
    return MANUAL_REVIEW;
  }
}

async function handleTriage(classify, request, response) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const text = parseInput(Buffer.concat(chunks).toString("utf8"));
  if (text === null) return json(response, 400, { status: "invalid_input" });
  return json(response, 200, await triage(classify, text));
}

export function createApp(classify = mockClassify) {
  return createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }
    if (request.method !== "POST" || request.url !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }
    try {
      await handleTriage(classify, request, response);
    } catch {
      json(response, 500, { status: "server_error" });
    }
  });
}

// Слушаем порт только при прямом запуске, чтобы тесты могли импортировать createApp.
if (process.argv[1] && (await realpath(process.argv[1])) === fileURLToPath(import.meta.url)) {
  createApp().listen(Number(process.env.PORT || 3000), "127.0.0.1");
}
