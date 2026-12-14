import { KindIcon } from "./kind-icon";
import { Count } from "./section";

export type RelationGroup = {
  /** The id of the section this group's node links to. */
  id: string;
  label: string;
  /** A record kind, "competing" or "link". Sets the icon and colour. */
  kind: string;
  count: number;
};

type Node = RelationGroup & { x: number; y: number };

/**
 * Splits the groups over the two sides, each node at the middle of its row. A
 * single group leaves the left side out. The numbers are percentages that match
 * the column widths of .relation-map in kit.css.
 */
function place(groups: RelationGroup[]) {
  const half = Math.floor(groups.length / 2);
  const side = (items: RelationGroup[], x: number): Node[] =>
    items.map((group, index) => ({
      ...group,
      x,
      y: ((index + 0.5) / items.length) * 100,
    }));
  return {
    center: half === 0 ? 12 : 50,
    left: side(groups.slice(0, half), 20),
    right: side(groups.slice(half), half === 0 ? 62 : 80),
  };
}

/** The record in the middle, one node per group of linked work. A line thickens with its count. */
export function RelationMap({
  kind,
  groups,
}: {
  kind: string;
  groups: RelationGroup[];
}) {
  const { center, left, right } = place(groups);
  const counts = groups.map((group) => `${group.label} ${group.count}`);
  const column = (nodes: Node[]) => (
    <div className="relation-map-side">
      {nodes.map((node) => (
        <a
          className="relation-node"
          data-kind={node.kind}
          href={`#${node.id}`}
          key={node.id}
        >
          <KindIcon kind={node.kind} size={24} />
          <span>{node.label}</span> <Count value={node.count} />
        </a>
      ))}
    </div>
  );
  return (
    <div className="relation-map" data-sides={left.length === 0 ? 1 : 2}>
      <svg
        aria-label={`Map of linked records: ${counts.join(", ")}`}
        className="relation-map-lines"
        preserveAspectRatio="none"
        role="img"
        viewBox="0 0 100 100"
      >
        {[...left, ...right].map((node) => {
          const bend = (center + node.x) / 2;
          return (
            <path
              className="kind-tone"
              d={`M${center} 50C${bend} 50 ${bend} ${node.y} ${node.x} ${node.y}`}
              data-kind={node.kind}
              key={node.id}
              strokeWidth={1.5 + Math.min(node.count - 1, 5) * 0.75}
              vectorEffect="non-scaling-stroke"
            />
          );
        })}
      </svg>
      {left.length === 0 ? null : column(left)}
      <div className="relation-map-center">
        <KindIcon kind={kind} size={40} />
      </div>
      {column(right)}
    </div>
  );
}
