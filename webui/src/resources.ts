export function resourceKey(hubId: string, id: string) {
  return `${hubId}/${id}`;
}

export function resource(key: string) {
  const [hubId, id] = key.split("/");
  if (!hubId || !id) throw new Error("Invalid resource key");
  return { hubId, id, base: `/ui/hubs/${encodeURIComponent(hubId)}` };
}

export function conversationPath(projectKey: string, conversationKey: string) {
  const project = resource(projectKey);
  const conversation = resource(conversationKey);
  if (conversation.hubId !== project.hubId || !conversation.id.startsWith(`${project.id}.`)) {
    throw new Error("Conversation does not belong to this project");
  }
  return `${project.base}/conversations/${encodeURIComponent(conversation.id)}`;
}
