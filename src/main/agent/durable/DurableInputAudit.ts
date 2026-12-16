import { z } from "zod";

const strings = z.array(z.string());
const learned = z.object({ skillId: z.string(), candidateId: z.string().optional(), sourceMemoryIds: strings });
export const durableInputAuditSchema = z.object({
  userMessageId: z.string(), assistantMessageId: z.string(), cwd: z.string(),
  skipMemoryCapture: z.boolean().optional(),
  goalOwner: z.object({ goalId: z.string(), intentRevision: z.number().int().positive() }).optional(),
  skills: z.array(z.object({ id: z.string(), name: z.string(), path: z.string(), learned: learned.optional() })).optional(),
  recommendation: z.object({
    query: z.string(), mode: z.enum(["coding", "working", "general", "bot"]).transform(mode => mode === "bot" ? "general" : mode),
    projectId: z.string().optional(), workspaceId: z.string().optional(), tagId: z.string().optional(),
    context: z.object({ memoryIds: strings, scenarioIds: strings, profileIds: strings }),
    capabilities: z.array(z.object({ kind: z.enum(["expert", "skill", "connector", "mcp"]), id: z.string(), label: z.string(),
      score: z.number(), recommended: z.boolean(), actual: z.boolean(), blocked: z.boolean(), blockReason: z.string().optional(),
      evidence: z.array(z.object({ source: z.enum(["query", "mode", "project", "tag", "memory", "effectiveness", "current", "policy"]),
        label: z.string(), sourceId: z.string().optional(), weight: z.number().optional() })) })),
  }).optional(),
});
export type DurableInputAudit = z.infer<typeof durableInputAuditSchema>;
