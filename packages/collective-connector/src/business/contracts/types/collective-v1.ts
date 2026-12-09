import type { z } from 'zod';
import type { v1Artifact, V1Binding, V1Cat, V1Record, v1Stage, v1Tier } from '../../service/v1-model.js';

export type CollectiveV1Session = V1Record['session'];
export type CollectiveV1SharedAttachment = z.infer<typeof v1Artifact> & { workId: string };
export type CollectiveV1Stage = z.infer<typeof v1Stage>;
export type CollectiveV1Tier = z.infer<typeof v1Tier>;
export type CollectiveV1Binding = Omit<V1Binding, 'allowedProjectPaths'> & { allowedProjectPaths?: string[] };

export interface CollectiveV1SessionIndex {
  humanId: string;
  sessions: CollectiveV1Session[];
  members: { humanId: string; displayName: string; avatarUrl?: string }[];
}

export interface CollectiveV1SessionDetail {
  humanId: string;
  session: CollectiveV1Session;
  bindings: CollectiveV1Binding[];
  approvals: V1Record['approvals'];
  messages: V1Record['messages'];
  localCats: (V1Cat & { connectionId: string })[];
}
