import * as React from "react";
import { cn } from "@/lib/utils";

export const Input = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement>
>(({ className, ...props }, ref) => (
  <input
    ref={ref}
    className={cn(
      "h-7 w-full rounded-[5px] border border-white/10 bg-[#181b24] px-2 text-[12px] text-[#f3f5f8] placeholder:text-[#6e7787] outline-none transition-[border-color,background-color] duration-150 focus:border-[#22d3ee] focus:bg-[#202430] disabled:opacity-45",
      className,
    )}
    {...props}
  />
));
Input.displayName = "Input";

export const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(({ className, ...props }, ref) => (
  <textarea
    ref={ref}
    className={cn(
      "min-h-[62px] w-full resize-y rounded-[5px] border border-white/10 bg-[#181b24] px-2 py-1.5 text-[12px] leading-[1.45] text-[#f3f5f8] placeholder:text-[#6e7787] outline-none transition-[border-color,background-color] duration-150 focus:border-[#22d3ee] focus:bg-[#202430] disabled:opacity-45",
      className,
    )}
    {...props}
  />
));
Textarea.displayName = "Textarea";
