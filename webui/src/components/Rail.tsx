import { useEffect, useRef, useState } from "react";
import { downloadUrl, fileUrl } from "../api";
import { fmtDue, isSelfAvatar, senderName, sizeText } from "../derive";
import { useI18n, type TranslateFn } from "../i18n";
import type { Conversation, Message, Team } from "../types";
import { DownloadButton } from "./DownloadButton";

function clip(text: string, max: number): string {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function preview(msg: Message, self: boolean, t: TranslateFn): string {
  const sep = t("common.listSep");
  if (msg.text) return String(msg.text).replace(/\s+/g, " ").trim();
  if (msg.kind === "question_card") return (msg.payload?.questions || []).map((question) => question.q || "").join(" ");
  if (msg.kind === "answer") {
    const parts = (msg.payload?.answers || []).flatMap((answer) => [...(answer.selected || []), answer.other || ""]).filter(Boolean);
    return parts.join(sep) || t("rail.answerPreview");
  }
  if (msg.kind === "plan_confirm") return msg.payload?.name || t("rail.planPreview");
  if (msg.kind === "agent_setup") return t("feed.setupAgentHeading", { who: self ? "avatar" : "manager" });
  if (msg.kind === "agent_error") return [msg.payload?.reason, msg.payload?.wake].filter(Boolean).join(" ") || t("feed.managerErrorHeading");
  return (msg.files || []).map((file) => file.name).join(sep);
}

function hay(msg: Message, team: Team, self: boolean, t: TranslateFn): string {
  return [preview(msg, self, t), senderName(team, msg.sender || {}, t), ...(msg.files || []).map((file) => file.name)].join("\n").toLowerCase();
}

function Mark({ text, query }: { text: string; query: string }) {
  const needle = query.trim();
  const at = needle ? text.toLowerCase().indexOf(needle.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return <>{text.slice(0, at)}<em>{text.slice(at, at + needle.length)}</em>{text.slice(at + needle.length)}</>;
}

export function Rail({
  open,
  team,
  conv,
  messages,
  onClose,
  onJump,
  onError,
}: {
  open: boolean;
  team: Team | null;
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
  const convId = conv?.conversation_id || "";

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
    who: team ? senderName(team, msg.sender || {}, t) : "",
  }))).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const needle = query.trim().toLowerCase();
  const self = !!(team && conv && isSelfAvatar(team, conv));
  const hits = team && needle
    ? messages.filter((msg) => hay(msg, team, self, t).includes(needle)).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
    : [];
  const label = t("rail.label");

  return (
    <aside className={shown ? "on" : ""} id="rail" aria-label={label} inert={!open}>
      {conv && team ? (
        <>
          <div className="rail-h">
            <div className="stabs" role="tablist" aria-label={label}>
              <button type="button" id="rail-tab-files" role="tab" className={tab === "files" ? "on" : ""} aria-selected={tab === "files"} aria-controls="rail-panel-files" onClick={() => setTab("files")}>{t("rail.files")}</button>
              <button type="button" id="rail-tab-msgs" role="tab" className={tab === "msgs" ? "on" : ""} aria-selected={tab === "msgs"} aria-controls="rail-panel-msgs" onClick={() => { setTab("msgs"); focus.current = true; }}>{t("rail.messages")}</button>
            </div>
            <button className="act ghost ico" type="button" aria-label={t("common.closeOf", { name: label })} onClick={onClose}><i className="ph ph-x" aria-hidden="true" /></button>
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
            <button className="act ghost ico" type="button" aria-label={t("rail.clearSearch")} hidden={!query} onClick={() => { setQuery(""); input.current?.focus(); }}><i className="ph ph-trash" aria-hidden="true" /></button>
          </div>
          <div className="rail-b" role="tabpanel" id="rail-panel-files" aria-labelledby="rail-tab-files" hidden={tab !== "files"}>
            {files.length ? (
              <ul className="rows">
                {files.map((item) => (
                  <li className="drive-row" key={`${item.seq}:${item.file.file_id}`}>
                    <button type="button" className="drive-go" aria-label={t("rail.locateMessageOf", { target: item.file.name })} onClick={() => onJump(item.seq)}>
                      <i className="ph ph-file" aria-hidden="true" />
                      <span className="rt"><b>{item.file.name}</b><small>{item.who} · {fmtDue(item.at, team.utc_offset, t)} · {sizeText(item.file.size)}</small></span>
                    </button>
                    <DownloadButton className="act ghost ico" iconOnly label={item.file.name} onError={onError} onDownload={() => downloadUrl(fileUrl(team.team_id, item.file.file_id), item.file.name)} />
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
                  const who = senderName(team, msg.sender || {}, t) || t("common.system");
                  const due = fmtDue(msg.created_at, team.utc_offset, t);
                  return (
                    <li key={msg.seq}>
                      <button type="button" className="drive-row" aria-label={t("rail.locateMessageOf", { target: `${who} · ${due}` })} onClick={() => onJump(msg.seq)}>
                        <span className="rt">
                          <b><Mark text={clip(preview(msg, self, t), 52)} query={query} /></b>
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
