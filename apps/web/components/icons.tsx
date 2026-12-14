import type { ReactNode } from "react";

export type IconProps = { size?: number };

/** One family: 16px grid, 1.5px stroke, round caps, drawn in the text colour. */
function Svg({ size = 16, children }: IconProps & { children: ReactNode }) {
  return (
    <svg
      aria-hidden="true"
      className="icon"
      fill="none"
      height={size}
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.5"
      viewBox="0 0 16 16"
      width={size}
    >
      {children}
    </svg>
  );
}

/* Navigation */

export const ProjectsIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M1.75 4.25a1.5 1.5 0 0 1 1.5-1.5h2.5l1.5 1.75h5.5a1.5 1.5 0 0 1 1.5 1.5v5.75a1.5 1.5 0 0 1-1.5 1.5h-9.5a1.5 1.5 0 0 1-1.5-1.5z" />
  </Svg>
);

export const SearchIcon = (props: IconProps) => (
  <Svg {...props}>
    <circle cx="7" cy="7" r="4.75" />
    <path d="m10.5 10.5 3.5 3.5" />
  </Svg>
);

export const WorkIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="m2 4 1.1 1.1L5 3.1M2 11l1.1 1.1L5 10.1M8 4.25h6M8 11.25h6" />
  </Svg>
);

export const ReviewsIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M8 1.75 13.25 3.6v4c0 3-2.1 5.4-5.25 6.65C4.85 13 2.75 10.6 2.75 7.6v-4z" />
    <path d="m5.75 7.9 1.6 1.6 2.9-3.1" />
  </Svg>
);

export const InboxIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M1.75 8.75 3.6 3.6a1.25 1.25 0 0 1 1.2-.85h6.4a1.25 1.25 0 0 1 1.2.85l1.85 5.15V12a1.25 1.25 0 0 1-1.25 1.25H3A1.25 1.25 0 0 1 1.75 12z" />
    <path d="M1.75 8.75H5l1 1.75h4l1-1.75h3.25" />
  </Svg>
);

export const AgentsIcon = (props: IconProps) => (
  <Svg {...props}>
    <rect height="7.5" rx="2" width="11" x="2.5" y="5.5" />
    <path d="M8 5.5V2.75M5.9 8.75v.9M10.1 8.75v.9" />
  </Svg>
);

export const TransferIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M2.25 5.25h11M10.5 2.5l2.75 2.75L10.5 8M13.75 10.75h-11M5.5 8l-2.75 2.75L5.5 13.5" />
  </Svg>
);

export const AccountIcon = (props: IconProps) => (
  <Svg {...props}>
    <circle cx="8" cy="5.25" r="2.75" />
    <path d="M2.75 13.75c.5-2.5 2.6-3.75 5.25-3.75s4.75 1.25 5.25 3.75" />
  </Svg>
);

export const MenuIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M2.25 4.5h11.5M2.25 8h11.5M2.25 11.5h11.5" />
  </Svg>
);

/* Record kinds */

export const QuestionIcon = (props: IconProps) => (
  <Svg {...props}>
    <circle cx="8" cy="8" r="6.25" />
    <path d="M6.2 6.3a1.85 1.85 0 1 1 2.7 1.65c-.6.3-.9.65-.9 1.25M8 11.4v.01" />
  </Svg>
);

/** A dashed ring around "roughly": held to be true, not shown. */
export const AssumptionIcon = (props: IconProps) => (
  <Svg {...props}>
    <circle cx="8" cy="8" r="6.25" strokeDasharray="2.5 2.41" />
    <path d="M5.1 8.7c.9-1.6 1.9-1.6 2.9-.7s2 .9 2.9-.7" />
  </Svg>
);

/** Two steps joined by a path. */
export const MethodIcon = (props: IconProps) => (
  <Svg {...props}>
    <rect height="4.5" rx="1" width="4.5" x="1.75" y="1.75" />
    <rect height="4.5" rx="1" width="4.5" x="9.75" y="9.75" />
    <path d="M6.25 4H10a2 2 0 0 1 2 2v3.75" />
  </Svg>
);

/** A wrench. */
export const ToolIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M13.9 4.6 11.5 7l-2.1-.4L9 4.5l2.4-2.4a3.9 3.9 0 0 0-5.1 5L2.4 11A1.85 1.85 0 0 0 5 13.6l3.9-3.9a3.9 3.9 0 0 0 5-5.1z" />
  </Svg>
);

/** A light bulb. */
export const ProposalIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M5.6 10.6a4.4 4.4 0 1 1 4.8 0v1.15H5.6zM6.4 14.25h3.2" />
  </Svg>
);

/** A flask. */
export const AttemptIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M6 1.75h4M6.75 1.75v4.5l-4 6.4a1.05 1.05 0 0 0 .9 1.6h8.7a1.05 1.05 0 0 0 .9-1.6l-4-6.4v-4.5M4.6 10h6.8" />
  </Svg>
);

/** Plotted observations. */
export const EvidenceIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M2.25 2.25v10a1.5 1.5 0 0 0 1.5 1.5h10M5.25 10.25l2.5-2.75 2 1.5 3.5-4.5" />
  </Svg>
);

/** A rosette. */
export const ResultIcon = (props: IconProps) => (
  <Svg {...props}>
    <circle cx="8" cy="6" r="4.25" />
    <path d="m5.5 9.5-.75 4.75L8 12.5l3.25 1.75-.75-4.75M6.2 6.1l1.25 1.25L9.8 4.9" />
  </Svg>
);

/** Two sides with nothing between them. */
export const GapIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M5 2.75H3.25a1 1 0 0 0-1 1v8.5a1 1 0 0 0 1 1H5M11 2.75h1.75a1 1 0 0 1 1 1v8.5a1 1 0 0 1-1 1H11M8 3v.01M8 6.33v.01M8 9.67v.01M8 13v.01" />
  </Svg>
);

export const ReviewIcon = ReviewsIcon;

/** An eraser. */
export const CorrectionIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M6.2 13.25 2.4 9.45a1.2 1.2 0 0 1 0-1.7l5.3-5.3a1.2 1.2 0 0 1 1.7 0l3.9 3.9a1.2 1.2 0 0 1 0 1.7l-5.2 5.2zM6.2 13.25h7.55M5.1 5.05l5.6 5.6" />
  </Svg>
);

/* Interface */

export const PlusIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M8 3v10M3 8h10" />
  </Svg>
);

export const LinkIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M6.6 9.4a2.9 2.9 0 0 0 4.1 0l2.1-2.1a2.9 2.9 0 0 0-4.1-4.1l-.9.9M9.4 6.6a2.9 2.9 0 0 0-4.1 0L3.2 8.7a2.9 2.9 0 0 0 4.1 4.1l.9-.9" />
  </Svg>
);

export const ExternalIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M9.5 2.5h4v4M13.5 2.5l-6 6M11.5 9.5v2.75a1.25 1.25 0 0 1-1.25 1.25h-6.5a1.25 1.25 0 0 1-1.25-1.25v-6.5A1.25 1.25 0 0 1 3.75 4.5H6.5" />
  </Svg>
);

export const ClockIcon = (props: IconProps) => (
  <Svg {...props}>
    <circle cx="8" cy="8" r="6.25" />
    <path d="M8 4.5V8l2.25 1.5" />
  </Svg>
);

export const UserIcon = AccountIcon;

export const UsersIcon = (props: IconProps) => (
  <Svg {...props}>
    <circle cx="6" cy="5.25" r="2.5" />
    <path d="M1.5 13.5c.4-2.3 2.2-3.5 4.5-3.5s4.1 1.2 4.5 3.5M10.75 2.95a2.5 2.5 0 0 1 0 4.6M12.1 10.3c1.4.5 2.2 1.6 2.4 3.2" />
  </Svg>
);

export const GlobeIcon = (props: IconProps) => (
  <Svg {...props}>
    <circle cx="8" cy="8" r="6.25" />
    <path d="M1.75 8h12.5M8 1.75c1.7 1.7 2.6 3.9 2.6 6.25S9.7 12.55 8 14.25C6.3 12.55 5.4 10.35 5.4 8S6.3 3.45 8 1.75z" />
  </Svg>
);

export const LockIcon = (props: IconProps) => (
  <Svg {...props}>
    <rect height="6.75" rx="1.5" width="10" x="3" y="7" />
    <path d="M5.25 7V4.75a2.75 2.75 0 0 1 5.5 0V7" />
  </Svg>
);

export const PaperclipIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="m13.25 7.4-5.4 5.4A3.2 3.2 0 0 1 3.3 8.25l5.6-5.6a2.15 2.15 0 0 1 3.05 3.05l-5.6 5.55a1.05 1.05 0 0 1-1.5-1.5l5-5" />
  </Svg>
);

export const BookIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M8 4.25c-1.1-1.05-2.8-1.5-6.25-1.5v9.5c3.45 0 5.15.45 6.25 1.5 1.1-1.05 2.8-1.5 6.25-1.5v-9.5c-3.45 0-5.15.45-6.25 1.5zM8 4.25v9.5" />
  </Svg>
);

export const HistoryIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M2.5 5.2A6.1 6.1 0 1 1 1.9 8M2.25 2.25v3.2h3.2M8 4.75V8l2.1 1.4" />
  </Svg>
);

export const CheckIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="m3 8.5 3.25 3.25L13 4.75" />
  </Svg>
);

export const XIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="m4 4 8 8M12 4l-8 8" />
  </Svg>
);

export const AlertIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M7 2.6 1.6 12a1.15 1.15 0 0 0 1 1.75h10.8a1.15 1.15 0 0 0 1-1.75L9 2.6a1.15 1.15 0 0 0-2 0zM8 6.25V9M8 11.4v.01" />
  </Svg>
);

export const InfoIcon = (props: IconProps) => (
  <Svg {...props}>
    <circle cx="8" cy="8" r="6.25" />
    <path d="M8 7.5V11M8 5v.01" />
  </Svg>
);

export const FilterIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M2 2.75h12L9.25 8.4v4.1L6.75 13.75V8.4z" />
  </Svg>
);

export const ChevronRightIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="m6 3.5 4.5 4.5L6 12.5" />
  </Svg>
);

export const ChevronDownIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M3.5 6 8 10.5 12.5 6" />
  </Svg>
);

export const PencilIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M10.9 2.6a1.4 1.4 0 0 1 2 0l.5.5a1.4 1.4 0 0 1 0 2L5.5 13l-3.25.75L3 10.5zM9.5 4 12 6.5" />
  </Svg>
);

export const CopyIcon = (props: IconProps) => (
  <Svg {...props}>
    <rect height="8.25" rx="1.25" width="8.25" x="5.5" y="5.5" />
    <path d="M3.25 10.5a1 1 0 0 1-1-1v-6A1.25 1.25 0 0 1 3.5 2.25h6a1 1 0 0 1 1 1" />
  </Svg>
);

export const DownloadIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M8 2.25V10M4.75 6.75 8 10l3.25-3.25M2.5 13.5h11" />
  </Svg>
);

export const UploadIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M8 10V2.5M4.75 5.75 8 2.5l3.25 3.25M2.5 13.5h11" />
  </Svg>
);

export const ShieldIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M8 1.75 13.25 3.6v4c0 3-2.1 5.4-5.25 6.65C4.85 13 2.75 10.6 2.75 7.6v-4z" />
  </Svg>
);

export const KeyIcon = (props: IconProps) => (
  <Svg {...props}>
    <circle cx="5" cy="11" r="2.75" />
    <path d="m7 9 6.5-6.5M10.25 5.75l2 2M12 4l1.5 1.5" />
  </Svg>
);

export const PauseIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M5.5 3v10M10.5 3v10" />
  </Svg>
);

export const PlayIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M4.5 2.75v10.5L13 8z" />
  </Svg>
);

export const RotateIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M13.5 5.2A6.1 6.1 0 1 0 14.1 8M13.75 2.25v3.2h-3.2" />
  </Svg>
);

export const TrashIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M2.5 4.25h11M6 4.25v-1.5A.75.75 0 0 1 6.75 2h2.5a.75.75 0 0 1 .75.75v1.5M3.75 4.25l.6 8.4a1.25 1.25 0 0 0 1.25 1.1h4.8a1.25 1.25 0 0 0 1.25-1.1l.6-8.4M6.75 7v4M9.25 7v4" />
  </Svg>
);

export const TagIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M2.25 3.25v4.1c0 .35.15.65.35.9l5.6 5.6a1.2 1.2 0 0 0 1.7 0l4-4a1.2 1.2 0 0 0 0-1.7l-5.6-5.6a1.25 1.25 0 0 0-.9-.3H3.25a1 1 0 0 0-1 1zM5.25 5.25v.01" />
  </Svg>
);

export const FlagIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M3.25 14.25V2.75M3.25 3c3.5-1.75 6 1.75 9.5 0v6.5c-3.5 1.75-6-1.75-9.5 0" />
  </Svg>
);

export const BranchIcon = (props: IconProps) => (
  <Svg {...props}>
    <circle cx="4.25" cy="3.5" r="1.75" />
    <circle cx="4.25" cy="12.5" r="1.75" />
    <circle cx="11.75" cy="5" r="1.75" />
    <path d="M4.25 5.25v5.5M11.75 6.75c0 2.5-3 2.6-7.5 2.6" />
  </Svg>
);

export const LayersIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="m8 1.9 6.25 3.2L8 8.3 1.75 5.1zM1.75 8 8 11.2 14.25 8M1.75 10.9 8 14.1l6.25-3.2" />
  </Svg>
);

export const TargetIcon = (props: IconProps) => (
  <Svg {...props}>
    <circle cx="8" cy="8" r="6.25" />
    <circle cx="8" cy="8" r="2.75" />
    <path d="M8 8v.01" />
  </Svg>
);

export const ArrowInIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="m13 3-9 9M4 5.5V12h6.5" />
  </Svg>
);

export const ArrowOutIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="m3 13 9-9M5.5 4H12v6.5" />
  </Svg>
);
