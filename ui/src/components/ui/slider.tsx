import * as React from "react";
import * as SliderPrimitive from "@radix-ui/react-slider";
import { cn } from "@/lib/utils";

export const Slider = React.forwardRef<
  React.ComponentRef<typeof SliderPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof SliderPrimitive.Root>
>(({ className, ...props }, ref) => (
  <SliderPrimitive.Root
    ref={ref}
    className={cn(
      "relative flex w-full touch-none items-center py-1 select-none",
      className,
    )}
    {...props}
  >
    <SliderPrimitive.Track className="relative h-1 w-full grow overflow-hidden rounded-full bg-[#202430]">
      <SliderPrimitive.Range className="absolute h-full rounded-full bg-[#22d3ee]" />
    </SliderPrimitive.Track>
    <SliderPrimitive.Thumb className="block h-3 w-3 rounded-full border-2 border-[#0b0c10] bg-[#f3f5f8] shadow-[0_1px_4px_rgba(0,0,0,0.55)] outline-none transition-[transform,background-color] duration-150 hover:scale-110 hover:bg-[#22d3ee] focus-visible:ring-2 focus-visible:ring-[#22d3ee]/60 disabled:pointer-events-none disabled:opacity-40" />
  </SliderPrimitive.Root>
));
Slider.displayName = "Slider";
