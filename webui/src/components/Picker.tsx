import { useEffect, useRef, useState } from "react";
import { listFs } from "../api";
import { childPath, pathCrumbs } from "../derive";
import { useI18n } from "../i18n";
import type { FsListing } from "../types";
import { Wait } from "../wait";
import { Crumbs } from "./Crumbs";

export function Picker({
  start,
  onBack,
  onHere,
  onError,
}: {
  start: string;
  onBack: () => void;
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
    <div className="tab-pad" id="inlinePicker" role="region" aria-label={title} aria-busy={wait || undefined}>
      <div className="inline-picker-bar">
        <div className="inline-picker-head">
          <button className="act ghost" type="button" onClick={onBack}>
            <i className="ph ph-arrow-left" aria-hidden="true" />
            {t("common.back")}
          </button>
          <h2>{title}</h2>
        </div>
      </div>
      <Crumbs items={pathCrumbs(current)} onPick={load} />
      {wait ? <Wait on /> : dirs.length ? dirs.map((name) => (
        <button type="button" className="pick-row" key={name} aria-label={t("drive.openDirOf", { name })} onClick={() => load(childPath(current, name))}>
          <i className="ph ph-folder" aria-hidden="true" />
          <span>{name}</span>
        </button>
      )) : <p className="pick-empty">{t("drive.emptyDir")}</p>}
      <div className="inline-picker-foot">
        <span className="pick-cur" role="status">{current}</span>
        <button className="act go" type="button" onClick={() => onHere(current)}>{t("picker.selectThisDir")}</button>
      </div>
    </div>
  );
}
