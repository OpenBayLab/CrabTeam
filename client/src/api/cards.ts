import type { Conversation, HubMessage } from "../state/protocol.js";
import { randomBytes } from "node:crypto";
import { offsetOf, findProject } from "../state/session.js";
import { type Wire, type CardHolder, ClientState } from "../state/types.js";
import { formatLocal } from "../util.js";

export function addCard(ctx: ClientState, mgr: CardHolder, conversationId: string, kind: string, payload: Wire) {
  const seq = mgr.next_seq;
  mgr.next_seq = seq - 1;
  const card = {
    message_id: `local_${randomBytes(6).toString("hex")}`,
    conversation_id: conversationId,
    kind,
    created_at: formatLocal(Date.now(), offsetOf(ctx, mgr.project_id)),
    seq,
    read: false,
    payload,
  };
  mgr.cards.push(card);
  return card;
}

export function presentConversations(list: Conversation[], holder: CardHolder) {
  const cards = (holder && holder.cards) || [];
  return (list || []).map((conv) => {
    const localUnread = cards.filter((card) => card.conversation_id === conv.conversation_id && !card.read).length;
    return localUnread ? { ...conv, local_unread: localUnread } : conv;
  });
}

export function markCardsRead(ctx: ClientState, projectId: string, conversationId: string) {
  let dirty = false;
  for (const holder of [ctx.managers[projectId], findProject(ctx, projectId)]) {
    for (const card of (holder && holder.cards) || []) {
      if (card.conversation_id === conversationId && !card.read) {
        card.read = true;
        dirty = true;
      }
    }
  }
  return dirty;
}

export function cardsOf(holder: CardHolder | null, conversationId: string, sender: Wire) {
  return ((holder && holder.cards) || []).filter((card) => card.conversation_id === conversationId).map((card) => ({
    message_id: card.message_id,
    conversation_id: conversationId,
    seq: card.seq,
    sender,
    created_at: card.created_at,
    kind: card.kind,
    text: "",
    mentions: [],
    files: [],
    payload: card.payload,
  }));
}

export function mergeCards(ctx: ClientState, projectId: string, conversationId: string, messages: HubMessage[], lastPage: boolean) {
  if (!lastPage) return messages;
  const project = findProject(ctx, projectId);
  const extra = [
    ...cardsOf(ctx.managers[projectId], conversationId, { kind: "manager", member_id: null }),
    ...cardsOf(project, conversationId, { kind: "avatar", member_id: project ? project.user_id : null }),
  ];
  if (!extra.length) return messages;
  return [...messages, ...extra].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || a.seq - b.seq);
}
