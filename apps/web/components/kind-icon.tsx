import {
  AssumptionIcon,
  AttemptIcon,
  BranchIcon,
  CorrectionIcon,
  EvidenceIcon,
  GapIcon,
  LayersIcon,
  LinkIcon,
  MethodIcon,
  ProposalIcon,
  QuestionIcon,
  ResultIcon,
  ReviewIcon,
  ToolIcon,
} from "./icons";

const KIND_GLYPHS = new Map([
  ["question", QuestionIcon],
  ["assumption", AssumptionIcon],
  ["method", MethodIcon],
  ["tool", ToolIcon],
  ["proposal", ProposalIcon],
  ["attempt", AttemptIcon],
  ["evidence", EvidenceIcon],
  ["result", ResultIcon],
  ["gap", GapIcon],
  ["review", ReviewIcon],
  ["correction", CorrectionIcon],
  // Groups of links that are not one record kind.
  ["competing", BranchIcon],
  ["link", LinkIcon],
]);

export function kindGlyph(kind: string) {
  return KIND_GLYPHS.get(kind) ?? LayersIcon;
}

/** Decorative: always keep the kind's name in text nearby. */
export function KindIcon({
  kind,
  size = 32,
}: {
  kind: string;
  size?: 24 | 32 | 40;
}) {
  const Glyph = kindGlyph(kind);
  return (
    <span className="kind-icon kind-tone" data-kind={kind} data-size={size}>
      <Glyph size={size === 24 ? 14 : size === 32 ? 16 : 22} />
    </span>
  );
}
