import type { SqlLogicNode } from "../../lib/types";

/** One SQL logic node as text; its own module so the data model view need not load the flow layout (dagre). */
export function sqlCardText(item: SqlLogicNode): string {
  const children = item.children.map(sqlCardText);
  if (!children.length) return item.label;
  if (item.kind === "expression" && children.length === 2) return `(${children[0]} ${item.label} ${children[1]})`;
  if (item.kind === "predicate" && /^(AND|OR) ·/.test(item.label))
    return `(${children.join(`\n${item.label.split(" ·")[0]} `)})`;
  if (item.kind === "output")
    return item.label === "Output" ? children.join(", ") : `${item.label} = ${children.join(", ")}`;
  return `${item.label}\n${children.join("\n")}`;
}
