import test from "node:test";
import assert from "node:assert/strict";
import { loadFeishuConfig, parseAllowedOpenIds, sanitizeFeishuChildEnv } from "../src/config.js";
import { EventDeduplicator, parseFeishuMessageEvent, parsePostContent } from "../src/message-parser.js";
import { buildApprovalCard, buildQuestionCard, buildReplyCard, splitMarkdown } from "../src/cards.js";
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
