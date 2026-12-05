import { el } from "../dom";
import { getOverlayRoot } from "./overlay";

export function showToast(text: string, kind: "info" | "error" = "info"): void {
  const root = getOverlayRoot();
  let toastRoot = root.querySelector<HTMLElement>(".toast-root");
  if (!toastRoot) {
    toastRoot = el("div", "toast-root");
    root.append(toastRoot);
  }

  // Persistent live region: toasts are announced without moving focus.
  toastRoot.setAttribute("role", "status");
  toastRoot.setAttribute("aria-live", "polite");
  toastRoot.setAttribute("aria-atomic", "true");

  const toast = el("div", kind === "error" ? "toast toast-error" : "toast", text);
  toastRoot.append(toast);

  setTimeout(() => {
    if (toast.isConnected) {
      toast.remove();
    }
  }, 3_500);
}
