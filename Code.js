// RSS notifier (Google Apps Script)
// - Detects new feed articles and notifies them via ntfy (preferred) or LINE.
// - Caps articles per run so a burst of updates does not flood the chat.
// - Keeps the read state in Script Properties.

// ===== Settings =====
// First-time setup:
//   1. Run setFeedUrls(['https://example.com/feed', ...])
//   2. Set a delivery channel:
//      - ntfy: run setNtfyTopic('<NTFY_TOPIC>') and subscribe to that topic
//        in the ntfy app. While a topic is set, ntfy takes precedence.
//        For a self-hosted server, also run
//        setNtfyServer('https://your-server.example', '<ACCESS_TOKEN>').
//      - LINE: run setLineChannelAccessToken('<LINE_CHANNEL_ACCESS_TOKEN>')
//        and setLineTargetId('<LINE_TARGET_ID>')
//   3. Run createTimeTrigger()
// A newly added feed's existing articles are marked read on its first check,
// so only later articles are notified. markCurrentAsRead() resets every feed
// to "all current articles read" (it also drops articles still waiting to be sent).
const PROPERTY_LINE_CHANNEL_ACCESS_TOKEN = "lineChannelAccessToken";
const PROPERTY_LINE_TARGET_ID = "lineTargetId";
const PROPERTY_NTFY_TOPIC = "ntfyTopic";
const PROPERTY_NTFY_BASE_URL = "ntfyBaseUrl";
const PROPERTY_NTFY_AUTH_TOKEN = "ntfyAuthToken";
// Legacy: lastSeen:<feedUrl> = ISO date watermark from before ID-based read state.
// Only read once to migrate to seenIds, then deleted; never written.
const PROPERTY_LAST_SEEN_PREFIX = "lastSeen:";
const PROPERTY_SEEN_IDS_PREFIX = "seenIds:"; // seenIds:<feedUrl> = JSON array of read keys (see seenKey)
// Only the newest MAX_SEEN_IDS items of a feed are tracked; older items are ignored.
// IDs are stored as short hashes (seenKey) so 200 keys always fit the JSON budget below.
const MAX_SEEN_IDS = 200;
// Script Properties allow 9KB per value. 200 hashed keys take about 5.4KB.
const MAX_SEEN_IDS_JSON_LENGTH = 6000;
const LEGACY_MAX_SEEN_IDS = 50; // entry cap of the raw-ID read state of older versions
const SEEN_KEY_PREFIX = "h:"; // marks a hashed key; entries without it are legacy raw IDs
const PROPERTY_FEED_URLS = "feedUrls"; // JSON array of feed URLs
// Conditional-GET validators per feed, saved from the last 200 response so
// the next fetch can send If-None-Match / If-Modified-Since and skip the
// body (and its parsing) entirely when the server answers 304.
const PROPERTY_FEED_ETAG_PREFIX = "feedEtag:"; // feedEtag:<feedUrl> = ETag value
const PROPERTY_FEED_LAST_MODIFIED_PREFIX = "feedLastModified:"; // feedLastModified:<feedUrl> = Last-Modified value
const MAX_NOTIFICATIONS_PER_RUN = 5; // max articles per feed per run (anti-spam); the rest waits for the next run
// LINE Messaging API (LINE Notify was shut down in March 2025)
const LINE_PUSH_URL = "https://api.line.me/v2/bot/message/push";
const LINE_MAX_RETRIES = 3;
const LINE_MAX_TEXT_LENGTH = 5000; // max characters per text message
const LINE_MAX_MESSAGES_PER_PUSH = 5; // max messages per push
const LINE_CHUNK_INTERVAL_MS = 1000; // pause between pushes, and the base retry backoff (ms)
const LINE_MAX_RETRY_WAIT_MS = 30 * 1000; // upper bound for one retry wait, even with Retry-After
// ntfy (https://ntfy.sh) — JSON publishing via POST to the base URL
const NTFY_BASE_URL = "https://ntfy.sh";
const NTFY_MAX_MESSAGE_BYTES = 4096; // per-message size limit on ntfy.sh, in UTF-8 bytes
const NTFY_MAX_RETRIES = 3;
const NTFY_CHUNK_INTERVAL_MS = 1000; // pause between posts, and the base retry backoff (ms)
const NTFY_MAX_RETRY_WAIT_MS = 30 * 1000; // upper bound for one retry wait, even with Retry-After
const FEED_MAX_RETRIES = 3; // attempts per feed fetch (429 / 5xx / network errors only)
const FEED_MAX_RETRY_WAIT_MS = 30 * 1000; // upper bound for one feed retry wait, even with Retry-After
const LOCK_WAIT_MS = 30 * 1000; // how long a run waits for an overlapping run to finish

// ===== Entry points =====
function checkFeeds() {
  const feedUrls = getFeedUrls();
  if (!feedUrls.length) {
    Logger.log("feedUrls が未設定です。setFeedUrls([...]) を先に実行してください。");
    return;
  }
  notifyFeeds(feedUrls);
}

// Creates the time-driven trigger (every 15 minutes)
function createTimeTrigger() {
  deleteTimeTrigger(); // avoid duplicates: remove existing checkFeeds triggers
  ScriptApp.newTrigger("checkFeeds").timeBased().everyMinutes(15).create();
}

// Stops monitoring by deleting the checkFeeds triggers
function deleteTimeTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  let removed = 0;
  for (const trigger of triggers) {
    if (trigger.getHandlerFunction() === "checkFeeds") {
      ScriptApp.deleteTrigger(trigger);
      removed++;
    }
  }
  Logger.log("Removed triggers: " + removed);
}

// Resets every feed to "all current articles read" without notifying
function markCurrentAsRead() {
  const feedUrls = getFeedUrls();
  if (!feedUrls.length) {
    Logger.log("feedUrls が未設定です。setFeedUrls([...]) を先に実行してください。");
    return;
  }
  withScriptLock("markCurrentAsRead", () => markFeedsAsRead(feedUrls));
}

function markFeedsAsRead(feedUrls) {
  const props = getScriptProperties();
  const errors = [];
  for (const url of feedUrls) {
    try {
      const items = fetchFeedItems(url);
      if (!items || !items.length) continue;
      const tracked = trackedItems(sortOldestFirst(items));
      const trackedIds = tracked.map((it) => it.id);
      const ids = mergeSeenIds([], trackedIds, trackedIds);
      props.setProperty(PROPERTY_SEEN_IDS_PREFIX + url, JSON.stringify(ids));
      props.deleteProperty(PROPERTY_LAST_SEEN_PREFIX + url);
    } catch (e) {
      errors.push(url + " -> " + (e && e.stack ? e.stack : e));
    }
  }
  if (errors.length) {
    throw new Error("markCurrentAsRead failed for " + errors.length + " feed(s):\n" + errors.join("\n"));
  }
}

// ===== Read state (ID based) =====

/**
 * Parses the stored seenIds JSON and returns only its string entries.
 * @param {string|null} raw
 * @returns {string[]}
 */
function parseSeenIds(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      Logger.log("seenIds の値が配列ではありません: " + raw);
      return [];
    }
    return parsed.filter((id) => typeof id === "string");
  } catch (e) {
    Logger.log("seenIds の解析に失敗しました: " + e);
    return [];
  }
}

/**
 * Hashes an item ID into the compact key stored in seenIds.
 * @param {string} id
 * @returns {string}
 */
function seenKey(id) {
  const digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.MD5,
    String(id),
    Utilities.Charset.UTF_8,
  );
  return SEEN_KEY_PREFIX + Utilities.base64EncodeWebSafe(digest).replace(/=+$/, "");
}

/**
 * Normalizes a stored seenIds entry to a hashed key (legacy entries hold raw IDs).
 * @param {string} entry
 * @returns {string}
 */
function toSeenKey(entry) {
  return entry.startsWith(SEEN_KEY_PREFIX) ? entry : seenKey(entry);
}

/**
 * Sorts items oldest first (in place). Ties, including items whose date could
 * not be parsed (epoch 0), keep the feed's convention of listing the newest
 * first, so document order decides which of them is newer.
 * @param {Array<{date: Date, [key: string]: any}>} items
 * @returns {Array<{date: Date, [key: string]: any}>}
 */
function sortOldestFirst(items) {
  const position = new Map(items.map((it, i) => [it, i]));
  return items.sort((a, b) => a.date - b.date || position.get(b) - position.get(a));
}

/**
 * Keeps only the newest MAX_SEEN_IDS items (items must be sorted oldest first).
 * Every tracked item's key then fits in seenIds, so a long feed cannot cycle
 * items out of the read state and re-notify them.
 * @param {Array<{id: string, [key: string]: any}>} items
 * @returns {Array<{id: string, [key: string]: any}>}
 */
function trackedItems(items) {
  return items.slice(-MAX_SEEN_IDS);
}

/**
 * Filters items whose ID is not in seenIds, collapsing repeated IDs within the run.
 * @param {Array<{id: string, [key: string]: any}>} items
 * @param {string[]} seenIds stored entries (hashed keys or legacy raw IDs)
 * @returns {Array<{id: string, [key: string]: any}>}
 */
function selectNewItems(items, seenIds) {
  const seenSet = new Set(seenIds.map(toSeenKey));
  const pickedKeys = new Set();
  return items.filter((it) => {
    const key = seenKey(it.id);
    if (seenSet.has(key) || pickedKeys.has(key)) {
      return false;
    }
    pickedKeys.add(key);
    return true;
  });
}

/**
 * Builds the seenIds to store after a run.
 * Keys of items still in the feed are always kept. Keys of items that left the
 * feed are kept as history (oldest dropped first) while they fit, so an item that
 * briefly drops out and comes back is not notified again.
 * @param {string[]} seenIds stored entries (hashed keys or legacy raw IDs)
 * @param {string[]} notifiedIds raw IDs notified in this run
 * @param {string[]} [feedIds] raw IDs of the tracked items currently in the feed
 * @returns {string[]} hashed keys
 */
function mergeSeenIds(seenIds, notifiedIds, feedIds = []) {
  const storedKeys = seenIds.map(toSeenKey);
  const notifiedKeys = notifiedIds.map(seenKey);
  const known = new Set(storedKeys.concat(notifiedKeys));
  const inFeed = Array.from(new Set(feedIds.map(seenKey))).filter((key) => known.has(key));
  const inFeedSet = new Set(inFeed);
  const history = Array.from(new Set(storedKeys.concat(notifiedKeys))).filter(
    (key) => !inFeedSet.has(key),
  );
  const merged = history.concat(inFeed);
  let drop = Math.min(Math.max(0, merged.length - MAX_SEEN_IDS), history.length);
  while (
    drop < history.length &&
    JSON.stringify(merged.slice(drop)).length > MAX_SEEN_IDS_JSON_LENGTH
  ) {
    drop++;
  }
  return merged.slice(drop);
}

/**
 * Migrates the old date watermark (lastSeen) to seenIds: items dated at or
 * before the watermark count as read.
 * @param {Array<{id: string, date: Date, [key: string]: any}>} items tracked items
 * @param {Date|null} lastSeenDate
 * @returns {string[]}
 */
function migrateSeenIds(items, lastSeenDate) {
  if (!lastSeenDate || isNaN(lastSeenDate.getTime())) {
    return [];
  }
  return mergeSeenIds(
    [],
    items.filter((it) => it.date <= lastSeenDate).map((it) => it.id),
    items.map((it) => it.id),
  );
}

/**
 * One-time conversion of a raw-ID read state written by older versions.
 * Those kept only 50 IDs (fewer with long IDs), and some item IDs are now
 * derived differently (namespace-aware fields, charset decoding), so matching
 * the raw IDs alone would re-send old articles. Instead, every tracked item
 * not newer than the newest item the old state knows is treated as read. If
 * no tracked item matches at all (or the feed has no dates), matches alone or
 * a full baseline are used, so the upgrade never sends a backlog.
 * @param {string[]} legacySeenIds stored entries containing raw IDs
 * @param {Array<{id: string, date: Date, [key: string]: any}>} items tracked items, oldest first
 * @returns {string[]} hashed keys
 */
function upgradeLegacySeenIds(legacySeenIds, items) {
  const legacyKeys = new Set(legacySeenIds.map(toSeenKey));
  const ids = items.map((it) => it.id);
  const matched = items.filter((it) => legacyKeys.has(seenKey(it.id)));
  if (!matched.length || legacyStateWasTrimmed(legacySeenIds)) {
    // Nothing recognisable, or the old cap evicted IDs (old versions kept
    // cycling long feeds through a full window, so it need not even hold the
    // newest article): baseline instead of guessing.
    return mergeSeenIds(legacySeenIds, ids, ids);
  }
  const newestSeen = Math.max(...matched.map((it) => it.date.getTime()));
  const readIds =
    newestSeen > 0
      ? items.filter((it) => it.date.getTime() <= newestSeen).map((it) => it.id)
      : matched.map((it) => it.id); // undated feed: no order to infer from
  return mergeSeenIds(legacySeenIds, readIds, ids);
}

/**
 * Whether a legacy raw-ID state may have lost IDs to the old caps
 * (50 entries, 6000 JSON characters).
 * @param {string[]} legacySeenIds
 * @returns {boolean}
 */
function legacyStateWasTrimmed(legacySeenIds) {
  if (legacySeenIds.length >= LEGACY_MAX_SEEN_IDS) return true;
  const longest = Math.max(0, ...legacySeenIds.map((id) => JSON.stringify(id).length));
  return JSON.stringify(legacySeenIds).length + longest + 1 > MAX_SEEN_IDS_JSON_LENGTH;
}

/**
 * Loads a feed's read state. A feed without one is migrated from the legacy
 * lastSeen watermark, or baselined as "all current items read".
 * @param {GoogleAppsScript.Properties.Properties} props
 * @param {string} feedUrl
 * @param {Array<{id: string, date: Date, [key: string]: any}>} items
 * @returns {string[]}
 */
function loadSeenIds(props, feedUrl, items) {
  const stored = props.getProperty(PROPERTY_SEEN_IDS_PREFIX + feedUrl);
  if (stored !== null) {
    const seenIds = parseSeenIds(stored);
    if (seenIds.some((entry) => !entry.startsWith(SEEN_KEY_PREFIX))) {
      const upgraded = upgradeLegacySeenIds(seenIds, items);
      props.setProperty(PROPERTY_SEEN_IDS_PREFIX + feedUrl, JSON.stringify(upgraded));
      return upgraded;
    }
    return seenIds;
  }

  const lastSeenIso = props.getProperty(PROPERTY_LAST_SEEN_PREFIX + feedUrl) || "";
  const lastSeenDate = lastSeenIso ? new Date(lastSeenIso) : null;
  if (!lastSeenDate || isNaN(lastSeenDate.getTime())) {
    // A feed with no read state (newly added): treat everything currently in it
    // as read instead of sending its backlog. Only later articles are notified.
    const ids = items.map((it) => it.id);
    const baseline = mergeSeenIds([], ids, ids);
    props.setProperty(PROPERTY_SEEN_IDS_PREFIX + feedUrl, JSON.stringify(baseline));
    props.deleteProperty(PROPERTY_LAST_SEEN_PREFIX + feedUrl); // drop an unparsable watermark
    Logger.log("New feed, marked " + baseline.length + " current item(s) as read: " + feedUrl);
    return baseline;
  }

  // One-time migration from the old date watermark
  const migrated = migrateSeenIds(items, lastSeenDate);
  props.setProperty(PROPERTY_SEEN_IDS_PREFIX + feedUrl, JSON.stringify(migrated));
  props.deleteProperty(PROPERTY_LAST_SEEN_PREFIX + feedUrl);
  return migrated;
}

// ===== Feed checking =====

/** Checks a single feed (manual runs and tests); see notifyFeeds. */
function processFeed(feedUrl) {
  notifyFeeds([feedUrl]);
}

/**
 * Collects new items from every feed and delivers them together, so one run
 * sends one batched notification instead of one per feed. Errors are
 * collected and thrown at the end so the
 * trigger run is marked failed and Apps Script emails the owner.
 * @param {string[]} feedUrls
 */
function notifyFeeds(feedUrls) {
  withScriptLock("notifyFeeds", () => notifyFeedsLocked(feedUrls));
}

/**
 * Runs fn while holding the script lock. A manual run that overlaps the
 * trigger would otherwise read the same read state and send items twice.
 * If the lock stays busy, the run is skipped (the next run picks things up).
 */
function withScriptLock(label, fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) {
    Logger.log(label + ": another run is in progress, skipped.");
    return;
  }
  try {
    fn();
  } finally {
    lock.releaseLock();
  }
}

function notifyFeedsLocked(feedUrls) {
  feedUrls = normalizeFeedUrls(feedUrls, false);
  const props = getScriptProperties();
  const errors = [];
  const pending = [];
  for (const url of feedUrls) {
    try {
      const entry = collectNewItems(props, url);
      if (entry) pending.push(entry);
    } catch (e) {
      errors.push(url + " -> " + (e && e.stack ? e.stack : e));
    }
  }

  if (pending.length) {
    try {
      deliverItems(props, pending);
    } catch (e) {
      errors.push("LINE -> " + (e && e.stack ? e.stack : e));
    }
  }

  if (errors.length) {
    // Without this throw an expired token or a dead feed fails silently forever.
    throw new Error("Feed check failed (" + errors.length + " error(s)):\n" + errors.join("\n"));
  }
}

/**
 * Fetches a feed and returns its tracked items, read state and new items,
 * or null when there is nothing to send.
 * @returns {{url: string, items: Array<object>, seenIds: string[], newItems: Array<object>}|null}
 */
function collectNewItems(props, feedUrl) {
  const feed = fetchFeed(feedUrl);
  let items = feed.items;
  if (!items || !items.length) {
    return null;
  }

  // Oldest first, then keep only the newest MAX_SEEN_IDS items
  items = trackedItems(sortOldestFirst(items));

  const seenIds = loadSeenIds(props, feedUrl, items);
  // Oldest first, capped per feed; the rest is picked up by the next run
  const newItems = selectNewItems(items, seenIds).slice(0, MAX_NOTIFICATIONS_PER_RUN);
  if (!newItems.length) {
    return null;
  }
  return { url: feedUrl, title: (feed.title || "").trim(), items, seenIds, newItems };
}

/**
 * Sends the new items of all feeds in as few pushes as possible and stores,
 * per feed, the items that were actually delivered (a failed push leaves its
 * items unread for the next run). Rethrows the send error after saving.
 */
function deliverItems(props, pending) {
  const ntfyTopic = (props.getProperty(PROPERTY_NTFY_TOPIC) || "").trim();
  const lineToken = (props.getProperty(PROPERTY_LINE_CHANNEL_ACCESS_TOKEN) || "").trim();
  const lineTargetId = (props.getProperty(PROPERTY_LINE_TARGET_ID) || "").trim();
  if (!ntfyTopic && (!lineToken || !lineTargetId)) {
    throw new Error(
      "通知先が未設定です。setNtfyTopic(...) か、setLineChannelAccessToken(...) + setLineTargetId(...) を先に実行してください。",
    );
  }

  const messages = [];
  const owners = []; // owners[i] = { entry, item } for messages[i]
  for (const entry of pending) {
    entry.notifiedIds = [];
    for (const item of entry.newItems) {
      messages.push(buildItemMessage(item, entry.url, entry.title));
      owners.push({ entry, item });
    }
  }

  let sendError = null;
  const sentIndexes = [];
  try {
    if (ntfyTopic) {
      postToNtfyInChunks(ntfyTopic, messages, sentIndexes, owners.map((owner) => owner.item.link || ""), {
        baseUrl: (props.getProperty(PROPERTY_NTFY_BASE_URL) || "").trim() || NTFY_BASE_URL,
        authToken: (props.getProperty(PROPERTY_NTFY_AUTH_TOKEN) || "").trim(),
      });
    } else {
      postToLineInChunks(lineToken, lineTargetId, messages, sentIndexes);
    }
  } catch (e) {
    sendError = e; // rethrown after the delivered part is saved as read
  }
  for (const indexes of sentIndexes) {
    for (const index of indexes) {
      owners[index].entry.notifiedIds.push(owners[index].item.id);
    }
  }

  for (const entry of pending) {
    const merged = mergeSeenIds(
      entry.seenIds,
      entry.notifiedIds,
      entry.items.map((it) => it.id),
    );
    props.setProperty(PROPERTY_SEEN_IDS_PREFIX + entry.url, JSON.stringify(merged));
    props.deleteProperty(PROPERTY_LAST_SEEN_PREFIX + entry.url); // leftover from old versions
  }
  if (sendError) {
    throw sendError;
  }
}

function fetchFeedItems(feedUrl) {
  return fetchFeed(feedUrl).items;
}

/**
 * Fetches a feed response, retrying transient failures (429, 5xx and network
 * errors) with exponential backoff, or the Retry-After header when present.
 * Other 4xx responses fail immediately: retrying them cannot succeed. The
 * wait is capped like the LINE retries, so a long Retry-After cannot push
 * the run past Apps Script's 6-minute limit.
 * @param {string} feedUrl
 * @returns {GoogleAppsScript.URL_Fetch.HTTPResponse|null} null on 304 Not Modified
 */
function fetchFeedResponse(feedUrl) {
  const props = getScriptProperties();
  const validators = {};
  const etag = props.getProperty(PROPERTY_FEED_ETAG_PREFIX + feedUrl);
  const lastModified = props.getProperty(PROPERTY_FEED_LAST_MODIFIED_PREFIX + feedUrl);
  if (etag) validators["If-None-Match"] = etag;
  if (lastModified) validators["If-Modified-Since"] = lastModified;
  for (let attempt = 1; attempt <= FEED_MAX_RETRIES; attempt++) {
    const backoffMs = LINE_CHUNK_INTERVAL_MS * Math.pow(2, attempt - 1);
    let res;
    try {
      res = UrlFetchApp.fetch(feedUrl, {
        muteHttpExceptions: true,
        headers: validators,
      });
    } catch (e) {
      if (attempt < FEED_MAX_RETRIES) {
        Logger.log(
          `フィード取得で通信エラー。${backoffMs}ms 後にリトライ (${attempt}/${FEED_MAX_RETRIES}): ${feedUrl} - ${e}`,
        );
        Utilities.sleep(backoffMs);
        continue;
      }
      throw e;
    }
    const code = res.getResponseCode();
    if (code === 304) return null; // not modified: no body to parse, no new items
    if (code < 400) {
      // The validators are NOT saved here: fetchFeed saves them only after
      // the body has parsed successfully (see saveFeedValidators).
      return res;
    }
    if ((code === 429 || code >= 500) && attempt < FEED_MAX_RETRIES) {
      const retryMs = retryAfterMs(res.getHeaders());
      let waitMs = retryMs !== null ? retryMs : backoffMs;
      waitMs = Math.min(waitMs, FEED_MAX_RETRY_WAIT_MS);
      Logger.log(
        `フィード取得で一時エラー (${code})。${waitMs}ms 後にリトライ (${attempt}/${FEED_MAX_RETRIES}): ${feedUrl}`,
      );
      Utilities.sleep(waitMs);
      continue;
    }
    throw new Error("Fetch failed " + code + " for " + feedUrl);
  }
}

/**
 * Stores a 200 response's ETag / Last-Modified for the next conditional
 * fetch. A validator the server stopped sending is deleted, so a stale one
 * cannot pin the feed to a 304 for a body it no longer matches.
 * Callers must invoke this only after the response body has been parsed
 * successfully: saving the validators of a body that failed to parse would
 * make the next run send them, receive a 304, and silently lose the very
 * articles this run failed on — the failure would never be retried.
 */
function saveFeedValidators(props, feedUrl, headers) {
  const etag = getHeaderValue(headers, "ETag").trim();
  const lastModified = getHeaderValue(headers, "Last-Modified").trim();
  if (etag) props.setProperty(PROPERTY_FEED_ETAG_PREFIX + feedUrl, etag);
  else props.deleteProperty(PROPERTY_FEED_ETAG_PREFIX + feedUrl);
  if (lastModified) props.setProperty(PROPERTY_FEED_LAST_MODIFIED_PREFIX + feedUrl, lastModified);
  else props.deleteProperty(PROPERTY_FEED_LAST_MODIFIED_PREFIX + feedUrl);
}

/**
 * Fetches and parses a feed.
 * @param {string} feedUrl
 * @returns {{title: string, items: Array<{id: string, title: string, link: string, date: Date}>}}
 */
function fetchFeed(feedUrl) {
  const res = fetchFeedResponse(feedUrl);
  if (!res) return { title: "", items: [] }; // 304 Not Modified
  const xmlText = decodeFeedText(res);
  const doc = XmlService.parse(xmlText);
  const root = doc.getRootElement();
  const name = root.getName().toLowerCase();

  let parsed;
  if (name === "rss") {
    const channel = root.getChild("channel");
    parsed = { title: getChildText(channel, "title"), items: parseRssChannel(channel, feedUrl) };
  } else if (name === "rdf") {
    const channel = root.getChildren().find((child) => child.getName().toLowerCase() === "channel");
    parsed = { title: channel ? getChildText(channel, "title") : "", items: parseRdf(root, feedUrl) };
  } else if (name === "feed") {
    const titleEl = root.getChild("title", root.getNamespace());
    parsed = { title: titleEl ? titleEl.getText() : "", items: parseAtom(root, feedUrl) };
  } else {
    throw new Error("Unsupported feed root: " + name);
  }
  // Only now, with the body parsed, may the validators be stored: a parse
  // failure above leaves the previous validators untouched, so the next run
  // re-fetches the full body and retries instead of being answered 304.
  saveFeedValidators(getScriptProperties(), feedUrl, res.getHeaders());
  return parsed;
}

/**
 * Decodes a feed response. A charset in Content-Type wins; without one, the
 * XML declaration's encoding (e.g. Shift_JIS, EUC-JP) is used instead of
 * silently decoding as UTF-8. Unknown charsets fall back to the default.
 * @param {GoogleAppsScript.URL_Fetch.HTTPResponse} res
 * @returns {string}
 */
function decodeFeedText(res) {
  const contentType = getHeaderValue(res.getHeaders(), "Content-Type");
  const fromHeader = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType);
  let charset = fromHeader ? fromHeader[1] : "";
  if (!charset) {
    // ISO-8859-1 maps every byte, so the ASCII declaration reads correctly
    const head = res.getContentText("ISO-8859-1").slice(0, 300);
    const declared = /^(?:\u00EF\u00BB\u00BF)?\s*<\?xml[^>]*\bencoding\s*=\s*["']([\w.:-]+)["']/i.exec(head);
    charset = declared ? declared[1] : "UTF-8";
  }
  try {
    return res.getContentText(charset);
  } catch (e) {
    Logger.log("Unknown charset " + charset + ", decoding with the default: " + e);
    return res.getContentText();
  }
}

/**
 * Looks up an HTTP response header case-insensitively (HTTP/2 sends lower case).
 * @param {Object<string, string>} headers
 * @param {string} name
 * @returns {string}
 */
function getHeaderValue(headers, name) {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers || {})) {
    if (key.toLowerCase() === lower) return String(headers[key]);
  }
  return "";
}

/**
 * Interprets a Retry-After header as a wait in milliseconds.
 * RFC 9110 allows two forms: delay-seconds ("120") and an HTTP-date
 * ("Wed, 21 Oct 2015 07:28:00 GMT"). Servers and CDNs use the date form
 * often; parsing it only as an integer yields NaN and the caller would
 * fall back to a 1-2s backoff, ignoring the wait the server asked for and
 * risking repeated 429 responses. A date in the past means "retry now".
 * @param {Object<string, string>} headers
 * @param {number} [nowMs] current time in ms (injectable for tests)
 * @returns {number|null} wait in ms, or null when the header is absent/invalid
 */
function retryAfterMs(headers, nowMs) {
  const raw = getHeaderValue(headers, "Retry-After").trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return parseInt(raw, 10) * 1000;
  // Only the IMF-fixdate form ("Wed, 21 Oct 2015 07:28:00 GMT") is accepted
  // as a date: a bare Date.parse would also parse strings like "-5".
  if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(raw)) return null;
  const dateMs = Date.parse(raw);
  if (isNaN(dateMs)) return null;
  const now = typeof nowMs === "number" ? nowMs : Date.now();
  return Math.max(dateMs - now, 0);
}

/**
 * Resolves an article link against the feed URL (relative RSS <link> / Atom href).
 * Apps Script's V8 has no URL class (listed under "Unavailable APIs" in the
 * developer guide), so this uses a regex plus path joining.
 * xml:base is ignored. Unresolvable input is returned unchanged.
 * ponytail: not a full WHATWG URL match (empty path segments are collapsed, no
 * percent-decoding or host lower-casing). Good enough for feed links; use a
 * whatwg-url polyfill if exact behaviour is ever needed.
 * @param {string} link
 * @param {string} feedUrl
 * @returns {string}
 */
function resolveLink(link, feedUrl) {
  if (!link) return "";
  const text = String(link).trim();
  if (!text) return ""; // empty or whitespace-only <link> means "no link"
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)) return text; // already absolute
  // origin = http(s)://host, dir = the feed URL's directory (with trailing slash)
  const base = /^(https?):\/\/([^\/?#]*)([^?#]*)/i.exec(String(feedUrl || "").trim());
  if (!base) return text; // only http(s) feed URLs are used as a base
  const scheme = (base[1] || "").toLowerCase();
  const host = base[2] || "";
  if (!scheme || !host) return text;
  const basePath = base[3] || "/";
  if (text.startsWith("//")) return scheme + ":" + text; // scheme-relative
  const query = text.indexOf("?");
  const hash = text.indexOf("#");
  const cut = query < 0 ? hash : hash < 0 ? query : Math.min(query, hash);
  const path = cut < 0 ? text : text.slice(0, cut);
  const tail = cut < 0 ? "" : text.slice(cut);
  const dir = path.startsWith("/")
    ? "/"
    : basePath.slice(0, basePath.lastIndexOf("/") + 1);
  const origin = scheme + "://" + host;
  const segments = (dir + path).split("/");
  const out = [];
  for (const seg of segments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      out.pop();
      continue;
    }
    out.push(seg);
  }
  const prefix = out.length ? origin + "/" + out.join("/") : origin;
  return path.endsWith("/") ? prefix + "/" : prefix + tail;
}

// RSS 2.0
function parseRssChannel(channel, feedUrl) {
  return channel.getChildren("item").map((it) => parseRssItem(it, feedUrl, getChildText(it, "guid")));
}

// RSS 1.0 (RDF): <item> elements are children of <rdf:RDF>, identified by rdf:about
const RDF_NS_URI = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
function parseRdf(root, feedUrl) {
  const rdfNs = XmlService.getNamespace(RDF_NS_URI);
  return root
    .getChildren()
    .filter((child) => child.getName().toLowerCase() === "item")
    .map((it) => {
      const about = it.getAttribute("about", rdfNs);
      return parseRssItem(it, feedUrl, about ? about.getValue() : "");
    });
}

/**
 * Reads one RSS 1.0 / 2.0 item. The ID falls back from primaryId to the link,
 * then to title + date.
 */
function parseRssItem(it, feedUrl, primaryId) {
  const title = getChildText(it, "title");
  const link = resolveLink(getChildText(it, "link"), feedUrl);
  const pubDate =
    getChildText(it, "pubDate") || getChildTextNS(it, "date", "http://purl.org/dc/elements/1.1/");
  const date = safeParseDate(pubDate);
  const id = primaryId || link || title + "|" + (pubDate || "");
  return { id, title, link, date };
}

// Atom 1.0
function parseAtom(root, feedUrl) {
  const ns = root.getNamespace();
  const entries = root.getChildren("entry", ns);
  const out = [];
  for (const e of entries) {
    const titleEl = e.getChild("title", ns);
    const title = titleEl ? titleEl.getText() : "";

    // <link>: the article link is rel="alternate" (a missing rel defaults
    // to "alternate" per RFC 4287). Other rels must not be used: "self" is
    // the feed/entry's own URL and "enclosure" is an attached file, so
    // picking one would send a wrong link and, when <id> is missing, make
    // distinct entries share one fallback ID and suppress each other.
    let link = "";
    const links = e.getChildren("link", ns);
    for (const linkEl of links) {
      const relAttr = linkEl.getAttribute("rel");
      const rel = relAttr ? relAttr.getValue().trim().toLowerCase() : "";
      const hrefAttr = linkEl.getAttribute("href");
      const href = hrefAttr ? hrefAttr.getValue() : "";
      if (!href) continue;
      if (rel !== "" && rel !== "alternate") continue;
      if (rel === "alternate") {
        link = href;
        break;
      }
      if (!link) {
        link = href;
      }
    }

    const idEl = e.getChild("id", ns);
    const idText = idEl ? idEl.getText() : "";
    const id = idText || link || title;
    const updatedEl = e.getChild("updated", ns) || e.getChild("published", ns);
    const date = safeParseDate(updatedEl ? updatedEl.getText() : "");
    out.push({ id, title, link: resolveLink(link, feedUrl), date });
  }
  return out;
}

// ===== LINE notifications =====

/**
 * Builds the plain-text notification for one article (LINE shows no Markdown).
 */
function buildItemMessage(item, feedUrl, feedTitle) {
  const title = item.title || "(タイトルなし)";
  const lines = ["【RSS 更新】", `- タイトル: ${title}`];
  if (item.link) lines.push(`- リンク: ${item.link}`);
  if (item.date && item.date.getTime() !== 0) {
    const tz = Session.getScriptTimeZone() || "Asia/Tokyo";
    lines.push(`- 公開日時: ${Utilities.formatDate(item.date, tz, "yyyy/MM/dd(EEE) HH:mm")}`);
  }
  lines.push(`- フィード: ${feedTitle || feedUrl}`); // the feed's name, or its URL if it has none
  return lines.join("\n");
}

/**
 * Packs messages into text chunks of at most LINE_MAX_TEXT_LENGTH and sends
 * them, LINE_MAX_MESSAGES_PER_PUSH chunks per push.
 * After each successful push, the indexes (into `messages`) of the articles it
 * carried are appended to the caller's `sentIndexes`, so the caller knows what
 * was delivered even when a later push throws.
 * @param {string} channelAccessToken LINE_CHANNEL_ACCESS_TOKEN
 * @param {string} targetId LINE_TARGET_ID (user, group or room ID)
 * @param {string[]} messages one notification text per article
 * @param {number[][]} sentIndexes receives one array of article indexes per successful push
 */
function postToLineInChunks(channelAccessToken, targetId, messages, sentIndexes) {
  const sep = "\n\n";
  const chunks = [];
  const chunkIndexes = []; // chunkIndexes[n] = article indexes packed into chunks[n]
  let buffer = "";
  let bufferIndexes = [];
  for (let index = 0; index < messages.length; index++) {
    const msg = normalizeLineMessage(messages[index], LINE_MAX_TEXT_LENGTH);
    if (!msg) continue;

    const joined = buffer ? buffer + sep + msg : msg;
    // start a new chunk when this message would exceed LINE_MAX_TEXT_LENGTH
    if (joined.length > LINE_MAX_TEXT_LENGTH) {
      if (buffer) {
        chunks.push(buffer);
        chunkIndexes.push(bufferIndexes);
      }
      buffer = msg;
      bufferIndexes = [index];
    } else {
      buffer = joined;
      bufferIndexes.push(index);
    }
  }
  if (buffer) {
    chunks.push(buffer);
    chunkIndexes.push(bufferIndexes);
  }

  // send LINE_MAX_MESSAGES_PER_PUSH chunks per push
  for (let i = 0; i < chunks.length; i += LINE_MAX_MESSAGES_PER_PUSH) {
    if (i > 0) Utilities.sleep(LINE_CHUNK_INTERVAL_MS);
    const batchIndexes = [];
    for (let j = i; j < Math.min(i + LINE_MAX_MESSAGES_PER_PUSH, chunks.length); j++) {
      batchIndexes.push.apply(batchIndexes, chunkIndexes[j]);
    }
    postToLine(channelAccessToken, targetId, chunks.slice(i, i + LINE_MAX_MESSAGES_PER_PUSH));
    sentIndexes.push(batchIndexes); // recorded only once the push succeeded
  }
}

/**
 * Truncates a message to maxLen characters, ending it with an ellipsis.
 * The cut never splits a surrogate pair: if it would leave a lone high
 * surrogate at the end, that code unit is dropped too, so the result is
 * always well-formed text (a title with an emoji at the boundary would
 * otherwise produce a malformed string the LINE API can reject).
 */
function normalizeLineMessage(message, maxLen) {
  if (!message) return "";
  if (message.length <= maxLen) return message;
  const ellipsis = "…";
  let limit = Math.max(maxLen - ellipsis.length, 0);
  if (limit > 0) {
    const last = message.charCodeAt(limit - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      limit -= 1;
    }
  }
  return `${message.slice(0, limit)}${ellipsis}`;
}

/**
 * Sends one push to the LINE Messaging API.
 * 5xx, 429 and network errors are retried with exponential backoff (or the
 * Retry-After header). Every attempt carries the same X-Line-Retry-Key, so a
 * retry of a push LINE already accepted is answered with 409 instead of being
 * delivered twice; 409 on a retry therefore counts as delivered.
 * @param {string} channelAccessToken
 * @param {string} targetId
 * @param {string[]} messageTexts texts for one push (at most LINE_MAX_MESSAGES_PER_PUSH)
 */
function postToLine(channelAccessToken, targetId, messageTexts) {
  const payload = {
    to: targetId,
    messages: messageTexts.map((text) => ({ type: "text", text })),
  };
  const params = {
    method: "post",
    contentType: "application/json",
    headers: {
      Authorization: `Bearer ${channelAccessToken}`,
      "X-Line-Retry-Key": Utilities.getUuid(),
    },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  };

  for (let attempt = 1; attempt <= LINE_MAX_RETRIES; attempt++) {
    const backoffMs = LINE_CHUNK_INTERVAL_MS * Math.pow(2, attempt - 1);
    let res;
    try {
      res = UrlFetchApp.fetch(LINE_PUSH_URL, params);
    } catch (e) {
      // Network error or timeout: the push may or may not have been accepted
      if (attempt < LINE_MAX_RETRIES) {
        Logger.log(`LINE 通信エラー。${backoffMs}ms 後にリトライ (${attempt}/${LINE_MAX_RETRIES}): ${e}`);
        Utilities.sleep(backoffMs);
        continue;
      }
      throw e;
    }
    const code = res.getResponseCode();
    if (code >= 200 && code < 300) return;
    if (code === 409 && attempt > 1) return; // an earlier attempt was already accepted

    // 400 / 401 / 403 will not succeed on retry
    if (code === 400 || code === 401 || code === 403) {
      throw new Error(
        `LINE 認証/リクエストエラー (${code}): ${res.getContentText()} - アクセストークン/ターゲットIDを確認してください`,
      );
    }

    if ((code === 429 || code >= 500) && attempt < LINE_MAX_RETRIES) {
      const retryMs = retryAfterMs(res.getHeaders());
      let waitMs = retryMs !== null ? retryMs : backoffMs;
      // Cap the wait: a long sleep would push the run past Apps Script's
      // 6-minute limit and lose the read state of pushes already delivered.
      waitMs = Math.min(waitMs, LINE_MAX_RETRY_WAIT_MS);
      Logger.log(`LINE 一時エラー (${code})。${waitMs}ms 後にリトライ (${attempt}/${LINE_MAX_RETRIES})`);
      Utilities.sleep(waitMs);
      continue;
    }

    throw new Error(`LINE 送信エラー (${code}): ${res.getContentText()}`);
  }
}

/**
 * Packs messages into chunks of at most NTFY_MAX_MESSAGE_BYTES (UTF-8 bytes)
 * and posts them to ntfy, one POST per chunk. A chunk that carries exactly
 * one article gets that article's link as the notification's click target,
 * so tapping the notification opens the article.
 * After each successful post, the indexes (into `messages`) of the articles
 * it carried are appended to the caller's `sentIndexes`, so the caller knows
 * what was delivered even when a later post throws (same contract as
 * postToLineInChunks).
 * @param {string} topic ntfy topic name
 * @param {string[]} messages one notification text per article
 * @param {number[][]} sentIndexes receives one array of article indexes per successful post
 * @param {string[]} links links[i] is the article link for messages[i] (may be empty)
 * @param {{baseUrl?: string, authToken?: string}} server target server; defaults to ntfy.sh without auth
 */
function postToNtfyInChunks(topic, messages, sentIndexes, links = [], server = {}) {
  const baseUrl = (server.baseUrl || NTFY_BASE_URL).replace(/\/+$/, "");
  const authToken = server.authToken || "";
  const sep = "\n\n";
  const chunks = [];
  const chunkIndexes = []; // chunkIndexes[n] = article indexes packed into chunks[n]
  let buffer = "";
  let bufferIndexes = [];
  for (let index = 0; index < messages.length; index++) {
    const msg = truncateToUtf8Bytes(messages[index], NTFY_MAX_MESSAGE_BYTES);
    if (!msg) continue;

    const joined = buffer ? buffer + sep + msg : msg;
    // start a new chunk when this message would exceed the byte limit
    if (utf8ByteLength(joined) > NTFY_MAX_MESSAGE_BYTES) {
      if (buffer) {
        chunks.push(buffer);
        chunkIndexes.push(bufferIndexes);
      }
      buffer = msg;
      bufferIndexes = [index];
    } else {
      buffer = joined;
      bufferIndexes.push(index);
    }
  }
  if (buffer) {
    chunks.push(buffer);
    chunkIndexes.push(bufferIndexes);
  }

  for (let i = 0; i < chunks.length; i++) {
    if (i > 0) Utilities.sleep(NTFY_CHUNK_INTERVAL_MS);
    const indexes = chunkIndexes[i];
    const click = indexes.length === 1 ? links[indexes[0]] || "" : "";
    postToNtfy(topic, chunks[i], click, baseUrl, authToken);
    sentIndexes.push(indexes.slice()); // recorded only once the post succeeded
  }
}

/** Length of a string in UTF-8 bytes (a surrogate pair counts as 4). */
function utf8ByteLength(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i++; // skip the low surrogate
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Truncates a message so its UTF-8 length is at most maxBytes, ending it
 * with an ellipsis. The cut never splits a surrogate pair.
 */
function truncateToUtf8Bytes(text, maxBytes) {
  if (!text) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;
  const ellipsis = "…"; // 3 bytes in UTF-8
  const budget = Math.max(maxBytes - utf8ByteLength(ellipsis), 0);
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const code = text.charCodeAt(end);
    let size;
    let width = 1;
    if (code < 0x80) {
      size = 1;
    } else if (code < 0x800) {
      size = 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      size = 4;
      width = 2;
    } else {
      size = 3;
    }
    if (bytes + size > budget) break;
    bytes += size;
    end += width;
  }
  return text.slice(0, end) + ellipsis;
}

/**
 * Posts one message to ntfy using JSON publishing (a POST to the base URL
 * with a JSON body), which keeps Japanese titles out of HTTP headers.
 * 5xx, 429 and network errors are retried with exponential backoff (or the
 * Retry-After header), mirroring postToLine.
 * @param {string} topic ntfy topic name
 * @param {string} messageText notification body
 * @param {string} click URL opened when the notification is tapped (may be empty)
 * @param {string} baseUrl server base URL (no trailing slash)
 * @param {string} authToken access token for the server (may be empty)
 */
function postToNtfy(topic, messageText, click, baseUrl = NTFY_BASE_URL, authToken = "") {
  const payload = { topic: topic, title: "RSS 更新", message: messageText, tags: ["rss"] };
  if (click) payload.click = click;
  const params = {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  };
  if (authToken) params.headers = { Authorization: "Bearer " + authToken };

  for (let attempt = 1; attempt <= NTFY_MAX_RETRIES; attempt++) {
    const backoffMs = NTFY_CHUNK_INTERVAL_MS * Math.pow(2, attempt - 1);
    let res;
    try {
      res = UrlFetchApp.fetch(baseUrl + "/", params);
    } catch (e) {
      // Network error or timeout: retry like a temporary server error
      if (attempt < NTFY_MAX_RETRIES) {
        Logger.log(
          `ntfy 通信エラー。${backoffMs}ms 後にリトライ (${attempt}/${NTFY_MAX_RETRIES}): ${e}`,
        );
        Utilities.sleep(backoffMs);
        continue;
      }
      throw e;
    }
    const code = res.getResponseCode();
    if (code >= 200 && code < 300) return;

    // 400 / 401 / 403 / 404 will not succeed on retry
    if (code === 400 || code === 401 || code === 403 || code === 404) {
      throw new Error(
        `ntfy リクエストエラー (${code}): ${res.getContentText()} - トピック名を確認してください`,
      );
    }

    if ((code === 429 || code >= 500) && attempt < NTFY_MAX_RETRIES) {
      const retryMs = retryAfterMs(res.getHeaders());
      let waitMs = retryMs !== null ? retryMs : backoffMs;
      // Cap the wait: a long sleep would push the run past Apps Script's
      // 6-minute limit and lose the read state of posts already delivered.
      waitMs = Math.min(waitMs, NTFY_MAX_RETRY_WAIT_MS);
      Logger.log(
        `ntfy 一時エラー (${code})。${waitMs}ms 後にリトライ (${attempt}/${NTFY_MAX_RETRIES})`,
      );
      Utilities.sleep(waitMs);
      continue;
    }

    throw new Error(`ntfy 送信エラー (${code}): ${res.getContentText()}`);
  }
}

// ===== Utilities =====

/**
 * Saves the ntfy topic to Script Properties. While a topic is set, delivery
 * goes to ntfy instead of LINE. Anyone who knows the topic can read and
 * post to it, so use a long, unguessable name.
 */
function setNtfyTopic(topic) {
  if (!topic || typeof topic !== "string" || !/^[A-Za-z0-9_-]+$/.test(topic.trim())) {
    throw new Error("トピックは英数字・ハイフン・アンダースコアで指定してください");
  }
  getScriptProperties().setProperty(PROPERTY_NTFY_TOPIC, topic.trim());
  Logger.log("ntfy トピックを登録しました。");
}

/** Removes the ntfy topic from Script Properties, falling back to LINE delivery. */
function clearNtfyTopic() {
  getScriptProperties().deleteProperty(PROPERTY_NTFY_TOPIC);
  Logger.log("ntfy トピックを削除しました。LINE 配信に戻ります。");
}

/** Sends a test notification to the configured ntfy topic. */
function sendNtfyTest() {
  const props = getScriptProperties();
  const topic = (props.getProperty(PROPERTY_NTFY_TOPIC) || "").trim();
  if (!topic) {
    throw new Error("ntfy トピックが未設定です。setNtfyTopic(...) を先に実行してください。");
  }
  const baseUrl = (props.getProperty(PROPERTY_NTFY_BASE_URL) || "").trim() || NTFY_BASE_URL;
  const authToken = (props.getProperty(PROPERTY_NTFY_AUTH_TOKEN) || "").trim();
  postToNtfy(
    topic,
    "RSS Notifier のテスト通知です。この通知が届いていれば、ntfy 配信は正常に動いています。",
    "",
    baseUrl.replace(/\/+$/, ""),
    authToken,
  );
  Logger.log("ntfy テスト通知を送信しました。");
}

/**
 * Saves a self-hosted ntfy server to Script Properties. The auth token is
 * optional; pass the access token (tk_...) issued for the publishing user.
 * Needed because the public ntfy.sh rate-limits by sender IP, and Apps
 * Script egress IPs are shared with every other Apps Script user, so the
 * free daily quota is typically already exhausted by strangers.
 */
function setNtfyServer(baseUrl, authToken) {
  if (!baseUrl || typeof baseUrl !== "string" || !/^https:\/\/\S+$/i.test(baseUrl.trim())) {
    throw new Error("サーバーURLは https:// で始まる URL で指定してください");
  }
  const props = getScriptProperties();
  props.setProperty(PROPERTY_NTFY_BASE_URL, baseUrl.trim().replace(/\/+$/, ""));
  if (authToken) {
    if (typeof authToken !== "string") {
      throw new Error("アクセストークンは文字列で指定してください");
    }
    props.setProperty(PROPERTY_NTFY_AUTH_TOKEN, authToken.trim());
  }
  Logger.log("ntfy サーバーを設定しました。");
}

/** Removes the self-hosted ntfy server settings, returning to ntfy.sh without auth. */
function clearNtfyServer() {
  const props = getScriptProperties();
  props.deleteProperty(PROPERTY_NTFY_BASE_URL);
  props.deleteProperty(PROPERTY_NTFY_AUTH_TOKEN);
  Logger.log("ntfy サーバー設定を削除しました。");
}

/** Saves the LINE Messaging API channel access token to Script Properties. */
function setLineChannelAccessToken(token) {
  if (!token || typeof token !== "string") {
    throw new Error("チャネルアクセストークンが空、または文字列ではありません");
  }
  getScriptProperties().setProperty(PROPERTY_LINE_CHANNEL_ACCESS_TOKEN, token.trim());
  Logger.log("LINE Channel Access Token を登録しました。");
}

/** Saves the LINE target ID (user, group or room) to Script Properties. */
function setLineTargetId(targetId) {
  if (!targetId || typeof targetId !== "string") {
    throw new Error("送信先 ID が空、または文字列ではありません");
  }
  getScriptProperties().setProperty(PROPERTY_LINE_TARGET_ID, targetId.trim());
  Logger.log("LINE Target ID を登録しました。");
}

/**
 * Saves the list of feed URLs to monitor to Script Properties.
 * @param {string[]} urls feed URLs
 * @example setFeedUrls(['https://example.com/feed', 'https://blog.example.jp/rss'])
 */
function setFeedUrls(urls) {
  if (!Array.isArray(urls) || !urls.length) {
    throw new Error("urls は空でない配列で指定してください");
  }
  const normalized = normalizeFeedUrls(urls, true);
  if (!normalized.length) {
    throw new Error("urls は空でない配列で指定してください");
  }
  getScriptProperties().setProperty(PROPERTY_FEED_URLS, JSON.stringify(normalized));
  Logger.log("feedUrls を登録しました: " + normalized.join(", "));
}

/**
 * Normalizes feed URLs: trims surrounding whitespace and collapses
 * duplicates, keeping the first occurrence's order.
 * In strict mode (setFeedUrls) any invalid entry throws, so a typo is
 * reported at setup time instead of failing every run. In lenient mode
 * (stored config, runtime input) invalid entries are dropped and logged,
 * so one bad stored entry cannot block the other feeds. Collapsing
 * duplicates matters: a duplicated feed URL would otherwise collect the
 * same new items twice in one run (collection happens before delivery
 * updates the read state) and send every article twice, wasting LINE quota.
 * @param {any} urls
 * @param {boolean} strict
 * @returns {string[]}
 */
function normalizeFeedUrls(urls, strict) {
  if (!Array.isArray(urls)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of urls) {
    if (typeof raw !== "string" || !raw.trim()) {
      if (strict) throw new Error("feed URL は空でない文字列で指定してください: " + String(raw));
      continue;
    }
    const url = raw.trim();
    if (!/^https?:\/\/\S+$/i.test(url)) {
      if (strict) throw new Error("feed URL は http(s) URL で指定してください: " + url);
      Logger.log("不正な feed URL をスキップしました: " + url);
      continue;
    }
    if (seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

/** Reads the feed URL list from Script Properties. */
function getFeedUrls() {
  const raw = getScriptProperties().getProperty(PROPERTY_FEED_URLS) || "[]";
  try {
    const urls = JSON.parse(raw);
    return Array.isArray(urls) ? normalizeFeedUrls(urls, false) : [];
  } catch (e) {
    Logger.log("feedUrls の解析に失敗しました: " + e);
    return [];
  }
}

function getScriptProperties() {
  return PropertiesService.getScriptProperties();
}

/**
 * Text of the first child with this local name (case-insensitive) in the
 * parent's own namespace. Foreign elements with the same local name, such as
 * <atom:link> inside an RSS 2.0 item, are skipped.
 */
function getChildText(el, name) {
  const nsUri = el.getNamespace().getURI();
  const nameLower = (name || "").toLowerCase();
  for (const child of el.getChildren()) {
    if (child.getName().toLowerCase() === nameLower && child.getNamespace().getURI() === nsUri) {
      return child.getText();
    }
  }
  return "";
}

function getChildTextNS(el, name, nsUri) {
  const ns = XmlService.getNamespace(nsUri);
  const child = el.getChild(name, ns);
  return child ? child.getText() : "";
}

function safeParseDate(s) {
  if (!s) return new Date(0);
  const d = new Date(s);
  if (isNaN(d.getTime())) return new Date(0);
  return d;
}

// ===== Setup check =====
/**
 * Checks the setup and reports what is missing; handy when someone asks why
 * notifications stopped arriving.
 *
 * @returns {{ready: boolean, warnings: string[], config: object}}
 */
function validateSetup() {
  const warnings = [];
  const config = {};

  // Feed URLs
  const feedUrls = getFeedUrls();
  config.feedUrls = feedUrls;
  if (!feedUrls.length) {
    warnings.push("フィードURLが未設定です。setFeedUrls([...]) を実行してください。");
  }

  const lineToken = getScriptProperties().getProperty(PROPERTY_LINE_CHANNEL_ACCESS_TOKEN);
  const lineTarget = getScriptProperties().getProperty(PROPERTY_LINE_TARGET_ID);
  config.lineConfigured = !!(lineToken && lineTarget);
  config.ntfyConfigured = !!getScriptProperties().getProperty(PROPERTY_NTFY_TOPIC);
  config.ntfyBaseUrl = (getScriptProperties().getProperty(PROPERTY_NTFY_BASE_URL) || "").trim() || NTFY_BASE_URL;
  config.deliveryChannel = config.ntfyConfigured ? "ntfy" : config.lineConfigured ? "line" : "none";

  if (config.deliveryChannel === "none") {
    warnings.push("通知先が未設定です。ntfy か LINE の設定を行ってください。");
  }

  config.triggerInstalled = ScriptApp.getProjectTriggers().some(
    (trigger) => trigger.getHandlerFunction() === "checkFeeds",
  );
  if (!config.triggerInstalled) {
    warnings.push("定期実行トリガがありません。createTimeTrigger() を実行してください。");
  }

  return {
    ready: warnings.length === 0,
    warnings: warnings,
    config: config,
  };
}
