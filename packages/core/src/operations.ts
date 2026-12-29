/**
 * S09 installation holds and workspace quarantine: which requests they pause
 * and what the person is told. Pure rules; the API and the worker read the
 * state from the database and ask here.
 *
 * - `outbound`: anything that hands a message to a provider (launch, resume,
 *   manual replies, placement tests).
 * - `spending`: anything that can spend money or call a paid provider (AI
 *   drafts and suggestions, company research, the free trial, checkout).
 * - `growth`: anything that brings in more data, reach or people (imports,
 *   exports, mailbox connections, invitations, new leads).
 *
 * A maintenance or recovery hold pauses outbound and spending everywhere. A
 * quarantine pauses all three in one workspace. Reading, editing, opt-outs,
 * do-not-contact entries, resolving uncertain messages and the emergency stop
 * are never paused.
 */

export type OperationCategory = 'outbound' | 'spending' | 'growth';
export type InstallationHold = 'maintenance' | 'recovery';

export interface OperationState {
  hold: InstallationHold | null;
  quarantined: boolean;
}

export interface OperationRefusal {
  code: 'installation_maintenance' | 'installation_recovery' | 'workspace_quarantined';
  message: string;
  status: number;
}

const HOLD_MESSAGES: Record<InstallationHold, string> = {
  maintenance:
    'ColdOutbox is being updated. Sending, AI requests and purchases are paused until the update finishes. Everything else keeps working.',
  recovery:
    'This server was restored from a backup. Sending, AI requests and purchases stay paused until the people who run it finish checking the restored data.',
};

/** Why a request in this category is refused now, or null when it may go ahead. */
export function operationRefusal(
  category: OperationCategory,
  state: OperationState,
  operatorContact: string | null = null,
): OperationRefusal | null {
  if (state.quarantined) {
    const contact = operatorContact ? ` Contact ${operatorContact} to resolve it.` : '';
    return {
      code: 'workspace_quarantined',
      message: `This workspace is paused for a review by the people who run this ColdOutbox server. Reading, editing, opt-outs and the emergency stop keep working.${contact}`,
      status: 423,
    };
  }
  if (state.hold && category !== 'growth') {
    return {
      code: state.hold === 'maintenance' ? 'installation_maintenance' : 'installation_recovery',
      message: HOLD_MESSAGES[state.hold],
      status: 503,
    };
  }
  return null;
}

/** True when the worker must not start an outbound handoff or a new paid call for this workspace. */
export function externalEffectsPaused(state: OperationState): boolean {
  return state.quarantined || state.hold !== null;
}
