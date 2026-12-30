// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useFormStatus } from "react-dom";
import { clsx } from "clsx";
import { Loader2 } from "lucide-react";
import { Icon } from "./ui/Icon";
import { useDialogBusy } from "./ui/dialog-busy";

export function SubmitButton({
  children,
  className,
  disabled,
  ariaLabel,
}: {
  children: React.ReactNode;
  className?: string;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  const { pending } = useFormStatus();
  useDialogBusy(pending);
  return (
    <button
      type="submit"
      disabled={pending || disabled}
      aria-busy={pending || undefined}
      aria-label={ariaLabel}
      className={clsx(className)}
    >
      {pending && <Icon icon={Loader2} className="animate-spin" />}
      {children}
    </button>
  );
}
