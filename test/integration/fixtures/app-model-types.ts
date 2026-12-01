import type { AppCollaborator, AppCollaboratorsResult, AppSourceDownload } from "../../../dist/index.js";

export const collaborator: AppCollaborator = { username: "alice", displayName: null, addedAt: "2026-11-30T00:00:00Z" };
export const listing: AppCollaboratorsResult = { role: "owner", collaborators: [collaborator] };
export const download: AppSourceDownload = { bytes: new Uint8Array(), fileName: "app.zip", version: 1, rebuilt: false };
