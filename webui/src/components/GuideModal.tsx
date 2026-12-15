import { useEffect, useState } from "react";
import type { GuideKind } from "../derive";
import { useI18n, type MessageKey } from "../i18n";

export function GuideModal({
  kind,
  onOk,
}: {
  kind: GuideKind | null;
  onOk: (mute: boolean) => void;
}) {
  const { t } = useI18n();
  const [mute, setMute] = useState(false);

  useEffect(() => {
    if (kind) setMute(false);
  }, [kind]);

  const active = kind || "submit";
  const title = t(`guide.${active}Title` as MessageKey);
  const body = t(`guide.${active}Body` as MessageKey);

  return (
    <div className="dlg ask guide-dlg" role="dialog" aria-modal="true" aria-labelledby="guideTitle" aria-describedby="guideText">
      <div className="dlg-h"><h2 id="guideTitle">{title}</h2></div>
      <div className="ask-b">
        <p id="guideText">{body}</p>
        <div className="guide-foot">
          <label className="guide-check" htmlFor="guideMute">
            <input
              type="checkbox"
              id="guideMute"
              checked={mute}
              onChange={(ev) => setMute(ev.target.checked)}
            />
            <span className="guide-box" aria-hidden="true"><i className="ph ph-check" aria-hidden="true" /></span>
            <span id="guideMuteLabel">{t("guide.dontShow")}</span>
          </label>
          <button className="act go" id="guideOk" type="button" onClick={() => onOk(mute)}>
            {t("guide.gotIt")}
          </button>
        </div>
      </div>
    </div>
  );
}
