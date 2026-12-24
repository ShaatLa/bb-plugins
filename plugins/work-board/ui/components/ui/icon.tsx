import type { ReactNode } from "react";
import {
  experimental_Icon as BbIcon,
  type ExperimentalIconProps,
} from "@get-bb/plugin-sdk/app";

export type IconName = string;
export type IconProps = ExperimentalIconProps;
const drawn: Record<string, ReactNode> = {
  ArrowReloadHorizontal: <><path d="M20.5 5.5H9.5C5.787 5.5 3 8.185 3 12" /><path d="M3.5 18.5H14.5C18.213 18.5 21 15.815 21 12" /><path d="M18.5 3S21 4.841 21 5.5 18.5 8 18.5 8" /><path d="M5.5 16S3 17.841 3 18.5 5.5 21 5.5 21" /></>,
  User: <><circle cx="12" cy="7" r="4" /><path d="M5 21v-2a7 7 0 0 1 14 0v2" /></>,
  Archive: <><rect x="3" y="3" width="18" height="4" rx="1" /><path d="M5 7v14h14V7M10 12h4" /></>,
  // A padlock without a keyhole.
  PlainLock: <><rect x="5" y="11" width="14" height="9.5" rx="2" /><path d="M8 11V7.5a4 4 0 0 1 8 0V11" /></>,
  Layers: <path d="M12 3l9 5-9 5-9-5zM3 13l9 5 9-5" />,
};

export function Icon({ name, fallback, ...props }: IconProps) {
  if (name in drawn) {
    return (
      <svg
        aria-hidden="true"
        {...props}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {drawn[name]}
      </svg>
    );
  }
  return <BbIcon name={name} fallback={fallback} {...props} />;
}
