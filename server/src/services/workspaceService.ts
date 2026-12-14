import {
  ITeamRepository,
  RepositoryError,
  WorkspaceInviteRecord,
  WorkspaceMemberRecord,
  WorkspaceMemberWithProfile,
  WorkspaceMembershipBundle,
  WorkspaceRole,
} from '../repositories/types';
import { generateInviteSecret, sha256Hex } from '../security/secrets';

export interface PublicWorkspaceInvite {
  readonly id: string;
  readonly workspaceId: string;
  readonly createdBy: string;
  readonly expiresAtIso: string;
  readonly maxUses: number;
  readonly useCount: number;
  readonly revokedAtIso: string | null;
  readonly createdAtIso: string;
}

export interface CreatedInviteResponse {
  readonly invite: PublicWorkspaceInvite;
  readonly inviteCode: string;
}

function toPublicInvite(invite: WorkspaceInviteRecord): PublicWorkspaceInvite {
  return {
    id: invite.id,
    workspaceId: invite.workspaceId,
    createdBy: invite.createdBy,
    expiresAtIso: invite.expiresAt.toISOString(),
    maxUses: invite.maxUses,
    useCount: invite.useCount,
    revokedAtIso: invite.revokedAt ? invite.revokedAt.toISOString() : null,
    createdAtIso: invite.createdAt.toISOString(),
  };
}

/**
 * Enforces workspace isolation, RBAC, and invite security around ITeamRepository.
 */
export class WorkspaceService {
  public constructor(private readonly repository: ITeamRepository) {}

  public async createWorkspace(
    developerId: string,
    input: {
      readonly name: string;
      readonly repoCanonicalId: string;
      readonly defaultTargetBranch: string;
      readonly hashFilePaths: boolean;
    },
  ): Promise<WorkspaceMembershipBundle> {
    return this.repository.createWorkspace({
      ...input,
      createdByDeveloperId: developerId,
    });
  }

  public async listWorkspaces(developerId: string): Promise<WorkspaceMembershipBundle[]> {
    return this.repository.listWorkspacesForDeveloper(developerId);
  }

  public async getWorkspace(
    developerId: string,
    workspaceId: string,
  ): Promise<{
    readonly bundle: WorkspaceMembershipBundle;
    readonly members: WorkspaceMemberWithProfile[];
  }> {
    const bundle = await this.requireMembership(workspaceId, developerId);
    const members = await this.repository.listMembersForWorkspace(workspaceId);
    return { bundle, members };
  }

  public async listMembers(
    developerId: string,
    workspaceId: string,
  ): Promise<WorkspaceMemberWithProfile[]> {
    await this.requireMembership(workspaceId, developerId);
    return this.repository.listMembersForWorkspace(workspaceId);
  }

  public async createInvite(
    developerId: string,
    workspaceId: string,
    options: { readonly expiresInMinutes: number; readonly maxUses: number },
  ): Promise<CreatedInviteResponse> {
    await this.requireAdmin(workspaceId, developerId);

    const { rawInviteCode, tokenHash } = generateInviteSecret();
    const expiresAt = new Date(Date.now() + options.expiresInMinutes * 60_000);

    const created = await this.repository.createInvite({
      workspaceId,
      tokenHash,
      createdByDeveloperId: developerId,
      expiresAt,
      maxUses: options.maxUses,
    });

    return {
      invite: toPublicInvite(created),
      inviteCode: rawInviteCode,
    };
  }

  public async listInvites(
    developerId: string,
    workspaceId: string,
  ): Promise<PublicWorkspaceInvite[]> {
    await this.requireAdmin(workspaceId, developerId);
    const invites = await this.repository.listInvitesForWorkspace(workspaceId);
    return invites.map(toPublicInvite);
  }

  public async revokeInvite(
    developerId: string,
    workspaceId: string,
    inviteId: string,
  ): Promise<PublicWorkspaceInvite> {
    await this.requireAdmin(workspaceId, developerId);
    const revoked = await this.repository.revokeInvite(workspaceId, inviteId);
    return toPublicInvite(revoked);
  }

  public async joinWorkspace(
    developerId: string,
    input: { readonly inviteCode: string; readonly expectedRepoCanonicalId?: string },
  ): Promise<WorkspaceMembershipBundle> {
    const tokenHash = sha256Hex(input.inviteCode.trim());
    return this.repository.redeemInvite({
      tokenHash,
      developerId,
      expectedRepoCanonicalId: input.expectedRepoCanonicalId,
    });
  }

  public async setSharingPaused(
    developerId: string,
    workspaceId: string,
    sharingPaused: boolean,
  ): Promise<WorkspaceMemberRecord> {
    await this.requireMembership(workspaceId, developerId);
    return this.repository.updateMemberSharingPaused(workspaceId, developerId, sharingPaused);
  }

  public async leaveWorkspace(developerId: string, workspaceId: string): Promise<void> {
    await this.requireMembership(workspaceId, developerId);
    await this.repository.removeMember(workspaceId, developerId);
  }

  public async updateMemberRole(
    actorDeveloperId: string,
    workspaceId: string,
    targetDeveloperId: string,
    role: WorkspaceRole,
  ): Promise<WorkspaceMemberRecord> {
    await this.requireAdmin(workspaceId, actorDeveloperId);
    return this.repository.updateMemberRole(workspaceId, targetDeveloperId, role);
  }

  public async removeMember(
    actorDeveloperId: string,
    workspaceId: string,
    targetDeveloperId: string,
  ): Promise<void> {
    if (actorDeveloperId !== targetDeveloperId) {
      await this.requireAdmin(workspaceId, actorDeveloperId);
    } else {
      await this.requireMembership(workspaceId, actorDeveloperId);
    }
    await this.repository.removeMember(workspaceId, targetDeveloperId);
  }

  private async requireMembership(
    workspaceId: string,
    developerId: string,
  ): Promise<WorkspaceMembershipBundle> {
    const bundle = await this.repository.getWorkspaceForMember(workspaceId, developerId);
    if (!bundle) {
      throw new RepositoryError('FORBIDDEN', 'Access denied: not a member of this workspace.');
    }
    return bundle;
  }

  private async requireAdmin(
    workspaceId: string,
    developerId: string,
  ): Promise<WorkspaceMembershipBundle> {
    const bundle = await this.requireMembership(workspaceId, developerId);
    if (bundle.membership.role !== 'admin') {
      throw new RepositoryError(
        'FORBIDDEN',
        'Administrator role is required to perform this action.',
      );
    }
    return bundle;
  }
}
