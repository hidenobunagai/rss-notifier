# rss-notifier

[![Live Architecture](https://img.shields.io/badge/Architecture-Live_Interactive_Diagram-blue?style=flat-square)](https://hidenobunagai.github.io/rss-notifier/)
[![Google Apps Script](https://img.shields.io/badge/Runtime-Google_Apps_Script-4285F4?style=flat-square&logo=google)](https://developers.google.com/apps-script)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg?style=flat-square)](LICENSE)

A lightweight Google Apps Script (GAS) service that monitors RSS/Atom feeds and sends notifications to **ntfy** or **LINE**.

---

## ✨ Features

- **Multi-Feed Polling**: Periodically fetches and parses RSS 2.0, RSS 1.0 (RDF) and Atom 1.0 feeds, honouring the XML declaration's encoding (e.g. Shift_JIS) when the server sends no charset.
- **Two Delivery Channels**: [ntfy](https://ntfy.sh) (no monthly per-recipient quota; recommended) or the LINE Messaging API. When an ntfy topic is set it takes precedence; clearing it falls back to LINE.
- **Quota-Friendly Batching**: New articles from all feeds are batched, so a run usually costs a single push.
- **Conditional GET**: Each feed's `ETag` / `Last-Modified` is stored, so unchanged feeds answer `304 Not Modified` and are neither downloaded in full nor parsed. Validators are stored only after a response body has parsed successfully, so a broken response is fetched in full again on the next run instead of being hidden behind a `304`.
- **Spam & Rate-Limit Protection**: Caps articles per feed per run (`MAX_NOTIFICATIONS_PER_RUN`), and retries 429 / 5xx / network errors with exponential backoff (or `Retry-After`). Each push carries an `X-Line-Retry-Key`, so a retry never delivers a message twice.
- **Persistent Read State**: Stores hashed IDs of the newest 200 articles per feed in `Script Properties`, so articles are never notified twice, even in long feeds.
- **Safe Feed Addition**: A newly added feed's existing articles are marked as read on its first check; only later articles are notified.
- **Visible Failures**: Feed or delivery errors make the trigger run fail, so Apps Script emails you instead of failing silently.
- **Zero Hosting Cost**: Runs completely serverless on Google Apps Script free quotas.

---

## 🏛️ System Architecture

[![System Architecture](docs/architecture.png)](https://hidenobunagai.github.io/rss-notifier/)

> 🔗 **Interactive Architecture Map (Live Preview)**: [https://hidenobunagai.github.io/rss-notifier/](https://hidenobunagai.github.io/rss-notifier/)  
> Open in your browser for light/dark theme toggles, guided walk-through chapters (Full Flow / GAS Internals / Dispatch Gateways), node inspection, and relationship tracing.

---

## 🚀 Getting Started

### 1. Push Code with clasp

Clone or download this repository, then push it to your Google Apps Script project:

```bash
bun add -g @google/clasp
clasp login
clasp push
```

### 2. Configure Script Properties

Open the Apps Script editor and run the following helper functions in order:

```javascript
// --- For ntfy (recommended) ---
// Register a long, unguessable topic name, then subscribe to it in the ntfy app
setNtfyTopic("YOUR_NTFY_TOPIC");
sendNtfyTest(); // Optional: confirm the test notification arrives

// --- For LINE ---
// Register your LINE Messaging API Channel Access Token
setLineChannelAccessToken("YOUR_LINE_CHANNEL_ACCESS_TOKEN");
// Register the target User ID, Group ID, or Room ID
setLineTargetId("YOUR_LINE_TARGET_ID");

// --- Common Setup ---
// Register RSS / Atom feed URLs to monitor
setFeedUrls(["https://example.com/feed", "https://blog.example.com/rss.xml"]);
```

Existing articles are marked as read automatically the first time each feed is
checked, so you are not flooded with old articles. `markCurrentAsRead()` resets
every feed to "all current articles read" (it also drops articles still waiting
to be sent).

> **Channel Activation Rules**:
>
> - **ntfy**: Enabled if `ntfyTopic` is set. Takes precedence over LINE.
> - **LINE**: Enabled if both `lineChannelAccessToken` and `lineTargetId` are set.

### 3. Create Time-Driven Trigger

```javascript
createTimeTrigger(); // Creates a cron trigger running checkFeeds() every 15 minutes
```

Run `validateSetup()` afterwards: it reports missing feeds, delivery settings or trigger, and which channel is active (`config.deliveryChannel`).

---

## ⚙️ Configuration Constants (`Code.js`)

| Constant                     | Default | Description                                                                                 |
| :--------------------------- | :------ | :------------------------------------------------------------------------------------------ |
| `MAX_NOTIFICATIONS_PER_RUN`  | `5`     | Maximum articles notified per feed per execution (anti-spam); the rest follow in later runs |
| `MAX_SEEN_IDS`               | `200`   | Newest articles tracked per feed; older articles are ignored                                |
| `LINE_MAX_TEXT_LENGTH`       | `5000`  | Maximum character length per LINE message                                                   |
| `LINE_MAX_MESSAGES_PER_PUSH` | `5`     | Maximum messages batched per LINE push call                                                 |
| `LINE_CHUNK_INTERVAL_MS`     | `1000`  | Delay between consecutive LINE pushes, and the base retry backoff, in ms                    |
| `LINE_MAX_RETRIES`           | `3`     | Maximum attempts per LINE push                                                              |
| `NTFY_MAX_MESSAGE_BYTES`     | `4096`  | Maximum UTF-8 byte length per ntfy message; longer batches are split into several posts     |
| `NTFY_MAX_RETRIES`           | `3`     | Maximum attempts per ntfy post                                                              |

---

## 🛠️ Management Commands

| Function                           | Description                                                      |
| :--------------------------------- | :--------------------------------------------------------------- |
| `setNtfyTopic(topic)`              | Save ntfy Topic to Script Properties (delivery switches to ntfy) |
| `clearNtfyTopic()`                 | Remove the ntfy Topic (delivery falls back to LINE)              |
| `sendNtfyTest()`                   | Send a test notification to the configured ntfy topic            |
| `setNtfyServer(baseUrl, authToken)` | Save a self-hosted ntfy server URL and optional access token     |
| `clearNtfyServer()`                | Remove the self-hosted server settings (back to ntfy.sh, no auth) |
| `setLineChannelAccessToken(token)` | Save LINE Channel Access Token to Script Properties              |
| `setLineTargetId(id)`              | Save LINE Target ID (User/Group/Room) to Script Properties       |
| `setFeedUrls(urls)`                | Save list of feed URLs to Script Properties                      |
| `markCurrentAsRead()`              | Reset every feed: mark all current articles as read              |
| `createTimeTrigger()`              | Create 15-minute periodic trigger                                |
| `deleteTimeTrigger()`              | Remove the periodic trigger (pause monitoring)                   |
| `checkFeeds()`                     | Manually trigger feed check and notification                     |
| `validateSetup()`                  | Verify feeds, LINE settings and the trigger; return diagnostics  |

---

## 🔔 ntfy Setup Guide

[ntfy](https://ntfy.sh) is a simple HTTP-based pub/sub notification service. Delivery is a single POST per batch, no matter how many people subscribe, so there is no per-recipient monthly quota like LINE's.

1. Pick a long, unguessable topic name (letters, digits, `-`, `_`). Anyone who knows the topic can read its notifications and post to it, so treat the name like a password.
2. Install the ntfy app ([Android](https://play.google.com/store/apps/details?id=io.heckel.ntfy) / [iOS](https://apps.apple.com/app/ntfy/id1625396347)) on every phone that should receive notifications, and subscribe to the topic (or open `https://ntfy.sh/<topic>` in a browser).
3. In Apps Script, execute `setNtfyTopic(...)`, then `sendNtfyTest()` and confirm the test notification arrives.
4. To go back to LINE later, run `clearNtfyTopic()`.

### ntfy Quota Considerations

- The public ntfy.sh server is free; its limits are per sender (250 messages/day per IP, 4,096-byte messages). This notifier batches articles and splits by byte size, so a typical day uses a handful of posts.
- Notifications are cached only briefly on the public server (~12 hours) and there is no chat-style history; ntfy is a notification channel, not an archive.
- Self-hosting ntfy works too — and is the recommended setup for Apps Script senders: the public server rate-limits by sender IP, and Apps Script egress IPs are shared with every other Apps Script user, so the free daily quota is usually already exhausted. Point the notifier at your server with `setNtfyServer("https://your-server.example", "tk_...")` (the token is optional, for servers that require auth).

---

## 📱 LINE Messaging API Setup Guide

> **Note**: Legacy LINE Notify was discontinued in March 2025. This project uses the official **LINE Messaging API** (push messages via Official Account).

1. Create a Provider and a Messaging API Channel on [LINE Developers](https://developers.line.biz/).
2. Issue a **Channel Access Token** under "Messaging API Settings".
3. Add the Official Account as a friend (or invite it to your target Group).
4. Retrieve the target ID:
   - **User ID**: From the developer console or Webhook events.
   - **Group ID**: From group invite webhook events or console settings.
5. In Apps Script, execute `setLineChannelAccessToken(...)` and `setLineTargetId(...)`.

### LINE Quota Considerations

- In Japan, the free **Communication plan** includes 200 messages/month (reduced from 1,000 in June 2023); the paid Light plan includes 5,000. Check the current plans for your region on [LINE for Business](https://www.lycbiz.com/jp/service/line-official-account/plan/).
- Messages are counted per recipient. One run sends all new articles in one push (up to 5 text bubbles of 5,000 characters), so it usually costs one message per recipient.
- Push messages can only reach users/groups that have added the bot as a friend.

---

## 🔍 Troubleshooting

- **No notifications sent**: Run `validateSetup()` to check feeds, LINE settings and the trigger. Failed runs are listed under _Executions_ in the Apps Script editor, and Apps Script emails the owner about trigger failures.
- **LINE 401 Unauthorized**: Token is invalid or expired. Re-issue and update via `setLineChannelAccessToken(...)`.
- **LINE 400 Bad Request**: Invalid target ID or bot is not a member of the group/friend list.
- **LINE 429 Too Many Requests**: Rate limit, or the monthly message quota is used up (200 on the free plan in Japan).
- **ntfy 400**: Invalid topic or payload; check the topic name set by `setNtfyTopic(...)`.
- **ntfy 429 Too Many Requests**: The public server's daily sending limit was reached; batched delivery makes this unlikely, and the next day resets it.
- **A newly added feed sends nothing**: Expected on its first check; its current articles are marked as read.

---

## 📁 Repository Structure

```
.
├── Code.js              # Main GAS application script
├── appsscript.json      # Google Apps Script manifest
├── README.md            # English documentation
├── LICENSE              # MIT license
├── docs/                # Architecture and visualization assets
│   ├── index.html       # GitHub Pages root (redirects to architecture.html)
│   ├── architecture.html# Interactive architecture diagram
│   ├── architecture.json# Archify specification schema
│   └── architecture.png # archify PNG export (Export > PNG)
├── test/                # Local test suite (`bun test`)
├── .github/workflows/   # CI: runs `bun test` on pushes and pull requests
└── .claspignore         # Limits `clasp push` to GAS files (see below)
```

### `clasp push` scope and local tests

`.claspignore` is an **allow-list**: everything is ignored first (`**/**`), then only
`appsscript.json`, `*.gs`, `*.js` and `*.html` at the repository root are re-included.
Keeping it an allow-list (rather than a deny-list of `docs/`, `test/`, …) matters, because
placing a `.claspignore` **replaces** clasp's built-in ignore rules — a deny-list would
therefore let `node_modules/**/*.js` and root-level tooling `*.js` back into the push set.

Verify what would be uploaded before pushing:

```bash
clasp status   # Tracked files: appsscript.json, Code.js
```

When you add a GAS file, add a matching `!` line to `.claspignore`; if you forget, it
shows up under "Untracked files" in `clasp status`.

Feed parsing, read-state handling, batching, ntfy delivery and LINE retries are covered by a small
harness that loads `Code.js` with stubbed GAS globals (CI runs the same command):

```bash
bun test
```
