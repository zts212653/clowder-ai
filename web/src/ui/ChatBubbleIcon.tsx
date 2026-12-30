import type { SVGProps } from "react";

export interface ChatBubbleIconProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  size?: number | string;
  strokeWidth?: number | string;
}

/**
 * Soft WeChat-proportioned horizontal oval chat bubble on the 24×24 Lucide grid.
 * Replaces sharp-tailed MessageSquare / legacy MessageCircle across navigation and chat surfaces.
 */
export function ChatBubbleIcon({
  size = 24,
  strokeWidth = 2,
  className,
  ...rest
}: ChatBubbleIconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      {...rest}
    >
      <path d="M3.7 14.86A9.4 7.8 0 1 1 9.73 18.77Q8.48 18.43 7.42 18.79L6.14 19.22Q4.7 19.7 4.58 18.21L4.48 16.88Q4.4 15.78 3.7 14.86Z" />
    </svg>
  );
}
