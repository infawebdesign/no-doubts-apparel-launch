import { useSyncExternalStore } from "react";
import { start, end, onSale, unitPrice } from "@/lib/sale";
import { formatPrice } from "@/lib/products";

function subscribe(update: () => void) {
  let timer: ReturnType<typeof setTimeout>;
  function check() {
    clearTimeout(timer);
    update();
    const now = Date.now();
    if (now < end) timer = setTimeout(check, Math.min(86400000, (now < start ? start : end) - now));
  }
  check();
  window.addEventListener("focus", check);
  return () => {
    clearTimeout(timer);
    window.removeEventListener("focus", check);
  };
}
export const useSale = () => useSyncExternalStore(subscribe, onSale, () => false);
export function Price({ amount, quantity = 1 }: { amount: number; quantity?: number }) {
  const active = useSale();
  const regular = formatPrice(amount * quantity);
  if (!active) return <>{regular}</>;
  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-2">
      <del className="opacity-65">{regular}</del>
      <strong>{formatPrice(unitPrice(amount, active) * quantity)}</strong>
    </span>
  );
}
