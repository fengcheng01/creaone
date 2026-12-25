import { CircleCheck, CodeXml, Compass, GitMerge, ListChecks, ScanSearch, Server, ShieldCheck } from "lucide-react";
import type { WorkflowGraphNode } from "../../types/contract";

const roleIcons = {
  planner: Compass,
  frontend: CodeXml,
  backend: Server,
  reviewer: ScanSearch,
  gate: ShieldCheck,
  merge: GitMerge,
  delivery: CircleCheck,
  custom: ListChecks
};

export function WorkflowIcon({ role, size = 16 }: { role: WorkflowGraphNode["role"]; size?: number }) {
  const Icon = roleIcons[role] ?? ListChecks;
  return <Icon size={size} aria-hidden="true" />;
}
