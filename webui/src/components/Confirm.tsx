import { useI18n } from "../i18n";
import { ActIcon } from "../wait";

export function Confirm({
  text,
  target,
  busy,
  onNo,
  onYes,
}: {
  text: string;
  target?: { name: string; count: number };
  busy: boolean;
  onNo: () => void;
  onYes: () => void;
}) {
  const { t } = useI18n();
  const title = t(target ? "teams.delete" : "common.confirm");
  return (
    <div className="dlg ask" role="dialog" aria-modal="true" aria-labelledby="confirmTitle" aria-describedby={target ? "confirmTarget confirmText" : "confirmText"}>
      <div className="dlg-h"><h2 id="confirmTitle">{title}</h2></div>
      <div className="ask-b">
        {target && <div id="confirmTarget"><i className="ph ph-users-three" aria-hidden="true" /><b>{target.name}</b>
          <span>{t(target.count === 1 ? "teams.singleProject" : "teams.projectCount", { n: target.count })}</span>
        </div>}
        <p id="confirmText">{text}</p>
        <div className="ask-acts">
          <button className="act line" id="confirmNo" type="button" aria-label={target ? undefined : t("common.closeOf", { name: title })} disabled={busy} onClick={onNo}>
            {target ? t("common.cancel") : <><i className="ph ph-x" aria-hidden="true" />{t("common.close")}</>}
          </button>
          <button className={`act go${target ? " danger" : ""}`} id="confirmYes" type="button" disabled={busy} aria-busy={busy || undefined} onClick={onYes}>
            {(!target || busy) && <ActIcon name="check" busy={busy} />}{title}
          </button>
        </div>
      </div>
    </div>
  );
}
