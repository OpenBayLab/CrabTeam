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
      inner = requestAnimationFrame(() => setOn(true));
    });
    return () => {
      cancelAnimationFrame(outer);
      cancelAnimationFrame(inner);
    };
  }, [open, mounted]);
  return (
    <div id={id} className={`mask${on ? " on" : ""}`} hidden={!mounted} inert={!open}>
      <button type="button" className="mask-hit" aria-label={label} onClick={onBackdrop} />
      {children}
    </div>
  );
}
