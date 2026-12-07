import { useEffect, useRef, useState } from "react";
import { listFs } from "../api";
import { childPath, pathCrumbs } from "../derive";
import { useI18n } from "../i18n";
import type { FsListing } from "../types";
import { Wait } from "../wait";
import { Crumbs } from "./Crumbs";

export function Picker({
  start,
  titleId,
  onBack,
  onClose,
  onHere,
  onError,
}: {
  start: string;
  titleId?: string;
  onBack: () => void;
  onClose: () => void;
  onHere: (path: string) => void;
  onError: (err: unknown) => void;
}) {
  const { t } = useI18n();
  const [listing, setListing] = useState<FsListing | null>(null);
  const [current, setCurrent] = useState(start || "/");
  const [wait, setWait] = useState(true);
  const ticket = useRef(0);
  function load(path: string) {
    const mine = ++ticket.current;
    setCurrent(path || "/");
    setListing(null);
    setWait(true);
    listFs(path).then((data) => {
      if (ticket.current !== mine) return;
      setListing(data);
      setCurrent(data.path || path || "/");
      setWait(false);
    }).catch((err: unknown) => {
      if (ticket.current !== mine) return;
      setWait(false);
      onError(err);
    });
  }
  useEffect(() => { load(start); }, []);
  const dirs = listing?.dirs || [];
  const title = t("picker.chooseDir");
  return (
    <>
      <div className="dlg-h">
        <button className="act line" type="button" onClick={onBack}><i className="ph ph-arrow-left" aria-hidden="true" />{t("common.back")}</button>
        <h2 id={titleId}>{title}</h2>
        <button className="act line" type="button" aria-label={t("common.closeOf", { name: title })} onClick={onClose}><i className="ph ph-x" aria-hidden="true" />{t("common.close")}</button>
      </div>
      <div className="dlg-b" aria-busy={wait || undefined}>
        <Crumbs items={pathCrumbs(current)} onPick={load} />
        {wait ? <Wait on /> : dirs.length ? dirs.map((name) => (
          <button type="button" className="pick-row" key={name} aria-label={t("drive.openDirOf", { name })} onClick={() => load(childPath(current, name))}>
            <i className="ph ph-folder" aria-hidden="true" /><span>{name}</span>
          </button>
        )) : <p className="pick-empty">{t("drive.emptyDir")}</p>}
      </div>
      <div className="dlg-f">
        <span className="pick-cur" role="status">{current}</span>
        <button className="act go" type="button" onClick={() => onHere(current)}><i className="ph ph-check" aria-hidden="true" />{t("picker.selectThisDir")}</button>
      </div>
    </>
  );
}
