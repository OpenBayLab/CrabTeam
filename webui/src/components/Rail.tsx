import { useEffect, useRef, useState } from "react";
import { downloadUrl, fileUrl } from "../api";
import { clipText, fmtDue, isSelfAvatar, msgPreview, senderName, sizeText } from "../derive";
import { useI18n, type TranslateFn } from "../i18n";
import type { Conversation, Message, Project } from "../types";
import { DownloadButton } from "./DownloadButton";

function hay(msg: Message, project: Project, self: boolean, t: TranslateFn): string {
  return [msgPreview(msg, self, t), senderName(project, msg.sender || {}, t), ...(msg.files || []).map((file) => file.name)].join("\n").toLowerCase();
}

function Mark({ text, query }: { text: string; query: string }) {
  const needle = query.trim();
  const at = needle ? text.toLowerCase().indexOf(needle.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return <>{text.slice(0, at)}<em>{text.slice(at, at + needle.length)}</em>{text.slice(at + needle.length)}</>;
}

export function Rail({
  open,
  project,
  conv,
  messages,
  onClose,
  onJump,
  onError,
}: {
  open: boolean;
  project: Project | null;
  conv: Conversation | null;
  messages: Message[];
  onClose: () => void;
  onJump: (seq: number) => void;
  onError: (err: unknown) => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<"files" | "msgs">("files");
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(false);
  const focus = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const convId = conv?.conversationKey || "";

  useEffect(() => { setQuery(""); }, [convId]);
  useEffect(() => {
    if (!open || !conv) {
      setShown(false);
      return;
    }
    const id = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(id);
  }, [open, conv]);
  useEffect(() => {
    if (focus.current && tab === "msgs") {
      input.current?.focus();
      focus.current = false;
    }
  });

  const files = messages.flatMap((msg) => (msg.files || []).map((file) => ({
    file,
    seq: msg.seq,
    at: msg.created_at,
    who: project ? senderName(project, msg.sender || {}, t) : "",
  }))).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const needle = query.trim().toLowerCase();
  const self = !!(project && conv && isSelfAvatar(project, conv));
  const hits = project && needle
    ? messages.filter((msg) => hay(msg, project, self, t).includes(needle)).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
    : [];
  const label = t("rail.label");

  return (
    <aside className={shown ? "on" : ""} id="rail" aria-label={label} inert={!open}>
      {conv && project ? (
        <>
          <div className="rail-h">
            <div className="stabs" role="tablist" aria-label={label}>
              <button type="button" id="rail-tab-files" role="tab" className={tab === "files" ? "on" : ""} aria-selected={tab === "files"} aria-controls="rail-panel-files" onClick={() => setTab("files")}>{t("rail.files")}</button>
              <button type="button" id="rail-tab-msgs" role="tab" className={tab === "msgs" ? "on" : ""} aria-selected={tab === "msgs"} aria-controls="rail-panel-msgs" onClick={() => { setTab("msgs"); focus.current = true; }}>{t("rail.messages")}</button>
            </div>
            <button className="act ghost ico" type="button" aria-label={t("common.closeOf", { name: label })} data-tip={t("common.closeOf", { name: label })} onClick={onClose}><i className="ph ph-x" aria-hidden="true" /></button>
          </div>
          <div className="rail-q" hidden={tab !== "msgs"}>
            <i className="ph ph-magnifying-glass" aria-hidden="true" />
            <input
              id="railQ"
              ref={input}
              type="text"
              aria-label={t("rail.searchMessages")}
              placeholder={t("rail.searchMessages")}
              value={query}
              autoComplete="off"
              onChange={(ev) => setQuery(ev.target.value)}
              onKeyDown={(ev) => {
                if (ev.key !== "Enter" || ev.nativeEvent.isComposing) return;
                ev.preventDefault();
                if (hits[0]) onJump(hits[0].seq);
              }}
            />
            <button id="railClear" className="act ghost ico" type="button" aria-label={t("rail.clearSearch")} data-tip={t("rail.clearSearch")} hidden={!query} onClick={() => { setQuery(""); input.current?.focus(); }}><i className="ph ph-trash" aria-hidden="true" /></button>
          </div>
          <div className="rail-b" role="tabpanel" id="rail-panel-files" aria-labelledby="rail-tab-files" hidden={tab !== "files"}>
            {files.length ? (
              <ul className="rows">
                {files.map((item) => (
                  <li className="rail-file" key={`${item.seq}:${item.file.file_id}`}>
                    <button type="button" className="drive-row" aria-label={t("rail.locateMessageOf", { target: item.file.name })} onClick={() => onJump(item.seq)}>
                      <i className="ph ph-file" aria-hidden="true" />
                      <span className="rt"><b>{item.file.name}</b><small>{item.who} · {fmtDue(item.at, project.utc_offset, t)} · {sizeText(item.file.size)}</small></span>
                    </button>
                    <DownloadButton className="act ghost ico" variant="icon" label={item.file.name} onError={onError} onDownload={() => downloadUrl(fileUrl(project.projectKey, item.file.file_id), item.file.name)} />
                  </li>
                ))}
              </ul>
            ) : <div className="pj-empty"><i className="ph ph-files" aria-hidden="true" /><b>{t("rail.noFiles")}</b></div>}
          </div>
          <div className="rail-b" role="tabpanel" id="rail-panel-msgs" aria-labelledby="rail-tab-msgs" hidden={tab !== "msgs"}>
            {!query.trim() ? (
              <div className="pj-empty"><i className="ph ph-magnifying-glass" aria-hidden="true" /><b>{t("rail.searchConv")}</b></div>
            ) : hits.length ? (
              <ul className="rows">
                {hits.map((msg) => {
                  const who = senderName(project, msg.sender || {}, t) || t("common.system");
                  const due = fmtDue(msg.created_at, project.utc_offset, t);
                  return (
                    <li key={msg.seq}>
                      <button type="button" className="drive-row" aria-label={t("rail.locateMessageOf", { target: `${who} · ${due}` })} onClick={() => onJump(msg.seq)}>
                        <span className="rt">
                          <b><Mark text={clipText(msgPreview(msg, self, t), 52)} query={query} /></b>
                          <small>{who} · {due}</small>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : <div className="pj-empty"><i className="ph ph-magnifying-glass" aria-hidden="true" /><b>{t("rail.noMatches")}</b></div>}
          </div>
        </>
      ) : null}
    </aside>
  );
}
