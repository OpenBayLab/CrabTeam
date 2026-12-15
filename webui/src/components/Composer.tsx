import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { FILE_LIMIT } from "../api";
import { mentionItems } from "../derive";
import { useI18n } from "../i18n";
import type { Conversation, Team } from "../types";
import { ActIcon, useBusy } from "../wait";

export type ComposerHandle = { hideMentions: () => boolean };

export const Composer = forwardRef<ComposerHandle, {
  hidden: boolean;
  team: Team | null;
  conv: Conversation | null;
  onSend: (text: string, files: File[]) => Promise<void>;
  onError: (err: unknown) => void;
}>(function Composer({ hidden, team, conv, onSend, onError }, ref) {
  const { t } = useI18n();
  const [value, setValue] = useState("");
  const [picked, setPicked] = useState<File[]>([]);
  const [cursor, setCursor] = useState(0);
  const [sel, setSel] = useState(0);
  const [forcedHide, setForcedHide] = useState(false);
  const send = useBusy();
  const box = useRef<HTMLTextAreaElement>(null);
  const cursorWanted = useRef<number | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const openRef = useRef(false);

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
  const items = !hidden && !forcedHide && team && conv?.type === "group" && match ? mentionItems(team, conv, query) : [];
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
      ref={form}
      hidden={hidden}
      onSubmit={(ev) => {
        ev.preventDefault();
        if (send.on || !canSend) return;
        // 保持 textarea 为 readOnly 而非 disabled，避免浏览器在异步发送期间强制剥夺输入焦点。
        send.run(() => onSend(value, picked).then(() => {
          setValue("");
          setPicked([]);
          setForcedHide(true);
        }).catch(onError).finally(() => {
          requestAnimationFrame(() => {
            if (!hidden) box.current?.focus();
          });
        }));
      }}
    >
      <ul id="picked">
        {picked.map((file, index) => (
          <li className="chip" key={`${file.name}:${index}:${file.size}`}>
            {file.name}
            <button className="act" type="button" aria-label={t("composer.removeAttachmentOf", { name: file.name })} onClick={() => setPicked(picked.filter((_, i) => i !== index))}><i className="ph ph-x" aria-hidden="true" />{t("common.remove")}</button>
          </li>
        ))}
      </ul>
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
        aria-busy={send.on || undefined}
        value={value}
        readOnly={send.on}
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
            if (!send.on && canSend) form.current?.requestSubmit();
          }
        }}
      />
      <div className="bar">
        <label className="act ghost">
          <i className="ph ph-paperclip" aria-hidden="true" />{t("composer.attachment")}
          <input
            id="file"
            className="pick"
            type="file"
            multiple
            disabled={send.on}
            onChange={(ev) => {
              const next = [...picked];
              for (const file of ev.target.files || []) {
                if (file.size > FILE_LIMIT) {
                  onError(new Error(t("err.fileTooLarge")));
                  continue;
                }
                next.push(file);
              }
              ev.target.value = "";
              setPicked(next);
            }}
          />
        </label>
        <button
          className="act go"
          id="send"
          type="submit"
          disabled={send.on || !canSend}
          aria-busy={send.on || undefined}
          onMouseDown={(ev) => ev.preventDefault()}
        >
          <ActIcon name="paper-plane-tilt" busy={send.on} />{t("composer.send")}
        </button>
      </div>
    </form>
  );
});
