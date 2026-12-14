import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

export const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[5px] border border-transparent font-medium outline-none transition-[background-color,border-color,color,transform] duration-150 focus-visible:ring-2 focus-visible:ring-[#22d3ee]/50 disabled:pointer-events-none disabled:opacity-40 active:scale-[0.98]",
  {
    variants: {
      variant: {
        default:
          "bg-[#181b24] text-[#f3f5f8] border-white/10 hover:bg-[#262b3a]",
        primary:
          "bg-[#22d3ee] text-[#041318] font-semibold hover:bg-[#38e0fa]",
        secondary:
          "bg-[#181b24] text-[#f3f5f8] border-white/15 hover:bg-[#262b3a]",
        ghost:
          "bg-transparent text-[#a1aab8] hover:bg-[#202430] hover:text-[#f3f5f8]",
        destructive:
          "bg-[#f43f5e]/15 text-[#fda4af] border-[#f43f5e]/35 hover:bg-[#f43f5e]/25",
        outline:
          "bg-transparent text-[#f3f5f8] border-white/15 hover:bg-[#202430]",
      },
      size: {
        xs: "h-6 px-2 text-[11px]",
        sm: "h-7 px-2.5 text-[12px]",
        md: "h-8 px-3 text-[12px]",
        icon: "h-7 w-7 p-0",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "md",
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, type = "button", ...props }, ref) => (
    <button
      ref={ref}
      type={type}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  ),
);
Button.displayName = "Button";
