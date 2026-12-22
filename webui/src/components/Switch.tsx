import { useLayoutEffect, useRef } from "react";

function runSwitchAnim(swEl: HTMLElement | null, on: boolean, prevOn: boolean) {
  const knob = swEl?.querySelector<HTMLElement>(".sw-knob");
  if (!swEl || !knob || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const trackW = swEl.clientWidth || (swEl.classList.contains("sw-sm") ? 34 : 44);
  const knobW = knob.offsetHeight || (swEl.classList.contains("sw-sm") ? 14 : 18);
  const pad = Math.round((swEl.clientHeight - knobW) / 2) || 3;
  const minX = pad;
  const maxX = Math.max(minX, trackW - pad - knobW);
  const toX = on ? maxX : minX;
  const running = knob.getAnimations();
  let fromX = prevOn ? maxX : minX;
  let fromW = knobW;
  if (running.length > 0) {
    const cur = getComputedStyle(knob);
    if (cur.transform && cur.transform !== "none") {
      fromX = new DOMMatrix(cur.transform).m41 || fromX;
    }
    fromW = parseFloat(cur.width) || knobW;
    running.forEach((anim) => anim.cancel());
  }
  if (Math.abs(fromX - toX) < 1 && Math.abs(fromW - knobW) < 1) return;
  const right = toX >= fromX;
  const travel = maxX - minX;
  const stretch = Math.round(knobW + travel * 0.55);
  const hold = right ? fromX + Math.round(travel * 0.12) : toX + Math.round(travel * 0.33);
  knob.animate(
    [
      { transform: `translateX(${fromX}px) scaleY(1)`, width: `${fromW}px` },
      { transform: `translateX(${hold}px) scaleY(0.86)`, width: `${stretch}px`, offset: 0.36 },
      { transform: `translateX(${toX}px) scaleY(1)`, width: `${knobW}px` },
    ],
    { duration: 480, easing: "cubic-bezier(0.22, 1.18, 0.36, 1)" },
  );
}

export function Switch({
  on,
  small,
  decorative,
  disabled,
  busy,
  label,
  tip,
  onToggle,
}: {
  on: boolean;
  small?: boolean;
  decorative?: boolean;
  disabled?: boolean;
  busy?: boolean;
  label?: string;
  tip?: string;
  onToggle?: () => void;
}) {
  const ref = useRef<HTMLElement | null>(null);
  const prevRef = useRef(on);

  useLayoutEffect(() => {
    const prev = prevRef.current;
    if (prev !== on) {
      prevRef.current = on;
      runSwitchAnim(ref.current, on, prev);
    }
  }, [on]);

  const cls = `sw${small ? " sw-sm" : ""}${on ? " on" : ""}`;
  if (decorative) {
    return (
      <span
        ref={(node) => { ref.current = node; }}
        className={cls}
        aria-hidden="true"
      >
        <i className="sw-knob" aria-hidden="true" />
      </span>
    );
  }

  return (
    <button
      ref={(node) => { ref.current = node; }}
      type="button"
      className={cls}
      aria-label={label}
      data-tip={tip}
      aria-pressed={on}
      aria-busy={busy || undefined}
      disabled={disabled}
      onClick={onToggle}
    >
      <i className="sw-knob" aria-hidden="true" />
    </button>
  );
}
