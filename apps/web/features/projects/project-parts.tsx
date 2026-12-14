"use client";

import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@ui-sdk/react/collapsible";
import type { ReactNode } from "react";
import { StatusBadge } from "../../components/badges";
import { Disclosure } from "../../components/disclosure";
import {
  ChevronDownIcon,
  EvidenceIcon,
  ProjectsIcon,
  ShieldIcon,
  UserIcon,
  UsersIcon,
} from "../../components/icons";
import { Section } from "../../components/section";
import type { ProjectPolicy } from "../account/api";

/** Policy text up to this length shows without a click. */
const SHORT_TEXT = 120;

/** Decorative: the project's title is always in text beside it. */
export function ProjectIcon({ size = 32 }: { size?: 24 | 32 | 40 }) {
  return (
    <span className="kind-icon kind-tone" data-kind="project" data-size={size}>
      <ProjectsIcon size={size === 24 ? 14 : size === 32 ? 16 : 22} />
    </span>
  );
}

export function RoleBadge({ role }: { role: string }) {
  return (
    <span className="badge">
      <UserIcon size={12} />
      {role}
    </span>
  );
}

export function ToolChips({ tools }: { tools: string[] }) {
  return (
    <span className="chip-row">
      {tools.map((tool) => (
        <span className="badge" key={tool}>
          {tool}
        </span>
      ))}
    </span>
  );
}

function PolicyText({
  title,
  icon,
  text,
}: {
  title: string;
  icon: ReactNode;
  text: string;
}) {
  return (
    <Disclosure
      defaultOpen={text.length <= SHORT_TEXT}
      icon={icon}
      title={title}
    >
      <p>{text || "—"}</p>
    </Disclosure>
  );
}

/** The project's rules, for the side column. */
export function ProjectPolicySection({ policy }: { policy: ProjectPolicy }) {
  return (
    <Section
      icon={<ShieldIcon />}
      label="Project policy"
      title="Project policy"
    >
      <dl className="def-grid policy-facts">
        <div>
          <dt>Fewest independent reviewers</dt>
          <dd className="num">{policy.minIndependentReviewers}</dd>
        </div>
        <div>
          <dt>A person must decide</dt>
          <dd>
            {policy.requireHumanDecision ? (
              <StatusBadge icon="check" tone="success">
                Yes
              </StatusBadge>
            ) : (
              <StatusBadge icon="x">No</StatusBadge>
            )}
          </dd>
        </div>
        {policy.permittedTools.length > 0 ? (
          <div className="def-wide">
            <dt>Allowed tools</dt>
            <dd>
              <ToolChips tools={policy.permittedTools} />
            </dd>
          </div>
        ) : null}
      </dl>
      <div>
        <PolicyText
          icon={<UsersIcon />}
          text={policy.participationRules}
          title="How people can take part"
        />
        <PolicyText
          icon={<EvidenceIcon />}
          text={policy.evidenceCriteria}
          title="What counts as evidence"
        />
      </div>
    </Section>
  );
}

/** A named form that folds away under its own heading. A closed form keeps its values. */
export function FormPanel({
  title,
  icon,
  defaultOpen = false,
  children,
}: {
  title: string;
  icon: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  return (
    <section aria-label={title}>
      <Collapsible className="form-panel" defaultOpen={defaultOpen}>
        <h2 className="section-title">
          <CollapsibleTrigger>
            {icon}
            {title}
            <ChevronDownIcon />
          </CollapsibleTrigger>
        </h2>
        <CollapsiblePanel keepMounted>{children}</CollapsiblePanel>
      </Collapsible>
    </section>
  );
}

/** True where `.split` puts the aside beside the main column. Client only. */
export function hasSideColumn(): boolean {
  return window.matchMedia("(min-width: 1120px)").matches;
}
