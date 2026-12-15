import { useLayoutEffect, useRef, type ReactNode } from "react";

function placeThumb(el: HTMLElement, instant: boolean) {
  const thumb = el.querySelector<HTMLElement>(".liq-thumb");
  const btn = el.querySelector<HTMLElement>("button.on");
  if (!thumb || !btn) return;
  const x = btn.offsetLeft;
  const w = btn.offsetWidth;
  const h = btn.offsetHeight;
  thumb.style.height = `${h}px`;
  if (instant) {
    thumb.getAnimations().forEach((anim) => anim.cancel());
    thumb.style.transform = `translateX(${x}px)`;
    thumb.style.width = `${w}px`;
    return;
  }
  const cur = getComputedStyle(thumb);
  const fromX = cur.transform && cur.transform !== "none" ? new DOMMatrix(cur.transform).m41 || 0 : 0;
  const fromW = parseFloat(cur.width) || w;
  if (Math.abs(fromX - x) < 1 && Math.abs(fromW - w) < 1) return;
  thumb.getAnimations().forEach((anim) => anim.cancel());
  const right = x >= fromX;
  const span = right ? x + w - fromX : fromX + fromW - x;
  const hold = right ? fromX : x;
  thumb.animate(
    [
      { transform: `translateX(${fromX}px) scaleY(1)`, width: `${fromW}px` },
      { transform: `translateX(${hold}px) scaleY(0.86)`, width: `${span}px`, offset: 0.36 },
      { transform: `translateX(${x}px) scaleY(1)`, width: `${w}px` },
    ],
    { duration: 540, easing: "cubic-bezier(0.22, 1.18, 0.36, 1)", fill: "forwards" },
  );
}

export function Liquid({
  id,
  seg,
  className,
  label,
  instantKey,
  children,
}: {
  id?: string;
  seg?: boolean;
  className?: string;
  label: string;
  instantKey: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLElement | null>(null);
  const setRef = useRef((node: HTMLElement | null) => {
    ref.current = node;
  }).current;
  const seenKey = useRef<string | null>(null);
  const laid = useRef(false);
  const target = useRef("");
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const btn = el.querySelector<HTMLElement>("button.on");
    if (!btn?.offsetWidth) {
      laid.current = false;
      target.current = "";
      return;
    }
    const sig = `${instantKey}:${btn.offsetLeft}:${btn.offsetWidth}`;
    if (target.current === sig) return;
    placeThumb(el, !laid.current || seenKey.current !== instantKey);
    laid.current = true;
    seenKey.current = instantKey;
    target.current = sig;
  });
  const thumb = <i className="liq-thumb" aria-hidden="true" />;
  if (seg) {
    return (
      <span ref={setRef} id={id} className={`liq ${className || "seg"}`} role="group" aria-label={label}>
        {thumb}
        {children}
      </span>
    );
  }
  return (
    <nav ref={setRef} id={id} className={`liq ${className || "peer-tabs"}`} aria-label={label}>
      {thumb}
      {children}
    </nav>
  );
}
