import { createOverviewQueue } from "./overviewQueue";
import { useRef, useState } from "react";
import { getOverview, loadMessagesSince } from "./api";
import { isSelfAvatar } from "./derive";
import type { Conversation, Message, ProgressView, Project } from "./types";

function convCacheSig(conv: Conversation): string {
  return `${conv.last_seq || 0}:${conv.local_unread || 0}:${conv.open_cards || 0}`;
}

export function useProjectData() {
  const [messagesByConv, setMessagesByConv] = useState<Record<string, Message[]>>({});
  const [overviewsByProject, setOverviewsByProject] = useState<Record<string, ProgressView>>({});
  const [overviewsLoaded, setOverviewsLoaded] = useState<Record<string, boolean>>({});
  const messagesByConvRef = useRef<Record<string, Message[]>>({});
  const convSigRef = useRef<Record<string, string>>({});
  const requests = useRef(new Map<string, { sig: string; job: Promise<Message[]> }>());
  const [overviews] = useState(() => createOverviewQueue(getOverview, (key, overview) => {
    setOverviewsByProject(prev => ({ ...prev, [key]: overview }));
    setOverviewsLoaded(prev => prev[key] ? prev : { ...prev, [key]: true });
  }));
  const generation = useRef(0);

  function invalidate(key: string) {
    delete convSigRef.current[key];
    requests.current.delete(key);
  }

  function loadConversation(project: string, key: string, conv?: Conversation) {
    const sig = conv ? convCacheSig(conv) : "";
    const previous = requests.current.get(key);
    if (previous?.sig === sig) return previous.job;
    const history = messagesByConvRef.current[key] ?? [];
    const job = loadMessagesSince(project, key, history).then(list => {
      if (requests.current.get(key)?.job === job) {
        messagesByConvRef.current = { ...messagesByConvRef.current, [key]: list };
        convSigRef.current[key] = sig;
        setMessagesByConv(messagesByConvRef.current);
      }
      return list;
    }).finally(() => {
      if (requests.current.get(key)?.job === job) requests.current.delete(key);
    });
    requests.current.set(key, { sig, job });
    return job;
  }

  async function ensureProjectMessages(project: Project, background = false) {
    const tasks = [];
    for (const conv of project.conversations || []) {
      const privateAgent = conv.type === "manager_dm" || isSelfAvatar(project, conv);
      const cards = !conv.readonly && !conv.closed && (conv.type === "group" || privateAgent);
      const history = (conv.last_seq || 0) > 0 || (conv.local_unread || 0) > 0 || privateAgent;
      if (!cards && (background || !history)) continue;
      if (convSigRef.current[conv.conversationKey] === convCacheSig(conv)) continue;
      tasks.push(loadConversation(project.projectKey, conv.conversationKey, conv));
    }
    await Promise.allSettled(tasks);
    return messagesByConvRef.current;
  }

  async function syncBackgroundData(projects: Project[], active: string) {
    const epoch = ++generation.current;
    overviews.retain(new Set(projects.map(p => p.projectKey)));
    const live = new Set(projects.flatMap(p => (p.conversations ?? []).map(c => c.conversationKey)));
    const expired = Object.keys(messagesByConvRef.current).filter(key => !live.has(key));
    if (expired.length) {
      const remaining = { ...messagesByConvRef.current };
      for (const key of expired) {
        invalidate(key);
        delete remaining[key];
      }
      messagesByConvRef.current = remaining;
      setMessagesByConv(remaining);
    }
    for (const key of requests.current.keys()) if (!live.has(key)) invalidate(key);
    await Promise.allSettled(projects.map(p => overviews.refresh(p.projectKey)));
    if (epoch !== generation.current) return;
    await Promise.allSettled(projects.map(p => ensureProjectMessages(p, p.projectKey !== active)));
  }

  return { messagesByConv, overviewsByProject, overviewsLoaded, refreshOverview: overviews.refresh, loadConversation,
    syncBackgroundData, ensureProjectMessages, invalidate };
}
