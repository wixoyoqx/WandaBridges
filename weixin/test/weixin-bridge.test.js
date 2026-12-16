import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_WEIXIN_BASE_URL,
  loadWeixinConfig,
  parseAllowedUserIds,
  sanitizeWeixinChildEnv,
} from "../src/config.js";
import {
  MessageItemType,
  MessageType,
  TypingStatus,
  WeixinApi,
  aesEcbPaddedSize,
  decryptAesEcb,
  detectImageMimeType,
  encryptAesEcb,
  loadSyncBuf,
  parseAesKey,
  parseWeixinApiJson,
  saveSyncBuf,
} from "../src/ilink-api.js";
import {
  formatLoginError,
  maskSecret,
  mergeAllowedUserIds,
  renderTerminalQr,
  runQrOnboarding,
} from "../src/onboarding.js";
import { EventDeduplicator, parseWeixinMessage } from "../src/message-parser.js";
import {
  filterWeixinMarkdown,
  formatApprovalPrompt,
  formatQuestionPrompt,
  splitWeixinText,
} from "../src/format.js";
import { createWeixinBridge } from "../src/bridge.js";
import { parseInitArgs, upsertEnvValue } from "../src/cli.js";

test("config validates credentials, allowed user IDs, isolated stateFile, and strips secrets from child env", () => {
  assert.throws(
    () => loadWeixinConfig({}, undefined, { readOnly: true }),
    /WEIXIN_BOT_TOKEN/,
  );

  assert.throws(() => parseAllowedUserIds("bad user id!"), /WEIXIN_ALLOWED_USER_IDS/);
  const ids = parseAllowedUserIds("alice@im.wechat, bob_123@im.wechat");
  assert.equal(ids.size, 2);
  assert.ok(ids.has("alice@im.wechat"));

  const cfg = loadWeixinConfig(
    {
      WEIXIN_BOT_TOKEN: "wx_bot_secret_token_12345",
      WEIXIN_ACCOUNT_ID: "bot_001@im.bot",
      WEIXIN_ALLOWED_USER_IDS: "alice@im.wechat",
    },
    undefined,
    { readOnly: true },
  );
  assert.equal(cfg.weixin.accountId, "bot_001@im.bot");
  assert.equal(cfg.weixin.baseUrl, DEFAULT_WEIXIN_BASE_URL);
  assert.match(cfg.core.stateFile, /\/\.wanda\/weixin\/state\/state\.json$/);
  assert.match(cfg.core.defaultCwd, /\/\.wanda\/workspace$/);

  const sanitized = sanitizeWeixinChildEnv({
    PATH: "/usr/bin",
    WEIXIN_BOT_TOKEN: "secret_wx",
    WEIXIN_CUSTOM: "x",
    FEISHU_APP_SECRET: "secret_fs",
    TELEGRAM_BOT_TOKEN: "secret_tg",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
  });
  assert.equal(sanitized.WEIXIN_BOT_TOKEN, undefined);
  assert.equal(sanitized.WEIXIN_CUSTOM, undefined);
  assert.equal(sanitized.FEISHU_APP_SECRET, undefined);
  assert.equal(sanitized.TELEGRAM_BOT_TOKEN, undefined);
  assert.equal(sanitized.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "true");
});

test("parseWeixinApiJson preserves uint64 message_id/msg_id/svr_id losslessly without corrupting strings", () => {
  const raw = `{"ret":0,"msgs":[{"message_id":9007199254740993123,"item_list":[{"msg_id":18446744073709551615,"text_item":{"text":"hello \\"message_id\\": 12345"},"ref_msg":{"svr_id":9988776655443322110}}]}]}`;
  const parsed = parseWeixinApiJson(raw);
  assert.equal(parsed.msgs[0].message_id, "9007199254740993123");
  assert.equal(parsed.msgs[0].item_list[0].msg_id, "18446744073709551615");
  assert.equal(parsed.msgs[0].item_list[0].ref_msg.svr_id, "9988776655443322110");
  assert.equal(parsed.msgs[0].item_list[0].text_item.text, 'hello "message_id": 12345');
});

test("AES-128-ECB encryption, key parsing (raw & hex-in-base64), and CDN upload/download work cleanly", async () => {
  const key = crypto.randomBytes(16);
  const plaintext = Buffer.from("Hello Wanda WeChat media payload! 你好微信");
  const encrypted = encryptAesEcb(plaintext, key);
  assert.equal(encrypted.length, aesEcbPaddedSize(plaintext.length));
  assert.deepEqual(decryptAesEcb(encrypted, key), plaintext);

  // Both raw 16-byte base64 and 32-char hex base64 decode to the exact same key
  assert.deepEqual(parseAesKey(key.toString("base64")), key);
  assert.deepEqual(parseAesKey(Buffer.from(key.toString("hex"), "utf8").toString("base64")), key);
  assert.throws(() => parseAesKey(Buffer.from("short").toString("base64")), /AES/);

  const tmpDir = mkdtempSync(join(tmpdir(), "wanda-wx-test-"));
  try {
    const syncBufFile = join(tmpDir, "sync-buf.json");
    const ctxFile = join(tmpDir, "context-tokens.json");
    saveSyncBuf(syncBufFile, "buf_abc");
    assert.equal(loadSyncBuf(syncBufFile), "buf_abc");

    const requests = [];
    let uploadedCiphertext;
    const mockFetch = async (url, init = {}) => {
      requests.push({ url, method: init.method, headers: init.headers, body: init.body });
      if (url.endsWith("/ilink/bot/getuploadurl")) {
        return new Response(
          JSON.stringify({ upload_full_url: "https://cdn.example.test/c2c/upload?encrypted_query_param=up1&filekey=fk1" }),
          { status: 200 },
        );
      }
      if (url.startsWith("https://cdn.example.test/c2c/upload")) {
        uploadedCiphertext = Buffer.from(init.body);
        return new Response("", {
          status: 200,
          headers: { "x-encrypted-param": "dl_param_xyz" },
        });
      }
      if (url.endsWith("/ilink/bot/sendmessage")) {
        return new Response('{"ret":0,"message_id":9007199254740999001}', { status: 200 });
      }
      if (url.startsWith("https://cdn.example.test/direct-download")) {
        return new Response(encrypted, { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const api = new WeixinApi({
      baseUrl: "https://ilink.example.test",
      cdnBaseUrl: "https://cdn.example.test/c2c",
      token: "tok_test",
      contextTokensFile: ctxFile,
      fetchFn: mockFetch,
    });

    api.setContextToken("user1@im.wechat", "ctx_tok_1");
    assert.equal(api.getContextToken("user1@im.wechat"), "ctx_tok_1");

    // Re-instantiate to verify disk persistence of context tokens
    const api2 = new WeixinApi({
      baseUrl: "https://ilink.example.test",
      cdnBaseUrl: "https://cdn.example.test/c2c",
      token: "tok_test",
      contextTokensFile: ctxFile,
      fetchFn: mockFetch,
    });
    assert.equal(api2.getContextToken("user1@im.wechat"), "ctx_tok_1");

    const pngStub = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    assert.equal(detectImageMimeType(pngStub), "image/png");
    const sendRes = await api2.sendImage("user1@im.wechat", pngStub);
    assert.equal(sendRes.messageId, "9007199254740999001");

    // Verify getuploadurl -> CDN upload -> sendmessage payload
    const sendReqBody = JSON.parse(requests.find((r) => r.url.endsWith("/ilink/bot/sendmessage")).body);
    assert.equal(sendReqBody.msg.context_token, "ctx_tok_1");
    assert.equal(sendReqBody.msg.item_list[0].type, MessageItemType.IMAGE);
    assert.equal(sendReqBody.msg.item_list[0].image_item.media.encrypt_query_param, "dl_param_xyz");
    const sentAesKey = parseAesKey(sendReqBody.msg.item_list[0].image_item.media.aes_key);
    assert.deepEqual(decryptAesEcb(uploadedCiphertext, sentAesKey), pngStub);

    // Download using fullUrl + hex key
    const downloaded = await api2.downloadMedia({
      fullUrl: "https://cdn.example.test/direct-download",
      aesKeyHex: key.toString("hex"),
      maxBytes: 1024,
    });
    assert.deepEqual(downloaded, plaintext);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("QR onboarding handles redirect, need_verifycode retry, and confirmed credentials", async () => {
  const calls = [];
  const pollSequence = [
    { status: "wait" },
    { status: "scaned_but_redirect", redirect_host: "sz-ilink.weixin.qq.com" },
    { status: "need_verifycode" },
    { status: "need_verifycode" }, // simulate first code mismatch -> retry
    { status: "scaned" },
    {
      status: "confirmed",
      bot_token: "bot_tok_final_999",
      ilink_bot_id: "mybot@im.bot",
      baseurl: "https://sz-ilink.weixin.qq.com/",
      ilink_user_id: "owner_1@im.wechat",
    },
  ];
  let pollIdx = 0;
  const mockFetch = async (url, init = {}) => {
    calls.push({ url, method: init.method });
    if (url.includes("/ilink/bot/get_bot_qrcode")) {
      return new Response(
        JSON.stringify({ qrcode: "qrc_001", qrcode_img_content: "https://weixin.qq.com/x/test123" }),
        { status: 200 },
      );
    }
    if (url.includes("/ilink/bot/get_qrcode_status")) {
      const next = pollSequence[pollIdx++] || { status: "wait" };
      return new Response(JSON.stringify(next), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const statuses = [];
  const verifyPrompts = [];
  let qrRenderedUrl = "";
  const result = await runQrOnboarding({
    baseUrl: "https://ilinkai.weixin.qq.com",
    pollIntervalMs: 1,
    fetchFn: mockFetch,
    renderQrFn: async () => "[QR_ART]",
    onQrRendered: ({ url }) => {
      qrRenderedUrl = url;
    },
    onStatus: (info) => statuses.push(info.status),
    promptVerifyCode: async ({ isRetry }) => {
      verifyPrompts.push(isRetry);
      return isRetry ? "654321" : "000000";
    },
  });

  assert.equal(qrRenderedUrl, "https://weixin.qq.com/x/test123");
  assert.equal(result.alreadyConnected, false);
  assert.equal(result.botToken, "bot_tok_final_999");
  assert.equal(result.accountId, "mybot@im.bot");
  assert.equal(result.baseUrl, "https://sz-ilink.weixin.qq.com");
  assert.equal(result.userId, "owner_1@im.wechat");
  assert.deepEqual(verifyPrompts, [false, true]);
  assert.ok(statuses.includes("redirect"));
  assert.ok(statuses.includes("verify_code_accepted"));
  assert.ok(calls.some((c) => c.url.startsWith("https://sz-ilink.weixin.qq.com/ilink/bot/get_qrcode_status")));
  assert.ok(calls.some((c) => c.url.includes("verify_code=654321")));

  // Helper checks
  assert.equal(mergeAllowedUserIds("u1@im.wechat", "u2@im.wechat"), "u1@im.wechat,u2@im.wechat");
  assert.equal(mergeAllowedUserIds("u1@im.wechat", "u1@im.wechat"), "u1@im.wechat");
  assert.equal(maskSecret("abcdef123456"), "abcd****3456");
  assert.match(formatLoginError({ code: "abort" }), /已取消/);
  const qrArt = await renderTerminalQr("https://weixin.qq.com/x/test");
  assert.ok(qrArt.length > 20);
});

test("QR onboarding handles expired auto-refresh and binded_redirect", async () => {
  let qrCount = 0;
  const polls = [{ status: "expired" }, { status: "binded_redirect" }];
  let p = 0;
  const mockFetch = async (url) => {
    if (url.includes("get_bot_qrcode")) {
      qrCount++;
      return new Response(
        JSON.stringify({ qrcode: `qrc_${qrCount}`, qrcode_img_content: `https://weixin.qq.com/x/${qrCount}` }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify(polls[p++]), { status: 200 });
  };

  const result = await runQrOnboarding({
    pollIntervalMs: 1,
    fetchFn: mockFetch,
    renderQrFn: async () => "[QR]",
  });
  assert.equal(qrCount, 2);
  assert.equal(result.alreadyConnected, true);
});

test("message parser handles dedup, text, voice transcript, quote, image, file, and ignores bot echoes", () => {
  const dedup = new EventDeduplicator(1000, 10);
  assert.equal(dedup.isDuplicate("m1", 100), false);
  assert.equal(dedup.isDuplicate("m1", 200), true);
  assert.equal(dedup.isDuplicate("m1", 1200), false);

  const botEcho = parseWeixinMessage({
    message_id: "100",
    from_user_id: "u1@im.wechat",
    message_type: MessageType.BOT,
    item_list: [{ type: MessageItemType.TEXT, text_item: { text: "echo" } }],
  });
  assert.equal(botEcho.isUserMessage, false);

  const parsed = parseWeixinMessage({
    message_id: "200",
    from_user_id: "u1@im.wechat",
    message_type: MessageType.USER,
    context_token: "ctx_200",
    item_list: [
      {
        type: MessageItemType.TEXT,
        text_item: { text: "帮我看下这个" },
        ref_msg: { title: "之前的日志", message_item: { type: MessageItemType.TEXT, text_item: { text: "ERROR 500" } } },
      },
      {
        type: MessageItemType.VOICE,
        voice_item: { text: "语音补充说明" },
      },
      {
        type: MessageItemType.IMAGE,
        image_item: {
          aeskey: "00112233445566778899aabbccddeeff",
          media: { encrypt_query_param: "img_eqp", full_url: "https://cdn.test/img" },
        },
      },
      {
        type: MessageItemType.FILE,
        file_item: {
          file_name: "report.pdf",
          media: { encrypt_query_param: "file_eqp", aes_key: "AAAA" },
        },
      },
    ],
  });

  assert.equal(parsed.isUserMessage, true);
  assert.equal(parsed.text, "帮我看下这个\n语音补充说明");
  assert.equal(parsed.quote, "之前的日志\nERROR 500");
  assert.equal(parsed.images.length, 1);
  assert.equal(parsed.images[0].aesKeyHex, "00112233445566778899aabbccddeeff");
  assert.equal(parsed.files.length, 1);
  assert.equal(parsed.files[0].fileName, "report.pdf");
});

test("format filters CJK italic/H5/images and splits long code blocks cleanly", () => {
  const input = [
    "##### 五级标题",
    "这是 *中文斜体* 和 **加粗** 和 *English italic* 以及 `code *不改*`",
    "![图](https://example.com/a.png)",
    "```js",
    "const x = '*中文保留*';",
    "```",
  ].join("\n");
  const filtered = filterWeixinMarkdown(input);
  assert.ok(!filtered.includes("#####"));
  assert.ok(filtered.includes("五级标题"));
  assert.ok(filtered.includes("中文斜体") && !filtered.includes("*中文斜体*"));
  assert.ok(filtered.includes("**加粗**"));
  assert.ok(filtered.includes("*English italic*"));
  assert.ok(filtered.includes("`code *不改*`"));
  assert.ok(!filtered.includes("![图]"));
  assert.ok(filtered.includes("const x = '*中文保留*';"));

  const longCode = "```js\n" + Array.from({ length: 40 }, (_, i) => `console.log(${i});`).join("\n") + "\n```";
  const chunks = splitWeixinText(longCode, 220);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    const fences = chunk.match(/```/g) || [];
    assert.equal(fences.length % 2, 0, "every chunk must have balanced code fences");
  }

  const appPrompt = formatApprovalPrompt({
    approval: { token: "a1", text: "Run ls" },
    options: [{ option: { name: "Allow once" }, index: 0 }],
  });
  assert.match(appPrompt, /1\. Allow once/);

  const qPrompt = formatQuestionPrompt({
    question: { token: "q1", text: "Choose env", form: { kind: "multiple", options: [{ label: "Dev" }, { label: "Prod" }] } },
  });
  assert.match(qPrompt, /1\. Dev/);
  assert.match(qPrompt, /2\. Prod/);
});

test("bridge enforces whitelist, manages typing indicator, approvals, questions, commands, and outbound files", async () => {
  let eventListener;
  const prompted = [];
  const approvedCalls = [];
  const questionCalls = [];
  const sentTexts = [];
  const sentImages = [];
  const typingCalls = [];
  const configSetCalls = [];

  const mockManager = {
    onEvent: (fn) => {
      eventListener = fn;
      return () => {};
    },
    locale: () => "zh",
    outboundBaseCwd: () => "/tmp",
    footerEnabled: () => true,
    backendKind: () => "agy",
    snapshot: () => ({
      sessionStatus: "active",
      state: { activeSessionId: "sess_1234567890", activeSessionCwd: "/tmp", defaultCwd: "/tmp", preferredModel: "gemini-pro" },
      options: [
        { id: "model", currentValue: "gemini-pro", options: [{ value: "gemini-pro", name: "Gemini Pro" }, { value: "gemini-flash", name: "Gemini Flash" }] },
      ],
      contextUsage: { used: 1000, size: 10000 },
      turn: null,
    }),
    ensureSession: async () => {},
    setConfig: async (chatKey, id, val) => configSetCalls.push({ chatKey, id, val }),
    listQueue: () => ({ items: [], paused: false }),
    listBackgroundTasks: () => [],
    hasPendingTextQuestion: () => false,
    prompt: async (chatKey, text) => prompted.push({ chatKey, text }),
    submitBatch: async () => {},
    approve: async (chatKey, token, idx) => {
      approvedCalls.push({ chatKey, token, idx });
      return true;
    },
    answerQuestion: async (chatKey, token, action) => {
      questionCalls.push({ chatKey, token, action });
      return action === "submit" || /^\d+$/.test(action) ? "submitted" : "updated";
    },
    prepareOutboundFile: (_chatKey, rawPath, caption) => ({
      kind: "photo",
      filename: "chart.png",
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      caption,
      rawPath,
    }),
  };

  const contextTokens = new Map();
  const mockApi = {
    setContextToken: (uid, tok) => contextTokens.set(uid, tok),
    getContextToken: (uid) => contextTokens.get(uid),
    sendText: async (uid, text, opts) => sentTexts.push({ uid, text, opts }),
    sendImage: async (uid, data) => sentImages.push({ uid, data }),
    sendFile: async () => {},
    sendVideo: async () => {},
    sendTyping: async (uid, status) => typingCalls.push({ uid, status }),
  };

  // 1. Empty whitelist sends hint with user's ilink_user_id
  const emptyConfig = {
    core: { defaultCwd: "/tmp" },
    weixin: {
      accountId: "bot@im.bot",
      allowedUserIds: new Set(),
      enableTyping: true,
      replyWithUserIdHint: true,
      maxInboundBytes: 1024 * 1024,
    },
  };
  const emptyBridge = createWeixinBridge({
    config: emptyConfig,
    manager: mockManager,
    api: mockApi,
    getBackendInfo: () => ({ wandaVersion: "1.0", version: "1.0", pid: 1, connected: true }),
    getPollStatus: () => ({ state: "polling" }),
  });
  emptyBridge.handleIncomingMessage({
    message_id: "m_hint",
    from_user_id: "newuser@im.wechat",
    message_type: MessageType.USER,
    context_token: "ctx_hint",
    item_list: [{ type: MessageItemType.TEXT, text_item: { text: "hi" } }],
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentTexts.length, 1);
  assert.match(sentTexts[0].text, /newuser@im\.wechat/);
  assert.equal(sentTexts[0].opts.contextToken, "ctx_hint");
  emptyBridge.dispose();

  // 2. Authorized bridge tests
  sentTexts.length = 0;
  const authConfig = {
    core: { defaultCwd: "/tmp" },
    weixin: {
      accountId: "bot@im.bot",
      allowedUserIds: new Set(["owner@im.wechat"]),
      enableTyping: true,
      replyWithUserIdHint: true,
      maxInboundBytes: 1024 * 1024,
    },
  };
  const bridge = createWeixinBridge({
    config: authConfig,
    manager: mockManager,
    api: mockApi,
    getBackendInfo: () => ({ wandaVersion: "1.0", version: "1.0", pid: 42, connected: true }),
    getPollStatus: () => ({ state: "polling" }),
  });

  // Unauthorized user is ignored
  bridge.handleIncomingMessage({
    message_id: "m_unauth",
    from_user_id: "stranger@im.wechat",
    message_type: MessageType.USER,
    context_token: "ctx_stranger",
    item_list: [{ type: MessageItemType.TEXT, text_item: { text: "hello" } }],
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(prompted.length, 0);
  assert.equal(contextTokens.has("stranger@im.wechat"), false);

  // Authorized user sends normal message
  bridge.handleIncomingMessage({
    message_id: "m_1",
    from_user_id: "owner@im.wechat",
    message_type: MessageType.USER,
    context_token: "ctx_1",
    item_list: [{ type: MessageItemType.TEXT, text_item: { text: "画张图" } }],
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(prompted.length, 1);
  assert.equal(prompted[0].text, "画张图");
  assert.equal(contextTokens.get("owner@im.wechat"), "ctx_1");

  // Simulate turn-start -> turn-end with outbound file directive
  eventListener({
    kind: "turn-start",
    chatKey: "weixin:owner@im.wechat",
    turn: { turnId: "t1", startedAt: Date.now() - 1000, completedSegments: [], currentSegmentText: "" },
  });
  eventListener({
    kind: "turn-end",
    chatKey: "weixin:owner@im.wechat",
    outcome: "completed",
    origin: "interactive",
    turn: {
      turnId: "t1",
      startedAt: Date.now() - 1000,
      completedSegments: ["搞定了！\n[[send-file: ./chart.png | 趋势图]]"],
      currentSegmentText: "",
    },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(typingCalls.some((c) => c.status === TypingStatus.TYPING));
  assert.ok(typingCalls.some((c) => c.status === TypingStatus.CANCEL));
  assert.ok(sentTexts.some((t) => t.text.includes("搞定了！")));
  assert.equal(sentImages.length, 1);

  // Slash command /model -> /model 2
  bridge.handleIncomingMessage({
    message_id: "m_cmd1",
    from_user_id: "owner@im.wechat",
    message_type: MessageType.USER,
    item_list: [{ type: MessageItemType.TEXT, text_item: { text: "/model" } }],
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(sentTexts.some((t) => t.text.includes("2. gemini-flash")));

  bridge.handleIncomingMessage({
    message_id: "m_cmd2",
    from_user_id: "owner@im.wechat",
    message_type: MessageType.USER,
    item_list: [{ type: MessageItemType.TEXT, text_item: { text: "/model 2" } }],
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(configSetCalls.length, 1);
  assert.equal(configSetCalls[0].val, "gemini-flash");

  // Pending approval answered by direct digit "1"
  eventListener({
    kind: "approval",
    chatKey: "weixin:owner@im.wechat",
    approval: {
      token: "app_tok_1",
      text: "Allow shell?",
      request: { options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }] },
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  bridge.handleIncomingMessage({
    message_id: "m_app1",
    from_user_id: "owner@im.wechat",
    message_type: MessageType.USER,
    item_list: [{ type: MessageItemType.TEXT, text_item: { text: "1" } }],
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(approvedCalls.length, 1);
  assert.equal(approvedCalls[0].token, "app_tok_1");
  assert.equal(approvedCalls[0].idx, 0);

  // Multi-select question answered by "1,2"
  eventListener({
    kind: "question",
    chatKey: "weixin:owner@im.wechat",
    question: {
      token: "q_tok_1",
      text: "Pick targets",
      form: { kind: "multiple", options: [{ label: "A" }, { label: "B" }] },
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  bridge.handleIncomingMessage({
    message_id: "m_q1",
    from_user_id: "owner@im.wechat",
    message_type: MessageType.USER,
    item_list: [{ type: MessageItemType.TEXT, text_item: { text: "1,2" } }],
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(
    questionCalls.map((c) => c.action),
    ["t:0", "t:1", "submit"],
  );

  bridge.dispose();
});

test("CLI arg parser and env upsert work as expected", () => {
  const opts = parseInitArgs(["--qr", "--base-url=https://custom.weixin.qq.com", "--bot-type", "3", "--restart"]);
  assert.equal(opts.mode, "qr");
  assert.equal(opts.baseUrl, "https://custom.weixin.qq.com");
  assert.equal(opts.botType, "3");
  assert.equal(opts.restart, true);

  let content = "WEIXIN_BOT_TOKEN=\nWEIXIN_ACCOUNT_ID=old\n";
  content = upsertEnvValue(content, "WEIXIN_BOT_TOKEN", "new_tok");
  content = upsertEnvValue(content, "WEIXIN_ACCOUNT_ID", "new_acc");
  content = upsertEnvValue(content, "WEIXIN_ALLOWED_USER_IDS", "u1@im.wechat");
  assert.match(content, /^WEIXIN_BOT_TOKEN=new_tok$/m);
  assert.match(content, /^WEIXIN_ACCOUNT_ID=new_acc$/m);
  assert.match(content, /^WEIXIN_ALLOWED_USER_IDS=u1@im\.wechat$/m);
});
