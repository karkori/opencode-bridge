import { el } from "../dom";
import { getOverlayRoot } from "./overlay";

export function showToast(text: string, kind: "info" | "error" = "info"): void {
  const root = getOverlayRoot();
  let toastRoot = root.querySelector(".toast-root");
  if (!toastRoot) {
    toastRoot = el("div", "toast-root");
    root.append(toastRoot);
  }

  const toast = el("div", kind === "error" ? "toast toast-error" : "toast", text);
  toastRoot.append(toast);

  setTimeout(() => {
    if (toast.isConnected) {
      toast.remove();
    }
  }, 3_500);
}
