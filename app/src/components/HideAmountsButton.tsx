import { EyeIcon, EyeOffIcon } from "lucide-react";
import { setAmountsHidden, useAmountsHidden } from "../lib/privacy";

/** The eye next to a big number: hides or shows every amount in the app. */
export function HideAmountsButton({ className = "text-muted hover:text-ink" }: { className?: string }) {
  const hidden = useAmountsHidden();
  const Icon = hidden ? EyeOffIcon : EyeIcon;
  return (
    <button
      type="button"
      onClick={() => setAmountsHidden(!hidden)}
      aria-pressed={hidden}
      aria-label={hidden ? "Show amounts" : "Hide amounts"}
      className={`-m-1.5 flex h-8 w-8 items-center justify-center rounded-full transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current ${className}`}
    >
      <Icon className="h-[18px] w-[18px]" aria-hidden="true" />
    </button>
  );
}
