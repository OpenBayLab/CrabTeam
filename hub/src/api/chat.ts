import { Errors } from "../shared/errors.js";
import { AnswerCardRequestSchema, ReadRequestSchema, SendMessageRequestSchema } from "../shared/schemas/index.js";
import { canRead } from "../project/index.js";
import { send, projectIdFromConversation, offsetOf, outbound, readJson, intParam } from "./http.js";
import { type RequestContext } from "./context.js";

export async function chatRoutes({ req, res, deps, identity, url }: RequestContext): Promise<boolean> {
  const { pathname } = url;
  const read = /^\/v1\/conversations\/([^/]+)\/read$/.exec(pathname);
  if (read && req.method === "POST") {
    const parsed = ReadRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const conversationId = decodeURIComponent(read[1]);
    const conv = await deps.project.getConversation(conversationId);
    if (!conv) throw Errors.notFound();
    if (!canRead(identity, conv)) throw Errors.forbidden();
    const last = await deps.message.lastSeq(conversationId);
    const seq = Math.min(parsed.data.seq, last);
    const stored = seq < 1 ? 0 : await deps.project.markRead(identity, conversationId, seq);
    send(res, 200, { conversation_id: conversationId, seq: stored });
    return true;
  }
  const messages = /^\/v1\/conversations\/([^/]+)\/messages$/.exec(pathname);
  if (messages && req.method === "GET") {
    const limit = intParam(url, "limit", 50);
    if (limit < 1 || limit > 200) throw Errors.invalidRequest("limit 无效");
    const as = url.searchParams.get("as") ?? undefined;
    if (as && as !== "member" && as !== "manager" && as !== "avatar") throw Errors.invalidRequest("as 无效");
    const conversationId = decodeURIComponent(messages[1]);
    const listed = await deps.message.list(identity, conversationId, intParam(url, "since_seq", 0), limit, as);
    send(res, 200, outbound({ messages: listed }, await offsetOf(deps, projectIdFromConversation(conversationId))));
    return true;
  }
  if (messages && req.method === "POST") {
    const parsed = SendMessageRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const conversationId = decodeURIComponent(messages[1]);
    const stored = await deps.message.append(identity, conversationId, parsed.data);
    send(res, 200, outbound(stored, await offsetOf(deps, projectIdFromConversation(conversationId))));
    return true;
  }
  const cardAnswer = /^\/v1\/conversations\/([^/]+)\/cards\/([^/]+)\/answer$/.exec(pathname);
  if (cardAnswer && req.method === "POST") {
    const parsed = AnswerCardRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const conversationId = decodeURIComponent(cardAnswer[1]);
    const stored = await deps.message.answerCard(
      identity,
      conversationId,
      decodeURIComponent(cardAnswer[2]),
      parsed.data.answers,
    );
    send(res, 200, outbound(stored, await offsetOf(deps, projectIdFromConversation(conversationId))));
    return true;
  }
  return false;
}
