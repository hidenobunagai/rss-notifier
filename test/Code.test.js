// Tests for Code.js (Apps Script): parsing, read state, batching and LINE delivery.
// The harness stubs the GAS APIs, so bun test can call the code directly.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { el, loadGas, okFetch, rss } from "./gas-harness.js";

const FEED = "https://example.com/feed";
const LINE_PUSH_URL = "https://api.line.me/v2/bot/message/push";
const LINE_SETUP = {
  lineChannelAccessToken: "token",
  lineTargetId: "U1234567890",
  feedUrls: JSON.stringify([FEED]),
  // An empty read state: without one, the first check only baselines the feed
  ["seenIds:" + FEED]: "[]",
};

const rawItemsFor = (n) =>
  Array.from({ length: n }, (_, i) => ({
    title: `A${i + 1}`,
    link: `${FEED}/${i + 1}`,
    guid: `a${i + 1}`,
    pubDate: `Tue, ${String(i + 1).padStart(2, "0")} Sep 2026 00:00:00 GMT`,
  }));

const withoutSeen = (props) =>
  Object.fromEntries(Object.entries(props).filter(([key]) => !key.startsWith("seenIds:")));

// Stored seenIds are hashed; compare them against hashed raw IDs.
const keysOf = (api, ids) => ids.map((id) => api.seenKey(id));

// Article titles from the calls made to the LINE push endpoint
function sentTitles(captured) {
  return captured
    .filter((c) => c.url === LINE_PUSH_URL)
    .flatMap((c) => JSON.parse(c.params.payload).messages.map((m) => m.text))
    .flatMap((text) => [...text.matchAll(/- タイトル: (.+)$/gm)].map((m) => m[1]));
}

describe("parseRssChannel / fetchFeedItems", () => {
  test("RSS の item から id（guid → link → title|pubDate）と日時を取り出す", () => {
    const root = rss([
      { title: "guid あり", link: "https://example.com/1", guid: "g1", pubDate: "Tue, 15 Sep 2026 09:00:00 GMT" },
      { title: "link のみ", link: "https://example.com/2" },
      { title: "どちらも無し", pubDate: "Tue, 15 Sep 2026 10:00:00 GMT" },
    ]);
    const { api } = loadGas({ root, fetch: okFetch() });
    expect(api.fetchFeedItems(FEED)).toEqual([
      { id: "g1", title: "guid あり", link: "https://example.com/1", date: new Date("2026-09-15T09:00:00Z") },
      { id: "https://example.com/2", title: "link のみ", link: "https://example.com/2", date: new Date(0) },
      { id: "どちらも無し|Tue, 15 Sep 2026 10:00:00 GMT", title: "どちらも無し", link: "", date: new Date("2026-09-15T10:00:00Z") },
    ]);
  });

  test("RSS 1.0 (RDF) items use rdf:about as the ID and dc:date as the date", () => {
    const root = el("RDF", "", [
      el("channel", "", [el("title", "Hatena")]),
      el(
        "item",
        "",
        [el("title", "R1"), el("link", "https://example.com/r1"), el("date", "2026-09-15T09:00:00+09:00")],
        { about: "https://example.com/r1#about" },
      ),
      el("item", "", [el("title", "R2"), el("link", "/r2")]),
    ]);
    const { api } = loadGas({ root, fetch: okFetch() });
    expect(api.fetchFeedItems(FEED)).toEqual([
      { id: "https://example.com/r1#about", title: "R1", link: "https://example.com/r1", date: new Date("2026-09-15T00:00:00Z") },
      { id: "https://example.com/r2", title: "R2", link: "https://example.com/r2", date: new Date(0) },
    ]);
  });

  test("feed text is decoded with the header charset, else the XML declaration, else UTF-8", () => {
    const decodeWith = (headers, head) => {
      const calls = [];
      const fetch = () => ({
        getResponseCode: () => 200,
        getHeaders: () => headers,
        getContentText: (charset) => {
          calls.push(charset);
          return charset === "ISO-8859-1" ? head : "";
        },
      });
      const { api } = loadGas({ root: rss([]), fetch });
      api.fetchFeedItems(FEED);
      return calls.filter((c) => c !== "ISO-8859-1");
    };
    const sjis = '<?xml version="1.0" encoding="Shift_JIS"?><rss>';
    expect(decodeWith({ "content-type": "text/xml; charset=EUC-JP" }, sjis)).toEqual(["EUC-JP"]);
    expect(decodeWith({ "Content-Type": "text/xml" }, sjis)).toEqual(["Shift_JIS"]);
    expect(decodeWith({}, "\u00EF\u00BB\u00BF" + sjis)).toEqual(["Shift_JIS"]);
    expect(decodeWith({}, "<rss>")).toEqual(["UTF-8"]);
  });

  test("an <atom:link> inside an RSS 2.0 item does not shadow <link>", () => {
    const ATOM_NS = "http://www.w3.org/2005/Atom";
    const item = el("item", "", [
      el("title", "T"),
      el("link", "", [], { rel: "self", href: "https://example.com/self" }, ATOM_NS),
      el("link", "https://example.com/article"),
    ]);
    const root = el("rss", "", [el("channel", "", [item])]);
    const { api } = loadGas({ root, fetch: okFetch() });
    expect(api.fetchFeedItems(FEED)[0].link).toBe("https://example.com/article");
  });

  test("取得が 4xx / 5xx なら例外にする", () => {
    const root = rss([]);
    const { api } = loadGas({
      root,
      fetch: () => ({ getResponseCode: () => 500, getContentText: () => "", getHeaders: () => ({}) }),
    });
    expect(() => api.fetchFeedItems(FEED)).toThrow("Fetch failed 500");
  });
});

describe("fetchFeed retries", () => {
  const respond = (code, headers = {}) => ({
    getResponseCode: () => code,
    getContentText: () => "",
    getHeaders: () => headers,
  });
  const scripted = (steps, calls) => () => {
    calls.push(1);
    const next = steps.shift();
    if (next instanceof Error) throw next;
    return next;
  };

  test("5xx は指数バックオフでリトライし、成功すれば記事を返す", () => {
    const calls = [];
    const root = rss([{ title: "A1", link: "https://example.com/1", guid: "a1" }]);
    const { api, sleeps } = loadGas({ root, fetch: scripted([respond(500), respond(503), respond(200)], calls) });
    expect(api.fetchFeedItems(FEED).map((it) => it.id)).toEqual(["a1"]);
    expect(calls.length).toBe(3);
    expect(sleeps).toEqual([1000, 2000]);
  });

  test("429 の Retry-After（小文字ヘッダ）が待機時間になる", () => {
    const calls = [];
    const { api, sleeps } = loadGas({
      root: rss([]),
      fetch: scripted([respond(429, { "retry-after": "7" }), respond(200)], calls),
    });
    api.fetchFeedItems(FEED);
    expect(calls.length).toBe(2);
    expect(sleeps).toEqual([7000]);
  });

  test("長い Retry-After は 30 秒で頭打ちになる", () => {
    const { api, sleeps } = loadGas({
      root: rss([]),
      fetch: scripted([respond(503, { "Retry-After": "3600" }), respond(200)], []),
    });
    api.fetchFeedItems(FEED);
    expect(sleeps).toEqual([30000]);
  });

  test("通信エラーもリトライする", () => {
    const calls = [];
    const { api, sleeps } = loadGas({
      root: rss([]),
      fetch: scripted([new Error("timeout"), respond(200)], calls),
    });
    api.fetchFeedItems(FEED);
    expect(calls.length).toBe(2);
    expect(sleeps).toEqual([1000]);
  });

  test("404 はリトライせず 1 回で例外にする", () => {
    const calls = [];
    const { api, sleeps } = loadGas({ root: rss([]), fetch: scripted([respond(404), respond(200)], calls) });
    expect(() => api.fetchFeedItems(FEED)).toThrow("Fetch failed 404");
    expect(calls.length).toBe(1);
    expect(sleeps).toEqual([]);
  });

  test("5xx が続く場合は上限まで試してから例外にする", () => {
    const calls = [];
    const { api } = loadGas({
      root: rss([]),
      fetch: scripted([respond(500), respond(500), respond(500), respond(200)], calls),
    });
    expect(() => api.fetchFeedItems(FEED)).toThrow("Fetch failed 500");
    expect(calls.length).toBe(3);
  });
});

describe("conditional GET (ETag / Last-Modified)", () => {
  const respond = (code, headers = {}) => ({
    getResponseCode: () => code,
    getContentText: () => "",
    getHeaders: () => headers,
  });

  test("200 の ETag / Last-Modified を保存し、次回は条件付きで取得して 304 なら記事なしにする", () => {
    const sentHeaders = [];
    const steps = [
      respond(200, { ETag: '"v1"', "Last-Modified": "Tue, 15 Sep 2026 09:00:00 GMT" }),
      respond(304),
    ];
    const fetch = (url, params) => {
      sentHeaders.push((params && params.headers) || {});
      return steps.shift();
    };
    const root = rss([{ title: "A1", link: "https://example.com/1", guid: "a1" }]);
    const { api, get } = loadGas({ root, fetch });
    expect(api.fetchFeedItems(FEED).map((it) => it.id)).toEqual(["a1"]);
    expect(get("feedEtag:" + FEED)).toBe('"v1"');
    expect(get("feedLastModified:" + FEED)).toBe("Tue, 15 Sep 2026 09:00:00 GMT");
    expect(api.fetchFeedItems(FEED)).toEqual([]);
    expect(sentHeaders[1]).toEqual({
      "If-None-Match": '"v1"',
      "If-Modified-Since": "Tue, 15 Sep 2026 09:00:00 GMT",
    });
  });

  test("保存済みの検証子だけを送る（ETag のみ）", () => {
    const sentHeaders = [];
    const fetch = (url, params) => {
      sentHeaders.push((params && params.headers) || {});
      return respond(304);
    };
    const { api } = loadGas({
      root: rss([]),
      fetch,
      properties: { ["feedEtag:" + FEED]: '"v9"' },
    });
    expect(api.fetchFeedItems(FEED)).toEqual([]);
    expect(sentHeaders[0]).toEqual({ "If-None-Match": '"v9"' });
  });

  test("200 が検証子を返さなくなったら保存済みの検証子を消す", () => {
    const { api, get } = loadGas({
      root: rss([]),
      fetch: () => respond(200, {}),
      properties: { ["feedEtag:" + FEED]: '"old"', ["feedLastModified:" + FEED]: "Tue, 01 Sep 2026 00:00:00 GMT" },
    });
    api.fetchFeedItems(FEED);
    expect(get("feedEtag:" + FEED)).toBeUndefined();
    expect(get("feedLastModified:" + FEED)).toBeUndefined();
  });

  test("パースできない 200 では検証子を保存せず、次回は全文を再取得して記事を取り戻す", () => {
    const sentHeaders = [];
    const fetch = (url, params) => {
      sentHeaders.push((params && params.headers) || {});
      return respond(200, { ETag: '"v1"', "Last-Modified": "Tue, 15 Sep 2026 09:00:00 GMT" });
    };
    // The harness's XmlService.parse always succeeds, so an unsupported root
    // element stands in for a body that cannot be parsed as a feed.
    let currentRoot = el("html");
    const { api, get } = loadGas({ root: () => currentRoot, fetch });
    expect(() => api.fetchFeedItems(FEED)).toThrow("Unsupported feed root: html");
    expect(get("feedEtag:" + FEED)).toBeUndefined();
    expect(get("feedLastModified:" + FEED)).toBeUndefined();

    currentRoot = rss([{ title: "A1", link: "https://example.com/1", guid: "a1" }]);
    expect(api.fetchFeedItems(FEED).map((it) => it.id)).toEqual(["a1"]);
    // No validators were stored by the failed run, so the retry fetched the
    // full body instead of being answered 304 for content it never parsed.
    expect(sentHeaders[1]).toEqual({});
    expect(get("feedEtag:" + FEED)).toBe('"v1"');
    expect(get("feedLastModified:" + FEED)).toBe("Tue, 15 Sep 2026 09:00:00 GMT");
  });

  test("304 の run では通知も既読状態の変更もしない", () => {
    const captured = [];
    const fetch = (url, params) => {
      captured.push({ url, params });
      if (url === FEED) return respond(304);
      return respond(200, {});
    };
    const { api, get } = loadGas({ properties: LINE_SETUP, fetch, root: rss(rawItemsFor(2)) });
    api.processFeed(FEED);
    expect(captured.filter((c) => c.url === LINE_PUSH_URL)).toEqual([]);
    expect(get("seenIds:" + FEED)).toBe("[]");
  });
});

describe("retryAfterMs", () => {
  const NOW = Date.parse("Wed, 21 Oct 2026 07:28:00 GMT");

  test("delay-seconds form is converted to milliseconds", () => {
    const { api } = loadGas();
    expect(api.retryAfterMs({ "Retry-After": "7" }, NOW)).toBe(7000);
    expect(api.retryAfterMs({ "retry-after": "0" }, NOW)).toBe(0);
    expect(api.retryAfterMs({ "Retry-After": " 12 " }, NOW)).toBe(12000);
  });

  test("HTTP-date form waits until that date, and a past date means retry now", () => {
    const { api } = loadGas();
    expect(api.retryAfterMs({ "Retry-After": "Wed, 21 Oct 2026 07:28:07 GMT" }, NOW)).toBe(7000);
    expect(api.retryAfterMs({ "Retry-After": "Wed, 21 Oct 2026 07:27:00 GMT" }, NOW)).toBe(0);
  });

  test("absent or invalid values return null so the caller uses its backoff", () => {
    const { api } = loadGas();
    expect(api.retryAfterMs({}, NOW)).toBeNull();
    expect(api.retryAfterMs({ "Retry-After": "" }, NOW)).toBeNull();
    expect(api.retryAfterMs({ "Retry-After": "soon" }, NOW)).toBeNull();
    expect(api.retryAfterMs({ "Retry-After": "-5" }, NOW)).toBeNull();
  });

  test("a feed 429 with an HTTP-date Retry-After waits until that date (capped behaviour preserved)", () => {
    const respond = (code, headers = {}) => ({
      getResponseCode: () => code,
      getContentText: () => "",
      getHeaders: () => headers,
    });
    const steps = [respond(429, { "Retry-After": new Date(Date.now() + 7000).toUTCString() }), respond(200)];
    const calls = [];
    const scripted = () => {
      calls.push(1);
      const next = steps.shift();
      if (next instanceof Error) throw next;
      return next;
    };
    const { api, sleeps } = loadGas({ root: rss([]), fetch: scripted });
    api.fetchFeedItems(FEED);
    expect(calls.length).toBe(2);
    expect(sleeps.length).toBe(1);
    // HTTP-date has one-second precision, so allow truncation slack
    expect(sleeps[0]).toBeGreaterThanOrEqual(5000);
    expect(sleeps[0]).toBeLessThanOrEqual(7000);
  });

  test("a LINE 429 with an HTTP-date Retry-After waits until that date", () => {
    const respond = (code, headers = {}) => ({
      getResponseCode: () => code,
      getContentText: () => "",
      getHeaders: () => headers,
    });
    const codes = [respond(429, { "Retry-After": new Date(Date.now() + 7000).toUTCString() }), respond(200)];
    const scripted = () => {
      const next = codes.shift();
      if (next instanceof Error) throw next;
      return next;
    };
    const { api, sleeps } = loadGas({ fetch: scripted });
    api.postToLineInChunks("token", "target", ["hello"], []);
    expect(sleeps.length).toBe(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(5000);
    expect(sleeps[0]).toBeLessThanOrEqual(7000);
  });
});

describe("safeParseDate", () => {
  test("未指定・空文字・解析不能は 1970-01-01 (Date(0))", () => {
    const { api } = loadGas();
    expect(api.safeParseDate("").getTime()).toBe(0);
    expect(api.safeParseDate(undefined).getTime()).toBe(0);
    expect(api.safeParseDate("not a date").getTime()).toBe(0);
  });

  test("ISO 8601 と RFC 822 を解析できる", () => {
    const { api } = loadGas();
    expect(api.safeParseDate("2026-09-15T00:00:00Z").toISOString()).toBe("2026-09-15T00:00:00.000Z");
    expect(api.safeParseDate("Tue, 15 Sep 2026 09:00:00 GMT").toISOString()).toBe("2026-09-15T09:00:00.000Z");
  });
});

describe("normalizeLineMessage", () => {
  test("上限以内はそのまま", () => {
    const { api } = loadGas();
    expect(api.normalizeLineMessage("hello", 5000)).toBe("hello");
  });

  test("上限超過は maxLen 文字に丸めて末尾を … にする", () => {
    const { api } = loadGas();
    const out = api.normalizeLineMessage("a".repeat(20), 10);
    expect(out.length).toBe(10);
    expect(out.endsWith("…")).toBe(true);
  });

  test("空文字は空文字", () => {
    const { api } = loadGas();
    expect(api.normalizeLineMessage("", 10)).toBe("");
  });

  test("切り詰め位置がサロゲートペアの途中ならペアごと落とす", () => {
    const { api } = loadGas();
    // 9 a's + 😀 (2 code units) + b's: maxLen 11 gives limit 10, which
    // would cut the emoji in half and leave a lone high surrogate.
    const out = api.normalizeLineMessage("a".repeat(9) + "\u{1F600}" + "b".repeat(10), 11);
    expect(out).toBe("a".repeat(9) + "…");
    expect(out.length).toBe(10);
  });

  test("サロゲートペアが丸ごと収まる場合は残す", () => {
    const { api } = loadGas();
    // 8 a's + 😀 = 10 code units: the pair fits inside limit 10 entirely.
    const out = api.normalizeLineMessage("a".repeat(8) + "\u{1F600}" + "b".repeat(10), 11);
    expect(out).toBe("a".repeat(8) + "\u{1F600}" + "…");
    expect(out.length).toBe(11);
  });
});

describe("postToLineInChunks", () => {
  test("5000 字を超えるメッセージはチャンク分割され、各 push は 5 件以内", () => {
    const captured = [];
    const { api } = loadGas({ fetch: okFetch(captured) });
    const messages = ["a".repeat(4000), "b".repeat(4000), "c".repeat(4000)];
    api.postToLineInChunks("token", "target", messages, []);

    expect(captured.length).toBeGreaterThan(0);
    const texts = captured.flatMap((c) => JSON.parse(c.params.payload).messages.map((m) => m.text));
    for (const t of texts) expect(t.length).toBeLessThanOrEqual(5000);
    for (const c of captured) {
      expect(JSON.parse(c.params.payload).messages.length).toBeLessThanOrEqual(5);
      expect(c.params.headers.Authorization).toBe("Bearer token");
    }
  });

  test("push が成功するたびに、含めた記事 index が呼び出し側の配列に積まれる", () => {
    const { api } = loadGas({ fetch: okFetch() });
    const messages = ["a".repeat(4000), "b".repeat(4000), "c".repeat(4000), "d".repeat(4000)];
    // one message per chunk; 5 chunks fit one push, so one push carries every index
    const sentIndexes = [];
    api.postToLineInChunks("token", "target", messages, sentIndexes);
    expect(sentIndexes).toEqual([[0, 1, 2, 3]]);

    // messages packed into one chunk still map back to their own indexes
    const merged = [];
    api.postToLineInChunks("token", "target", ["a", "b", "c".repeat(4000)], merged);
    expect(merged).toEqual([[0, 1, 2]]);
  });

  test("途中で push が失敗しても、成功した push 分の index は残る", () => {
    const { api } = loadGas({
      fetch: () => ({ getResponseCode: () => 500, getContentText: () => "", getHeaders: () => ({}) }),
    });
    const sentIndexes = [];
    expect(() =>
      api.postToLineInChunks("token", "target", Array.from({ length: 6 }, () => "a".repeat(4000)), sentIndexes),
    ).toThrow("LINE 送信エラー (500)");
    expect(sentIndexes).toEqual([]); // the first push failed too, so nothing is recorded
  });
});

// Pins the expected behaviour for the three missed-article paths measured on
// 2026-09-16 (caused by the date watermark), after moving to ID-based read state.
describe("postToLine retries", () => {
  const respond = (code, headers = {}) => ({ getResponseCode: () => code, getContentText: () => "", getHeaders: () => headers });
  const scripted = (codes, calls) => (url, params) => {
    calls.push(params.headers["X-Line-Retry-Key"]);
    const next = codes.shift();
    if (next instanceof Error) throw next;
    return typeof next === "number" ? respond(next) : next;
  };

  test("5xx is retried with exponential backoff and the same retry key", () => {
    const calls = [];
    const { api, sleeps } = loadGas({ fetch: scripted([500, 503, 200], calls) });
    api.postToLineInChunks("token", "target", ["hello"], []);
    expect(calls).toEqual(["uuid-1", "uuid-1", "uuid-1"]);
    expect(sleeps).toEqual([1000, 2000]);
  });

  test("409 on a retry means an earlier attempt was accepted", () => {
    const calls = [];
    const sent = [];
    const { api } = loadGas({ fetch: scripted([new Error("timeout"), 409], calls) });
    api.postToLineInChunks("token", "target", ["hello"], sent);
    expect(sent).toEqual([[0]]);
    expect(calls.length).toBe(2);
  });

  test("a lower-case retry-after header sets the wait", () => {
    const { api, sleeps } = loadGas({ fetch: scripted([respond(429, { "retry-after": "7" }), 200], []) });
    api.postToLineInChunks("token", "target", ["hello"], []);
    expect(sleeps).toEqual([7000]);
  });

  test("a long Retry-After is capped at 30 seconds", () => {
    const { api, sleeps } = loadGas({ fetch: scripted([respond(503, { "Retry-After": "3600" }), 200], []) });
    api.postToLineInChunks("token", "target", ["hello"], []);
    expect(sleeps).toEqual([30000]);
  });

  test("401 is not retried", () => {
    const calls = [];
    const { api } = loadGas({ fetch: scripted([401, 200], calls) });
    expect(() => api.postToLineInChunks("token", "target", ["hello"], [])).toThrow("(401)");
    expect(calls.length).toBe(1);
  });
});

describe("processFeed: ID ベースの既読", () => {
  const rawItems = (n) =>
    Array.from({ length: n }, (_, i) => ({
      title: `A${i + 1}`,
      link: `${FEED}/${i + 1}`,
      guid: `a${i + 1}`,
      pubDate: `Tue, ${String(i + 1).padStart(2, "0")} Sep 2026 00:00:00 GMT`,
    }));

  test("① 上限 5 件を超える新着は、古い方から 5 件ずつ次回以降に通知される（取りこぼし無し）", () => {
    const captured = [];
    const root = rss(rawItems(10));
    const { api, get } = loadGas({ properties: LINE_SETUP, fetch: okFetch(captured), root });

    api.processFeed(FEED);
    const first = sentTitles(captured);
    expect(first).toEqual(["A1", "A2", "A3", "A4", "A5"]); // the oldest five

    captured.length = 0;
    api.processFeed(FEED);
    const second = sentTitles(captured);
    expect(second).toEqual(["A6", "A7", "A8", "A9", "A10"]); // the rest follow in the next run

    // all ten are notified once each, oldest first
    expect([...first, ...second]).toEqual(rawItems(10).map((it) => it.title));

    // all ten are stored as read
    expect(JSON.parse(get("seenIds:" + FEED)).sort()).toEqual(keysOf(api, rawItems(10).map((it) => it.guid)).sort());
  });

  test("② pubDate が無いフィードでも、新しい記事が届けば通知される", () => {
    const captured = [];
    // Listed newest first, as feeds do; with no dates, that order decides
    const items = [
      { title: "B3", link: `${FEED}/b3` },
      { title: "B2", link: `${FEED}/b2` },
      { title: "B1", link: `${FEED}/b1` },
    ];
    const { api } = loadGas({
      properties: LINE_SETUP,
      fetch: okFetch(captured),
      root: () => rss(items),
    });

    api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual(["B1", "B2", "B3"]);

    items.unshift({ title: "B4", link: `${FEED}/b4` });
    captured.length = 0;
    api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual(["B4"]); // dated 1970, yet detected as new by its ID
  });

  test("③ LINE 送信が失敗したら既読にせず、次回の実行で全件再送される", () => {
    const captured = [];
    let lineCode = 500;
    const root = rss(rawItems(3));
    const fetch = (url, params) => {
      const code = url === LINE_PUSH_URL ? lineCode : 200;
      if (code < 400) captured.push({ url, params }); // record successful sends only
      return { getResponseCode: () => code, getContentText: () => "", getHeaders: () => ({}) };
    };
    const { api } = loadGas({ properties: LINE_SETUP, fetch, root });

    expect(() => api.processFeed(FEED)).toThrow("LINE 送信エラー (500)");
    expect(sentTitles(captured)).toEqual([]); // the send failed, so nothing becomes read

    lineCode = 200;
    captured.length = 0;
    api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual(["A1", "A2", "A3"]); // every article is sent exactly once
  });

  test("同じ記事は 2 度通知されない（通常経路）", () => {
    const captured = [];
    const root = rss(rawItems(3));
    const { api, get } = loadGas({ properties: LINE_SETUP, fetch: okFetch(captured), root });
    api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual(["A1", "A2", "A3"]);
    expect(JSON.parse(get("seenIds:" + FEED))).toEqual(keysOf(api, ["a1", "a2", "a3"]));

    captured.length = 0;
    api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual([]);
  });

  // If a push fails midway, articles already delivered by earlier pushes must
  // still become read; otherwise the next run sends them again.
  test("④ 2 チャンク目だけ 500 → 1 チャンク目の記事は再送されず、2 チャンク目は再送される", () => {
    const captured = [];
    let pushCount = 0;
    let failOnce = true;
    const fetch = (url, params) => {
      if (url !== LINE_PUSH_URL) {
        return { getResponseCode: () => 200, getContentText: () => "", getHeaders: () => ({}) };
      }
      pushCount++;
      // During the first run every push after the first fails (all retries included)
      const code = pushCount >= 2 && failOnce ? 500 : 200;
      if (code < 400) captured.push({ url, params });
      return { getResponseCode: () => code, getContentText: () => "", getHeaders: () => ({}) };
    };

    // One push holds 5 chunks. Raise the per-run cap to need more pushes
    // (with the real cap of 5, a run always fits in one push).
    const source = readFileSync(new URL("../Code.js", import.meta.url), "utf8").replace(
      "const MAX_NOTIFICATIONS_PER_RUN = 5;",
      "const MAX_NOTIFICATIONS_PER_RUN = 12;",
    );
    // 4000-character messages make one article per chunk, so 12 articles take
    // three pushes of 5 + 5 + 2 (LINE_MAX_MESSAGES_PER_PUSH stays 5).
    const items = rawItems(12).map((it) => ({ ...it, title: it.title + "x".repeat(4000) }));
    const { api, get } = loadGas({ properties: LINE_SETUP, fetch, root: () => rss(items), source });
    const titles = () => items.map((it) => it.title);

    // Run 1: push#1 (articles 1-5) succeeds, push#2 (6-10) keeps failing with 500;
    // the delivered part is saved as read before the error is thrown
    expect(() => api.processFeed(FEED)).toThrow("LINE 送信エラー (500)");
    expect(sentTitles(captured)).toEqual(titles().slice(0, 5));
    expect(pushCount).toBe(4); // push#1, then push#2 tried LINE_MAX_RETRIES (3) times

    // only the five delivered articles are read
    expect(JSON.parse(get("seenIds:" + FEED))).toEqual(keysOf(api, rawItems(5).map((it) => it.guid)));

    // Run 2: only articles 6-12 are sent (the first chunk is not resent)
    failOnce = false;
    pushCount = 0;
    captured.length = 0;
    api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual(titles().slice(5));
    expect(JSON.parse(get("seenIds:" + FEED)).length).toBe(12);
  });

  test("同一フィード内に重複記事がある場合、1度だけ通知され上限5件の枠を消費しない", () => {
    const captured = [];
    const items = [
      { title: "A1", link: `${FEED}/1`, guid: "a1", pubDate: "Tue, 01 Sep 2026 00:00:00 GMT" },
      { title: "A1", link: `${FEED}/1`, guid: "a1", pubDate: "Tue, 01 Sep 2026 00:00:00 GMT" },
      { title: "A2", link: `${FEED}/2`, guid: "a2", pubDate: "Tue, 02 Sep 2026 00:00:00 GMT" },
      { title: "A3", link: `${FEED}/3`, guid: "a3", pubDate: "Tue, 03 Sep 2026 00:00:00 GMT" },
      { title: "A3", link: `${FEED}/3`, guid: "a3", pubDate: "Tue, 03 Sep 2026 00:00:00 GMT" },
      { title: "A4", link: `${FEED}/4`, guid: "a4", pubDate: "Tue, 04 Sep 2026 00:00:00 GMT" },
      { title: "A5", link: `${FEED}/5`, guid: "a5", pubDate: "Tue, 05 Sep 2026 00:00:00 GMT" },
      { title: "A6", link: `${FEED}/6`, guid: "a6", pubDate: "Tue, 06 Sep 2026 00:00:00 GMT" },
    ];
    const root = rss(items);
    const { api, get } = loadGas({ properties: LINE_SETUP, fetch: okFetch(captured), root });

    api.processFeed(FEED);
    const titles = sentTitles(captured);
    // each duplicate is sent once and does not use up the cap: the five oldest distinct articles go first
    expect(titles).toEqual(["A1", "A2", "A3", "A4", "A5"]);

    // the stored seenIds have no duplicates
    const stored = JSON.parse(get("seenIds:" + FEED));
    expect(stored).toEqual(keysOf(api, ["a1", "a2", "a3", "a4", "a5"]));
    expect(new Set(stored).size).toBe(stored.length);
  });

  // Regression: feeds longer than the stored read state used to cycle items out
  // of seenIds and re-notify them on every run.
  for (const [label, count, guidPad] of [
    ["60 items with short IDs", 60, 3],
    ["40 items with 200-char IDs", 40, 200],
    ["250 items", 250, 3],
  ]) {
    test(`a static feed of ${label} sends nothing after markCurrentAsRead-equivalent baseline`, () => {
      const captured = [];
      const items = Array.from({ length: count }, (_, i) => ({
        title: `T${i}`,
        link: `${FEED}/${i}`,
        guid: "g" + String(i).padStart(guidPad, "x"),
        pubDate: new Date(Date.UTC(2026, 0, 1) + i * 3600e3).toUTCString(),
      }));
      const { api: base } = loadGas();
      const tracked = items.slice(-200).map((it) => it.guid);
      const seen = base.mergeSeenIds([], tracked, tracked);
      const { api } = loadGas({
        properties: { ...LINE_SETUP, ["seenIds:" + FEED]: JSON.stringify(seen) },
        fetch: okFetch(captured),
        root: () => rss(items),
      });
      for (let run = 0; run < 20; run++) api.processFeed(FEED);
      expect(sentTitles(captured)).toEqual([]);

      // A new article is still delivered exactly once
      items.push({ title: "NEW", link: `${FEED}/new`, guid: "new", pubDate: "Fri, 01 Jan 2027 00:00:00 GMT" });
      for (let run = 0; run < 3; run++) api.processFeed(FEED);
      expect(sentTitles(captured)).toEqual(["NEW"]);
    });
  }

  test("upgrading a 50-ID legacy state of a 100-item feed re-sends nothing", () => {
    const captured = [];
    const items = Array.from({ length: 100 }, (_, i) => ({
      title: `T${i}`,
      link: `${FEED}/${i}`,
      guid: `g${i}`,
      pubDate: new Date(Date.UTC(2026, 0, 1) + i * 3600e3).toUTCString(),
    }));
    const legacy = items.slice(-50).map((it) => it.guid); // what the old code stored
    const { api, get } = loadGas({
      properties: { ...LINE_SETUP, ["seenIds:" + FEED]: JSON.stringify(legacy) },
      fetch: okFetch(captured),
      root: () => rss(items),
    });
    for (let run = 0; run < 5; run++) api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual([]);
    expect(JSON.parse(get("seenIds:" + FEED)).every((key) => key.startsWith("h:"))).toBe(true);

    items.push({ title: "NEW", link: `${FEED}/new`, guid: "new", pubDate: "Fri, 01 Jan 2027 00:00:00 GMT" });
    api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual(["NEW"]);
  });

  test("upgrading a legacy state that the old code had cycled re-sends nothing", () => {
    // Build the legacy state with the old code (c82c9df): the newest 50 IDs that
    // markCurrentAsRead stored, then runs that kept cycling the 100-item feed
    // through its 50-ID window.
    const oldSource = readFileSync(new URL("./fixtures/Code.c82c9df.js", import.meta.url), "utf8");
    const items = Array.from({ length: 100 }, (_, i) => ({
      title: `T${i}`,
      link: `${FEED}/${i}`,
      guid: `g${i}`,
      pubDate: new Date(Date.UTC(2026, 0, 1) + i * 3600e3).toUTCString(),
    }));
    const legacyIds = items.slice(-50).map((it) => it.guid);
    let state = JSON.stringify(legacyIds);
    for (let run = 0; run < 25; run++) {
      const step = loadGas({
        properties: { ...LINE_SETUP, ["seenIds:" + FEED]: state },
        fetch: okFetch(),
        root: () => rss(items),
        source: oldSource,
      });
      step.api.processFeed(FEED);
      state = step.get("seenIds:" + FEED);
    }
    expect(JSON.parse(state)).not.toContain("g99"); // the window no longer holds the newest

    const captured = [];
    const { api } = loadGas({
      properties: { ...LINE_SETUP, ["seenIds:" + FEED]: state },
      fetch: okFetch(captured),
      root: () => rss(items),
    });
    for (let run = 0; run < 20; run++) api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual([]);
  });

  test("upgrading a legacy state whose IDs no longer match baselines the feed", () => {
    const captured = [];
    const { api } = loadGas({
      properties: { ...LINE_SETUP, ["seenIds:" + FEED]: JSON.stringify(["old-id-1", "old-id-2"]) },
      fetch: okFetch(captured),
      root: () => rss(rawItemsFor(10)),
    });
    api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual([]);
  });

  test("upgrading keeps articles newer than the newest legacy-read one as new", () => {
    const captured = [];
    const { api } = loadGas({
      properties: { ...LINE_SETUP, ["seenIds:" + FEED]: JSON.stringify(["a1", "a2"]) },
      fetch: okFetch(captured),
      root: () => rss(rawItemsFor(4)),
    });
    api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual(["A3", "A4"]);
  });

  test("an undated feed longer than 200 items still notifies an article added at the top", () => {
    const captured = [];
    // Feeds list the newest first; none of these dates parse (epoch 0)
    const items = Array.from({ length: 250 }, (_, i) => ({ title: `U${i}`, link: `${FEED}/u${i}`, guid: `u${i}` }));
    const { api } = loadGas({
      properties: withoutSeen(LINE_SETUP),
      fetch: okFetch(captured),
      root: () => rss(items),
    });
    api.processFeed(FEED); // baseline
    items.unshift({ title: "TOP", link: `${FEED}/top`, guid: "top" });
    api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual(["TOP"]);
  });

  test("a legacy raw-ID read state is honoured without re-notifying", () => {
    const captured = [];
    const items = rawItems(3);
    const { api, get } = loadGas({
      properties: { ...LINE_SETUP, ["seenIds:" + FEED]: JSON.stringify(["a1", "a2", "a3"]) },
      fetch: okFetch(captured),
      root: () => rss(items),
    });
    api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual([]);
    items.push({ title: "A4", link: `${FEED}/4`, guid: "a4", pubDate: "Fri, 04 Sep 2026 00:00:00 GMT" });
    api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual(["A4"]);
    expect(JSON.parse(get("seenIds:" + FEED))).toEqual(keysOf(api, ["a1", "a2", "a3", "a4"]));
  });

  test("a feed with no read state is baselined on its first check, then notifies new items", () => {
    const captured = [];
    const items = rawItems(8);
    const { api, get } = loadGas({ properties: withoutSeen(LINE_SETUP), fetch: okFetch(captured), root: () => rss(items) });

    api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual([]);
    expect(JSON.parse(get("seenIds:" + FEED)).length).toBe(8);

    items.push({ title: "A9", link: `${FEED}/9`, guid: "a9", pubDate: "Wed, 09 Sep 2026 00:00:00 GMT" });
    api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual(["A9"]);
  });

  test("移行: lastSeen だけがあるインストールは既存記事を再通知せず、以降の新着は通知する", () => {
    const captured = [];
    const items = rawItems(3);
    const { api, get } = loadGas({
      properties: { ...withoutSeen(LINE_SETUP), ["lastSeen:" + FEED]: "2026-09-03T00:00:00.000Z" },
      fetch: okFetch(captured),
      root: () => rss(items),
    });

    api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual([]); // articles up to lastSeen carry over as read
    expect(JSON.parse(get("seenIds:" + FEED))).toEqual(keysOf(api, ["a1", "a2", "a3"]));
    expect(get("lastSeen:" + FEED)).toBeUndefined(); // the watermark is gone once migrated

    items.push({ title: "A4", link: `${FEED}/4`, guid: "a4", pubDate: "Fri, 04 Sep 2026 00:00:00 GMT" });
    captured.length = 0;
    api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual(["A4"]);
  });
});

describe("error reporting", () => {
  const feedOk = { getResponseCode: () => 200, getContentText: () => "", getHeaders: () => ({}) };
  const lineFails = (code) => (url) =>
    url === LINE_PUSH_URL
      ? { getResponseCode: () => code, getContentText: () => "invalid token", getHeaders: () => ({}) }
      : feedOk;

  test("checkFeeds throws when LINE rejects the token, so the trigger run fails visibly", () => {
    const { api } = loadGas({
      properties: { ...LINE_SETUP, ["seenIds:" + FEED]: "[]" },
      fetch: lineFails(401),
      root: () => rss([{ title: "a", guid: "a", link: `${FEED}/a` }]),
    });
    expect(() => api.checkFeeds()).toThrow(/Feed check failed \(1 error\(s\)\)[\s\S]*\(401\)/);
  });

  test("checkFeeds keeps processing other feeds before throwing", () => {
    const OTHER = "https://other.example.com/feed";
    const captured = [];
    const fetch = (url, params) => {
      if (url === FEED) return { getResponseCode: () => 404, getContentText: () => "", getHeaders: () => ({}) };
      return okFetch(captured)(url, params);
    };
    const { api } = loadGas({
      properties: { ...LINE_SETUP, feedUrls: JSON.stringify([FEED, OTHER]), ["seenIds:" + OTHER]: "[]" },
      fetch,
      root: () => rss([{ title: "ok", guid: "ok", link: `${OTHER}/ok` }]),
    });
    expect(() => api.checkFeeds()).toThrow("Fetch failed 404");
    expect(sentTitles(captured)).toEqual(["ok"]);
  });
});

describe("validateSetup", () => {
  test("is ready only when feeds, LINE and the checkFeeds trigger are all set up", () => {
    expect(loadGas({ properties: LINE_SETUP, triggers: ["checkFeeds"] }).api.validateSetup()).toEqual({
      ready: true,
      warnings: [],
      config: { feedUrls: [FEED], lineConfigured: true, ntfyConfigured: false, ntfyBaseUrl: "https://ntfy.sh", deliveryChannel: "line", triggerInstalled: true },
    });
    const missing = loadGas({ properties: LINE_SETUP, triggers: ["otherFunction"] }).api.validateSetup();
    expect(missing.ready).toBe(false);
    expect(missing.warnings).toEqual(["定期実行トリガがありません。createTimeTrigger() を実行してください。"]);
  });
});

describe("notification text", () => {
  const texts = (captured) =>
    captured
      .filter((c) => c.url === LINE_PUSH_URL)
      .flatMap((c) => JSON.parse(c.params.payload).messages.map((m) => m.text));

  test("names the feed by its title, falling back to the URL", () => {
    const item = el("item", "", [el("title", "A"), el("guid", "a"), el("link", `${FEED}/a`)]);
    const titled = [];
    loadGas({
      properties: LINE_SETUP,
      fetch: okFetch(titled),
      root: () => el("rss", "", [el("channel", "", [el("title", " My Blog "), item])]),
    }).api.processFeed(FEED);
    expect(texts(titled)[0]).toContain("- フィード: My Blog");

    const untitled = [];
    loadGas({
      properties: LINE_SETUP,
      fetch: okFetch(untitled),
      root: () => el("rss", "", [el("channel", "", [item])]),
    }).api.processFeed(FEED);
    expect(texts(untitled)[0]).toContain(`- フィード: ${FEED}`);
  });
});

describe("script lock", () => {
  test("a run that cannot get the script lock sends nothing and leaves the read state alone", () => {
    const captured = [];
    const { api, get } = loadGas({
      properties: LINE_SETUP,
      fetch: okFetch(captured),
      root: () => rss([{ title: "a", guid: "a", link: `${FEED}/a` }]),
      lockBusy: true,
    });
    api.checkFeeds();
    expect(captured).toEqual([]);
    expect(get("seenIds:" + FEED)).toBe("[]");
  });
});

describe("batching across feeds", () => {
  test("new items of several feeds go out in a single LINE push", () => {
    const FEEDS = ["https://a.example.com/feed", "https://b.example.com/feed", "https://c.example.com/feed"];
    const captured = [];
    const roots = Object.fromEntries(
      FEEDS.map((url, f) => [url, rss([2, 1].map((i) => ({ title: `F${f}-${i}`, guid: `${url}#${i}`, link: `${url}/${i}` })))]),
    );
    let current = null;
    const fetch = (url, params) => {
      current = url;
      return okFetch(captured)(url, params);
    };
    const properties = { ...LINE_SETUP, feedUrls: JSON.stringify(FEEDS) };
    for (const url of FEEDS) properties["seenIds:" + url] = "[]";
    const { api, get } = loadGas({ properties, fetch, root: () => roots[current] });

    api.checkFeeds();
    expect(captured.filter((c) => c.url === LINE_PUSH_URL).length).toBe(1);
    expect(sentTitles(captured)).toEqual(["F0-1", "F0-2", "F1-1", "F1-2", "F2-1", "F2-2"]);
    for (const url of FEEDS) expect(JSON.parse(get("seenIds:" + url)).length).toBe(2);
  });
});

describe("parseAtom の ID", () => {
  const entry = (title, id, href) =>
    el("entry", "", [
      el("title", title),
      el("id", id),
      el("link", "", [], { rel: "alternate", href }),
    ]);

  test("<id> が空文字なら link / title にフォールバックする（ID が衝突しない）", () => {
    const root = el("feed", "", [
      entry("T1", "", "https://example.com/1"),
      entry("T2", "", "https://example.com/2"),
    ]);
    const { api } = loadGas({ root, fetch: okFetch() });
    expect(api.fetchFeedItems(FEED).map((it) => it.id)).toEqual([
      "https://example.com/1",
      "https://example.com/2",
    ]);
  });
});

// The Moody Blues Atom feed uses relative hrefs (<link href="/blog/x"/>). After
// 6868457 kept them out of embed.url, notification titles stayed unclickable.
// Links are now resolved against the feed URL before notifying.
describe("parseAtom の link rel 選択", () => {
  const entryWithLinks = (title, id, links) =>
    el("entry", "", [
      el("title", title),
      el("id", id),
      el("updated", "2026-09-15T09:00:00Z"),
      ...links.map(([rel, href]) => el("link", "", [], rel === null ? { href } : { rel, href })),
    ]);

  test("rel=self だけの entry は記事リンクなしになる", () => {
    const root = el("feed", "", [
      entryWithLinks("T1", "id-1", [["self", "https://example.com/feed.xml"]]),
    ]);
    const { api } = loadGas({ root, fetch: okFetch() });
    expect(api.fetchFeedItems(FEED).map((it) => it.link)).toEqual([""]);
  });

  test("enclosure より alternate が選ばれ、self は alternate の前でも無視される", () => {
    const root = el("feed", "", [
      entryWithLinks("T1", "id-1", [
        ["self", "https://example.com/feed.xml"],
        ["enclosure", "https://example.com/ep1.mp3"],
        ["alternate", "https://example.com/articles/1"],
      ]),
    ]);
    const { api } = loadGas({ root, fetch: okFetch() });
    expect(api.fetchFeedItems(FEED).map((it) => it.link)).toEqual([
      "https://example.com/articles/1",
    ]);
  });

  test("rel なしの link は alternate として使われる (RFC 4287 の既定)", () => {
    const root = el("feed", "", [
      entryWithLinks("T1", "id-1", [[null, "https://example.com/articles/1"]]),
    ]);
    const { api } = loadGas({ root, fetch: okFetch() });
    expect(api.fetchFeedItems(FEED).map((it) => it.link)).toEqual([
      "https://example.com/articles/1",
    ]);
  });

  test("<id> が空で self しかない entry 同士は ID が衝突しない", () => {
    const root = el("feed", "", [
      entryWithLinks("T1", "", [["self", "https://example.com/feed.xml"]]),
      entryWithLinks("T2", "", [["self", "https://example.com/feed.xml"]]),
    ]);
    const { api } = loadGas({ root, fetch: okFetch() });
    expect(api.fetchFeedItems(FEED).map((it) => it.id)).toEqual(["T1", "T2"]);
  });
});

describe("resolveLink: 記事リンクの絶対 URL 解決", () => {
  const ATOM_FEED = "https://www.moodyblues.com/rss/blog-entries.xml";

  test("相対 href はフィード URL を基準に絶対 URL になる（Atom）", () => {
    const entry = (title, href) =>
      el("entry", "", [
        el("title", title),
        el("id", "id-" + title),
        el("link", "", [], { rel: "alternate", href }),
      ]);
    const root = el("feed", "", [
      entry("ルート相対", "/blog/entries/1.aspx"),
      entry("ディレクトリ相対", "2.aspx"),
      entry("上位へ", "../other/3.aspx"),
      entry("絶対 URL", "https://example.com/4"),
    ]);
    const { api } = loadGas({ root, fetch: okFetch() });
    expect(api.fetchFeedItems(ATOM_FEED).map((it) => it.link)).toEqual([
      "https://www.moodyblues.com/blog/entries/1.aspx",
      "https://www.moodyblues.com/rss/2.aspx",
      "https://www.moodyblues.com/other/3.aspx",
      "https://example.com/4",
    ]);
  });

  test("相対 link はフィード URL を基準に絶対 URL になる（RSS）", () => {
    const root = rss([
      { title: "相対", link: "/blog/1", guid: "g1" },
      { title: "なし", guid: "g2" },
    ]);
    const { api } = loadGas({ root, fetch: okFetch() });
    expect(api.fetchFeedItems(ATOM_FEED).map((it) => it.link)).toEqual([
      "https://www.moodyblues.com/blog/1",
      "",
    ]);
  });

  test("絶対 URL はそのまま、空文字は空文字、スキーマ相対は feedUrl のスキーマを継ぐ", () => {
    const { api } = loadGas();
    const f = (link, feed) => api.resolveLink(link, feed);
    expect(f("https://example.com/1", ATOM_FEED)).toBe("https://example.com/1");
    expect(f("/blog/x", ATOM_FEED)).toBe("https://www.moodyblues.com/blog/x");
    expect(f("//cdn.example.com/x", ATOM_FEED)).toBe("https://cdn.example.com/x");
    expect(f("", ATOM_FEED)).toBe("");
    expect(f("   ", ATOM_FEED)).toBe("");
    // a non-http(s) feed URL leaves the link unresolved
    expect(f("/blog/x", "ftp://example.com/f")).toBe("/blog/x");
    expect(f("/blog/x", "")).toBe("/blog/x");
  });

  test("解決後の URL は LINE 通知の本文にも出る", () => {
    const captured = [];
    const root = rss([
      { title: "相対", link: "/blog/1", guid: "g1", pubDate: "Tue, 15 Sep 2026 09:00:00 GMT" },
    ]);
    const { api } = loadGas({
      properties: { ...LINE_SETUP, ["seenIds:" + ATOM_FEED]: "[]" },
      fetch: okFetch(captured),
      root,
    });
    api.processFeed(ATOM_FEED);
    const texts = captured
      .filter((c) => c.url === LINE_PUSH_URL)
      .flatMap((c) => JSON.parse(c.params.payload).messages.map((m) => m.text));
    expect(texts[0]).toContain("- リンク: https://www.moodyblues.com/blog/1");
  });
});

describe("parseSeenIds / selectNewItems / mergeSeenIds", () => {
  test("parseSeenIds は壊れた値・非配列を空配列として扱う", () => {
    const { api } = loadGas();
    expect(api.parseSeenIds('["a","b"]')).toEqual(["a", "b"]);
    expect(api.parseSeenIds("{壊れた JSON")).toEqual([]);
    expect(api.parseSeenIds("")).toEqual([]);
    expect(api.parseSeenIds(null)).toEqual([]);
  });

  test("selectNewItems は既読 ID の記事を除く", () => {
    const { api } = loadGas();
    const items = [{ id: "x" }, { id: "y" }, { id: "z" }];
    expect(api.selectNewItems(items, ["y"]).map((it) => it.id)).toEqual(["x", "z"]);
    expect(api.selectNewItems(items, []).length).toBe(3);
    expect(api.selectNewItems(items, ["x", "y", "z"])).toEqual([]);
  });

  test("selectNewItems は同一フィード内の重複記事を最初の1件だけに絞り、seenIds にある記事は除外する", () => {
    const { api } = loadGas();
    const items = [
      { id: "a", title: "first a" },
      { id: "b", title: "first b" },
      { id: "a", title: "second a" },
      { id: "c", title: "first c" },
      { id: "b", title: "second b" },
    ];
    // "c" is read and dropped; duplicated "a" and "b" keep their first occurrence
    const result = api.selectNewItems(items, ["c"]);
    expect(result).toEqual([
      { id: "a", title: "first a" },
      { id: "b", title: "first b" },
    ]);

    // duplicates are collapsed even with no read state
    expect(api.selectNewItems(items, [])).toEqual([
      { id: "a", title: "first a" },
      { id: "b", title: "first b" },
      { id: "c", title: "first c" },
    ]);

    // duplicated read entries are fine
    expect(api.selectNewItems(items, ["c", "c", "a"])).toEqual([
      { id: "b", title: "first b" },
    ]);
  });

  test("mergeSeenIds stores hashed keys, collapses duplicates and accepts legacy raw IDs", () => {
    const { api } = loadGas();
    const k = (ids) => keysOf(api, ids);
    expect(api.mergeSeenIds(["a", "b"], ["b", "c"])).toEqual(k(["a", "b", "c"]));
    expect(api.mergeSeenIds([], ["a1", "a1", "a2"])).toEqual(k(["a1", "a2"]));
    // Legacy raw IDs and their hashed form are the same entry
    expect(api.mergeSeenIds(["a1", api.seenKey("a1")], ["a2"])).toEqual(k(["a1", "a2"]));
  });

  test("mergeSeenIds keeps every in-feed key and drops the oldest history first", () => {
    const { api } = loadGas();
    const feed = Array.from({ length: 200 }, (_, i) => `id${i}`);
    const history = Array.from({ length: 30 }, (_, i) => `gone${i}`);
    const merged = api.mergeSeenIds(history, feed, feed);
    expect(merged.length).toBe(200);
    expect(merged).toEqual(keysOf(api, feed)); // history no longer fits, the feed always does
    expect(JSON.stringify(merged).length).toBeLessThanOrEqual(6000);

    // With room to spare, recent history is kept ahead of the in-feed keys
    const small = api.mergeSeenIds(history, ["x"], ["x"]);
    expect(small).toEqual(keysOf(api, [...history, "x"]));
  });

  test("selectNewItems treats legacy raw IDs and hashed keys alike", () => {
    const { api } = loadGas();
    const items = [{ id: "x" }, { id: "y" }];
    expect(api.selectNewItems(items, [api.seenKey("x"), "y"])).toEqual([]);
  });
});

describe("feed URL normalization", () => {
  test("setFeedUrls trims and dedupes URLs, preserving first-seen order", () => {
    const { api, get } = loadGas({ properties: {} });
    api.setFeedUrls([" https://example.com/b ", "https://example.com/a", "https://example.com/b"]);
    expect(JSON.parse(get("feedUrls"))).toEqual(["https://example.com/b", "https://example.com/a"]);
    expect(api.getFeedUrls()).toEqual(["https://example.com/b", "https://example.com/a"]);
  });

  test("setFeedUrls rejects invalid entries instead of storing them", () => {
    const { api, get } = loadGas({ properties: {} });
    expect(() => api.setFeedUrls(["ftp://example.com/feed"])).toThrow("http(s)");
    expect(() => api.setFeedUrls([""])).toThrow();
    expect(() => api.setFeedUrls([42])).toThrow();
    expect(() => api.setFeedUrls(["https://"])).toThrow("http(s)");
    expect(get("feedUrls")).toBeUndefined();
  });

  test("getFeedUrls dedupes and drops invalid entries from a stored config", () => {
    const stored = JSON.stringify([
      "https://example.com/a",
      " https://example.com/a ",
      "ftp://example.com/bad",
      42,
      "",
      "https://example.com/b",
    ]);
    const { api } = loadGas({ properties: { feedUrls: stored } });
    expect(api.getFeedUrls()).toEqual(["https://example.com/a", "https://example.com/b"]);
  });

  test("normalizeFeedUrls in lenient mode drops non-array input", () => {
    const { api } = loadGas();
    expect(api.normalizeFeedUrls(undefined, false)).toEqual([]);
    expect(api.normalizeFeedUrls("https://example.com/a", false)).toEqual([]);
  });

  test("a feed URL registered twice sends each article only once", () => {
    const captured = [];
    const root = rss(rawItemsFor(3));
    const { api } = loadGas({
      properties: { ...LINE_SETUP, feedUrls: JSON.stringify([FEED, " " + FEED + " ", FEED]) },
      fetch: okFetch(captured),
      root,
    });
    api.checkFeeds();
    expect(sentTitles(captured)).toEqual(["A1", "A2", "A3"]);
  });
});

describe("utf8ByteLength / truncateToUtf8Bytes", () => {
  test("counts UTF-8 bytes, with a surrogate pair as 4", () => {
    const { api } = loadGas();
    expect(api.utf8ByteLength("abc")).toBe(3);
    expect(api.utf8ByteLength("あ")).toBe(3);
    expect(api.utf8ByteLength("é")).toBe(2);
    expect(api.utf8ByteLength("\u{1F600}")).toBe(4);
    expect(api.utf8ByteLength("")).toBe(0);
  });

  test("truncates to the byte budget and ends with an ellipsis", () => {
    const { api } = loadGas();
    const out = api.truncateToUtf8Bytes("あ".repeat(2000), 4096);
    expect(api.utf8ByteLength(out)).toBeLessThanOrEqual(4096);
    expect(out.endsWith("…")).toBe(true);
    expect(api.truncateToUtf8Bytes("短い", 4096)).toBe("短い");
    expect(api.truncateToUtf8Bytes("", 4096)).toBe("");
  });

  test("never splits a surrogate pair at the cut", () => {
    const { api } = loadGas();
    // 2-byte budget left after the ellipsis reserve: the emoji (4 bytes) cannot fit whole
    const out = api.truncateToUtf8Bytes("ab" + "\u{1F600}" + "c".repeat(10), 5);
    expect(out).toBe("ab…");
    expect(api.utf8ByteLength(out)).toBeLessThanOrEqual(5);
  });
});

describe("postToNtfyInChunks", () => {
  const ntfyPosts = (captured) =>
    captured.filter((c) => c.url === "https://ntfy.sh/").map((c) => JSON.parse(c.params.payload));

  test("posts JSON with topic, title and message, and records sent indexes", () => {
    const captured = [];
    const { api } = loadGas({ fetch: okFetch(captured) });
    const sentIndexes = [];
    api.postToNtfyInChunks("my-topic", ["hello", "world"], sentIndexes, ["https://example.com/1", "https://example.com/2"]);
    const posts = ntfyPosts(captured);
    expect(posts.length).toBe(1); // small messages are packed into one post
    expect(posts[0].topic).toBe("my-topic");
    expect(posts[0].title).toBe("RSS 更新");
    expect(posts[0].message).toBe("hello\n\nworld");
    expect(posts[0].click).toBeUndefined(); // a multi-article chunk has no single click target
    expect(sentIndexes).toEqual([[0, 1]]);
  });

  test("a single-article chunk carries the article link as its click target", () => {
    const captured = [];
    const { api } = loadGas({ fetch: okFetch(captured) });
    api.postToNtfyInChunks("my-topic", ["only one"], [], ["https://example.com/a"]);
    expect(ntfyPosts(captured)[0].click).toBe("https://example.com/a");
  });

  test("chunks stay within the 4096-byte limit even for Japanese text", () => {
    const captured = [];
    const { api } = loadGas({ fetch: okFetch(captured) });
    const messages = ["あ".repeat(1000), "い".repeat(1000), "う".repeat(1000)]; // 3000 bytes each
    const sentIndexes = [];
    api.postToNtfyInChunks("my-topic", messages, sentIndexes, []);
    const posts = ntfyPosts(captured);
    expect(posts.length).toBe(3); // two messages never fit one chunk
    for (const p of posts) expect(new TextEncoder().encode(p.message).length).toBeLessThanOrEqual(4096);
    expect(sentIndexes).toEqual([[0], [1], [2]]);
  });

  test("a single oversize message is truncated to the byte limit", () => {
    const captured = [];
    const { api } = loadGas({ fetch: okFetch(captured) });
    api.postToNtfyInChunks("my-topic", ["あ".repeat(2000)], [], []); // 6000 bytes
    const posts = ntfyPosts(captured);
    expect(posts.length).toBe(1);
    expect(new TextEncoder().encode(posts[0].message).length).toBeLessThanOrEqual(4096);
    expect(posts[0].message.endsWith("…")).toBe(true);
  });

  test("5xx is retried with backoff; 400 throws without a retry", () => {
    const respond = (code) => ({ getResponseCode: () => code, getContentText: () => "", getHeaders: () => ({}) });
    const codes = [500, 200];
    const { api, sleeps } = loadGas({ fetch: () => respond(codes.shift()) });
    api.postToNtfyInChunks("my-topic", ["hello"], []);
    expect(sleeps).toEqual([1000]);

    let calls = 0;
    const failing = loadGas({
      fetch: () => {
        calls++;
        return respond(400);
      },
    });
    expect(() => failing.api.postToNtfyInChunks("my-topic", ["hello"], [])).toThrow("(400)");
    expect(calls).toBe(1);
  });
});

describe("ntfy delivery channel", () => {
  const ntfyTitles = (captured) =>
    captured
      .filter((c) => c.url === "https://ntfy.sh/")
      .flatMap((c) => [...JSON.parse(c.params.payload).message.matchAll(/- タイトル: (.+)$/gm)].map((m) => m[1]));

  test("ntfy takes precedence over LINE when a topic is set", () => {
    const captured = [];
    const root = rss(rawItemsFor(3));
    const { api } = loadGas({
      properties: { ...LINE_SETUP, ntfyTopic: "test-topic" },
      fetch: okFetch(captured),
      root,
    });
    api.processFeed(FEED);
    expect(ntfyTitles(captured)).toEqual(["A1", "A2", "A3"]);
    expect(sentTitles(captured)).toEqual([]); // nothing goes to LINE
  });

  test("clearNtfyTopic falls back to LINE", () => {
    const captured = [];
    const root = rss(rawItemsFor(2));
    const { api, get } = loadGas({
      properties: { ...LINE_SETUP, ntfyTopic: "test-topic" },
      fetch: okFetch(captured),
      root,
    });
    api.clearNtfyTopic();
    expect(get("ntfyTopic")).toBeUndefined();
    api.processFeed(FEED);
    expect(sentTitles(captured)).toEqual(["A1", "A2"]);
    expect(ntfyTitles(captured)).toEqual([]);
  });

  test("setNtfyTopic validates the topic name", () => {
    const { api, get } = loadGas();
    api.setNtfyTopic("rss-family-abc123");
    expect(get("ntfyTopic")).toBe("rss-family-abc123");
    expect(() => api.setNtfyTopic("bad topic!")).toThrow();
    expect(() => api.setNtfyTopic("")).toThrow();
  });

  test("sendNtfyTest posts a test message to the configured topic", () => {
    const captured = [];
    const { api } = loadGas({ properties: { ntfyTopic: "test-topic" }, fetch: okFetch(captured) });
    api.sendNtfyTest();
    const posts = captured.filter((c) => c.url === "https://ntfy.sh/");
    expect(posts.length).toBe(1);
    expect(JSON.parse(posts[0].params.payload).topic).toBe("test-topic");
    expect(JSON.parse(posts[0].params.payload).message).toContain("テスト通知");
  });

  test("validateSetup reports ntfy as the active channel when a topic is set", () => {
    const result = loadGas({
      properties: { ...LINE_SETUP, ntfyTopic: "test-topic" },
      triggers: ["checkFeeds"],
    }).api.validateSetup();
    expect(result.ready).toBe(true);
    expect(result.config.ntfyConfigured).toBe(true);
    expect(result.config.deliveryChannel).toBe("ntfy");
  });
});

describe("self-hosted ntfy server", () => {
  test("posts go to the configured base URL with the access token", () => {
    const captured = [];
    const { api } = loadGas({ fetch: okFetch(captured) });
    api.postToNtfyInChunks("my-topic", ["hello"], [], [], {
      baseUrl: "https://ntfy.example.com/",
      authToken: "tk_test123",
    });
    expect(captured.length).toBe(1);
    expect(captured[0].url).toBe("https://ntfy.example.com/");
    expect(captured[0].params.headers.Authorization).toBe("Bearer tk_test123");
    expect(JSON.parse(captured[0].params.payload).topic).toBe("my-topic");
  });

  test("without a token no Authorization header is sent", () => {
    const captured = [];
    const { api } = loadGas({ fetch: okFetch(captured) });
    api.postToNtfyInChunks("my-topic", ["hello"], [], [], { baseUrl: "https://ntfy.example.com" });
    expect(captured[0].params.headers).toBeUndefined();
  });

  test("processFeed delivers to the configured server end to end", () => {
    const captured = [];
    const root = rss(rawItemsFor(2));
    const { api } = loadGas({
      properties: {
        ...LINE_SETUP,
        ntfyTopic: "test-topic",
        ntfyBaseUrl: "https://ntfy.example.com",
        ntfyAuthToken: "tk_test123",
      },
      fetch: okFetch(captured),
      root,
    });
    api.processFeed(FEED);
    const posts = captured.filter((c) => c.url === "https://ntfy.example.com/");
    expect(posts.length).toBe(1);
    expect(posts[0].params.headers.Authorization).toBe("Bearer tk_test123");
    expect(captured.filter((c) => c.url === "https://ntfy.sh/")).toEqual([]);
  });

  test("setNtfyServer validates and stores; clearNtfyServer removes", () => {
    const { api, get } = loadGas();
    api.setNtfyServer("https://ntfy.example.com/", "tk_test123");
    expect(get("ntfyBaseUrl")).toBe("https://ntfy.example.com");
    expect(get("ntfyAuthToken")).toBe("tk_test123");
    expect(() => api.setNtfyServer("http://insecure.example.com")).toThrow();
    expect(() => api.setNtfyServer("")).toThrow();
    api.clearNtfyServer();
    expect(get("ntfyBaseUrl")).toBeUndefined();
    expect(get("ntfyAuthToken")).toBeUndefined();
  });

  test("validateSetup reports the configured server", () => {
    const result = loadGas({
      properties: { ...LINE_SETUP, ntfyTopic: "test-topic", ntfyBaseUrl: "https://ntfy.example.com" },
      triggers: ["checkFeeds"],
    }).api.validateSetup();
    expect(result.config.ntfyBaseUrl).toBe("https://ntfy.example.com");
  });
});
