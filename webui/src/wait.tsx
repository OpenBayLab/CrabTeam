import { useEffect, useRef, useState } from "react";

export function useDelayed(on: boolean, ms = 100): boolean {
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (!on) {
      setShow(false);
      return;
    }
    const id = window.setTimeout(() => setShow(true), ms);
    return () => window.clearTimeout(id);
  }, [on, ms]);
  return show;
}

export function useBusy() {
  const [on, setOn] = useState(false);
  const lock = useRef(false);
  function run(job: () => Promise<unknown> | unknown) {
    if (lock.current) return;
    lock.current = true;
    setOn(true);
    Promise.resolve().then(job).finally(() => {
      lock.current = false;
      setOn(false);
    });
  }
  return { on, run };
}

export function ActIcon({ name, busy = false }: { name: string; busy?: boolean }) {
  const spin = useDelayed(busy);
  return <i className={`ph ph-${spin ? "circle-notch spin" : name}`} aria-hidden="true" />;
}

export function Spin({ on }: { on: boolean }) {
  const show = useDelayed(on);
  if (!show) return null;
  return <i className="ph ph-circle-notch spin" aria-hidden="true" />;
}

export function Wait({ on }: { on: boolean }) {
  const show = useDelayed(on);
  if (!show) return null;
  return (
    <div className="wait">
      <i className="ph ph-circle-notch spin" aria-hidden="true" />
    </div>
  );
}
