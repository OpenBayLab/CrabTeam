import { useEffect, useState, type ReactNode } from "react";

export function Mask({
  open,
  id,
  label,
  onBackdrop,
  children,
}: {
  open: boolean;
  id: string;
  label: string;
  onBackdrop: () => void;
  children: ReactNode;
}) {
  const [mounted, setMounted] = useState(open);
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!open) {
      setOn(false);
      const timer = window.setTimeout(() => setMounted(false), 480);
      return () => window.clearTimeout(timer);
    }
    setMounted(true);
  }, [open]);
  useEffect(() => {
    if (!open || !mounted) return;
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => {
        setOn(true);
        const root = document.getElementById(id);
        const field = root?.querySelector<HTMLInputElement>("#teamName, #projectName, #joinUrlInput, #invName, #pickQuery");
        (field ?? root?.querySelector<HTMLButtonElement>("#confirmNo, #guideOk"))?.focus({ preventScroll: true });
        if (field?.id === "teamName") field.select();
      });
    });
    return () => {
      cancelAnimationFrame(outer);
      cancelAnimationFrame(inner);
    };
  }, [open, mounted, id]);
  return (
    <div id={id} className={`mask${on ? " on" : ""}`} hidden={!mounted} inert={!open}>
      <button type="button" className="mask-hit" aria-label={label} onClick={onBackdrop} />
      {children}
    </div>
  );
}
