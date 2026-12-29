"use client";

import { forwardRef, useId, useState } from "react";
import { cn } from "@/lib/utils/cn";
import { normalizeTotpCode } from "@/lib/auth/internalMfa";

// Código de 6 dígitos en casillas. Es UN solo <input> real (transparente,
// encima de las casillas): así andan el autocompletado del SMS/llavero
// (autocomplete="one-time-code"), pegar el código entero, borrar y el lector
// de pantalla, sin manejar 6 inputs. Las casillas son sólo visuales.
export interface OtpCodeInputProps {
  value: string;
  onChange: (code: string) => void;
  /** Se llama cuando se completan los 6 dígitos. */
  onComplete?: (code: string) => void;
  label?: string;
  autoFocus?: boolean;
  disabled?: boolean;
  invalid?: boolean;
  className?: string;
}

const LENGTH = 6;

export const OtpCodeInput = forwardRef<HTMLInputElement, OtpCodeInputProps>(
  ({ value, onChange, onComplete, label = "Código de 6 dígitos", autoFocus, disabled, invalid, className }, ref) => {
    const id = useId();
    const [focused, setFocused] = useState(false);
    const active = Math.min(value.length, LENGTH - 1);
    return (
      <div className={cn("space-y-2", className)}>
        <label htmlFor={id} className="sr-only">
          {label}
        </label>
        <div className="relative mx-auto w-full max-w-[22rem]">
          <div className="grid grid-cols-6 gap-2 sm:gap-2.5" aria-hidden>
            {Array.from({ length: LENGTH }, (_, i) => {
              const ch = value[i];
              const isActive = focused && i === active && !disabled;
              return (
                <span
                  key={i}
                  className={cn(
                    "relative grid h-14 place-items-center rounded-lg border bg-card font-mono text-2xl font-semibold tabular-nums text-foreground transition-colors sm:h-[3.75rem]",
                    invalid ? "border-danger/70" : isActive ? "border-ring ring-2 ring-ring/40" : "border-border",
                    disabled && "opacity-50",
                  )}
                >
                  {ch ?? (isActive ? <span className="h-6 w-px animate-pulse bg-foreground motion-reduce:animate-none" /> : null)}
                </span>
              );
            })}
          </div>
          <input
            ref={ref}
            id={id}
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            autoComplete="one-time-code"
            autoFocus={autoFocus}
            disabled={disabled}
            maxLength={LENGTH}
            aria-invalid={invalid || undefined}
            value={value}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onChange={(e) => {
              const code = normalizeTotpCode(e.target.value);
              onChange(code);
              if (code.length === LENGTH && code !== value) onComplete?.(code);
            }}
            className="absolute inset-0 h-full w-full cursor-text bg-transparent text-transparent caret-transparent outline-none selection:bg-transparent disabled:cursor-not-allowed"
          />
        </div>
      </div>
    );
  },
);
OtpCodeInput.displayName = "OtpCodeInput";
