import { forwardRef, useEffect, useImperativeHandle, useReducer, useRef, useState } from "react";
import { uploadFile } from "../api";
import { Attachments, type Attachment } from "./Attachments";
import { mentionItems } from "../derive";
import { useI18n } from "../i18n";
import type { Conversation, Project } from "../types";
import { ActIcon } from "../wait";

type Draft = {
  text: string;
  files: Attachment[];
  controller?: AbortController;
  posting?: boolean;
};

export type ComposerHandle = { hideMentions: () => boolean };

export const Composer = forwardRef<ComposerHandle, {
  hidden: boolean;
  project: Project | null;
  conv: Conversation | null;
  onSend: (tid: string, cid: string, text: string, fileIds: string[]) => Promise<void>;
  onError: (err: unknown) => void;
}>(function Composer({ hidden, project, conv, onSend, onError }, ref) {
  const { t } = useI18n();
  const drafts = useRef(new Map<string, Draft>());
  const [, redraw] = useReducer(n => n + 1, 0);
  const key = JSON.stringify([project?.projectKey, project?.self_user_id, conv?.conversationKey]);
  const draft: Draft = drafts.current.get(key) ?? { text: "", files: [] };
  const value = draft.text;
  const picked = draft.files;
  const sending = !!draft.controller;
  const locked = sending || !!draft.posting || picked.some(f => f.status === "failed");
  const limit = project?.max_upload_mb;
  function update() {
    if (!draft.text && !draft.files.length) drafts.current.delete(key);
    else drafts.current.set(key, draft);
    redraw();
  }
  function setValue(text: string) {
    draft.text = text;
    update();
  }
  function cancel() {
    draft.controller?.abort();
    draft.controller = undefined;
    for (const item of picked) {
      if (!item.id) item.status = "ready";
    }
    update();
  }
  const [cursor, setCursor] = useState(0);
  const [sel, setSel] = useState(0);
  const [forcedHide, setForcedHide] = useState(false);
  const [sentKey, setSentKey] = useState("");
  const sent = sentKey === key && !hidden;
  const box = useRef<HTMLTextAreaElement>(null);
  const cursorWanted = useRef<number | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const openRef = useRef(false);
  const currentKey = useRef("");
  currentKey.current = hidden ? "" : key;

  useEffect(() => {
    setSentKey("");
  }, [key, hidden]);

  useEffect(() => {
    const all = drafts.current;
    return () => all.forEach(item => item.controller?.abort());
  }, []);

  async function submit() {
    if (!project || !conv || draft.controller || draft.posting || !canSend) return;
    const controller = new AbortController();
    draft.controller = controller;
    for (const item of picked) if (!item.id) item.status = "pending";
    update();
    const { signal } = controller;
    try {
      const ids: string[] = [];
      for (const item of picked) {
        if (!item.id) {
          item.status = "sending";
          item.received = item.rate = 0;
          const start = performance.now();
          update();
          try {
            item.id = await uploadFile(project.projectKey, conv.conversationKey, item.file, signal, bytes => {
              if (signal.aborted) return;
              item.received = bytes;
              item.rate = bytes * 1000 / Math.max(performance.now() - start, 1);
              if (bytes === item.file.size) item.status = "checking";
              update();
            });
          } catch (err) {
            if (!signal.aborted) item.status = "failed";
            throw err;
          }
          if (signal.aborted) return;
          item.status = "done";
        }
        ids.push(item.id);
      }
      draft.posting = true;
      update();
      await onSend(project.projectKey, conv.conversationKey, value, ids);
      draft.text = "";
      draft.files = [];
      if (key === currentKey.current) {
        setForcedHide(true);
        if (!matchMedia("(prefers-reduced-motion: reduce)").matches) setSentKey(key);
      }
    } catch (err) {
      if (!signal.aborted && key === currentKey.current) onError(err);
    } finally {
      if (!signal.aborted) {
        draft.posting = false;
        draft.controller = undefined;
        update();
        requestAnimationFrame(() => {
          if (key === currentKey.current) box.current?.focus();
        });
      }
    }
  }

  useImperativeHandle(ref, () => ({
    hideMentions: () => {
      if (!openRef.current) return false;
      openRef.current = false;
      setForcedHide(true);
      return true;
    },
  }), []);

  useEffect(() => {
    if (cursorWanted.current == null || !box.current) return;
    const next = cursorWanted.current;
    cursorWanted.current = null;
    box.current.focus();
    box.current.setSelectionRange(next, next);
    setCursor(next);
  }, [value]);

  const match = /@([^\s@]*)$/.exec(value.slice(0, cursor));
  const query = match?.[1] ?? "";
  const queryRef = useRef<string | null>(null);
  if (queryRef.current !== query) {
    queryRef.current = query;
    if (sel !== 0) setSel(0);
  }
  const items = !hidden && !forcedHide && project && conv?.type === "group" && match ? mentionItems(project, conv, query) : [];
  openRef.current = items.length > 0;
  const current = items.length ? Math.max(0, Math.min(sel, items.length - 1)) : 0;
  const canSend = !!(value.trim() || picked.length);

  function insert(item: { insert: string }) {
    const pos = box.current?.selectionStart ?? cursor;
    const head = value.slice(0, pos).replace(/@([^\s@]*)$/, `@${item.insert} `);
    cursorWanted.current = head.length;
    setValue(head + value.slice(pos));
    setForcedHide(true);
  }

  return (
    <form
      id="composer"
      className={sent ? "sent" : undefined}
      onAnimationEnd={ev => {
        if (ev.animationName === "composer-press") setSentKey("");
      }}
      ref={form}
      hidden={hidden}
      onSubmit={(ev) => {
        ev.preventDefault();
        if (!locked) void submit();
      }}
    >
      <Attachments items={picked} locked={locked} retry={() => void submit()} remove={i => {
        picked.splice(i, 1);
        update();
      }} />
      <div id="mentionPop" role="listbox" aria-label={t("composer.mentions")} hidden={!items.length}>
        {items.map((item, index) => (
          <button
            type="button"
            role="option"
            id={`mention-${index}`}
            key={`${item.id}:${item.label}`}
            className={index === current ? "on" : ""}
            tabIndex={-1}
            aria-selected={index === current}
            aria-label={t("composer.mentionOf", { name: item.label })}
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={() => insert(item)}
          >
            <span>{item.label}</span>
            {item.id === "manager" ? <i className="ai" aria-hidden="true">AI</i> : null}
          </button>
        ))}
      </div>
      <textarea
        id="text"
        ref={box}
        rows={2}
        aria-label={t("composer.inputLabel")}
        aria-autocomplete="list"
        aria-controls="mentionPop"
        aria-activedescendant={items.length ? `mention-${current}` : undefined}
        aria-busy={locked || undefined}
        value={value}
        readOnly={locked}
        placeholder={conv?.type === "group" ? t("composer.placeholderGroup") : t("composer.placeholderDm")}
        onChange={(ev) => {
          setValue(ev.target.value);
          setCursor(ev.target.selectionStart ?? 0);
          setForcedHide(false);
          setSel(0);
        }}
        onClick={(ev) => setCursor(ev.currentTarget.selectionStart ?? 0)}
        onKeyUp={(ev) => setCursor(ev.currentTarget.selectionStart ?? 0)}
        onKeyDown={(ev) => {
          if (ev.nativeEvent.isComposing || ev.nativeEvent.keyCode === 229) return;
          const open = items.length > 0;
          if (open && ev.key === "ArrowDown") {
            ev.preventDefault();
            setSel(Math.min(items.length - 1, current + 1));
            return;
          }
          if (open && ev.key === "ArrowUp") {
            ev.preventDefault();
            setSel(Math.max(0, current - 1));
            return;
          }
          if (open && ev.key === "Enter") {
            ev.preventDefault();
            insert(items[current]);
            return;
          }
          if (open && ev.key === "Escape") {
            ev.stopPropagation();
            openRef.current = false;
            setForcedHide(true);
            return;
          }
          if (ev.key === "Enter" && !ev.shiftKey) {
            ev.preventDefault();
            if (!locked && canSend) form.current?.requestSubmit();
          }
        }}
      />
      <div className="bar">
        <label className={locked ? "act ghost muted" : "act ghost"} data-tip={limit ? t("upload.limit", { mb: limit }) : undefined}>
          <i className="ph ph-paperclip" aria-hidden="true" />{t("composer.attachment")}
          <input
            id="file"
            className="pick"
            type="file"
            multiple
            disabled={locked}
            onChange={(ev) => {
              for (const file of ev.target.files || []) {
                if (limit && file.size > limit * 1024 * 1024) {
                  onError(new Error(t("err.fileTooLarge", { name: file.name, mb: limit })));
                  continue;
                }
                picked.push({ file, status: "ready", received: 0, rate: 0 });
              }
              ev.target.value = "";
              update();
            }}
          />
        </label>
        {locked && !draft.posting ? (
          <button key="cancel-upload" className="act line" type="button" onClick={cancel}>{t("composer.cancelSend")}</button>
        ) : (
        <button
          key="send"
          className={sent ? "act go fly" : "act go"}
          id="send"
          type="submit"
          disabled={locked || !canSend}
          aria-busy={locked || undefined}
          onMouseDown={(ev) => ev.preventDefault()}
        >
          <ActIcon name="paper-plane-tilt" busy={locked} />{t("composer.send")}
        </button>
        )}
      </div>
    </form>
  );
});
