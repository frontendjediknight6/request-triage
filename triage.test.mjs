import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createApp } from "./server.mjs";

const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };

async function start(t, classify) {
  const server = createApp(classify).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function post(base, body) {
  const reply = await fetch(`${base}/api/triage`, { method: "POST", body });
  return { code: reply.status, body: await reply.json() };
}

test("корректная заявка возвращает тему и черновик", async (t) => {
  const base = await start(t);
  for (const [text, topic] of [
    ["Когда доставка?", "delivery"],
    ["Какая цена?", "pricing"],
    ["Здравствуйте", "other"],
  ]) {
    const { code, body } = await post(base, JSON.stringify({ text }));
    assert.equal(code, 200);
    assert.deepEqual(body, {
      status: "ready",
      topic,
      draft: "Спасибо за обращение. Уточним детали заявки.",
    });
  }
});

test("неподходящий ввод возвращает 400 и не доходит до модели", async (t) => {
  let calls = 0;
  const base = await start(t, async () => { calls += 1; });
  for (const input of ["", "{", "null", "[]", "{}", '{"text":""}', '{"text":"  \\n"}', '{"text":42}', '{"text":null}']) {
    assert.deepEqual(await post(base, input), { code: 400, body: { status: "invalid_input" } }, input);
  }
  assert.equal(calls, 0);
});

test("сбои имитатора переводят заявку на ручной разбор", async (t) => {
  const base = await start(t);
  for (const label of ["[timeout]", "[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
    assert.deepEqual(await post(base, JSON.stringify({ text: label })), { code: 200, body: MANUAL_REVIEW }, label);
  }
});

test("неподходящая структура ответа модели переводит на ручной разбор", async (t) => {
  let output;
  const base = await start(t, async () => output);
  for (output of [undefined, "null", "[]", "{}", '{"topic":"other","draft":5}', '{"topic":["other"],"draft":"x"}']) {
    assert.deepEqual(await post(base, '{"text":"x"}'), { code: 200, body: MANUAL_REVIEW }, String(output));
  }
});

test("ожидание ограничено, даже если модель игнорирует signal", async (t) => {
  let signal;
  const base = await start(t, (_text, options) => {
    signal = options.signal;
    return new Promise(() => {});
  });
  const startedAt = performance.now();
  assert.deepEqual(await post(base, '{"text":"x"}'), { code: 200, body: MANUAL_REVIEW });
  const elapsed = performance.now() - startedAt;
  assert.ok(elapsed >= 290 && elapsed < 1_000, `${elapsed} мс`);
  assert.equal(signal.aborted, true);
});

// Запускает настоящий скрипт из index.html с минимальной заменой DOM.
async function loadPage(base) {
  const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  const elements = {};
  const document = { querySelector: (selector) => (elements[selector] ??= { textContent: "", value: "" }) };
  let submit;
  document.querySelector("form").addEventListener = (_type, handler) => { submit = handler; };
  new Function("document", "fetch", script)(document, (path, options) => fetch(base + path, options));
  return {
    elements,
    submit(text) {
      elements["#message"].value = text;
      return submit({ preventDefault() {} });
    },
  };
}

test("страница очищает предыдущий черновик при сбое", async (t) => {
  const { elements, submit } = await loadPage(await start(t));

  await submit("Когда доставка?");
  assert.equal(elements["#topic"].textContent, "Доставка");
  assert.match(elements["#draft"].textContent, /Спасибо за обращение/);
  assert.equal(elements["#result"].hidden, false);

  await submit("[error]");
  assert.match(elements["#status"].textContent, /вручную/);
  assert.equal(elements["#topic"].textContent, "");
  assert.equal(elements["#draft"].textContent, "");
  assert.equal(elements["#result"].hidden, true);
  assert.equal(elements["button"].disabled, false);
});
