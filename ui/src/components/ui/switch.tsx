import * as React from "react";
import * as SwitchPrimitive from "@radix-ui/react-switch";
import { cn } from "@/lib/utils";

export const Switch = React.forwardRef<
  React.ComponentRef<typeof SwitchPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof SwitchPrimitive.Root>
>(({ className, ...props }, ref) => (
  <SwitchPrimitive.Root
    ref={ref}
    className={cn(
      "peer inline-flex h-4 w-7 shrink-0 items-center rounded-full border border-white/15 bg-[#202430] p-0.5 outline-none transition-[background-color,border-color] duration-150 focus-visible:ring-2 focus-visible:ring-[#22d3ee]/50 data-[state=checked]:border-[#22d3ee] data-[state=checked]:bg-[#22d3ee] disabled:opacity-45",
      className,
    )}
    {...props}
  >
    <SwitchPrimitive.Thumb
      className="pointer-events-none block h-3 w-3 rounded-full bg-[#f3f5f8] shadow-sm transition-transform duration-150 data-[state=checked]:translate-x-3 data-[state=checked]:bg-[#041318]"
    />
  </SwitchPrimitive.Root>
));
Switch.displayName = "Switch";
