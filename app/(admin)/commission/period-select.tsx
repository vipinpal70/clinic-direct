"use client";

import { useRouter } from "next/navigation";
import { useTransition } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export function PeriodSelect({ period, periods }: { period: string; periods: string[] }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  return (
    <Select
      value={period}
      disabled={pending}
      onValueChange={(p) => startTransition(() => router.push(`/commission?period=${p}`))}
    >
      <SelectTrigger className="h-8 w-32 text-xs" aria-label="Billing month">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {periods.map((p) => (
          <SelectItem key={p} value={p}>
            {p}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
