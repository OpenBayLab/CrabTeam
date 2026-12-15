import { useEffect, useRef } from "react";

function resolveTipTarget(ev: PointerEvent): Element | null {
  if (ev.target instanceof Element) {
    const direct = ev.target.closest("[data-tip]");
    if (direct && direct.getAttribute("data-tip") && !direct.closest("[hidden], [inert]")) return direct;
  }
  // 禁用态 button 不触发自身指针事件，需校验事件目标确为该按钮的祖先容器（排除顶层弹窗遮挡）后再做坐标命中检测。
  for (const btn of document.querySelectorAll<HTMLButtonElement>("button:disabled[data-tip]")) {
    if (btn.hidden || btn.closest("[hidden], [inert]")) continue;
    if (!(ev.target instanceof Node) || (!ev.target.contains(btn) && !btn.contains(ev.target))) continue;
    const r = btn.getBoundingClientRect();
    if (r.width > 0 && ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom) {
      return btn;
    }
  }
  return null;
}

export function Tooltip() {
  const tipRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let tipAnchor: Element | null = null;
    let tipTimer = 0;
    let pointer: { x: number; y: number } | null = null;

    const hideTip = () => {
      window.clearTimeout(tipTimer);
      tipTimer = 0;
      tipAnchor = null;
      const tip = tipRef.current;
      if (!tip || tip.hidden) return;
      tip.classList.remove("on");
      tip.hidden = true;
    };

    const positionTip = (tip: HTMLDivElement, anchor: Element) => {
      tip.style.left = "0px";
      tip.style.top = "0px";
      // 入场动画初始态带 scale(0.96)，须用未受变换缩放影响的 scrollWidth/offsetHeight 计算贴边防裁切坐标。
      const tw = Math.ceil(tip.scrollWidth) + 1;
      const th = Math.ceil(tip.offsetHeight) + 1;
      let x: number;
      let y: number;
      if (anchor.hasAttribute("data-tip-cursor") && pointer) {
        x = Math.max(8, Math.min(window.innerWidth - tw - 8, pointer.x - tw / 2));
        const above = pointer.y - th - 14;
        y = above >= 8 ? above : Math.min(window.innerHeight - th - 8, pointer.y + 14);
      } else {
        const ar = anchor.getBoundingClientRect();
        x = Math.max(8, Math.min(window.innerWidth - tw - 8, ar.left + ar.width / 2 - tw / 2));
        const below = ar.bottom + 7;
        y = below + th <= window.innerHeight - 8 ? below : Math.max(8, ar.top - th - 7);
      }
      tip.style.left = `${Math.floor(x)}px`;
      tip.style.top = `${Math.floor(y)}px`;
    };

    const showTipFor = (anchor: Element) => {
      const tip = tipRef.current;
      const label = anchor.getAttribute("data-tip")?.trim() || "";
      if (!tip || !anchor.isConnected || !label || anchor.closest("[hidden], [inert]")) {
        hideTip();
        return;
      }
      tip.textContent = label;
      tip.hidden = false;
      positionTip(tip, anchor);
      requestAnimationFrame(() => tip.classList.add("on"));
    };

    const onMove = (ev: PointerEvent) => {
      if (document.body.classList.contains("is-resizing")) return;
      pointer = { x: ev.clientX, y: ev.clientY };
      const next = resolveTipTarget(ev);
      if (next === tipAnchor) {
        const tip = tipRef.current;
        if (next && next.hasAttribute("data-tip-cursor") && tip && !tip.hidden) {
          positionTip(tip, next);
        }
        return;
      }
      window.clearTimeout(tipTimer);
      tipTimer = 0;
      if (!next) {
        hideTip();
        return;
      }
      const warm = Boolean(tipRef.current && !tipRef.current.hidden);
      tipAnchor = next;
      if (warm) showTipFor(next);
      else tipTimer = window.setTimeout(() => showTipFor(next), 110);
    };

    const onScroll = (ev: Event) => {
      if (tipAnchor && (ev.target === document || (ev.target instanceof Node && ev.target.contains(tipAnchor)))) {
        hideTip();
      }
    };

    document.addEventListener("pointermove", onMove);
    document.documentElement.addEventListener("pointerleave", hideTip);
    document.addEventListener("pointerdown", hideTip, true);
    document.addEventListener("keydown", hideTip, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", hideTip);

    return () => {
      window.clearTimeout(tipTimer);
      document.removeEventListener("pointermove", onMove);
      document.documentElement.removeEventListener("pointerleave", hideTip);
      document.removeEventListener("pointerdown", hideTip, true);
      document.removeEventListener("keydown", hideTip, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", hideTip);
    };
  }, []);

  return <div ref={tipRef} id="tip" className="tip" role="tooltip" aria-hidden="true" hidden />;
}
