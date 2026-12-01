"use client";

import type { MouseEvent, ReactNode } from "react";
import { useRouter } from "next/navigation";

/**
 * Table row that opens the order when clicked. The order number inside is a real
 * link, so keyboard, screen reader and open-in-new-tab use work without this.
 */
export function OrderRow({ href, children }: { href: string; children: ReactNode }) {
  const router = useRouter();

  function onClick(e: MouseEvent<HTMLTableRowElement>) {
    const target = e.target as HTMLElement;
    // Clicks in a dialog opened from this row also reach here through React.
    if (!e.currentTarget.contains(target)) return;
    if (target.closest("a, button, input, select, label")) return;
    if (window.getSelection()?.toString()) return; // selecting text, not clicking
    if (e.metaKey || e.ctrlKey) window.open(href, "_blank", "noopener");
    else router.push(href);
  }

  return (
    <tr onClick={onClick} className="cursor-pointer transition-colors hover:bg-muted/40">
      {children}
    </tr>
  );
}
