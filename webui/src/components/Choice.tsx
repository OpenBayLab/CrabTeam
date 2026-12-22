import type { ComponentProps } from "react";

export function Choice({ type = "checkbox", ...props }: ComponentProps<"input">) {
  return <span className="choice">
    <input type={type} {...props} />
    <span className="choice-mark" aria-hidden="true">{type === "checkbox" && <i className="ph ph-check" aria-hidden="true" />}</span>
  </span>;
}
