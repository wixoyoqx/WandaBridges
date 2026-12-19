import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { loadFeishuConfig, parseAllowedOpenIds, sanitizeFeishuChildEnv } from "../src/config.js";
import {
  EventDeduplicator,
  parseFeishuMessageEvent,
  parsePostContent,
  parseQuotedMessageItems,
} from "../src/message-parser.js";
import { FEISHU_MAX_IMAGE_BYTES, FeishuApi } from "../src/feishu-api.js";
import {
  buildApprovalCard,
  buildQuestionCard,
  buildReplyCard,
  buildSessionAllowCard,
  splitMarkdown,
} from "../src/cards.js";
import { createFeishuBridge } from "../src/bridge.js";
import {
  FEISHU_ACCOUNTS_DOMAIN,
  LARK_ACCOUNTS_DOMAIN,
  WANDA_FEISHU_CALLBACKS,
  WANDA_FEISHU_EVENTS,
  WANDA_FEISHU_SCOPES,
  buildWandaAddons,
  buildWandaAppPreset,
  formatRegistrationError,
  maskSecret,
  mergeAllowedOpenIds,
  renderTerminalQr,
  resolveAccountsDomain,
  runQrOnboarding,
} from "../src/onboarding.js";
import { parseInitArgs, upsertEnvValue } from "../src/cli.js";
import { buildConfigPickerCard } from "../src/commands.js";

test("config validates appId, open_ids, and strips secrets from child env", () => {
  assert.throws(
    () => loadFeishuConfig({ FEISHU_APP_ID: "bad_id", FEISHU_APP_SECRET: "sec" }, undefined, { readOnly: true }),
    /FEISHU_APP_ID 格式无效/,
  );

  assert.throws(() => parseAllowedOpenIds("not_an_open_id"), /open_id/);
  const parsedIds = parseAllowedOpenIds("ou_1234567890abcdef, ou_abcdef1234567890");
  assert.equal(parsedIds.size, 2);
  assert.ok(parsedIds.has("ou_1234567890abcdef"));

  const cfg = loadFeishuConfig(
    {
      FEISHU_APP_ID: "cli_a1b2c3d4e5f60708",
      FEISHU_APP_SECRET: "super_secret_value_123",
      FEISHU_ALLOWED_OPEN_IDS: "ou_1234567890abcdef",
    },
    undefined,
    { readOnly: true },
  );
  assert.equal(cfg.feishu.appId, "cli_a1b2c3d4e5f60708");
  assert.equal(cfg.feishu.allowGroup, false);
  assert.match(cfg.core.stateFile, /\/\.wanda\/feishu\/state\/state\.json$/);
  assert.match(cfg.core.defaultCwd, /\/\.wanda\/workspace$/);

  const sanitized = sanitizeFeishuChildEnv({
    PATH: "/usr/bin",
    FEISHU_APP_ID: "cli_a1b2c3d4e5f60708",
    FEISHU_APP_SECRET: "secret",
    FEISHU_CUSTOM: "x",
    TELEGRAM_BOT_TOKEN: "tg_secret",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
  });
  assert.equal(sanitized.FEISHU_APP_ID, undefined);
  assert.equal(sanitized.FEISHU_APP_SECRET, undefined);
  assert.equal(sanitized.FEISHU_CUSTOM, undefined);
  assert.equal(sanitized.TELEGRAM_BOT_TOKEN, undefined);
  assert.equal(sanitized.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "true");
});

test("message parser handles dedup, text, post, image, and file payloads", () => {
  const dedup = new EventDeduplicator(1000, 10);
  assert.equal(dedup.isDuplicate("evt_1", 100), false);
  assert.equal(dedup.isDuplicate("evt_1", 200), true);
  assert.equal(dedup.isDuplicate("evt_1", 1200), false);

  const post = parsePostContent({
    zh_cn: {
      title: "日报",
      content: [
        [
          { tag: "text", text: "今天完成：" },
          { tag: "a", text: "PR #1", href: "https://example.com/pr/1" },
          { tag: "img", image_key: "img_v3_001" },
        ],
      ],
    },
  });
  assert.equal(post.text, "日报\n今天完成：[PR #1](https://example.com/pr/1)");
  assert.deepEqual(post.imageKeys, ["img_v3_001"]);

  const msg = parseFeishuMessageEvent({
    event_id: "ev_1",
    sender: { sender_type: "user", sender_id: { open_id: "ou_1234567890" } },
    message: {
      message_id: "om_1",
      chat_id: "oc_1",
      chat_type: "p2p",
      message_type: "file",
      content: JSON.stringify({ file_key: "file_v3_001", file_name: "report.pdf" }),
    },
  });
  assert.equal(msg.files.length, 1);
  assert.equal(msg.files[0].fileName, "report.pdf");
});

test("cards split long markdown preserving fenced code blocks and build interactive cards", () => {
  const longCode = "```js\n" + Array.from({ length: 40 }, (_, i) => `console.log(${i});`).join("\n") + "\n```";
  const chunks = splitMarkdown(longCode, 220);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    const fences = chunk.match(/```/g) || [];
    assert.equal(fences.length % 2, 0, "every chunk must have balanced code fences");
  }

  const replyCard = buildReplyCard({ markdown: "Hello", footer: "gemini · 1s" });
  assert.equal(replyCard.schema, "2.0");
  assert.equal(replyCard.body.elements.length, 3);

  const approvalCard = buildApprovalCard({
    approval: { token: "tok1", text: "Run shell command", status: undefined },
    options: [
      { option: { optionId: "allow", name: "Allow once", kind: "allow_once" }, index: 0 },
      { option: { optionId: "deny", name: "Reject", kind: "reject_once" }, index: 1 },
    ],
  });
  assert.equal(approvalCard.header.template, "orange");

  const questionCard = buildQuestionCard({
    question: {
      token: "q1",
      text: "Choose target?",
      selected: new Set(),
      form: { kind: "single", field: "target", options: [{ value: "a", label: "Option A" }] },
    },
  });
  assert.equal(questionCard.schema, "2.0");
});

test("bridge enforces whitelist, streams replies, handles approvals and slash commands", async () => {
  const sentCards = [];
  const patchedCards = [];
  const sentTexts = [];
  const sentFiles = [];
  let listener;

  const fakeApi = {
    async sendCard(chatId, card) {
      const id = `om_card_${sentCards.length + 1}`;
      sentCards.push({ id, chatId, card });
      return id;
    },
    async patchCard(messageId, card) {
      patchedCards.push({ messageId, card });
    },
    async sendText(chatId, text) {
      sentTexts.push({ chatId, text });
      return `om_txt_${sentTexts.length}`;
    },
    async sendImage(chatId, data) {
      sentFiles.push({ chatId, kind: "image", size: data.length });
      return "om_img_1";
    },
    async sendFile(chatId, data, filename) {
      sentFiles.push({ chatId, kind: "file", filename, size: data.length });
      return "om_file_1";
    },
    async addReaction() {
      return "react_1";
    },
    async deleteReaction() {},
    async getMessageSnippet() {
      return undefined;
    },
  };

  const prompts = [];
  const approvedCalls = [];

  const fakeManager = {
    onEvent(fn) {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
    locale: () => "zh",
    footerEnabled: () => true,
    outboundBaseCwd: () => "/tmp",
    hasPendingTextQuestion: () => false,
    backendKind: () => "agy",
    listQueue: () => ({ items: [], paused: false }),
    listBackgroundTasks: () => [],
    snapshot: () => ({
      state: { defaultCwd: "/root/.wanda/workspace", activeSessionId: "sess_1234567890" },
      options: [{ id: "model", currentValue: "gemini-4-neon", options: [] }],
      sessionStatus: "running",
      contextUsage: { used: 1000, size: 100000 },
      turn: undefined,
    }),
    prepareOutboundFile: (_chatKey, rawPath, caption) => ({
      kind: "document",
      filename: "out.txt",
      data: Buffer.from("hello"),
      caption,
      rawPath,
    }),
    async prompt(chatKey, text) {
      prompts.push({ chatKey, text });
      const turn = {
        turnId: "t1",
        startedAt: Date.now() - 1500,
        thoughtChars: 0,
        currentSegmentText: "你好！这是 Wanda 回复。\n[[send-file: /tmp/out.txt | 测试附件]]",
        completedSegments: [],
        completedTools: 0,
        failedTools: 0,
        activeTools: new Map(),
        pendingApprovals: new Set(),
        pendingQuestions: new Set(),
      };
      listener({ kind: "turn-start", chatKey, turn });
      listener({ kind: "turn-end", chatKey, turn, outcome: "completed", origin: "interactive" });
    },
    async approve(chatKey, token, index) {
      approvedCalls.push({ chatKey, token, index });
      return true;
    },
  };

  const config = {
    core: { defaultCwd: "/root/.wanda/workspace" },
    feishu: {
      allowedOpenIds: new Set(["ou_allowed_12345678"]),
      allowGroup: false,
      replyWithOpenIdHint: true,
      streamThrottleMs: 300,
      maxInboundBytes: 1024 * 1024,
      enableReactions: true,
    },
  };

  const bridge = createFeishuBridge({
    config,
    manager: fakeManager,
    api: fakeApi,
    getBackendInfo: () => ({ wandaVersion: "2.4.0", version: "1.6.0", pid: 100, connected: true }),
    getWsStatus: () => ({ state: "connected" }),
  });

  // Unauthorized user is silently ignored
  bridge.handleMessageEvent({
    event_id: "ev_unauth",
    sender: { sender_type: "user", sender_id: { open_id: "ou_stranger_999999" } },
    message: {
      message_id: "om_unauth",
      chat_id: "oc_unauth",
      chat_type: "p2p",
      message_type: "text",
      content: JSON.stringify({ text: "hello" }),
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(prompts.length, 0);

  // Authorized user sends prompt -> gets card + outbound file
  bridge.handleMessageEvent({
    event_id: "ev_ok_1",
    sender: { sender_type: "user", sender_id: { open_id: "ou_allowed_12345678" } },
    message: {
      message_id: "om_ok_1",
      chat_id: "oc_chat_1",
      chat_type: "p2p",
      message_type: "text",
      content: JSON.stringify({ text: "帮我测试一下" }),
    },
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].chatKey, "feishu:oc_chat_1");
  assert.equal(sentCards.length, 1);
  assert.match(sentCards[0].card.body.elements[0].content, /你好！这是 Wanda 回复。/);
  assert.equal(sentFiles.length, 1);
  assert.equal(sentFiles[0].filename, "out.txt");

  // Slash command /whoami
  bridge.handleMessageEvent({
    event_id: "ev_whoami",
    sender: { sender_type: "user", sender_id: { open_id: "ou_allowed_12345678" } },
    message: {
      message_id: "om_whoami",
      chat_id: "oc_chat_1",
      chat_type: "p2p",
      message_type: "text",
      content: JSON.stringify({ text: "/whoami" }),
    },
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(sentCards.some((c) => /ou_allowed_12345678/.test(c.card.body.elements[0].content)));

  // Card action approval callback
  const toast = await bridge.handleCardAction({
    operator: { open_id: "ou_allowed_12345678" },
    context: { open_chat_id: "oc_chat_1" },
    action: { value: { kind: "approval", token: "tok_abc", index: 0 } },
  });
  assert.equal(toast.toast.type, "success");
  assert.deepEqual(approvedCalls, [{ chatKey: "feishu:oc_chat_1", token: "tok_abc", index: 0 }]);

  bridge.dispose();
});

test("onboarding builds minimal addons, merges open_ids, masks secrets, and renders QR", async () => {
  const minimal = buildWandaAddons();
  assert.equal(minimal.preset, false);
  assert.deepEqual(minimal.scopes.tenant, [...WANDA_FEISHU_SCOPES]);
  assert.deepEqual(minimal.events.items.tenant, [...WANDA_FEISHU_EVENTS]);
  assert.deepEqual(minimal.callbacks.items, [...WANDA_FEISHU_CALLBACKS]);

  const withPreset = buildWandaAddons({ includeDefaultPreset: true });
  assert.equal(withPreset.preset, true);

  assert.deepEqual(buildWandaAppPreset(), { name: "Wanda", desc: "Wanda AI Assistant" });
  assert.deepEqual(buildWandaAppPreset({ name: "MyBot", desc: "Custom" }), { name: "MyBot", desc: "Custom" });

  assert.equal(resolveAccountsDomain("feishu"), FEISHU_ACCOUNTS_DOMAIN);
  assert.equal(resolveAccountsDomain("lark"), LARK_ACCOUNTS_DOMAIN);
  assert.throws(() => resolveAccountsDomain("invalid"), /不支持的域名/);

  assert.equal(mergeAllowedOpenIds("", "ou_1234567890abcdef"), "ou_1234567890abcdef");
  assert.equal(
    mergeAllowedOpenIds("ou_1111111111111111, ou_2222222222222222", "ou_2222222222222222"),
    "ou_1111111111111111,ou_2222222222222222",
  );
  assert.equal(
    mergeAllowedOpenIds("ou_1111111111111111", "ou_3333333333333333"),
    "ou_1111111111111111,ou_3333333333333333",
  );
  assert.equal(mergeAllowedOpenIds("ou_1111111111111111", "bad_open_id"), "ou_1111111111111111");

  assert.equal(maskSecret("short"), "********");
  assert.equal(maskSecret("sec_1234567890abcd"), "sec_****abcd");

  assert.match(formatRegistrationError({ code: "access_denied" }), /取消或拒绝/);
  assert.match(formatRegistrationError({ code: "expired_token" }), /过期/);
  assert.match(formatRegistrationError({ code: "abort" }), /取消/);

  const qr = await renderTerminalQr("https://open.feishu.cn/page/launcher?user_code=TEST-1234");
  assert.ok(qr.length > 50);
  assert.match(qr, /[█▀▄]/);
});

test("runQrOnboarding supports create mode, update mode, Lark switch, and CLI arg parsing", async () => {
  let capturedOpts;
  let renderedInfo;
  const statuses = [];

  const created = await runQrOnboarding({
    mode: "create",
    domain: "feishu",
    name: "Wanda Test",
    renderQrFn: async (url) => `QR(${url})`,
    onQrRendered: (info) => {
      renderedInfo = info;
    },
    onStatus: (s) => statuses.push(s.status),
    registerAppFn: async (opts) => {
      capturedOpts = opts;
      opts.onQRCodeReady({ url: "https://open.feishu.cn/page/launcher?user_code=ABCD-1234", expireIn: 3600 });
      opts.onStatusChange?.({ status: "polling" });
      opts.onStatusChange?.({ status: "domain_switched" });
      await new Promise((r) => setTimeout(r, 10));
      return {
        client_id: "cli_a1b2c3d4e5f60708",
        client_secret: "secret_value_123456",
        user_info: {
          open_id: "ou_abcdef1234567890",
          tenant_brand: "lark",
        },
      };
    },
  });

  assert.equal(capturedOpts.createOnly, true);
  assert.equal(capturedOpts.appId, undefined);
  assert.equal(capturedOpts.domain, FEISHU_ACCOUNTS_DOMAIN);
  assert.equal(capturedOpts.appPreset.name, "Wanda Test");
  assert.equal(capturedOpts.addons.preset, false);
  assert.equal(renderedInfo.qrText, "QR(https://open.feishu.cn/page/launcher?user_code=ABCD-1234)");
  assert.deepEqual(statuses, ["polling", "domain_switched"]);
  assert.deepEqual(created, {
    appId: "cli_a1b2c3d4e5f60708",
    appSecret: "secret_value_123456",
    domain: "lark",
    openId: "ou_abcdef1234567890",
  });

  // Update mode requires valid appId
  await assert.rejects(
    () => runQrOnboarding({ mode: "update", appId: "bad_id", registerAppFn: async () => ({}) }),
    /有效的飞书 App ID/,
  );

  let updateOpts;
  await runQrOnboarding({
    mode: "update",
    appId: "cli_a1b2c3d4e5f60708",
    domain: "lark",
    registerAppFn: async (opts) => {
      updateOpts = opts;
      return { client_id: "cli_a1b2c3d4e5f60708", client_secret: "new_secret_987654" };
    },
  });
  assert.equal(updateOpts.createOnly, undefined);
  assert.equal(updateOpts.appId, "cli_a1b2c3d4e5f60708");
  assert.equal(updateOpts.domain, LARK_ACCOUNTS_DOMAIN);

  // CLI argument parsing & env upsert
  assert.deepEqual(parseInitArgs([], "qr"), {
    mode: "qr",
    appId: undefined,
    domain: "feishu",
    name: undefined,
    desc: undefined,
    includeDefaultPreset: false,
    restart: undefined,
  });
  assert.deepEqual(
    parseInitArgs(["--update", "cli_a1b2c3d4e5f60708", "--domain=lark", "--preset", "--no-restart"]),
    {
      mode: "update",
      appId: "cli_a1b2c3d4e5f60708",
      domain: "lark",
      name: undefined,
      desc: undefined,
      includeDefaultPreset: true,
      restart: false,
    },
  );
  assert.throws(() => parseInitArgs(["--domain", "unknown"]), /无效的 --domain/);

  const envOut = upsertEnvValue("FEISHU_APP_ID=old\nOTHER=1\n", "FEISHU_APP_ID", "cli_a1b2c3d4e5f60708");
  assert.match(envOut, /^FEISHU_APP_ID=cli_a1b2c3d4e5f60708$/m);
  assert.match(envOut, /^OTHER=1$/m);
});

test("parseQuotedMessageItems parses image, post, interactive cards, merge_forward, and truncation", () => {
  // 1. Single image message
  const imgRes = parseQuotedMessageItems(
    [{ message_id: "om_img_p", msg_type: "image", body: { content: JSON.stringify({ image_key: "img_v3_single" }) } }],
    "om_img_p",
  );
  assert.equal(imgRes.text, undefined);
  assert.equal(imgRes.truncatedImages, 0);
  assert.deepEqual(imgRes.images, [
    { messageId: "om_img_p", imageKey: "img_v3_single", msgType: "image", fromMergeForward: false },
  ]);

  // 2. Post message (zh_cn wrapped & unwrapped)
  const postWrapped = parseQuotedMessageItems(
    [
      {
        message_id: "om_post_1",
        msg_type: "post",
        body: {
          content: JSON.stringify({
            zh_cn: {
              title: "测试贴",
              content: [[{ tag: "text", text: "看图说话" }, { tag: "img", image_key: "img_v3_post_1" }]],
            },
          }),
        },
      },
    ],
    "om_post_1",
  );
  assert.equal(postWrapped.text, "测试贴\n看图说话");
  assert.deepEqual(postWrapped.images, [
    { messageId: "om_post_1", imageKey: "img_v3_post_1", msgType: "post", fromMergeForward: false },
  ]);

  const postUnwrapped = parseQuotedMessageItems(
    [
      {
        message_id: "om_post_2",
        msg_type: "post",
        body: {
          content: JSON.stringify({
            title: "Unwrapped",
            content: [[{ tag: "text", text: "hello" }, { tag: "img", image_key: "img_v3_post_2" }]],
          }),
        },
      },
    ],
    "om_post_2",
  );
  assert.equal(postUnwrapped.text, "Unwrapped\nhello");
  assert.deepEqual(postUnwrapped.images, [
    { messageId: "om_post_2", imageKey: "img_v3_post_2", msgType: "post", fromMergeForward: false },
  ]);

  // 3. Downgraded interactive card + Schema 2.0 card with img_key & markdown image
  const downgradedCard = parseQuotedMessageItems(
    [
      {
        message_id: "om_card_1",
        msg_type: "interactive",
        body: {
          content: JSON.stringify({
            title: null,
            elements: [
              [
                { tag: "img", image_key: "img_v3_02ad_e19fca1f-912a-450e-95de-3c229091b53g" },
                { tag: "text", text: "请升级至最新版本客户端，以查看内容" },
                { tag: "text", text: "" },
              ],
            ],
          }),
        },
      },
    ],
    "om_card_1",
  );
  assert.equal(downgradedCard.text, undefined);
  assert.deepEqual(downgradedCard.images, [
    {
      messageId: "om_card_1",
      imageKey: "img_v3_02ad_e19fca1f-912a-450e-95de-3c229091b53g",
      msgType: "interactive",
      fromMergeForward: false,
    },
  ]);

  const schema2Card = parseQuotedMessageItems(
    [
      {
        message_id: "om_card_2",
        msg_type: "interactive",
        body: {
          content: JSON.stringify({
            schema: "2.0",
            header: { title: { tag: "plain_text", content: "评测图表" } },
            body: {
              elements: [
                { tag: "img", img_key: "img_v3_schema2_top" },
                { tag: "markdown", content: "补充说明：\n![chart](img_v3_schema2_md)" },
              ],
            },
          }),
        },
      },
    ],
    "om_card_2",
  );
  assert.equal(schema2Card.text, "评测图表\n补充说明：\n![chart](img_v3_schema2_md)");
  assert.deepEqual(
    schema2Card.images.map((i) => i.imageKey),
    ["img_v3_schema2_top", "img_v3_schema2_md"],
  );

  // 4. merge_forward multi-item + truncation
  const mergeRes = parseQuotedMessageItems(
    [
      { message_id: "om_mf_root", msg_type: "merge_forward", body: { content: "{}" } },
      { message_id: "om_mf_1", msg_type: "text", body: { content: JSON.stringify({ text: "子消息文字" }) } },
      { message_id: "om_mf_2", msg_type: "image", body: { content: JSON.stringify({ image_key: "img_mf_a" }) } },
      { message_id: "om_mf_3", msg_type: "image", body: { content: JSON.stringify({ image_key: "img_mf_b" }) } },
      { message_id: "om_mf_4", msg_type: "image", body: { content: JSON.stringify({ image_key: "img_mf_c" }) } },
    ],
    "om_mf_root",
    2,
  );
  assert.equal(mergeRes.text, "子消息文字");
  assert.equal(mergeRes.truncatedImages, 1);
  assert.deepEqual(mergeRes.images, [
    { messageId: "om_mf_2", imageKey: "img_mf_a", msgType: "image", fromMergeForward: true },
    { messageId: "om_mf_3", imageKey: "img_mf_b", msgType: "image", fromMergeForward: true },
  ]);
});

test("FeishuApi.getMessageContext and downloadImageByKey fetch quoted context and enforce maxBytes", async () => {
  const fakeClient = {
    im: {
      v1: {
        message: {
          async get({ path }) {
            return {
              data: {
                items: [
                  {
                    message_id: path.message_id,
                    msg_type: "post",
                    body: {
                      content: JSON.stringify({
                        zh_cn: {
                          title: "公告",
                          content: [[{ tag: "text", text: "详情" }, { tag: "img", image_key: "img_v3_ctx" }]],
                        },
                      }),
                    },
                  },
                ],
              },
            };
          },
        },
        image: {
          async get({ path }) {
            const bytes = path.image_key === "img_big" ? Buffer.alloc(1024, 1) : Buffer.from("png-bytes");
            return {
              headers: { "content-type": "image/png; charset=utf-8" },
              getReadableStream() {
                return Readable.from([bytes]);
              },
            };
          },
        },
      },
    },
  };

  const api = new FeishuApi(fakeClient);
  const ctx = await api.getMessageContext("om_parent_1");
  assert.equal(ctx.text, "公告\n详情");
  assert.deepEqual(ctx.images, [
    { messageId: "om_parent_1", imageKey: "img_v3_ctx", msgType: "post", fromMergeForward: false },
  ]);
  assert.equal(await api.getMessageSnippet("om_parent_1"), "公告\n详情");

  const img = await api.downloadImageByKey("img_ok", 1024);
  assert.equal(img.mimeType, "image/png");
  assert.equal(img.data.toString(), "png-bytes");

  await assert.rejects(() => api.downloadImageByKey("img_big", 512), /附件体积超过限制/);
});

test("bridge downloads quoted images, handles interactive card fallback/234043, and enforces 10 MB cap", async () => {
  const sentTexts = [];
  const submittedBatches = [];
  const prompts = [];
  const contexts = new Map();
  const resourceHandlers = new Map();
  const imageKeyHandlers = new Map();

  const fakeApi = {
    async sendCard() {
      return "om_card_1";
    },
    async patchCard() {},
    async sendText(chatId, text) {
      sentTexts.push({ chatId, text });
      return `om_txt_${sentTexts.length}`;
    },
    async sendImage() {
      return "om_img_out";
    },
    async sendFile() {
      return "om_file_out";
    },
    async addReaction() {
      return "react_1";
    },
    async deleteReaction() {},
    async getMessageContext(messageId) {
      return contexts.get(messageId) ?? { text: undefined, images: [], truncatedImages: 0 };
    },
    async downloadMessageResource(messageId, fileKey, type, maxBytes) {
      const fn = resourceHandlers.get(`${messageId}:${fileKey}`);
      if (!fn) throw new Error(`missing resource ${messageId}:${fileKey}`);
      return fn(maxBytes, type);
    },
    async downloadImageByKey(imageKey, maxBytes) {
      const fn = imageKeyHandlers.get(imageKey);
      if (!fn) throw new Error(`missing imageKey ${imageKey}`);
      return fn(maxBytes);
    },
  };

  const fakeManager = {
    onEvent() {
      return () => {};
    },
    locale: () => "zh",
    footerEnabled: () => false,
    outboundBaseCwd: () => "/tmp",
    hasPendingTextQuestion: () => false,
    async submitBatch(chatKey, batch) {
      const total = batch.images.reduce((sum, img) => sum + img.data.byteLength, 0);
      assert.ok(total <= FEISHU_MAX_IMAGE_BYTES, "batch images must stay within 10 MB");
      submittedBatches.push({ chatKey, batch });
    },
    async prompt(chatKey, text) {
      prompts.push({ chatKey, text });
    },
  };

  const config = {
    core: { defaultCwd: "/root/.wanda/workspace" },
    feishu: {
      allowedOpenIds: new Set(["ou_allowed_12345678"]),
      allowGroup: false,
      replyWithOpenIdHint: true,
      streamThrottleMs: 300,
      maxInboundBytes: 20 * 1024 * 1024,
      enableReactions: true,
    },
  };

  const bridge = createFeishuBridge({
    config,
    manager: fakeManager,
    api: fakeApi,
    getBackendInfo: () => ({ wandaVersion: "2.4.0", version: "1.6.0", pid: 1, connected: true }),
    getWsStatus: () => ({ state: "connected" }),
  });

  // Case 1: Quoted post with text + image -> downloadMessageResource + submitBatch
  contexts.set("om_q_post", {
    text: "引用正文",
    images: [{ messageId: "om_q_post", imageKey: "img_q_post", msgType: "post", fromMergeForward: false }],
    truncatedImages: 0,
  });
  resourceHandlers.set("om_q_post:img_q_post", async () => ({
    data: Buffer.from("post-image-data"),
    mimeType: "image/jpeg",
  }));

  bridge.handleMessageEvent({
    event_id: "ev_q_post",
    sender: { sender_type: "user", sender_id: { open_id: "ou_allowed_12345678" } },
    message: {
      message_id: "om_reply_1",
      parent_id: "om_q_post",
      chat_id: "oc_chat_1",
      chat_type: "p2p",
      message_type: "text",
      content: JSON.stringify({ text: "帮我看看这张图" }),
    },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(submittedBatches.length, 1);
  assert.equal(submittedBatches[0].batch.images.length, 1);
  assert.equal(submittedBatches[0].batch.images[0].data.toString(), "post-image-data");
  assert.equal(submittedBatches[0].batch.text, "[引用消息]\n引用正文\n\n帮我看看这张图");

  // Case 2a: Quoted interactive card where downloadImageByKey succeeds (bot-uploaded card image)
  contexts.set("om_q_card_ok", {
    text: undefined,
    images: [{ messageId: "om_q_card_ok", imageKey: "img_card_bot", msgType: "interactive", fromMergeForward: false }],
    truncatedImages: 0,
  });
  imageKeyHandlers.set("img_card_bot", async () => ({
    data: Buffer.from("bot-card-image"),
    mimeType: "image/png",
  }));

  bridge.handleMessageEvent({
    event_id: "ev_q_card_ok",
    sender: { sender_type: "user", sender_id: { open_id: "ou_allowed_12345678" } },
    message: {
      message_id: "om_reply_2",
      parent_id: "om_q_card_ok",
      chat_id: "oc_chat_1",
      chat_type: "p2p",
      message_type: "text",
      content: JSON.stringify({ text: "解析卡片图片" }),
    },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(submittedBatches.length, 2);
  assert.equal(submittedBatches[1].batch.images[0].data.toString(), "bot-card-image");
  assert.equal(submittedBatches[1].batch.text, "[引用消息包含 1 张图片]\n\n解析卡片图片");

  // Case 2b: Quoted interactive card fails (234043) -> sends friendly notice and still delivers prompt
  contexts.set("om_q_card_234043", {
    text: undefined,
    images: [{ messageId: "om_q_card_234043", imageKey: "img_card_3p", msgType: "interactive", fromMergeForward: false }],
    truncatedImages: 0,
  });
  imageKeyHandlers.set("img_card_3p", async () => {
    const err = new Error("forbidden");
    err.code = 234001;
    throw err;
  });
  resourceHandlers.set("om_q_card_234043:img_card_3p", async () => {
    const err = new Error("Feishu resource error 234043");
    err.code = 234043;
    throw err;
  });

  bridge.handleMessageEvent({
    event_id: "ev_q_card_fail",
    sender: { sender_type: "user", sender_id: { open_id: "ou_allowed_12345678" } },
    message: {
      message_id: "om_reply_3",
      parent_id: "om_q_card_234043",
      chat_id: "oc_chat_1",
      chat_type: "p2p",
      message_type: "text",
      content: JSON.stringify({ text: "Mistral 5 怎么样" }),
    },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].text, "Mistral 5 怎么样");
  assert.ok(sentTexts.some((t) => t.text.includes("234043") && t.text.includes("单独转发")));

  // Case 3: 10 MB cumulative cap across current + quoted images
  contexts.set("om_q_cap", {
    text: undefined,
    images: [
      { messageId: "om_q_cap", imageKey: "img_q_3mb", msgType: "image", fromMergeForward: false },
      { messageId: "om_q_cap", imageKey: "img_q_overflow", msgType: "image", fromMergeForward: false },
    ],
    truncatedImages: 0,
  });
  resourceHandlers.set("om_reply_4:img_cur_8mb", async () => ({
    data: Buffer.alloc(8 * 1024 * 1024, 1),
    mimeType: "image/png",
  }));
  resourceHandlers.set("om_q_cap:img_q_3mb", async (maxBytes) => {
    const size = 3 * 1024 * 1024;
    if (maxBytes && size > maxBytes) {
      throw new Error(`附件体积超过限制（最大 ${Math.round(maxBytes / 1024 / 1024)} MB）`);
    }
    return { data: Buffer.alloc(size, 2), mimeType: "image/png" };
  });
  resourceHandlers.set("om_q_cap:img_q_overflow", async () => ({
    data: Buffer.alloc(1024 * 1024, 3),
    mimeType: "image/png",
  }));

  bridge.handleMessageEvent({
    event_id: "ev_q_cap",
    sender: { sender_type: "user", sender_id: { open_id: "ou_allowed_12345678" } },
    message: {
      message_id: "om_reply_4",
      parent_id: "om_q_cap",
      chat_id: "oc_chat_1",
      chat_type: "p2p",
      message_type: "image",
      content: JSON.stringify({ image_key: "img_cur_8mb" }),
    },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(submittedBatches.length, 3);
  assert.equal(submittedBatches[2].batch.images.length, 2);
  assert.equal(submittedBatches[2].batch.images[0].data.byteLength, 8 * 1024 * 1024);
  assert.equal(submittedBatches[2].batch.images[1].data.byteLength, 1024 * 1024);
  assert.ok(sentTexts.some((t) => t.text.includes("引用图片下载失败")));

  bridge.dispose();
});

test("buildApprovalCard and buildSessionAllowCard handle Session Allow and CardStatus objects", () => {
  const options = [
    { option: { optionId: "allow", name: "Allow once", kind: "allow_once" }, index: 0 },
    { option: { optionId: "deny", name: "Reject", kind: "reject_once" }, index: 1 },
  ];

  // Foreground approval renders Allow | Session Allow | Reject in order
  const fgCard = buildApprovalCard({
    approval: { token: "tok_fg", sessionId: "sess_abcdef123456", text: "systemctl status foo" },
    options,
  });
  const fgCols = fgCard.body.elements.find((e) => e.tag === "column_set").columns;
  assert.equal(fgCols.length, 3);
  assert.equal(fgCols[0].elements[0].text.content, "Allow once");
  assert.equal(fgCols[1].elements[0].text.content, "Session Allow");
  assert.deepEqual(fgCols[1].elements[0].behaviors[0].value, {
    kind: "approval",
    action: "session_allow",
    token: "tok_fg",
    index: 0,
    sessionId: "sess_abcdef123456",
  });
  assert.equal(fgCols[2].elements[0].text.content, "Reject");
  assert.match(fgCard.body.elements.at(-1).content, /\/approve session/);

  // Background approval omits Session Allow
  const bgCard = buildApprovalCard({
    approval: { token: "tok_bg", sessionId: "sess_bg_123456", bgTaskId: "bg_1", text: "Run bg" },
    options,
  });
  const bgCols = bgCard.body.elements.find((e) => e.tag === "column_set").columns;
  assert.equal(bgCols.length, 2);
  assert.doesNotMatch(bgCard.body.elements.at(-1).content, /\/approve session/);

  // CardStatus object: selected allow
  const selectedAllowCard = buildApprovalCard({
    approval: {
      token: "tok_ok",
      text: "cmd",
      status: { code: "selected", value: "Allow once" },
    },
    options,
    sessionAllowTriggered: true,
  });
  assert.equal(selectedAllowCard.header.template, "green");
  const allowText = selectedAllowCard.body.elements.at(-1).content;
  assert.doesNotMatch(allowText, /\[object Object\]/);
  assert.match(allowText, /✅ 已选择：Allow once/);
  assert.match(allowText, /已开启本会话自动放行/);

  // CardStatus object: selected reject
  const selectedRejectCard = buildApprovalCard({
    approval: {
      token: "tok_no",
      text: "cmd",
      status: { code: "selected", value: "Reject" },
    },
    options,
  });
  assert.equal(selectedRejectCard.header.template, "grey");
  assert.match(selectedRejectCard.body.elements.at(-1).content, /❌ 已选择：Reject/);

  // CardStatus object: cancelled
  const cancelledCard = buildApprovalCard({
    approval: {
      token: "tok_cancel",
      text: "cmd",
      status: { code: "cancelled" },
    },
    options,
  });
  assert.equal(cancelledCard.header.template, "grey");
  assert.match(cancelledCard.body.elements.at(-1).content, /🚫 已取消/);

  // Question card with CardStatus object
  const qDoneCard = buildQuestionCard({
    question: {
      token: "q_done",
      text: "Pick one",
      status: { code: "selected", value: "Option A" },
      form: { kind: "single", field: "f", options: [] },
    },
  });
  assert.match(qDoneCard.body.elements.at(-1).content, /✅ 已选择：Option A/);

  // Session Allow notice card (active & inactive)
  const activeNotice = buildSessionAllowCard({ sessionId: "sess_abcdef123456", active: true });
  assert.equal(activeNotice.header.template, "wathet");
  const revokeBtn = activeNotice.body.elements.find((e) => e.tag === "column_set").columns[0].elements[0];
  assert.equal(revokeBtn.text.content, "撤销 Session Allow");
  assert.deepEqual(revokeBtn.behaviors[0].value, {
    kind: "session_allow",
    action: "revoke",
    sessionId: "sess_abcdef123456",
  });

  const inactiveNotice = buildSessionAllowCard({
    sessionId: "sess_abcdef123456",
    active: false,
    autoApprovedCount: 3,
    reason: "mode_changed",
  });
  assert.equal(inactiveNotice.header.template, "grey");
  assert.equal(inactiveNotice.body.elements.some((e) => e.tag === "column_set"), false);
  assert.match(inactiveNotice.body.elements[0].content, /切换权限模式/);
  assert.match(inactiveNotice.body.elements[0].content, /3/);
});

test("bridge supports Session Allow lifecycle, bg isolation, rollback on expired, and invalidation", async () => {
  const sentCards = [];
  const patchedCards = [];
  const sentTexts = [];
  const approvedCalls = [];
  let listener;
  let activeSessionId = "sess_alpha_123456";
  let approveImpl = async (_chatKey, _token, _index) => true;

  const fakeApi = {
    async sendCard(chatId, card) {
      const id = `om_card_${sentCards.length + 1}`;
      sentCards.push({ id, chatId, card });
      return id;
    },
    async patchCard(messageId, card) {
      patchedCards.push({ messageId, card });
    },
    async sendText(chatId, text) {
      sentTexts.push({ chatId, text });
      return `om_txt_${sentTexts.length}`;
    },
    async sendImage() { return "om_img_1"; },
    async sendFile() { return "om_file_1"; },
    async addReaction() { return "react_1"; },
    async deleteReaction() {},
    async getMessageSnippet() { return undefined; },
  };

  const makeApprovalEvent = (token, sessionId, extra = {}) => ({
    kind: "approval",
    chatKey: "feishu:oc_chat_1",
    approval: {
      token,
      sessionId,
      text: `run ${token}`,
      request: {
        rpcId: token,
        sessionId,
        toolCall: { title: "run_command" },
        options: [
          { optionId: "allow", name: "Allow once", kind: "allow_once" },
          { optionId: "deny", name: "Reject", kind: "reject_once" },
        ],
      },
      ...extra,
    },
  });

  const fakeManager = {
    onEvent(fn) {
      listener = fn;
      return () => { listener = undefined; };
    },
    locale: () => "zh",
    footerEnabled: () => true,
    outboundBaseCwd: () => "/tmp",
    hasPendingTextQuestion: () => false,
    backendKind: () => "agy",
    listQueue: () => ({ items: [], paused: false }),
    listBackgroundTasks: () => [],
    ensureSession: async () => {},
    setConfig: async () => {},
    newSession: async () => { activeSessionId = "sess_new_999999"; },
    resolveSession: async (_chatKey, query) => ({ sessionId: query, title: query }),
    resumeSession: async (_chatKey, session) => { activeSessionId = session.sessionId; },
    snapshot: () => ({
      state: { defaultCwd: "/root/.wanda/workspace", activeSessionId },
      options: [{ id: "mode", currentValue: "default", options: [{ value: "default", name: "default" }, { value: "auto", name: "auto" }] }],
      sessionStatus: "running",
      contextUsage: { used: 100, size: 1000 },
      turn: undefined,
    }),
    async approve(chatKey, token, index) {
      approvedCalls.push({ chatKey, token, index });
      const ok = await approveImpl(chatKey, token, index);
      if (ok && listener) {
        listener({
          kind: "approval-end",
          chatKey,
          approval: {
            token,
            sessionId: activeSessionId,
            text: `run ${token}`,
            status: { code: "selected", value: index === 0 ? "Allow once" : "Reject" },
          },
        });
      }
      return ok;
    },
  };

  const bridge = createFeishuBridge({
    config: {
      core: { defaultCwd: "/root/.wanda/workspace" },
      feishu: {
        allowedOpenIds: new Set(["ou_allowed_12345678"]),
        allowGroup: false,
        replyWithOpenIdHint: true,
        streamThrottleMs: 300,
        maxInboundBytes: 1024 * 1024,
        enableReactions: false,
      },
    },
    manager: fakeManager,
    api: fakeApi,
    getBackendInfo: () => ({ wandaVersion: "2.4.0", version: "1.6.0", pid: 100, connected: true }),
    getWsStatus: () => ({ state: "connected" }),
  });

  const sendMsg = (id, text) => bridge.handleMessageEvent({
    event_id: id,
    sender: { sender_type: "user", sender_id: { open_id: "ou_allowed_12345678" } },
    message: {
      message_id: `om_${id}`,
      chat_id: "oc_chat_1",
      chat_type: "p2p",
      message_type: "text",
      content: JSON.stringify({ text }),
    },
  });

  const flush = () => new Promise((r) => setTimeout(r, 25));

  // 1. Expired approval click rolls back without enabling Session Allow or sending notice card
  listener(makeApprovalEvent("tok_exp", activeSessionId));
  await flush();
  assert.equal(sentCards.length, 1);
  approveImpl = async () => false;
  const expToast = await bridge.handleCardAction({
    operator: { open_id: "ou_allowed_12345678" },
    context: { open_chat_id: "oc_chat_1", open_message_id: sentCards[0].id },
    action: {
      value: { kind: "approval", action: "session_allow", token: "tok_exp", index: 0, sessionId: activeSessionId },
    },
  });
  assert.equal(expToast.toast.type, "warning");
  await flush();
  assert.equal(sentCards.length, 1, "must not send notice card when approval expired");
  listener({
    kind: "approval-end",
    chatKey: "feishu:oc_chat_1",
    approval: {
      token: "tok_exp",
      sessionId: activeSessionId,
      text: "run tok_exp",
      status: { code: "ended" },
    },
  });
  await flush();

  // 2. Two concurrent foreground approvals; clicking Session Allow approves both & sends 1 notice card
  approveImpl = async () => true;
  approvedCalls.length = 0;
  listener(makeApprovalEvent("tok_1", activeSessionId));
  listener(makeApprovalEvent("tok_2", activeSessionId));
  await flush();
  assert.equal(sentCards.length, 3);
  const activateToast = await bridge.handleCardAction({
    operator: { open_id: "ou_allowed_12345678" },
    context: { open_chat_id: "oc_chat_1", open_message_id: sentCards[1].id },
    action: {
      value: { kind: "approval", action: "session_allow", token: "tok_1", index: 0, sessionId: activeSessionId },
    },
  });
  assert.equal(activateToast.toast.type, "success");
  await flush();
  assert.deepEqual(
    approvedCalls.map((c) => c.token),
    ["tok_1", "tok_2"],
    "must approve current and queued foreground approval",
  );
  const noticeCardEntry = sentCards.find((c) => c.card.header.title.content.includes("已开启"));
  assert.ok(noticeCardEntry, "must send Session Allow notice card");
  const patchedTok1 = patchedCards.find((p) => p.messageId === sentCards[1].id);
  assert.ok(patchedTok1);
  assert.match(patchedTok1.card.body.elements.at(-1).content, /已开启本会话自动放行/);

  // 3. Subsequent foreground approval is silently auto-approved (no new approval card)
  const cardsBeforeAuto = sentCards.length;
  listener(makeApprovalEvent("tok_3", activeSessionId));
  await flush();
  assert.equal(sentCards.length, cardsBeforeAuto, "subsequent foreground approval must not send card");
  assert.equal(approvedCalls.at(-1).token, "tok_3");

  // 4. Background approval is NOT auto-approved and omits Session Allow button
  listener(makeApprovalEvent("tok_bg", "sess_bg_isolated", { bgTaskId: "bg_42" }));
  await flush();
  assert.equal(sentCards.length, cardsBeforeAuto + 1);
  const bgCardCols = sentCards.at(-1).card.body.elements.find((e) => e.tag === "column_set").columns;
  assert.equal(bgCardCols.length, 2);
  assert.ok(approvedCalls.every((c) => c.token !== "tok_bg"));

  // 5. /status reports Session Allow active and count (tok_2 drained + tok_3 auto = 2)
  sendMsg("ev_status", "/status");
  await flush();
  const statusCard = sentCards.find((c) => c.card.header.title.content === "Wanda 运行状态");
  assert.ok(statusCard);
  assert.match(statusCard.card.body.elements[0].content, /Session Allow 已开启，已自动放行 2 次/);

  // 6. Revoke button patches notice card and re-enables approval cards
  const revokeToast = await bridge.handleCardAction({
    operator: { open_id: "ou_allowed_12345678" },
    context: { open_chat_id: "oc_chat_1", open_message_id: noticeCardEntry.id },
    action: {
      value: { kind: "session_allow", action: "revoke", sessionId: activeSessionId },
    },
  });
  assert.equal(revokeToast.toast.type, "success");
  await flush();
  const revokedPatch = patchedCards.find((p) => p.messageId === noticeCardEntry.id);
  assert.ok(revokedPatch);
  assert.equal(revokedPatch.card.header.template, "grey");
  assert.match(revokedPatch.card.body.elements[0].content, /2/);

  const cardsAfterRevoke = sentCards.length;
  listener(makeApprovalEvent("tok_4", activeSessionId));
  await flush();
  assert.equal(sentCards.length, cardsAfterRevoke + 1, "after revoke, approval must pop a card again");

  // 7. /approve session with pending approval enables it; mode config card invalidates it
  sendMsg("ev_approve_session_1", "/approve session");
  await flush();
  assert.ok(sentTexts.some((t) => t.text.includes("已批准并开启本会话自动放行")));
  await bridge.handleCardAction({
    operator: { open_id: "ou_allowed_12345678" },
    context: { open_chat_id: "oc_chat_1" },
    action: { value: { kind: "config", configId: "mode", value: "default" } },
  });
  await flush();
  const cardsAfterMode = sentCards.length;
  listener(makeApprovalEvent("tok_5", activeSessionId));
  await flush();
  assert.equal(sentCards.length, cardsAfterMode + 1, "mode switch must invalidate Session Allow");

  // 8. Proactive /approve session (no pending approval) + /approve reset
  // First clear tok_5 by approving it directly
  await bridge.handleCardAction({
    operator: { open_id: "ou_allowed_12345678" },
    context: { open_chat_id: "oc_chat_1" },
    action: { value: { kind: "approval", token: "tok_5", index: 0 } },
  });
  await flush();
  sentTexts.length = 0;
  sendMsg("ev_proactive", "/approve session");
  await flush();
  assert.ok(sentTexts.some((t) => t.text.includes("已为当前会话开启 Session Allow")));
  sendMsg("ev_reset", "/approve reset");
  await flush();
  assert.ok(sentTexts.some((t) => t.text.includes("已关闭本会话自动放行")));

  // 9. New sessionId on approval event auto-revokes prior session's Session Allow
  sendMsg("ev_proactive_2", "/approve session");
  await flush();
  const cardsBeforeRotate = sentCards.length;
  listener(makeApprovalEvent("tok_rot", "sess_rotated_888888"));
  await flush();
  assert.equal(sentCards.length, cardsBeforeRotate + 1, "new sessionId must revoke old Session Allow");

  // 10. /new and /resume invalidate Session Allow
  activeSessionId = "sess_rotated_888888";
  sendMsg("ev_proactive_3", "/approve session");
  await flush();
  sendMsg("ev_new", "/new");
  await flush();
  const cardsAfterNew = sentCards.length;
  listener(makeApprovalEvent("tok_after_new", activeSessionId));
  await flush();
  assert.equal(sentCards.length, cardsAfterNew + 1, "/new must invalidate Session Allow");

  sendMsg("ev_proactive_4", "/approve session");
  await flush();
  sendMsg("ev_resume", "/resume sess_resumed_777777");
  await flush();
  const cardsAfterResume = sentCards.length;
  listener(makeApprovalEvent("tok_after_resume", activeSessionId));
  await flush();
  assert.equal(sentCards.length, cardsAfterResume + 1, "/resume must invalidate Session Allow");

  bridge.dispose();
});

test("buildConfigPickerCard stacks full-width left-aligned interactive rows vertically and caps at 20 items", () => {
  const items = Array.from({ length: 23 }, (_, i) => ({
    value: `model-${i}`,
    name: `Gemini Model Option ${i}`,
  }));

  const card = buildConfigPickerCard({
    title: "切换模型",
    currentValue: "model-1",
    items,
    configId: "model",
  });

  const elements = card.body.elements;
  assert.equal(
    elements.some((el) => el.tag === "column_set"),
    false,
    "picker card should not use horizontal column_set",
  );
  assert.equal(
    elements.some((el) => el.tag === "button"),
    false,
    "picker card should not use native button components",
  );

  const rows = elements.filter((el) => el.tag === "interactive_container");
  assert.equal(rows.length, 20);

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const item = items[i];
    const isSelected = item.value === "model-1";
    assert.equal(row.width, "fill");
    assert.equal(row.height, "auto");
    assert.equal(row.has_border, true);
    assert.equal(row.corner_radius, "6px");
    assert.equal(row.padding, "8px 12px 8px 12px");
    assert.equal(row.horizontal_align, "left");
    assert.equal(row.vertical_align, "center");
    assert.equal(row.background_style, isSelected ? "blue-50" : "default");
    assert.equal(row.border_color, isSelected ? "blue-500" : "grey-300");
    assert.equal(row.elements.length, 1);

    const div = row.elements[0];
    assert.equal(div.tag, "div");
    assert.equal(div.text.tag, "plain_text");
    assert.equal(div.text.content, (isSelected ? "✓ " : "") + item.name);
    assert.equal(div.text.text_size, "normal");
    assert.equal(div.text.text_color, isSelected ? "blue" : "default");
    assert.equal(div.text.text_align, "left");

    assert.deepEqual(row.behaviors[0], {
      type: "callback",
      value: {
        kind: "config",
        configId: "model",
        value: item.value,
      },
    });
  }

  const last = elements.at(-1);
  assert.equal(last.tag, "markdown");
  assert.match(last.content, /共 23 项，仅显示前 20 项；可输入 \/model <关键词> 筛选。/);

  const effortCard = buildConfigPickerCard({
    title: "切换思考强度",
    currentValue: "high",
    items: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
    configId: "thought_level",
  });
  assert.match(effortCard.body.elements[0].content, /\/effort <值>/);
});
