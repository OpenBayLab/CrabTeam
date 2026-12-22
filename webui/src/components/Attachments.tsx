import { useEffect, useRef } from "react";
import { fileIcon, sizeText } from "../derive";
import { useI18n } from "../i18n";

export type Attachment = {
  file: File;
  id?: string;
  status: "ready" | "pending" | "sending" | "checking" | "failed" | "done";
  received: number;
  rate: number;
};

export function Attachments({ items, locked, retry, remove }: {
  items: Attachment[];
  locked: boolean;
  retry: () => void;
  remove: (index: number) => void;
}) {
  const { t } = useI18n();
  const list = useRef<HTMLUListElement>(null);
  const active = items.findIndex(item => item.status === "sending" || item.status === "failed");
  useEffect(() => {
    if (active >= 0) list.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active]);
  return (
    <ul id="picked" ref={list}>
      {items.map(({file, status, received, rate}, i) => {
        const sending = status === "sending";
        const percent = Math.min(99, Math.floor(100 * received / Math.max(file.size, 1)));
        const glyph = status === "done" ? "check-circle" : status === "failed" ? "warning-circle" : fileIcon(file.name);
        return (
          <li className={`transfer ${status}`} key={`${i}:${file.name}`}>
            <i className={`ph ph-${glyph}`} aria-hidden="true" />
            <div className="transfer-body">
              <div className="transfer-head">
                <b data-tip={file.name}>{file.name}</b>
                {sending ? <strong>{percent}%</strong> : null}
              </div>
              {sending ? <progress max={100} value={percent} aria-label={file.name} /> : null}
              <div className="transfer-info">
                <span>{sending ? sizeText(received) + " / " : ""}{sizeText(file.size)}</span>
                {status === "sending" ? <span>{sizeText(rate)}/s</span> : status !== "ready" ?
                  <span className="transfer-state">{t(`upload.${status}`)}</span> : null}
              </div>
            </div>
            {status === "failed" ? (
              <button type="button" className="transfer-retry" aria-label={t("common.actionOf", { action: t("common.retry"), name: file.name })} onClick={retry}>
                <i className="ph ph-arrow-clockwise" aria-hidden="true" />{t("common.retry")}
              </button>
            ) : null}
            {!locked ? (
              <button className="act ghost ico" type="button" aria-label={t("composer.removeAttachmentOf", { name: file.name })}
                data-tip={t("common.remove")} onClick={() => remove(i)}><i className="ph ph-x" aria-hidden="true" /></button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
