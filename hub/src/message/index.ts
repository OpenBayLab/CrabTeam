import { randomBytes } from "node:crypto";
import { Errors } from "../shared/errors.js";
import { textUnits } from "../shared/text-units.js";
import { ManagerFileSchema, MessageSchema, type AnswerPayload, type ChatMessage, type Conversation, type FileRef, type ManagerFile, type PlanConfirmPayload, type QuestionCardPayload } from "../shared/schemas/index.js";
import type { Store } from "../store/index.js";
import { assertConversationRead, canSpeak, type Actor } from "../project/index.js";

export interface MessageEvent {
  type: "message.new" | "card.answered";
  project_id: string;
  conversation_id: string;
  message_id: string;
  seq: number;
}

function projectIdOf(conversationId: string): string | null {
  const index = conversationId.lastIndexOf(".");
  if (index <= 0) return null;
  return conversationId.slice(0, index);
}

function messagePath(conversationId: string): string | null {
  const projectId = projectIdOf(conversationId);
  if (!projectId) return null;
  return `projects/${projectId}/messages/${conversationId}.jsonl`;
}

function readers(conv: Conversation): string[] {
  const ids = conv.participants.flatMap((item) => item.kind === "member" && item.member_id ? [item.member_id] : []);
  return [...new Set([...ids, ...conv.readonly_viewers])];
}

function mentionsAllowed(conv: Conversation, mentions: string[]): boolean {
  return mentions.every((item) => {
    if (item === "manager") return conv.participants.some((part) => part.kind === "manager");
    return conv.participants.some((part) => part.kind === "member" && part.member_id === item);
  });
}

function isQuestionPayload(payload: ChatMessage["payload"]): payload is QuestionCardPayload {
  return Boolean(payload && "questions" in payload);
}

function isAnswerPayload(payload: ChatMessage["payload"]): payload is AnswerPayload {
  return Boolean(payload && "card_id" in payload);
}

function checkedAnswers(card: QuestionCardPayload, raw: AnswerPayload["answers"]): { payload: AnswerPayload; text: string } {
  if (raw.length !== card.questions.length) throw Errors.invalidRequest("答案不完整");
  const byId = new Map(raw.map((item) => [item.question_id, item]));
  if (byId.size !== raw.length) throw Errors.invalidRequest("答案重复");
  const answers: AnswerPayload["answers"] = [];
  const lines: string[] = [];
  for (const question of card.questions) {
    const item = byId.get(question.id);
    if (!item) throw Errors.invalidRequest("答案不完整");
    if (item.selected.some((option) => !question.options.includes(option))) throw Errors.invalidRequest("选项无效");
    if (new Set(item.selected).size !== item.selected.length) throw Errors.invalidRequest("选项重复");
    const other = item.other === null ? null : item.other.trim();
    if (item.other !== null && !other) throw Errors.invalidRequest("其它需要填写");
    const count = item.selected.length + (other ? 1 : 0);
    if (count < 1) throw Errors.invalidRequest("每题至少选择一项");
    if (!question.multi && count !== 1) throw Errors.invalidRequest("单选只能选一项");
    answers.push({ question_id: question.id, selected: item.selected, other });
    const parts = other ? [...item.selected, other] : item.selected;
    lines.push(`${question.q}：${parts.join("、")}`);
  }
  return { payload: { card_id: "", answers }, text: lines.join("\n") };
}

export function delivers(conv: Conversation, message: ChatMessage): boolean {
  if (message.sender.kind === "manager") return false;
  if (conv.type === "manager_dm" || conv.type === "manager_avatar") return true;
  if (message.mentions.includes("manager")) return true;
  return message.kind === "system" && message.wake_manager === true;
}

export function avatarOwner(conv: Conversation): string | null {
  if (conv.type !== "avatar_dm" && conv.type !== "manager_avatar") return null;
  return conv.participants.find((item) => item.kind === "avatar")?.member_id ?? null;
}

export interface WakeItem {
  type: string;
  conversation_id: string;
  conversation: string;
  from: string;
  message_id: string;
  seq: number;
  text: string;
  at: number;
  delayed_seconds?: number;
  files?: { file_id: string; name: string }[];
}

export function wakeItemOf(message: ChatMessage, convType: string, nowMs: number): WakeItem {
  const sender = message.sender;
  const item: WakeItem = {
    type: sender.kind === "system" ? "system" : sender.kind === "avatar" ? "avatar_reply" : "member_message",
    conversation_id: message.conversation_id,
    conversation: convType,
    from: sender.kind === "member" || sender.kind === "avatar" ? (sender.member_id || "") : sender.kind === "manager" ? "manager" : "system",
    message_id: message.message_id,
    seq: message.seq,
    text: message.text || "",
    at: message.created_at,
  };
  if (message.files?.length) {
    item.files = message.files.map((file) => ({ file_id: file.file_id, name: file.name }));
  }
  if (nowMs - message.created_at > 30000) item.delayed_seconds = Math.floor((nowMs - message.created_at) / 1000);
  return item;
}

const EMPTY_MANAGER: ManagerFile = { delivered: {}, last_time_wake_at: null };

const OFFLINE_HINT = "manager 当前离线，上线后处理";

const MAX_HUMAN_MSG_UNITS = 800;

export function createMessage(store: Store, deps: {
  now?: () => number;
  publish: (userIds: string[], event: MessageEvent) => void;
  getConversation: (conversationId: string) => Promise<Conversation | null>;
  listConversations: (projectId: string) => Promise<Conversation[]>;
  ensureAdmin: (actor: Actor, projectId: string) => Promise<unknown>;
  adminOf?: (projectId: string) => Promise<string | null>;
  isOnline?: (userId: string) => boolean;
  avatarOf?: (projectId: string, userId: string) => Promise<{ enabled: boolean; display_name: string } | null>;
  claimFiles?: (actor: Actor, conv: Conversation, fileIds: string[], messageId: string, as?: string) => Promise<FileRef[]>;
  unclaimFiles?: (conv: Conversation, fileIds: string[], messageId: string) => Promise<void>;
  submitFiles?: (projectId: string, userId: string, fileIds: string[]) => Promise<boolean>;
  onAppended?: (conv: Conversation, message: ChatMessage) => void;
}) {
  const now = deps.now ?? (() => Date.now());
  const isOnline = deps.isOnline ?? (() => false);

  type Cards = { questions: Map<string, ChatMessage>; answered: Set<string> };
  const cards = new Map<string, Cards>();

  function indexCard(index: Cards, row: ChatMessage) {
    if (row.kind === "question_card") index.questions.set(row.message_id, row);
    if (row.kind === "answer" && isAnswerPayload(row.payload)) {
      index.questions.delete(row.payload.card_id);
      index.answered.add(row.payload.card_id);
    }
  }

  async function cardIndex(id: string, rel: string) {
    const cached = cards.get(id);
    if (cached) return cached;
    const index: Cards = { questions: new Map(), answered: new Set() };
    const length = (await store.openJsonl(rel)).length;
    for (let i = 0; i < length; i += 512) {
      for (const row of await store.readJsonl(rel, i, 512)) {
        const kind = (row as ChatMessage).kind;
        if (kind === "question_card" || kind === "answer") indexCard(index, MessageSchema.parse(row));
      }
    }
    cards.set(id, index);
    return index;
  }

  async function write(conv: Conversation, draft: ChatMessage | ((existing: Cards) => ChatMessage)): Promise<ChatMessage> {
    const rel = messagePath(conv.conversation_id);
    if (!rel) throw Errors.notFound();
    const stored = await store.withLock(`msg:${conv.conversation_id}`, async () => {
      const message = typeof draft === "function" ? draft(await cardIndex(conv.conversation_id, rel)) : draft;
      const offsets = await store.openJsonl(rel);
      const next = { ...message, seq: offsets.length + 1 };
      MessageSchema.parse(next);
      await store.appendJsonl(rel, next);
      const index = cards.get(conv.conversation_id);
      if (index) indexCard(index, next);
      return next;
    });
    deps.publish(readers(conv), {
      type: "message.new",
      project_id: conv.project_id,
      conversation_id: conv.conversation_id,
      message_id: stored.message_id,
      seq: stored.seq,
    });
    deps.onAppended?.(conv, stored);
    return stored;
  }

  async function readManager(projectId: string): Promise<ManagerFile> {
    const rel = `projects/${projectId}/manager.json`;
    if (!(await store.exists(rel))) return EMPTY_MANAGER;
    return store.readJson(rel, ManagerFileSchema);
  }

  async function avatarState(projectId: string, userId: string) {
    if (!deps.avatarOf) throw new Error("avatarOf 未装配");
    return deps.avatarOf(projectId, userId);
  }

  async function listRaw(conversationId: string, sinceSeq: number): Promise<ChatMessage[]> {
    const rel = messagePath(conversationId);
    if (!rel) return [];
    const length = (await store.openJsonl(rel)).length;
    const rows: ChatMessage[] = [];
    for (let cursor = sinceSeq; cursor < length; cursor += 512) {
      const page = await store.readJsonl(rel, cursor, Math.min(512, length - cursor));
      for (const item of page) rows.push(MessageSchema.parse(item));
    }
    return rows;
  }

  return {
    forgetProject(projectId: string) {
      for (const id of cards.keys()) if (id.startsWith(`${projectId}.`)) cards.delete(id);
    },

    async restore(): Promise<void> {
      for (const projectId of await store.listDir("projects")) {
        for (const name of await store.listDir(`projects/${projectId}/messages`)) {
          if (!name.endsWith(".jsonl")) continue;
          await store.openJsonl(`projects/${projectId}/messages/${name}`);
        }
      }
    },

    async lastSeq(conversationId: string): Promise<number> {
      const rel = messagePath(conversationId);
      if (!rel) return 0;
      return (await store.openJsonl(rel)).length;
    },

    async delivery(projectId: string): Promise<ManagerFile> {
      return readManager(projectId);
    },

    async appendPlanConfirm(conversationId: string, payload: PlanConfirmPayload): Promise<ChatMessage> {
      const conv = await deps.getConversation(conversationId);
      if (!conv) throw Errors.notFound();
      return write(conv, {
        message_id: `msg_${randomBytes(6).toString("hex")}`,
        conversation_id: conversationId,
        seq: 1,
        sender: { kind: "manager", member_id: null },
        created_at: now(),
        kind: "plan_confirm",
        text: payload.name,
        mentions: [],
        payload,
      });
    },

    async appendSystem(conversationId: string, text: string, wake = true): Promise<ChatMessage> {
      const conv = await deps.getConversation(conversationId);
      if (!conv) throw Errors.notFound();
      return write(conv, {
        message_id: `msg_${randomBytes(6).toString("hex")}`,
        conversation_id: conversationId,
        seq: 1,
        sender: { kind: "system" },
        created_at: now(),
        kind: "system",
        text,
        mentions: [],
        ...(wake ? { wake_manager: true } : {}),
      });
    },

    async openCards(conversationId: string): Promise<number> {
      const rel = messagePath(conversationId);
      if (!rel) throw Errors.notFound();
      return store.withLock(`msg:${conversationId}`, async () => (await cardIndex(conversationId, rel)).questions.size);
    },

    async answerCard(actor: Actor, conversationId: string, cardId: string, raw: AnswerPayload["answers"]): Promise<ChatMessage> {
      const conv = await deps.getConversation(conversationId);
      if (!conv) throw Errors.notFound();
      if (!canSpeak(actor, conv)) throw Errors.forbidden();
      const stored = await write(conv, (existing) => {
        if (existing.answered.has(cardId)) throw Errors.cardAnswered();
        const card = existing.questions.get(cardId);
        if (!card || !isQuestionPayload(card.payload)) throw Errors.notFound();
        const checked = checkedAnswers(card.payload, raw);
        return {
          message_id: `msg_${randomBytes(6).toString("hex")}`,
          conversation_id: conversationId,
          seq: 1,
          sender: { kind: "member", member_id: actor.user_id },
          created_at: now(),
          kind: "answer",
          text: checked.text,
          mentions: [],
          payload: { ...checked.payload, card_id: cardId },
        };
      });
      deps.publish(readers(conv), {
        type: "card.answered",
        project_id: conv.project_id,
        conversation_id: conv.conversation_id,
        message_id: stored.message_id,
        seq: stored.seq,
      });
      return stored;
    },

    async append(actor: Actor, conversationId: string, input: { text: string; mentions?: string[]; as?: string; file_ids?: string[]; kind?: "question_card"; payload?: QuestionCardPayload }): Promise<ChatMessage & { avatar_available?: boolean }> {
      const conv = await deps.getConversation(conversationId);
      if (!conv) throw Errors.notFound();
      if (conv.closed) throw Errors.forbidden();
      if (input.kind === "question_card") {
        if (input.as !== "manager" || conv.type !== "manager_dm" || !input.payload) throw Errors.forbidden();
        if (input.file_ids?.length) throw Errors.invalidRequest("问答卡片不能带文件");
        await deps.ensureAdmin(actor, conv.project_id);
        if (!conv.participants.some((item) => item.kind === "manager")) throw Errors.forbidden();
        return write(conv, {
          message_id: `msg_${randomBytes(6).toString("hex")}`,
          conversation_id: conversationId,
          seq: 1,
          sender: { kind: "manager", member_id: null },
          created_at: now(),
          kind: "question_card",
          text: input.text.trim() || input.payload.questions[0]?.q || "",
          mentions: [],
          payload: input.payload,
        });
      }
      const mentions = input.mentions ?? [];
      if (!mentionsAllowed(conv, mentions)) throw Errors.invalidRequest("提及对象不在会话中");
      if ((input.as === "manager" || input.as === "avatar") && conv.type !== "manager_avatar" && textUnits(input.text) > MAX_HUMAN_MSG_UNITS) {
        throw Errors.invalidRequest("发给人类会话的消息过长（上限约 400 中文字 / 800 英文字符，日常请控制在 1-3 句内）；请只保留核心结论与下一步指引，将详细内容写入任务书、计划书或 /crabteam-public/ 文档后重发 (Message to human conversation exceeds the 400-CJK / 800-char limit; condense to 1-3 short sentences and move details into files/plan/todos).");
      }
      const ownerId = input.as === "avatar" ? null : avatarOwner(conv);
      let ownerName = "";
      if (input.as === "avatar") {
        const mine = await avatarState(conv.project_id, actor.user_id);
        if (!mine?.enabled) throw Errors.forbidden();
        if (!conv.participants.some((item) => item.kind === "avatar" && item.member_id === actor.user_id)) throw Errors.forbidden();

      } else if (ownerId) {
        const owner = await avatarState(conv.project_id, ownerId);
        if (!owner?.enabled) throw Errors.forbidden();
        ownerName = owner.display_name;
      }
      const fileIds = input.file_ids ?? [];
      const base = {
        message_id: `msg_${randomBytes(6).toString("hex")}`,
        conversation_id: conversationId,
        seq: 1,
        created_at: now(),
        kind: "text" as const,
        text: input.text,
        mentions,
      };
      const files = fileIds.length && deps.claimFiles ? await deps.claimFiles(actor, conv, fileIds, base.message_id, input.as) : [];
      const attach = files.length ? { files } : {};
      let stored: ChatMessage;
      try {
        if (input.as === "manager") {
          await deps.ensureAdmin(actor, conv.project_id);
          if (!conv.participants.some((item) => item.kind === "manager")) throw Errors.forbidden();
          stored = await write(conv, { ...base, ...attach, sender: { kind: "manager", member_id: null } });
        } else if (input.as === "avatar") {
          stored = await write(conv, { ...base, ...attach, sender: { kind: "avatar", member_id: actor.user_id } });
        } else {
          if (!conv.participants.some((item) => item.kind === "member" && item.member_id === actor.user_id)) throw Errors.forbidden();

          stored = await write(conv, { ...base, ...attach, sender: { kind: "member", member_id: actor.user_id } });
        }
      } catch (err) {
        if (files.length && deps.unclaimFiles) await deps.unclaimFiles(conv, fileIds, base.message_id);
        throw err;
      }
      const humanSubmit = (!input.as || input.as === "member") && files.length > 0 && mentions.includes("manager");
      const avatarSubmit = input.as === "avatar" && conv.type === "manager_avatar" && files.length > 0;
      if ((humanSubmit || avatarSubmit) && deps.submitFiles) {
        await deps.submitFiles(conv.project_id, actor.user_id, files.map((item) => item.file_id));
      }
      if ((!input.as || input.as === "member") && mentions.includes("manager") && deps.adminOf) {
        const adminId = await deps.adminOf(conv.project_id);
        if (adminId && !isOnline(adminId)) {
          await write(conv, {
            message_id: `msg_${randomBytes(6).toString("hex")}`,
            conversation_id: conversationId,
            seq: 1,
            sender: { kind: "system" },
            created_at: now(),
            kind: "system",
            text: OFFLINE_HINT,
            mentions: [],
          });
        }
      }
      if (!ownerId) return stored;
      if (ownerId === actor.user_id || isOnline(ownerId)) return { ...stored, avatar_available: true };
      await write(conv, {
        message_id: `msg_${randomBytes(6).toString("hex")}`,
        conversation_id: conversationId,
        seq: 1,
        sender: { kind: "system" },
        created_at: now(),
        kind: "system",
        text: `avatar 不可用 · ${ownerName}离线`,
        mentions: [],
      });
      return { ...stored, avatar_available: false };
    },

    async pending(projectId: string): Promise<ChatMessage[]> {
      const file = await readManager(projectId);
      const found: ChatMessage[] = [];
      for (const conv of await deps.listConversations(projectId)) {
        if (!conv.participants.some((item) => item.kind === "manager")) continue;
        const cursor = file.delivered[conv.conversation_id] ?? 0;
        const page = await listRaw(conv.conversation_id, cursor);
        found.push(...page.filter((item) => delivers(conv, item)));
      }
      return found.sort((a, b) => a.created_at - b.created_at || a.seq - b.seq);
    },

    async ack(projectId: string, input: { delivered: Record<string, number>; last_time_wake_at?: number | null }): Promise<ManagerFile> {
      return store.withLock(`mgr:${projectId}`, async () => {
        const current = await readManager(projectId);
        const delivered = { ...current.delivered };
        for (const [conversationId, seq] of Object.entries(input.delivered)) {
          if (seq > (delivered[conversationId] ?? 0)) delivered[conversationId] = seq;
        }
        const next: ManagerFile = {
          delivered,
          last_time_wake_at: input.last_time_wake_at === undefined ? current.last_time_wake_at : input.last_time_wake_at,
        };
        await store.writeJson(`projects/${projectId}/manager.json`, ManagerFileSchema.parse(next));
        return next;
      });
    },

    async list(actor: Actor, conversationId: string, sinceSeq: number, limit: number, as?: string): Promise<ChatMessage[]> {
      const conv = await deps.getConversation(conversationId);
      if (!conv) throw Errors.notFound();
      await assertConversationRead(actor, conv, as, deps.ensureAdmin, avatarState);
      const rel = messagePath(conversationId);
      if (!rel) throw Errors.notFound();
      return (await store.readJsonl(rel, sinceSeq, limit)).map((item) => MessageSchema.parse(item));
    },
  };
}

export type MessageModule = ReturnType<typeof createMessage>;
